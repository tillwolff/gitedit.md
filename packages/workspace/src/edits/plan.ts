import { GitEditError, basename, dirname, extname, validateFileName, type RelPath } from '@gitedit/platform';
import { markdownRefusalOf, type PageStructure, type SourceMap } from '@gitedit/markdown';
import { normalizeEdits, type FileEncoding, type TextEdit } from '@gitedit/text';
import type { EditCause, EditRequest, EditWarning, FileOp, Hash, PlannedFileChange, PlannerContext, WorkspaceEdit } from '../edits';
import type { TreeNode, TreeSnapshot } from '../tree';
import { isWritableLinkIndex } from '../links';
import { linkEditsForFile, mapPrefix } from '../links/rewrite';
import { localPageReader } from '../pageReader';

/**
 * Shared planner machinery (IMPLEMENTATION 3.8 "WorkspaceEdit"): cached reads, tree lookups, the op builder and the
 * link-rewrite pass that every structural planner uses (FR-TREE-09, FR-LINK-02, FR-ASSET-07).
 */

export interface TextFile {
  readonly text: string;
  readonly encoding: FileEncoding;
  readonly hash: Hash;
}

export interface PlannedMove {
  readonly from: RelPath;
  readonly to: RelPath;
  readonly folder: boolean;
  readonly isAsset: boolean;
  /** Asset files this move carries (summary). */
  readonly assetFiles: number;
  readonly tracked: boolean;
}

const MARKDOWN_RE = /\.(md|markdown)$/i;
export const isMarkdownFile = (p: RelPath): boolean => MARKDOWN_RE.test(p);
export const joinPath = (...parts: string[]): RelPath => parts.filter((p) => p !== '').join('/');
export const isUnderPath = (p: RelPath, folder: RelPath): boolean => folder === '' || p === folder || p.startsWith(`${folder}/`);

/** Caches reads and tree lookups for one planning run. */
/** The reader of a planner context without one (tests, tools). */
const defaultReader = localPageReader();

export class PlanState {
  readonly tree: TreeSnapshot;
  readonly #texts = new Map<RelPath, Promise<TextFile | null>>();
  readonly #maps = new Map<RelPath, Promise<PageStructure>>();
  #byPath: Map<RelPath, TreeNode> | null = null;
  #byPage: Map<RelPath, TreeNode> | null = null;
  #lower: Map<string, RelPath> | null = null;

  constructor(readonly ctx: PlannerContext) {
    this.tree = ctx.tree;
  }

  get config() {
    return this.ctx.config.repo;
  }

  get docsRoot(): RelPath {
    return this.tree.docsRoot;
  }

  readText(path: RelPath): Promise<TextFile | null> {
    let p = this.#texts.get(path);
    if (!p) this.#texts.set(path, (p = this.ctx.readText(path)));
    return p;
  }

  async requireText(path: RelPath): Promise<TextFile> {
    const t = await this.readText(path);
    if (!t) throw new GitEditError('NOT_FOUND', `"${path}" does not exist or is not a text file.`, { details: { path } });
    return t;
  }

  /**
   * The source map and title heading of a page (read once per plan). Rejects `PARSE_ERROR` for a page the Markdown
   * parser cannot read within its limits (R3-15, #186): the reader runs it where it cannot hold up the workspace.
   */
  structure(path: RelPath, text: string): Promise<PageStructure> {
    let m = this.#maps.get(path);
    if (!m) {
      m = (this.ctx.pages ?? defaultReader).read(text, path);
      this.#maps.set(path, m);
    }
    return m;
  }

  /** Node whose own path or page file is `path` (`docs/foo/README.md` and `docs/foo` both find the folder page). */
  node(path: RelPath): TreeNode | undefined {
    if (!this.#byPath) {
      this.#byPath = new Map();
      this.#byPage = new Map();
      for (const n of this.tree.nodes.values()) {
        if (n.id === this.tree.rootId) this.#byPath.set(this.tree.docsRoot, n);
        else this.#byPath.set(n.path, n);
        if (n.pagePath) this.#byPage!.set(n.pagePath, n);
      }
    }
    return this.#byPage!.get(path) ?? this.#byPath.get(path);
  }

  requireNode(path: RelPath): TreeNode {
    const n = this.node(path);
    if (!n) throw new GitEditError('NOT_FOUND', `"${path}" is not in the page tree.`, { details: { path } });
    return n;
  }

  isRoot(n: TreeNode): boolean {
    return n.id === this.tree.rootId;
  }

  /** Folder path a node stands for (`''`-safe for the docs root). */
  folderOf(n: TreeNode): RelPath {
    return this.isRoot(n) ? this.tree.docsRoot : n.path;
  }

  children(n: TreeNode): TreeNode[] {
    return n.children.filename.map((id) => this.tree.nodes.get(id)).filter((c): c is TreeNode => c !== undefined);
  }

  /** Every page file at or below `folder` (tree pages; plus indexed pages when the index knows more). */
  pagesUnder(folder: RelPath): RelPath[] {
    const out = new Set<RelPath>();
    for (const n of this.tree.nodes.values()) if (n.pagePath && isUnderPath(n.pagePath, folder)) out.add(n.pagePath);
    const links = this.ctx.links;
    if (isWritableLinkIndex(links)) for (const p of links.indexedPaths()) if (isUnderPath(p, folder)) out.add(p);
    return [...out].sort();
  }

  /** Every known file (pages and assets) at or below `folder`. */
  filesUnder(folder: RelPath): RelPath[] {
    const out = new Set<RelPath>(this.pagesUnder(folder));
    for (const n of this.tree.nodes.values()) if (n.kind === 'asset' && isUnderPath(n.path, folder)) out.add(n.path);
    return [...out].sort();
  }

  /** On-disk spelling for a path known only case-insensitively (Q-17). */
  actualPath = (p: RelPath): RelPath | null => {
    const links = this.ctx.links;
    if (isWritableLinkIndex(links)) {
      const a = links.exists(p);
      if (typeof a === 'object') return a.caseMismatch;
      if (a === true || a === 'dir') return null;
    }
    if (!this.#lower) {
      this.#lower = new Map();
      for (const n of this.tree.nodes.values()) {
        if (n.path) this.#lower.set(n.path.toLowerCase(), n.path);
        if (n.pagePath) this.#lower.set(n.pagePath.toLowerCase(), n.pagePath);
      }
    }
    const hit = this.#lower.get(p.toLowerCase());
    return hit !== undefined && hit !== p ? hit : null;
  };

  /** Files (other than `exclude`) whose links point at `path` or below it. */
  referencingFiles(path: RelPath, folder: boolean): Set<RelPath> {
    const links = this.ctx.links;
    const out = new Set<RelPath>();
    if (isWritableLinkIndex(links)) {
      for (const b of folder ? links.backlinksUnder(path) : links.backlinks(path)) out.add(b.from);
      return out;
    }
    const targets = folder ? [path, ...this.filesUnder(path)] : [path];
    for (const t of targets) for (const b of links.backlinks(t)) out.add(b.from);
    return out;
  }

  /** Pages that link to `asset` (for `exclusive` asset travel). */
  referencedBy = (asset: RelPath): RelPath[] => [...new Set(this.ctx.links.backlinks(asset).map((b) => b.from))];

  /** `true` when a file or folder exists at `path`; `'case-mismatch'` for a differently-cased twin. */
  async exists(path: RelPath): Promise<boolean | 'case-mismatch'> {
    return this.ctx.exists(path);
  }

  /** Throws `ALREADY_EXISTS` / `CASE_CLASH` when `path` is taken (case-insensitively; NFR-10). `self` may differ only by case. */
  async assertFree(path: RelPath, self?: RelPath): Promise<void> {
    if (self !== undefined && self.toLowerCase() === path.toLowerCase()) {
      if (self === path) throw new GitEditError('INVALID_ARGUMENT', `"${basename(path)}" already has this name.`, { details: { path } });
      // Case-only rename: fine unless a case-sensitive volume already holds a file with exactly the new spelling.
      if ((await this.exists(path)) === true) throw new GitEditError('ALREADY_EXISTS', `"${path}" already exists.`, { details: { path } });
      return;
    }
    const e = await this.exists(path);
    if (e === true) throw new GitEditError('ALREADY_EXISTS', `"${path}" already exists.`, { details: { path } });
    if (e === 'case-mismatch') {
      throw new GitEditError('CASE_CLASH', `"${path}" differs only in case from an existing file; that breaks on Windows and macOS.`, { details: { path } });
    }
  }
}

/** Validates one new file or folder name (NFR-10, FR-TREE-15). */
export function assertValidName(name: string): void {
  const problems = validateFileName(name).filter((p) => p !== 'not-nfc');
  if (problems.length === 0) return;
  const why: Record<string, string> = {
    empty: 'The name is empty.',
    'reserved-windows-name': `"${name}" is a reserved name on Windows.`,
    'invalid-character': `"${name}" contains a character that is not allowed in file names (< > : " / \\ | ? *).`,
    'trailing-dot-or-space': `"${name}" ends with a dot or a space, which Windows does not allow.`,
    'leading-or-trailing-whitespace': `"${name}" starts or ends with a space.`,
    'too-long': `"${name}" is too long.`,
  };
  throw new GitEditError('INVALID_ARGUMENT', why[problems[0]!] ?? `"${name}" is not a valid name.`, { details: { name, problems } });
}

/** Paths near Windows MAX_PATH once the repository root is added (NFR-10). */
export const LONG_PATH_WARNING = 200;

/** Sequential path mapping of the moves of one edit (later moves see the result of earlier ones). */
export function mapThrough(moves: readonly { from: RelPath; to: RelPath }[], p: RelPath): RelPath {
  let q = p;
  for (const m of moves) q = mapPrefix(q, m.from, m.to);
  return q;
}

/** Inverse of {@link mapThrough}. */
export function unmapThrough(moves: readonly { from: RelPath; to: RelPath }[], p: RelPath): RelPath {
  let q = p;
  for (let i = moves.length - 1; i >= 0; i--) q = mapPrefix(q, moves[i]!.to, moves[i]!.from);
  return q;
}

interface PendingEdit {
  readonly expect: Hash;
  edits: TextEdit[];
  links: number;
  /** Path before the moves of this edit. */
  readonly origin: RelPath;
}

/** Collects ops in phase order and the preview rows. */
export class EditBuilder {
  readonly mkdirs: RelPath[] = [];
  readonly moves: PlannedMove[] = [];
  readonly creates: { path: RelPath; bytes: Uint8Array; ifExists: 'fail' | 'reuseIfSameHash'; isAsset: boolean }[] = [];
  readonly edits = new Map<RelPath, PendingEdit>();
  /** Byte-exact replacements (`write` ops, FR-GIT-09). */
  readonly writes: { path: RelPath; expect: Hash | null; bytes: Uint8Array; isAsset: boolean }[] = [];
  readonly deletes: { path: RelPath; expect: Hash | null; tracked: boolean; isAsset: boolean; folder: boolean; assetFiles: number }[] = [];
  readonly rmdirs: RelPath[] = [];
  readonly warnings: EditWarning[] = [];

  mkdir(path: RelPath): void {
    if (path !== '' && !this.mkdirs.includes(path)) this.mkdirs.push(path);
  }

  move(m: PlannedMove): void {
    if (m.from === m.to) return;
    this.moves.push(m);
  }

  map = (p: RelPath): RelPath => mapThrough(this.moves, p);

  /**
   * Link-only aliases applied after the moves (exact paths): a folder that disappears in favour of a page, e.g.
   * `foo/` → `foo.md` when a folder page becomes a leaf (FR-TREE-08).
   */
  readonly aliases = new Map<RelPath, RelPath>();

  linkMap = (p: RelPath): RelPath => {
    const m = mapThrough(this.moves, p);
    return this.aliases.get(m) ?? m;
  };

  /** Adds text edits for a file (`path` after the moves). Overlapping later edits are dropped (the first wins). */
  edit(path: RelPath, expect: Hash, edits: readonly TextEdit[], o: { links?: number; origin?: RelPath } = {}): void {
    if (edits.length === 0) return;
    const cur = this.edits.get(path);
    if (!cur) {
      this.edits.set(path, { expect, edits: normalizeEdits(edits), links: o.links ?? 0, origin: o.origin ?? path });
      return;
    }
    const merged = [...cur.edits];
    let added = 0;
    for (const e of edits) {
      if (merged.some((x) => e.from < x.to && x.from < e.to) || merged.some((x) => x.from === x.to && e.from === e.to && x.from === e.from)) continue;
      merged.push(e);
      added++;
    }
    cur.edits = normalizeEdits(merged);
    if (o.links) cur.links += Math.min(o.links, added);
  }

  warn(w: EditWarning): void {
    if (!this.warnings.some((x) => x.code === w.code && x.message === w.message)) this.warnings.push(w);
  }

  ops(): FileOp[] {
    const ops: FileOp[] = [];
    for (const path of this.mkdirs) ops.push({ op: 'mkdir', path });
    for (const m of this.moves)
      ops.push({ op: 'move', from: m.from, to: m.to, caseOnly: m.from !== m.to && m.from.toLowerCase() === m.to.toLowerCase(), tracked: m.tracked });
    for (const c of this.creates) ops.push({ op: 'create', path: c.path, bytes: c.bytes, ifExists: c.ifExists });
    for (const [path, e] of this.edits) ops.push({ op: 'edit', path, expect: e.expect, edits: e.edits });
    for (const w of this.writes) ops.push({ op: 'write', path: w.path, expect: w.expect, bytes: w.bytes });
    for (const d of this.deletes) ops.push({ op: 'delete', path: d.path, expect: d.expect, tracked: d.tracked });
    for (const path of this.rmdirs) ops.push({ op: 'rmdir', path });
    return ops;
  }

  rows(): PlannedFileChange[] {
    const rows: PlannedFileChange[] = [];
    const editedMoved = new Set<RelPath>();
    for (const m of this.moves) {
      const finalTo = mapThrough(this.moves, m.from);
      const e = !m.folder ? this.edits.get(finalTo) : undefined;
      if (e) editedMoved.add(finalTo);
      rows.push({ path: m.to, change: 'move', from: m.from, isAsset: m.isAsset, ...(e && e.links ? { linksRewritten: e.links } : {}) });
    }
    for (const path of this.mkdirs) if (!this.moves.some((m) => m.to === path)) rows.push({ path, change: 'mkdir', isAsset: false });
    for (const c of this.creates) rows.push({ path: c.path, change: 'create', isAsset: c.isAsset });
    for (const [path, e] of this.edits)
      if (!editedMoved.has(path)) rows.push({ path, change: 'edit', isAsset: false, ...(e.links ? { linksRewritten: e.links } : {}) });
    for (const w of this.writes) rows.push({ path: w.path, change: 'edit', isAsset: w.isAsset });
    for (const d of this.deletes) rows.push({ path: d.path, change: 'delete', isAsset: d.isAsset });
    return rows;
  }

  linksRewritten(): number {
    let n = 0;
    for (const e of this.edits.values()) n += e.links;
    return n;
  }

  linkFiles(): number {
    let n = 0;
    for (const e of this.edits.values()) if (e.links > 0) n++;
    return n;
  }

  assetsMoved(): number {
    return this.moves.reduce((n, m) => n + m.assetFiles, 0);
  }
}

let editCounter = 0;
export function newEditId(now: Date): string {
  editCounter = (editCounter + 1) % 1_000_000;
  return `edit-${now.getTime().toString(36)}-${editCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** `12 links in 9 files` / `1 link in 1 file` / `''`. */
export function linksPhrase(links: number, files: number): string {
  if (links === 0) return '';
  return `${links} ${links === 1 ? 'link' : 'links'} in ${files} ${files === 1 ? 'file' : 'files'}`;
}

export interface FinishOptions {
  readonly id?: string;
  readonly label: string;
  /** Past tense toast text without the link phrase (`Moved "Deploy"`). */
  readonly done: string;
  readonly cause: EditCause;
  readonly request: EditRequest;
  readonly resultPath: RelPath | null;
  readonly needsConfirmation?: boolean;
  readonly extra?: Partial<Pick<WorkspaceEdit, 'asset' | 'followUps'>>;
}

export function finishEdit(st: PlanState, b: EditBuilder, o: FinishOptions): WorkspaceEdit {
  const ops = b.ops();
  const rows = b.rows();
  for (const r of rows) {
    if (r.path.length > LONG_PATH_WARNING) {
      b.warn({ code: 'path-too-long', message: `"${basename(r.path)}" has a long path that may not work on Windows.`, paths: [r.path] });
    }
  }
  const files = rows.filter((r) => r.change !== 'mkdir').length;
  const linksRewritten = b.linksRewritten();
  const phrase = linksPhrase(linksRewritten, b.linkFiles());
  const anyIndex = ops.some((op) => op.op === 'move' && op.tracked);
  return {
    id: o.id ?? newEditId(st.ctx.now),
    label: o.label,
    message: phrase ? `${o.done} · ${phrase}` : o.done,
    cause: o.cause,
    request: o.request,
    ops,
    index: anyIndex ? 'git-mv' : 'none',
    summary: { files, linksRewritten, assetsMoved: b.assetsMoved() },
    files: rows,
    warnings: b.warnings,
    resultPath: o.resultPath,
    needsConfirmation: o.needsConfirmation ?? files > 1,
    basedOn: { treeVersion: st.tree.version },
    ...o.extra,
  };
}

/**
 * The link-rewrite pass for the moves collected in `b` (FR-LINK-02, FR-TREE-09): incoming links in other files and
 * relative links inside moved files are spliced (destination only). `skip`: files that are deleted by this edit.
 */
export async function addLinkRewrites(st: PlanState, b: EditBuilder, o: { skip?: ReadonlySet<RelPath> } = {}): Promise<void> {
  if (b.moves.length === 0) return;
  const top = b.moves.filter((m, i) => !b.moves.slice(0, i).some((p) => isUnderPath(m.from, p.to)));
  const candidates = new Set<RelPath>();
  const scanned = new Set<RelPath>();
  // Pages that are not UTF-8 text: their links can be neither checked nor rewritten, which the preview must say.
  const unreadable = new Set<RelPath>();
  // Pages the Markdown parser cannot read within its limits (R3-15, #186): their links stay as they are.
  const unparsed = new Set<RelPath>();
  for (const m of top) {
    if (m.folder) for (const p of st.pagesUnder(m.from)) candidates.add(p);
    else if (isMarkdownFile(m.from)) candidates.add(m.from);
    for (const f of st.referencingFiles(m.from, m.folder)) candidates.add(f);
  }
  if (!st.ctx.links.complete) {
    // The cold index may not know every page yet: scan the pages that mention a moved name (prefilter on text).
    const needles = new Set<string>();
    for (const m of top) {
      const name = basename(m.from);
      const stem = name.slice(0, name.length - extname(name).length) || name;
      needles.add(stem);
      needles.add(encodeURI(stem));
    }
    const pages = st.pagesUnder(st.docsRoot).filter((p) => !candidates.has(p));
    for (const p of pages) {
      const t = await st.readText(p);
      if (!t && !o.skip?.has(p) && (await st.ctx.exists(p)) === true) unreadable.add(p);
      if (t && [...needles].some((n) => t.text.includes(n))) {
        candidates.add(p);
        scanned.add(p);
      }
    }
  }
  const notText = async (p: RelPath): Promise<boolean> => !(await st.readText(p)) && (await st.ctx.exists(p)) === true;
  const links = st.ctx.links;
  if (links.complete && isWritableLinkIndex(links)) {
    // A complete index holds every text page; the pages it lacks could not be decoded (and may link to the moved files).
    const indexed = new Set(links.indexedPaths());
    for (const p of st.pagesUnder(st.docsRoot)) if (!indexed.has(p) && !o.skip?.has(p) && (await notText(p))) unreadable.add(p);
  }
  for (const from of [...candidates].sort()) {
    if (o.skip?.has(from)) continue;
    if (!isMarkdownFile(from)) continue;
    const file = await st.readText(from);
    if (!file) {
      if ((await st.ctx.exists(from)) === true) unreadable.add(from);
      continue;
    }
    const newFrom = b.map(from);
    let map: SourceMap;
    try {
      ({ map } = await st.structure(from, file.text));
    } catch (err) {
      // A page the parser cannot read within its limits keeps its links as they are, and the plan says so.
      if (markdownRefusalOf(err) === null) throw err;
      unparsed.add(from);
      continue;
    }
    const { edits, count } = linkEditsForFile(file.text, map, from, newFrom, b.linkMap, { actualPath: st.actualPath });
    if (count > 0) b.edit(newFrom, file.hash, edits, { links: count, origin: from });
    if (count > 0 && scanned.has(from)) {
      b.warn({
        code: 'links-incomplete',
        message: 'Links are still being indexed; pages that are not indexed yet were scanned for links.',
        paths: [...scanned].sort(),
      });
    }
  }
  if (unreadable.size) {
    const list = [...unreadable].sort();
    b.warn({
      code: 'unreadable-pages',
      message:
        list.length === 1
          ? `"${basename(list[0]!)}" is not UTF-8 text; its links were not checked or updated.`
          : `${list.length} pages are not UTF-8 text; their links were not checked or updated.`,
      paths: list,
    });
  }
  if (unparsed.size) {
    const list = [...unparsed].sort();
    b.warn({
      code: 'unreadable-pages',
      message:
        list.length === 1
          ? `"${basename(list[0]!)}" is too long or too complex to read as Markdown; its links were not checked or updated.`
          : `${list.length} pages are too long or too complex to read as Markdown; their links were not checked or updated.`,
      paths: list,
    });
  }
}

/** Page title shown in labels: tree title, else the file name. */
export function titleOf(st: PlanState, path: RelPath): string {
  const n = st.node(path);
  if (n) return n.title;
  return basename(path).replace(MARKDOWN_RE, '');
}

/** Folder label relative to the docs root (`runbooks/`, `docs root`). */
export function folderLabel(st: PlanState, folder: RelPath): string {
  const root = st.docsRoot;
  if (folder === root) return 'the docs root';
  const rel = root !== '' && folder.startsWith(`${root}/`) ? folder.slice(root.length + 1) : folder;
  return `${rel}/`;
}

export function parentFolder(p: RelPath): RelPath {
  return dirname(p);
}
