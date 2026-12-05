/**
 * Test harness for the planners and the applier (NFR-13): builds the tree with the real builder, the link index from
 * the real parser, and a PlannerContext over any FileSystem (in-memory or Node) plus a GitPort.
 */
import { isGitEditError, type AppDataStore, type FileSystem, type RelPath } from '@gitedit/platform';
import { buildSourceMap, parse } from '@gitedit/markdown';
import { gitBlobOid, tryDecode } from '@gitedit/text';
import {
  buildTree,
  createEchoRegistry,
  createEditApplier,
  createLinkIndex,
  createMemoryAppData,
  extractPageMeta,
  parseOrderFile,
  planEdit,
  resolveConfigText,
  type EchoRegistry,
  type EditApplier,
  type EditApplierOptions,
  type EditRequest,
  type GitPort,
  type PageMeta,
  type PlannerContext,
  type ResolvedConfig,
  type TreeInputFile,
  type TreeSnapshot,
  type UserRepoOverrides,
  type WorkspaceEdit,
  type WritableLinkIndex,
} from '../src/index';

export interface Harness {
  readonly fs: FileSystem;
  readonly git: GitPort;
  readonly appData: AppDataStore;
  readonly echoes: EchoRegistry;
  links: WritableLinkIndex;
  config: ResolvedConfig;
  tree: TreeSnapshot;
  /** Re-reads config, files, tree and link index. */
  refresh(): Promise<void>;
  ctx(o?: { now?: Date; author?: string | null }): PlannerContext;
  plan(req: EditRequest, o?: { now?: Date; author?: string | null }): Promise<WorkspaceEdit>;
  applier(o?: EditApplierOptions): EditApplier;
  text(path: RelPath): Promise<string>;
  files(): Promise<RelPath[]>;
}

const dec = new TextDecoder();

export async function listFiles(fs: FileSystem): Promise<RelPath[]> {
  const out: RelPath[] = [];
  for await (const p of fs.walk('', { ignore: (x) => x === '.git' || x.startsWith('.git/') })) out.push(p);
  return out.sort();
}

export async function createHarness(o: { fs: FileSystem; git: GitPort; appData?: AppDataStore; overrides?: UserRepoOverrides; now?: Date }): Promise<Harness> {
  const appData = o.appData ?? createMemoryAppData();
  const echoes = createEchoRegistry();
  const h: Harness = {
    fs: o.fs,
    git: o.git,
    appData,
    echoes,
    links: createLinkIndex(),
    config: resolveConfigText(null),
    tree: null as unknown as TreeSnapshot,
    async refresh() {
      let cfgText: string | null = null;
      try {
        cfgText = tryDecode(await o.fs.readFile('.gitedit/config.yml'))?.text ?? null;
      } catch (err) {
        if (!isGitEditError(err, 'NOT_FOUND')) throw err;
      }
      h.config = resolveConfigText(cfgText, o.overrides ?? {});
      const files = await listFiles(o.fs);
      const profile = { titleSource: h.config.repo.pages.titleSource, orderKey: h.config.repo.pages.orderKey };
      const meta = new Map<RelPath, PageMeta>();
      const orderFiles = new Map<RelPath, string[]>();
      const links = createLinkIndex({ folderPageFiles: h.config.repo.pages.folderPageFiles });
      links.setFiles(files);
      const root = h.config.space.root;
      for (const f of files) {
        if (root !== '' && f !== root && !f.startsWith(`${root}/`)) continue;
        if (/\.(md|markdown)$/i.test(f)) {
          const decoded = tryDecode(await o.fs.readFile(f))?.text;
          const text = decoded ?? '';
          meta.set(f, extractPageMeta(text, profile));
          // like the workspace worker: pages that are not text stay out of the link index
          if (decoded !== undefined) links.update(f, buildSourceMap(parse(text, { rawSyntax: 'none' })));
        }
        if (f.endsWith(`/${h.config.repo.pages.orderFile}`) || f === h.config.repo.pages.orderFile) {
          orderFiles.set(f, parseOrderFile(dec.decode(await o.fs.readFile(f)).replace(/\r\n?/g, '\n')));
        }
      }
      links.setComplete(true);
      h.links = links;
      const input: TreeInputFile[] = files.map((path) => ({ path, oid: null, status: null }));
      h.tree = buildTree(input, meta, h.config, orderFiles, { caseSensitive: o.fs.caps.caseSensitive, ...(h.tree ? { previous: h.tree } : {}) });
    },
    ctx(c = {}) {
      return {
        tree: h.tree,
        config: h.config,
        links: h.links,
        async readText(path) {
          try {
            const bytes = await o.fs.readFile(path);
            const d = tryDecode(bytes);
            return d ? { text: d.text, encoding: d.encoding, hash: await gitBlobOid(bytes) } : null;
          } catch (err) {
            if (isGitEditError(err, 'NOT_FOUND')) return null;
            throw err;
          }
        },
        async exists(path) {
          const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
          const name = path.slice(parent ? parent.length + 1 : 0);
          try {
            const names = (await o.fs.readDir(parent)).map((e) => e.name);
            if (names.includes(name)) return true;
            if (names.some((n) => n.toLowerCase() === name.toLowerCase())) return 'case-mismatch';
          } catch (err) {
            if (!isGitEditError(err, 'NOT_FOUND')) throw err;
          }
          return false;
        },
        async readRevision(rev, path) {
          return (await o.git.readBlob(rev, path)).bytes;
        },
        caseSensitive: o.fs.caps.caseSensitive,
        now: c.now ?? o.now ?? new Date(2026, 8, 26, 14, 32),
        author: c.author === undefined ? 'Maria Keller' : c.author,
      };
    },
    plan(req, c) {
      return planEdit(req, h.ctx(c));
    },
    applier(ao) {
      return createEditApplier({ repoId: 'test-repo', fs: o.fs, git: o.git, appData, echoes, links: h.links, tree: () => h.tree, config: () => h.config }, ao);
    },
    async text(path) {
      return dec.decode(await o.fs.readFile(path));
    },
    files: () => listFiles(o.fs),
  };
  await h.refresh();
  return h;
}

/** The bytes of every file (for exact before/after comparisons). */
export async function snapshotFiles(fs: FileSystem): Promise<Map<RelPath, string>> {
  const out = new Map<RelPath, string>();
  for (const p of await listFiles(fs)) out.set(p, Buffer.from(await fs.readFile(p)).toString('base64'));
  return out;
}

/** Applies a plan and refreshes the harness. */
export async function applyAndRefresh(h: Harness, edit: WorkspaceEdit, applier = h.applier()) {
  const applied = await applier.apply(edit);
  await h.refresh();
  return applied;
}
