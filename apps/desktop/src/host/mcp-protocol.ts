import { createHmac, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

/**
 * The connection between the MCP relay (`GitEdit.md --mcp`, started by the user's AI tool) and the running app's host
 * process (FR-AI-35, D-34). The relay speaks MCP to the tool over stdio; the host routes its requests to the window
 * that has the repository open. JSON lines over a named pipe (Windows) or a Unix socket in a private folder.
 *
 * Only the current user can connect: the host writes `<userData>/mcp/endpoint.json` (folder 0700, file 0600) with the
 * pipe name and a fresh random token every time it starts. Both sides prove they know the token without sending it
 * (HMAC over both nonces), so a process that finds the pipe but cannot read the file gets nowhere, and the relay
 * talks only to the real app.
 */
export const MCP_WIRE_VERSION = 1;

export interface McpEndpointFile {
  readonly v: 1;
  readonly pipe: string;
  /** 32 random bytes, hex. New on every start of the app. */
  readonly token: string;
  readonly pid: number;
  readonly appVersion: string;
}

/** A repository the app offers to AI tools right now (access Read or Edit, "Use AI features" on). */
export interface McpCatalogRepository {
  readonly name: string;
  readonly absPath: string;
  readonly docsRoots: readonly string[];
  readonly access: 'read' | 'edit';
  readonly wholeRepository: boolean;
}

export interface McpCatalog {
  readonly appVersion: string;
  readonly repositories: readonly McpCatalogRepository[];
}

export type McpToolContent = { readonly type: 'text'; readonly text: string } | { readonly type: 'image'; readonly data: string; readonly mediaType: string };

export type HubMessage =
  | { readonly t: 'hello'; readonly v: number; readonly nonce: string }
  | { readonly t: 'ready'; readonly proof: string; readonly catalog: McpCatalog }
  /** The catalog changed (sent only then, not on every publish of a window). */
  | { readonly t: 'catalog'; readonly catalog: McpCatalog }
  /**
   * The windows whose pages this relay's client may list changed since its last `resources/list` (an Allow, an approval
   * in Settings, a disconnect): the relay sends `resources/list_changed` (FR-AI-40). The approvals stay out of the catalog.
   */
  | { readonly t: 'resources-changed' }
  | { readonly t: 'progress'; readonly id: string; readonly message: string }
  | { readonly t: 'result'; readonly id: string; readonly content: readonly McpToolContent[]; readonly isError: boolean }
  | {
      readonly t: 'resources';
      readonly id: string;
      readonly resources: readonly { readonly uri: string; readonly name: string; readonly title: string; readonly description: string | null }[];
    }
  | { readonly t: 'resource'; readonly id: string; readonly uri: string; readonly text: string }
  | { readonly t: 'error'; readonly id: string; readonly message: string };

export type RelayMessage =
  | { readonly t: 'auth'; readonly nonce: string; readonly proof: string }
  /** The MCP client's name and version, once it initialized (a label for the user, not proof of identity). */
  | { readonly t: 'client'; readonly name: string; readonly version: string }
  | { readonly t: 'call'; readonly id: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> }
  /** `resources/list`: the pages of every repository that allowed the client, merged into one answer. */
  | { readonly t: 'list'; readonly id: string }
  | { readonly t: 'read'; readonly id: string; readonly uri: string }
  | { readonly t: 'cancel'; readonly id: string };

/** Most bytes one line may have (a page or an image as base64). */
export const MAX_LINE_BYTES = 32 * 1024 * 1024;

export function endpointFile(userDataDir: string): string {
  return join(userDataDir, 'mcp', 'endpoint.json');
}

/** HMAC proof of the token: `role` says who proves, the nonces are ordered as the prover sees them. */
export function proofOf(token: string, role: 'relay' | 'host', mine: string, theirs: string): string {
  return createHmac('sha256', Buffer.from(token, 'hex')).update(`${role}|${theirs}|${mine}`).digest('hex');
}

export function sameProof(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** `gitedit://page/<repository>/<path>`: a page as an MCP resource (FR-AI-40). */
export function pageUri(repository: string, path: string): string {
  return `gitedit://page/${encodeURIComponent(repository)}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

export function parsePageUri(uri: string): { readonly repository: string; readonly path: string } | null {
  const m = /^gitedit:\/\/page\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) return null;
  try {
    return { repository: decodeURIComponent(m[1]!), path: m[2]!.split('/').map(decodeURIComponent).join('/') };
  } catch {
    return null;
  }
}

/** Splits a byte stream into JSON lines; calls `onLine` with each parsed object (lines that are not JSON are skipped). */
export function lineReader(onLine: (value: unknown) => void, onTooLong: () => void): (chunk: Buffer | string) => void {
  let buf = '';
  return (chunk) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (buf.length > MAX_LINE_BYTES) {
      buf = '';
      onTooLong();
      return;
    }
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      onLine(value);
    }
  };
}
