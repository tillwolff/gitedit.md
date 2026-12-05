import { GitEditError, basename, dirname, extname, type RelPath } from '@gitedit/platform';
import { editFrontMatter, parse, parseFrontMatter, slugify } from '@gitedit/markdown';
import { DEFAULT_ENCODING, diffToEdit, encode, type FileEncoding, type TextEdit } from '@gitedit/text';
import type { TitleSource } from '../config';
import { parseOrderFile, type TreeNode } from '../tree';
import { fillTemplate } from './templates';
import { MAX_GENERATED_STEM, WINDOWS_DEVICE_NAME } from '../assets/template';
import { orderEntryName, orderFileText, reorderEntries } from './order';
import { assertValidName, isUnderPath, joinPath, type EditBuilder, type PlanState } from './plan';

/** Helpers shared by the page planners: titles, names, new page content, order-file maintenance. */

/** Escapes text for use as inline Markdown (headings, link text). */
export function escapeInline(text: string): string {
  let s = text.replace(/[\\`*_[\]<]/g, (c) => `\\${c}`);
  if (s.endsWith('#')) s = `${s.slice(0, -1)}\\#`;
  return s;
}

/** `Deploy to production` → `deploy-to-production` (GitHub slug; `untitled` when empty). */
export function slugFileStem(title: string): string {
  let s = slugify(title.trim()) || 'untitled';
  // NFR-10: no Windows device names (`con.md` cannot be created there) and no names near the 255-character limit.
  const cps = Array.from(s);
  if (cps.length > MAX_GENERATED_STEM) s = cps.slice(0, MAX_GENERATED_STEM).join('').replace(/-+$/, '') || 'untitled';
  return WINDOWS_DEVICE_NAME.test(s) ? `${s}-page` : s;
}

export function stemOf(name: string): string {
  return name.replace(/\.(md|markdown)$/i, '');
}

export function markdownExt(path: RelPath): string {
  return /\.markdown$/i.test(path) ? extname(path) : '.md';
}

/**
 * Edits that set the page title (FR-TREE-03, Q-14): front matter `title` when the title comes from there, else the
 * first H1, else a new H1 after the front matter. `null` when the title is the file name (`titleSource: filename`).
 */
export function titleEdits(text: string, newTitle: string, titleSource: TitleSource): TextEdit[] | null {
  if (titleSource === 'filename') return null;
  if (titleSource === 'frontmatter-h1-filename') {
    const fm = parseFrontMatter(text);
    const t = fm?.data?.['title'];
    if ((typeof t === 'string' && t.trim() !== '') || typeof t === 'number') {
      const r = editFrontMatter(text, { op: 'set', key: 'title', value: newTitle });
      if (r) return [...r.edits];
    }
  }
  const doc = parse(text, { rawSyntax: 'none' });
  for (const node of doc.mdast.children) {
    if (node.type !== 'heading' || node.depth !== 1 || node.children.length === 0) continue;
    const first = node.children[0]!;
    const last = node.children[node.children.length - 1]!;
    const from = first.position?.start.offset;
    const to = last.position?.end.offset;
    if (from === undefined || to === undefined) continue;
    return [{ from, to, insert: escapeInline(newTitle) }];
  }
  let at = doc.frontMatter ? doc.frontMatter.range.to : 0;
  if (at > 0 && text[at] === '\n') at++;
  const rest = text.slice(at);
  return [{ from: at, to: at, insert: `# ${escapeInline(newTitle)}\n${rest.trim() === '' ? '' : '\n'}` }];
}

/** A free name `base.ext`, `base-1.ext`, … in `folder` (not on disk, not planned by `b`). */
export async function freeName(st: PlanState, b: EditBuilder, folder: RelPath, base: string, ext: string, first?: string): Promise<string> {
  const planned = new Set<string>([...b.creates.map((c) => c.path.toLowerCase()), ...b.moves.map((m) => m.to.toLowerCase())]);
  for (let n = 0; n < 10_000; n++) {
    const name = n === 0 ? (first ?? `${base}${ext}`) : `${base}-${n + (first ? 1 : 0)}${ext}`;
    const path = joinPath(folder, name);
    if (planned.has(path.toLowerCase())) continue;
    if ((await st.exists(path)) === false) return name;
  }
  throw new GitEditError('ALREADY_EXISTS', `No free name for "${base}${ext}" in "${folder}".`, { details: { folder, base } });
}

export interface NewPage {
  readonly path: RelPath;
  readonly bytes: Uint8Array;
  readonly title: string;
}

/** Template path from a request: a name (`adr`) resolves inside `pages.templatesDir`. */
export function templatePath(st: PlanState, template: RelPath): RelPath {
  if (template.includes('/')) return template;
  const name = /\.(md|markdown)$/i.test(template) ? template : `${template}.md`;
  return joinPath(st.config.pages.templatesDir, name);
}

/** Name and content of a new page in `folder` (FR-TREE-06, FR-UX-02). */
export async function newPage(st: PlanState, b: EditBuilder, folder: RelPath, title: string, fileName?: string, template?: RelPath): Promise<NewPage> {
  const t = title.trim() || 'Untitled';
  if (!isUnderPath(folder, st.docsRoot)) {
    throw new GitEditError('INVALID_ARGUMENT', `"${folder}" is outside the docs root.`, { details: { folder } });
  }
  let name: string;
  if (fileName !== undefined && fileName.trim() !== '') {
    const f = fileName.trim();
    name = /\.(md|markdown)$/i.test(f) ? f : `${f}.md`;
    assertValidName(name);
    const path = joinPath(folder, name);
    await st.assertFree(path);
    // Paths this edit creates or moves into (`deploy/README.md` when `deploy.md` becomes a folder page) are taken too.
    const lower = path.toLowerCase();
    if (b.creates.some((c) => c.path.toLowerCase() === lower) || b.moves.some((m) => m.to.toLowerCase() === lower)) {
      throw new GitEditError('ALREADY_EXISTS', `"${path}" already exists.`, { details: { path } });
    }
  } else {
    name = await freeName(st, b, folder, slugFileStem(t), '.md');
  }
  let text = `# ${escapeInline(t)}\n`;
  let encoding: FileEncoding = DEFAULT_ENCODING;
  if (template !== undefined) {
    const tpl = await st.readText(templatePath(st, template));
    if (!tpl) throw new GitEditError('NOT_FOUND', `The template "${template}" does not exist.`, { details: { template } });
    text = fillTemplate(tpl.text, { title: t, now: st.ctx.now, author: st.ctx.author });
    encoding = { ...tpl.encoding, eolOverrides: [] };
  }
  return { path: joinPath(folder, name), bytes: encode(text, encoding), title: t };
}

/** Tracked unless the tree shows it as added (untracked or newly staged). */
export function isTracked(n: TreeNode | undefined): boolean {
  return n?.status !== 'A';
}

/** Children that take part in the order (no assets), in the current display order. */
export function displayedChildren(st: PlanState, n: TreeNode): TreeNode[] {
  const ids = st.ctx.config.treeLabel === 'filename' ? n.children.filename : n.children.title;
  return ids.map((id) => st.tree.nodes.get(id)).filter((c): c is TreeNode => c !== undefined && c.kind !== 'asset' && c.kind !== 'assetFolder');
}

/** Children names in the current display order (for new `.order` files). */
export function displayedOrder(st: PlanState, n: TreeNode): string[] {
  return displayedChildren(st, n).map((c) => orderEntryName(c.name));
}

/**
 * Keeps a folder's `.order` in step with a structural change (only in `orderFile` mode, only when the file exists,
 * unless `createWith` gives the initial entries). `folder` is the pre-move path.
 */
export async function updateOrderFile(
  st: PlanState,
  b: EditBuilder,
  folder: RelPath,
  change: { remove?: string; insert?: string; before?: string | null; replace?: { from: string; to: string } },
  createWith?: readonly string[],
): Promise<void> {
  if (st.config.pages.order !== 'orderFile') return;
  const path = joinPath(folder, st.config.pages.orderFile);
  const file = await st.readText(path);
  if (!file && !createWith) return;
  const entries = file ? parseOrderFile(file.text) : [...createWith!];
  const next = reorderEntries(entries, change);
  if (file && next.length === entries.length && next.every((e, i) => e === entries[i])) return;
  const text = orderFileText(next, file?.text ?? null);
  const target = b.map(path);
  if (file) b.edit(target, file.hash, diffToEdit(file.text, text));
  else b.creates.push({ path: target, bytes: encode(text, DEFAULT_ENCODING), ifExists: 'fail', isAsset: false });
}

/** Writes a whole new text for an existing file (minimal single-hunk edit) or creates it. */
export async function writeText(st: PlanState, b: EditBuilder, path: RelPath, text: string): Promise<void> {
  const cur = await st.readText(path);
  if (cur) {
    b.edit(path, cur.hash, diffToEdit(cur.text, text));
    return;
  }
  const parent = dirname(path);
  if (parent !== '' && (await st.exists(parent)) === false) b.mkdir(parent);
  b.creates.push({ path, bytes: encode(text, DEFAULT_ENCODING), ifExists: 'fail', isAsset: false });
}

export function nodeLabel(n: TreeNode): string {
  return n.kind === 'page' || n.kind === 'folderPage' ? n.title : basename(n.path) || n.title;
}
