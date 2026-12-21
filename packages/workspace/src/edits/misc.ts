import { GitEditError, basename, dirname, extname, type RelPath } from '@gitedit/platform';
import { editFrontMatter, parseFrontMatter } from '@gitedit/markdown';
import { diffToEdit, encode, mapEncoding, normalizeEdits, sha256Hex, tryDecode } from '@gitedit/text';
import type { EditRequest, WorkspaceEdit } from '../edits';
import { REPO_CONFIG_PATH, setSpacesInConfigText } from '../config';
import type { TreeNode } from '../tree';
import { planAssetPath, type AssetNameInput } from '../assets';
import { stemOfName, templateUsesHash } from '../assets/template';
import { extractPageMeta } from '../tree/meta';
import { EditBuilder, addLinkRewrites, assertValidName, finishEdit, folderLabel, joinPath, titleOf, type PlanState, type TextFile } from './plan';
import { isMarkdownFile, isUnder } from '../core/paths';
import { displayedChildren, displayedOrder, isTracked, writeText } from './common';
import { orderEntryName, orderFileText, setConfigScalarInText } from './order';

/** Order, asset insert, config and restore planners (FR-TREE-04/05, Q-15, FR-ASSET-01..03/06/10, FR-REPO-06, FR-GIT-09). */

type Req<K extends EditRequest['kind']> = Extract<EditRequest, { kind: K }>;

function folderNodeOf(st: PlanState, folder: RelPath): TreeNode {
  const n = st.requireNode(folder);
  if (!st.isRoot(n) && n.kind !== 'folderPage' && n.kind !== 'plainFolder' && n.kind !== 'assetFolder') {
    throw new GitEditError('INVALID_ARGUMENT', `"${n.title}" is not a folder.`, { details: { folder } });
  }
  return n;
}

function childByEntry(st: PlanState, n: TreeNode, entry: string): TreeNode | undefined {
  return st.children(n).find((c) => orderEntryName(c.name) === entry);
}

/** Switches `pages.order` in `.gitedit/config.yml` (Q-15: after confirmation). */
async function switchOrderMode(st: PlanState, b: EditBuilder, mode: 'orderFile' | 'frontmatter'): Promise<void> {
  const cur = await st.readText(REPO_CONFIG_PATH);
  await writeText(st, b, REPO_CONFIG_PATH, setConfigScalarInText(cur?.text ?? null, ['pages', 'order'], mode));
  b.warn({
    code: 'order-mode-change',
    message:
      mode === 'orderFile'
        ? 'Custom order is kept in .order files from now on (pages.order: orderFile in .gitedit/config.yml). Other folders stay alphabetical.'
        : `Custom order is read from the front matter key "${st.config.pages.orderKey}" from now on (pages.order: frontmatter in .gitedit/config.yml).`,
    paths: [REPO_CONFIG_PATH],
  });
}

/** A page file in a front matter order: where it is read (`path`) and, when this edit moves it, where it ends up (`at`). */
interface OrderedPage {
  readonly path: RelPath;
  readonly at?: RelPath;
}

/** Sets the front matter order key of `pages` to 1, 2, 3, … in the given order; pages that have their number stay. */
async function writeFrontMatterOrderOf(st: PlanState, b: EditBuilder, pages: readonly OrderedPage[]): Promise<void> {
  const key = st.config.pages.orderKey;
  let i = 0;
  for (const p of pages) {
    i++;
    const file = await st.readText(p.path);
    if (!file) continue;
    if (parseFrontMatter(file.text)?.data?.[key] === i) continue;
    const r = editFrontMatter(file.text, { op: 'set', key, value: i });
    if (r) b.edit(p.at ?? p.path, file.hash, r.edits, { origin: p.path });
  }
}

/** One child of a folder in its new front matter order. */
interface OrderEntry {
  /** The page file; `null` for a folder without README.md, which has no front matter. */
  readonly page: OrderedPage | null;
  /** Where it shows before the edit; `null` for the page the edit brings into the folder (its old key means nothing here). */
  readonly shown: number | null;
}

/**
 * Integers strictly between `lo` and `hi` (`null`: no bound; the first key is above 0), `count` of them as evenly spread
 * as they go, in steps of `step` after the last key; non-integer neighbours take values between them as they are.
 * `null` when they do not fit.
 */
function keysBetween(lo: number | null, hi: number | null, count: number, step: number): number[] | null {
  const from = lo ?? 0;
  if (hi === null) return Array.from({ length: count }, (_, i) => Math.floor(from) + step * (i + 1));
  const low = Math.floor(from);
  const span = Math.ceil(hi) - low;
  if (span - 1 >= count) return Array.from({ length: count }, (_, i) => low + Math.round(((i + 1) * span) / (count + 1)));
  if (hi > from && !(Number.isInteger(from) && Number.isInteger(hi)))
    return Array.from({ length: count }, (_, i) => from + ((hi - from) * (i + 1)) / (count + 1));
  return null;
}

/**
 * Writes the front matter order keys that `entries` (a folder's children in their new order, while the folder is
 * ordered by front matter) need, and only those (FR-TREE-04, FR-TREE-05): the most pages keep their keys (the longest
 * run of keys that already rises), and the others get keys between their neighbours', so the gaps of keys such as
 * Hugo's weights (10, 20, 30) stay for later and the pages that did not move are not rewritten. Pages at the end with
 * no key, in the order they show now, keep none (pages without a key show after the others, by title). Only when no
 * key fits between two neighbours (1 and 2) are the pages numbered 1, 2, 3, … again.
 */
async function placeInFrontMatterOrder(st: PlanState, b: EditBuilder, entries: readonly OrderEntry[]): Promise<void> {
  const key = st.config.pages.orderKey;
  const read: { readonly entry: OrderEntry; readonly file: TextFile | null; readonly order: number | null }[] = [];
  for (const entry of entries) {
    const file = entry.page ? await st.readText(entry.page.path) : null;
    read.push({ entry, file, order: file ? extractPageMeta(file.text, { titleSource: 'filename', orderKey: key }).order : null });
  }
  // The pages (and folders) at the end that need no key: none now, and in the order they show now.
  let end = read.length;
  for (let after = Infinity; end > 0; end--) {
    const { entry, order } = read[end - 1]!;
    if (entry.shown === null || order !== null || entry.shown > after) break;
    after = entry.shown;
  }
  const pages = read
    .slice(0, end)
    .flatMap(({ entry, file, order }) => (entry.page && file ? [{ page: entry.page, file, order, key: entry.shown === null ? null : order }] : []));
  // The longest run of keys that rises stays (`best[i]`: the longest one ending at page i, `prev[i]` the page before).
  const best = pages.map(() => 0);
  const prev = pages.map(() => -1);
  for (const [i, { key: k }] of pages.entries()) {
    if (k === null) continue;
    best[i] = 1;
    for (let j = 0; j < i; j++) {
      const kj = pages[j]!.key;
      if (kj !== null && kj < k && best[j]! + 1 > best[i]!) {
        best[i] = best[j]! + 1;
        prev[i] = j;
      }
    }
  }
  const kept = new Set<number>();
  for (let i = best.reduce((at, v, k) => (v > (best[at] ?? 0) ? k : at), -1); i >= 0; i = prev[i]!) kept.add(i);
  const keyed = pages.flatMap((p) => (p.key === null ? [] : [p.key]));
  const step = keyed.length > 0 && keyed.every((k) => Number.isInteger(k) && k % 10 === 0) ? 10 : 1;
  const next = pages.map((p) => p.key);
  for (let i = 0; i < pages.length; i++) {
    if (kept.has(i)) continue;
    let j = i;
    while (j < pages.length && !kept.has(j)) j++;
    const values = keysBetween(i > 0 ? pages[i - 1]!.key : null, j < pages.length ? pages[j]!.key : null, j - i, step);
    // No key fits between two neighbours: number the pages again.
    if (!values)
      return writeFrontMatterOrderOf(
        st,
        b,
        pages.map((p) => p.page),
      );
    values.forEach((v, k) => (next[i + k] = v));
    i = j;
  }
  for (const [i, p] of pages.entries()) {
    const v = next[i]!;
    if (v === null || v === p.order) continue;
    const r = editFrontMatter(p.file.text, { op: 'set', key, value: v });
    if (r) b.edit(p.page.at ?? p.page.path, p.file.hash, r.edits, { origin: p.page.path });
  }
}

/** The pages of `n` named by `names` (order entries), in that order; folders without README.md have no front matter. */
function pagesOfEntries(st: PlanState, n: TreeNode, names: readonly string[]): TreeNode[] {
  return names.map((e) => childByEntry(st, n, e)).filter((c): c is TreeNode => c !== undefined && c.pagePath !== null);
}

/** A reorder in front matter mode: the keys the new order needs (`placeInFrontMatterOrder`). */
async function writeFrontMatterOrder(st: PlanState, b: EditBuilder, n: TreeNode, names: readonly string[]): Promise<void> {
  const shown = displayedOrder(st, n);
  const entries = names.flatMap((e): OrderEntry[] => {
    const c = childByEntry(st, n, e);
    return c ? [{ page: c.pagePath ? { path: c.pagePath } : null, shown: shown.indexOf(e) }] : [];
  });
  await placeInFrontMatterOrder(st, b, entries);
}

/**
 * A reorder in front matter mode only orders pages: folders without README.md (and pages not in `names`) come after
 * them. Refuses the reorder when the folder would show the same order afterwards, so a drop that cannot be kept
 * changes no file; the message names the folder that needs a README.md when that is why (FR-TREE-04).
 */
function assertFrontMatterReorderShows(st: PlanState, n: TreeNode, names: readonly string[]): void {
  const current = displayedOrder(st, n);
  const pages = pagesOfEntries(st, n, names).map((c) => orderEntryName(c.name));
  const placed = new Set(pages);
  const after = [...pages, ...current.filter((e) => !placed.has(e))];
  if (after.length !== current.length || after.some((e, i) => e !== current[i])) return;
  const isPage = (e: string) => Boolean(childByEntry(st, n, e)?.pagePath);
  const folder = names.find((e, i) => childByEntry(st, n, e)?.kind === 'plainFolder' && names.slice(i + 1).some(isPage));
  const readme = st.config.pages.folderPageFiles[0] ?? 'README.md';
  throw new GitEditError(
    'INVALID_ARGUMENT',
    folder !== undefined
      ? `"${folder}" has no ${readme}, so its place cannot be kept in front matter: folders without one come after the pages. Add a ${readme} to "${folder}" to order it.`
      : `${folderLabel(st, st.folderOf(n))} is already in this order.`,
    { details: { folder: st.folderOf(n), ...(folder !== undefined ? { plainFolder: folder } : {}) } },
  );
}

/**
 * Front matter order after a move into another folder (`pages.order: frontmatter`; FR-TREE-04, FR-TREE-05). The order
 * key a page brings from its old folder means nothing in the new one, so:
 * - with a place (`before`: the sibling it was dropped above, `null` after the last one), the page takes that place,
 *   like a reorder;
 * - without one (dropped onto the folder), it goes after the last page with a key when the target's pages are ordered
 *   by the key (pages without one still show after it), and loses its old key when they are not (the folder stays
 *   sorted by title).
 * Only the keys that order needs are written (`placeInFrontMatterOrder`): mostly the moved page's alone, a key between
 * its neighbours' or after the last one. A folder without README.md has no front matter and stays after the pages.
 */
export async function planFrontMatterOrderForMove(
  st: PlanState,
  b: EditBuilder,
  src: TreeNode,
  target: TreeNode | undefined,
  before: string | null | undefined,
): Promise<void> {
  const page = src.pagePath;
  if (st.config.pages.order !== 'frontmatter' || !page) return;
  const key = st.config.pages.orderKey;
  const kids = target && target.kind !== 'page' && target.kind !== 'asset' ? displayedChildren(st, target) : [];
  // The pages with a key show first, so the last of them is where "last" is for a page dropped onto the folder.
  let lastKeyed = -1;
  for (const [i, c] of kids.entries()) {
    const file = c.pagePath ? await st.readText(c.pagePath) : null;
    if (file && extractPageMeta(file.text, { titleSource: 'filename', orderKey: key }).order !== null) lastKeyed = i;
  }
  const moved: OrderedPage = { path: page, at: b.map(page) };
  if (before === undefined && lastKeyed < 0) {
    const file = await st.readText(page);
    const r = file && parseFrontMatter(file.text)?.data?.[key] !== undefined ? editFrontMatter(file.text, { op: 'remove', key }) : null;
    if (file && r) b.edit(moved.at!, file.hash, r.edits, { origin: page });
    return;
  }
  const entries: OrderEntry[] = kids.map((c, shown) => ({ page: c.pagePath ? { path: c.pagePath } : null, shown }));
  const at = before === undefined ? lastKeyed + 1 : before ? kids.findIndex((c) => orderEntryName(c.name) === orderEntryName(before)) : -1;
  entries.splice(at >= 0 ? at : entries.length, 0, { page: moved, shown: null });
  await placeInFrontMatterOrder(st, b, entries);
}

export async function planReorder(st: PlanState, req: Req<'reorder'>, asRequest: EditRequest = req): Promise<WorkspaceEdit> {
  const n = folderNodeOf(st, req.folder);
  const folder = st.folderOf(n);
  const names = req.orderedNames.map(orderEntryName);
  const b = new EditBuilder();
  const mode = st.config.pages.order;
  if (mode === 'frontmatter') {
    assertFrontMatterReorderShows(st, n, names);
    await writeFrontMatterOrder(st, b, n, names);
  } else {
    await writeText(
      st,
      b,
      joinPath(folder, st.config.pages.orderFile),
      orderFileText(names, (await st.readText(joinPath(folder, st.config.pages.orderFile)))?.text ?? null),
    );
    if (mode === 'alphabetical') await switchOrderMode(st, b, 'orderFile');
  }
  const label = folderLabel(st, folder);
  return finishEdit(st, b, {
    label: `Reorder ${label}`,
    done: `Reordered ${label}`,
    cause: 'reorder',
    request: asRequest,
    resultPath: null,
    needsConfirmation: mode === 'alphabetical',
  });
}

export async function planSetOrderMode(st: PlanState, req: Req<'setOrderMode'>): Promise<WorkspaceEdit> {
  const n = folderNodeOf(st, req.folder);
  const folder = st.folderOf(n);
  const cfgMode = st.config.pages.order;
  const b = new EditBuilder();
  const orderPath = joinPath(folder, st.config.pages.orderFile);
  const names = displayedOrder(st, n);
  switch (req.mode) {
    case 'orderFile': {
      const cur = await st.readText(orderPath);
      if (!cur) await writeText(st, b, orderPath, orderFileText(names, null));
      if (cfgMode !== 'orderFile') await switchOrderMode(st, b, 'orderFile');
      break;
    }
    case 'frontmatter':
      // Every page gets its number: the order on screen is another mode's, which front matter keys must now keep.
      await writeFrontMatterOrderOf(
        st,
        b,
        pagesOfEntries(st, n, names).map((c) => ({ path: c.pagePath! })),
      );
      if (cfgMode !== 'frontmatter') await switchOrderMode(st, b, 'frontmatter');
      break;
    case 'alphabetical': {
      if (cfgMode === 'orderFile') {
        const cur = await st.readText(orderPath);
        if (cur) b.deletes.push({ path: orderPath, expect: cur.hash, tracked: true, isAsset: false, folder: false, assetFiles: 0 });
      } else if (cfgMode === 'frontmatter') {
        const key = st.config.pages.orderKey;
        for (const c of st.children(n)) {
          if (!c.pagePath) continue;
          const file = await st.readText(c.pagePath);
          const r = file ? editFrontMatter(file.text, { op: 'remove', key }) : null;
          if (file && r && r.edits.length) b.edit(c.pagePath, file.hash, r.edits);
        }
      }
      break;
    }
  }
  if (b.ops().length === 0)
    throw new GitEditError('INVALID_ARGUMENT', `${folderLabel(st, folder)} is already sorted this way.`, { details: { folder, mode: req.mode } });
  const how = req.mode === 'alphabetical' ? 'alphabetically' : req.mode === 'frontmatter' ? 'by front matter order' : 'by order file';
  return finishEdit(st, b, {
    label: `Sort ${folderLabel(st, folder)} ${how}`,
    done: `Sorted ${folderLabel(st, folder)} ${how}`,
    cause: 'reorder',
    request: req,
    resultPath: null,
    needsConfirmation: b.warnings.some((w) => w.code === 'order-mode-change'),
  });
}

const MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'text/csv': 'csv',
};

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** FR-ASSET-01..03, 06, 10: stores the file per strategy (folders created as needed) and returns the Markdown. */
export async function planInsertAsset(st: PlanState, req: Req<'insertAsset'>): Promise<WorkspaceEdit> {
  const node = st.requireNode(req.page);
  if (!node.pagePath) throw new GitEditError('INVALID_ARGUMENT', `"${req.page}" is not a page.`, { details: { page: req.page } });
  const page = node.pagePath;
  const ext = (extname(req.fileName).replace(/^\./, '') || (req.mime ? MIME_EXT[req.mime.toLowerCase()] : undefined) || 'png').toLowerCase();
  const input: AssetNameInput = {
    page,
    docsRoot: st.docsRoot,
    originalName: req.pasted ? null : req.fileName,
    ext,
    now: st.ctx.now,
    contentHash: await sha256Hex(req.bytes),
    isFolderPage: node.kind === 'folderPage' || (st.isRoot(node) && node.pagePath !== null),
  };
  const known = new Set<string>();
  for (const n of st.tree.nodes.values()) {
    if (n.path) known.add(n.path.toLowerCase());
    if (n.pagePath) known.add(n.pagePath.toLowerCase());
  }
  const alt = req.alt ?? (req.pasted ? '' : stemOfName(basename(req.fileName.replace(/\\/g, '/'))));
  let planned = planAssetPath(st.config.assets, input, req.bytes.length, alt, (p) => known.has(p.toLowerCase()));
  for (let i = 0; i < 100; i++) {
    if (planned.existing || (await st.exists(planned.path)) === false) break;
    known.add(planned.path.toLowerCase());
    planned = planAssetPath(st.config.assets, input, req.bytes.length, alt, (p) => known.has(p.toLowerCase()));
  }
  const folder = dirname(planned.path);
  const b = new EditBuilder();
  if (folder !== '' && (await st.exists(folder)) === false) b.mkdir(folder);
  const reuse = planned.existing === true || templateUsesHash(st.config.assets.fileName) || templateUsesHash(st.config.assets.customPath);
  if (!planned.existing) b.creates.push({ path: planned.path, bytes: req.bytes, ifExists: reuse ? 'reuseIfSameHash' : 'fail', isAsset: true });
  const asset = { ...planned, createsFolder: b.mkdirs.includes(folder) ? folder : null };
  if (planned.oversize) {
    b.warn({
      code: 'large-file',
      message: `"${basename(planned.path)}" is ${formatSize(req.bytes.length)}, larger than the ${formatSize(st.config.assets.warnSizeKB * 1024)} limit. Consider Git LFS for large files.`,
      paths: [planned.path],
    });
  }
  const name = basename(planned.path);
  return finishEdit(st, b, {
    label: `Add "${name}" to "${node.title}"`,
    done: planned.existing ? `Linked "${name}"` : `Added "${name}"`,
    cause: 'assetInsert',
    request: req,
    resultPath: page,
    needsConfirmation: false,
    extra: { asset },
  });
}

/**
 * A new non-page file in a folder (FR-DIO-03 "New diagram" from the tree). The folder must be inside the docs root;
 * a taken name (also case-insensitively) is an error, never an overwrite. Undo deletes the file again.
 */
export async function planCreateFile(st: PlanState, req: Req<'createFile'>): Promise<WorkspaceEdit> {
  const name = req.fileName.trim();
  assertValidName(name);
  if (isMarkdownFile(name)) throw new GitEditError('INVALID_ARGUMENT', 'Markdown files are pages; use "New page" to create one.', { details: { name } });
  if (!isUnder(req.folder, st.docsRoot))
    throw new GitEditError('INVALID_ARGUMENT', `"${req.folder}" is outside the docs root.`, { details: { folder: req.folder } });
  const folderNode = st.node(req.folder);
  if (folderNode && folderNode.kind === 'asset') throw new GitEditError('INVALID_ARGUMENT', `"${folderNode.name}" is not a folder.`);
  const path = joinPath(req.folder, name);
  await st.assertFree(path);
  const b = new EditBuilder();
  if (req.folder !== '' && (await st.exists(req.folder)) === false) b.mkdir(req.folder);
  b.creates.push({ path, bytes: req.bytes, ifExists: 'fail', isAsset: true });
  return finishEdit(st, b, {
    label: `Create "${name}" in ${folderLabel(st, req.folder)}`,
    done: `Created "${name}"`,
    cause: 'create',
    request: req,
    resultPath: path,
    needsConfirmation: false,
  });
}

/**
 * FR-DIO-06 "Convert to .drawio.svg": the plain `.drawio` file is moved to its new name (git-mv semantics, so history
 * follows the rename) and rewritten with the image bytes in the same edit; every link to it is rewritten (the same
 * pass as renames, FR-LINK-02). Nothing is lost: the new file embeds the diagram XML. Applied without a preview (one
 * click); the toast offers Undo, which restores the `.drawio` file and the links.
 */
export async function planConvertDiagram(st: PlanState, req: Req<'convertDiagram'>): Promise<WorkspaceEdit> {
  const source = req.source;
  if (!/\.drawio$/i.test(source)) throw new GitEditError('INVALID_ARGUMENT', `"${basename(source)}" is not a plain .drawio file.`, { details: { source } });
  const name = req.newFileName.trim();
  assertValidName(name);
  if (!/\.drawio\.(svg|png)$/i.test(name))
    throw new GitEditError('INVALID_ARGUMENT', `"${name}" is not a .drawio.svg or .drawio.png file name.`, { details: { name } });
  const cur = await st.readText(source);
  if (!cur) throw new GitEditError('NOT_FOUND', `"${source}" does not exist.`, { details: { path: source } });
  const target = joinPath(dirname(source), name);
  await st.assertFree(target, source);
  const b = new EditBuilder();
  b.move({ from: source, to: target, folder: false, isAsset: true, assetFiles: 1, tracked: isTracked(st.node(source)) });
  b.writes.push({ path: target, expect: cur.hash, bytes: req.bytes, isAsset: true });
  await addLinkRewrites(st, b);
  const from = basename(source);
  return finishEdit(st, b, {
    label: `Convert "${from}" to "${name}"`,
    done: `Converted "${from}" to "${name}"`,
    cause: 'drawioConvert',
    request: req,
    resultPath: target,
    needsConfirmation: false,
  });
}

/** FR-REPO-06 "For everyone": `spaces` in `.gitedit/config.yml`, every other byte kept. */
export async function planWriteSpaces(st: PlanState, req: Req<'writeSpaces'>): Promise<WorkspaceEdit> {
  const cur = await st.readText(REPO_CONFIG_PATH);
  const b = new EditBuilder();
  await writeText(st, b, REPO_CONFIG_PATH, setSpacesInConfigText(cur?.text ?? null, req.spaces));
  return finishEdit(st, b, {
    label: 'Save the docs root for everyone',
    done: `Saved the docs root in ${REPO_CONFIG_PATH}`,
    cause: 'config',
    request: req,
    resultPath: null,
    needsConfirmation: false,
  });
}

/**
 * FR-GIT-09: the content at `rev` becomes an uncommitted change, byte for byte. A minimal text edit through the
 * file's own encoding when that reproduces the revision's bytes (open editors get the edit); otherwise (other line
 * endings, BOM or encoding, binary files) a `write` op with the revision's exact bytes. A version from before a rename
 * is read at its path then (`fromPath`) and restored where the file is now.
 */
export async function planRestoreRevision(st: PlanState, req: Req<'restoreRevision'>): Promise<WorkspaceEdit> {
  if (!st.ctx.readRevision) throw new GitEditError('UNSUPPORTED', 'Restoring needs access to the repository history.');
  const bytes = await st.ctx.readRevision(req.rev, req.fromPath ?? req.path);
  const cur = await st.readText(req.path);
  const b = new EditBuilder();
  const isAsset = !isMarkdownFile(req.path);
  if (cur) {
    const decoded = tryDecode(bytes);
    const edits = decoded ? normalizeEdits(diffToEdit(cur.text, decoded.text), cur.text.length) : null;
    const viaCodec = decoded && edits ? encode(decoded.text, mapEncoding(cur.encoding, edits)) : null;
    if (viaCodec && sameBytes(viaCodec, bytes)) b.edit(req.path, cur.hash, edits!);
    else b.writes.push({ path: req.path, expect: cur.hash, bytes, isAsset });
  } else if ((await st.exists(req.path)) === true) {
    // Not text (binary, or not UTF-8): the bytes are replaced as they are; the applier checks them at preflight.
    b.writes.push({ path: req.path, expect: null, bytes, isAsset });
  } else {
    const parent = dirname(req.path);
    if (parent !== '' && (await st.exists(parent)) === false) b.mkdir(parent);
    b.creates.push({ path: req.path, bytes, ifExists: 'fail', isAsset });
  }
  const short = /^[0-9a-f]{7,64}$/i.test(req.rev) ? req.rev.slice(0, 7) : req.rev;
  const title = titleOf(st, req.path);
  return finishEdit(st, b, {
    label: `Restore "${title}" from ${short}`,
    done: b.ops().length ? `Restored "${title}" from ${short}` : `"${title}" already matches ${short}`,
    cause: 'restore',
    request: req,
    resultPath: req.path,
    needsConfirmation: false,
  });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * New bytes for an existing file (AI replace_asset, FR-AI-25): a `write` op with the exact bytes, checked against the
 * file's current content at preflight; undo writes the previous bytes back.
 */
export async function planReplaceFile(st: PlanState, req: Req<'replaceFile'>): Promise<WorkspaceEdit> {
  if ((await st.exists(req.path)) !== true) throw new GitEditError('NOT_FOUND', `"${req.path}" does not exist.`, { details: { path: req.path } });
  const cur = await st.readText(req.path);
  const b = new EditBuilder();
  b.writes.push({ path: req.path, expect: cur?.hash ?? null, bytes: req.bytes, isAsset: !isMarkdownFile(req.path) });
  const name = req.path.slice(req.path.lastIndexOf('/') + 1);
  return finishEdit(st, b, {
    label: `Replace ${name}`,
    done: `Replaced ${name}`,
    cause: 'replaceFile',
    request: req,
    resultPath: null,
    needsConfirmation: false,
  });
}
