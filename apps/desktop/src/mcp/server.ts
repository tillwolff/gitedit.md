import {
  CLIENT_INFO_META_KEY,
  McpServer,
  ResourceTemplate,
  fromJsonSchema,
  type CallToolResult,
  type RegisteredTool,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { allowedTools, mcpInstructions, TOOL_DEFINITIONS, type ToolDefinition } from '@gitedit/ai';
import type { McpCatalog, McpToolContent, RelayMessage } from '../host/mcp-protocol';

/**
 * The MCP server of the relay (FR-AI-35 to FR-AI-40, D-34): one per protocol era of a connection (`serveStdio` pins one
 * per connection), over the relay's link to the app ({@link RelayHub}). No Electron here, so tests run it in memory.
 *
 * - Tools: the shared definitions (`@gitedit/ai`) the offered repositories allow, each with an optional `repository`
 *   argument (FR-AI-37). A catalog change adds and removes tools in one go and sends one `tools/list_changed`.
 * - Resources: the pages (`gitedit://page/<repository>/<path>`); `resources/list_changed` only when the offered
 *   repositories (or their access) changed, not on every catalog update, or when the hub says the windows the client
 *   may list changed (`resourcesChanged`: an Allow, a disconnect).
 * - Prompts: three fixed prompts for common work (FR-AI-40); they never change.
 */

/** The relay's link to the app's host (`Hub` in `index.ts`). */
export interface RelayHub {
  readonly catalog: McpCatalog;
  /** The client's name and version as it reports them (a label for the user's approval, not proof of identity). */
  setClient(name: string, version: string): void;
  request(m: RelayRequest, o: { readonly signal: AbortSignal; readonly progress: (message: string) => void }): Promise<Reply>;
}

export type RelayRequest =
  | Omit<Extract<RelayMessage, { t: 'call' }>, 'id'>
  | Omit<Extract<RelayMessage, { t: 'list' }>, 'id'>
  | Omit<Extract<RelayMessage, { t: 'read' }>, 'id'>;

/** The host's answer to one request. */
export type Reply =
  | { readonly t: 'result'; readonly content: readonly McpToolContent[]; readonly isError: boolean }
  | {
      readonly t: 'resources';
      readonly resources: readonly { readonly uri: string; readonly name: string; readonly title: string; readonly description: string | null }[];
    }
  | { readonly t: 'resource'; readonly uri: string; readonly text: string }
  | { readonly t: 'error'; readonly message: string };

/** A server and how it follows the catalog. */
export interface RelayServer {
  readonly server: McpServer;
  apply(c: McpCatalog): void;
  /** The hub's `resources-changed`: the client may list other windows' pages now; sends one `resources/list_changed`. */
  resourcesChanged(): void;
}

/** The tools the offered repositories allow (Read: read tools; Edit: all; whole repository: the file tools too). */
export function toolsFor(c: McpCatalog): ToolDefinition[] {
  const names = new Set<string>();
  for (const r of c.repositories) for (const t of allowedTools(r.access, r.wholeRepository)) names.add(t.name);
  return TOOL_DEFINITIONS.filter((t) => names.has(t.name));
}

/** What the resource list depends on: which repositories are offered, their docs roots and access. */
function resourcesKey(c: McpCatalog): string {
  return JSON.stringify(c.repositories.map((r) => [r.absPath, r.name, r.docsRoots, r.access]));
}

const REPOSITORY_ARG = {
  type: 'string',
  description: 'The repository folder (or its name) to work in. Needed when several repositories are open in GitEdit.md.',
} as const;

function withRepository(t: ToolDefinition): Record<string, unknown> {
  const s = t.inputSchema as unknown as { properties?: Record<string, unknown>; required?: string[] };
  return { ...s, type: 'object', properties: { ...s.properties, repository: REPOSITORY_ARG } };
}

function toResult(r: Reply): CallToolResult {
  if (r.t === 'error') return { content: [{ type: 'text', text: r.message }], isError: true };
  if (r.t !== 'result') return { content: [{ type: 'text', text: 'Unexpected answer from GitEdit.md.' }], isError: true };
  return {
    content: r.content.map((c) =>
      c.type === 'text' ? { type: 'text' as const, text: c.text } : { type: 'image' as const, data: c.data, mimeType: c.mediaType },
    ),
    ...(r.isError ? { isError: true } : {}),
  };
}

const PROMPTS: readonly { readonly name: string; readonly title: string; readonly description: string; readonly text: string }[] = [
  {
    name: 'review-my-branch',
    title: 'Review my branch',
    description: 'Review the docs changed on the current branch for problems and unclear writing.',
    text: 'Review the documentation changes on my current branch in GitEdit.md. Call get_changes to see what changed, read the changed pages with read_page, run validate_page on each, and report problems, broken links and unclear passages with concrete suggestions. Do not change any file unless I ask.',
  },
  {
    name: 'find-stale-pages',
    title: 'Find stale pages',
    description: 'Find pages that look out of date.',
    text: 'Find pages in GitEdit.md that look out of date. Use list_pages and page_history to find pages that have not changed for a long time, read the likely candidates, and list them with the reason each looks stale. Do not change any file unless I ask.',
  },
  {
    name: 'write-a-commit-message',
    title: 'Write a commit message',
    description: 'Write a commit message for the changes about to be committed.',
    text: 'Write a commit message for my uncommitted changes in GitEdit.md. Call get_changes and diff to see them and get_conventions for the commit template, then answer with the message only. I commit it myself in GitEdit.md.',
  },
];

/** A server for one connection, offering what `hub.catalog` allows now; `apply` follows later catalogs. */
export function createRelayServer(hub: RelayHub, o: { readonly version: string }): RelayServer {
  const server = new McpServer(
    { name: 'gitedit-md', title: 'GitEdit.md', version: hub.catalog.appVersion || o.version },
    {
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: false } },
      // A catalog change registers and removes several tools at once: the client hears about it once.
      debouncedNotificationMethods: ['notifications/tools/list_changed', 'notifications/resources/list_changed'],
      instructions: mcpInstructions({ repositories: hub.catalog.repositories }),
    },
  );

  /** Names the client: from the 2025 handshake, or from the request envelope of the stateless revision. */
  const nameClient = (ctx?: ServerContext) => {
    const fromEnvelope = (ctx?.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_INFO_META_KEY];
    const v = (fromEnvelope ?? server.server.getClientVersion()) as { name?: string; title?: string; version?: string } | undefined;
    hub.setClient(v?.title || v?.name || 'AI tool', v?.version ?? '');
  };
  // The 2025 handshake names the client at once, so the "Allow …?" dialog shows before the first call (FR-AI-36).
  server.server.oninitialized = () => nameClient();

  const call = (tool: string, args: Record<string, unknown>, ctx: ServerContext): Promise<Reply> => {
    nameClient(ctx);
    const token = ctx.mcpReq._meta?.progressToken;
    let step = 0;
    return hub.request(
      { t: 'call', tool, args },
      {
        signal: ctx.mcpReq.signal,
        progress: (message) => {
          if (token === undefined) return;
          void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: ++step, message } }).catch(() => {});
        },
      },
    );
  };

  const registered = new Map<string, RegisteredTool>();
  let resources = resourcesKey(hub.catalog);
  const apply = (c: McpCatalog) => {
    const want = new Map(toolsFor(c).map((t) => [t.name, t]));
    for (const [name, tool] of registered) {
      if (want.has(name)) continue;
      tool.remove();
      registered.delete(name);
    }
    for (const [name, t] of want) {
      if (registered.has(name)) continue;
      registered.set(
        name,
        server.registerTool(
          name,
          { title: t.title, description: t.description, inputSchema: fromJsonSchema(withRepository(t) as never), annotations: t.annotations },
          async (args: unknown, ctx: ServerContext) => toResult(await call(name, (args ?? {}) as Record<string, unknown>, ctx)),
        ),
      );
    }
    const key = resourcesKey(c);
    if (key === resources) return;
    resources = key;
    server.sendResourceListChanged();
  };

  server.registerResource(
    'page',
    new ResourceTemplate('gitedit://page/{repository}/{+path}', {
      list: async (ctx) => {
        nameClient(ctx);
        const r = await hub.request({ t: 'list' }, { signal: ctx.mcpReq.signal, progress: () => {} });
        return {
          resources:
            r.t === 'resources'
              ? r.resources.map((x) => ({
                  uri: x.uri,
                  name: x.name,
                  title: x.title,
                  mimeType: 'text/markdown',
                  ...(x.description ? { description: x.description } : {}),
                }))
              : [],
        };
      },
    }),
    { title: 'Page', description: 'A Markdown page of a repository open in GitEdit.md, as the user sees it right now.', mimeType: 'text/markdown' },
    async (uri, _vars, ctx) => {
      nameClient(ctx);
      const r = await hub.request({ t: 'read', uri: uri.href }, { signal: ctx.mcpReq.signal, progress: () => {} });
      if (r.t !== 'resource') throw new Error(r.t === 'error' ? r.message : 'GitEdit.md could not read the page.');
      return { contents: [{ uri: r.uri, mimeType: 'text/markdown', text: r.text }] };
    },
  );

  for (const p of PROMPTS)
    server.registerPrompt(p.name, { title: p.title, description: p.description }, async () => ({
      messages: [{ role: 'user', content: { type: 'text', text: p.text } }],
    }));

  apply(hub.catalog);
  return { server, apply, resourcesChanged: () => server.sendResourceListChanged() };
}
