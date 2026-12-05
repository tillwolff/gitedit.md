import { basename, dirname, extname, relativeLink, type RelPath } from '@gitedit/platform';
import type { RepoConfig } from './config';
import type { TreeSnapshot } from './tree';
import type { SourceMap } from '@gitedit/markdown';
import { isWritableLinkIndex, type LinkIndex } from './links';
import { indexedLinksOf } from './links/linkIndex';
import { encodeLike } from './links/rewrite';
import {
  expandAssetTemplate,
  localDate,
  normalizeTemplatePath,
  pageVars,
  safeFileStem,
  slugForName,
  stemOfName,
  templateHasFileVars,
  templateUsesHash,
  type AssetTemplateVars,
} from './assets/template';

/**
 * Asset storage strategies and naming templates (REQUIREMENTS §9, FR-ASSET-01..11).
 *
 * | Strategy               | Asset path for `docs/guides/deploy.md`               | Travels with the page |
 * | ---------------------- | ---------------------------------------------------- | --------------------- |
 * | `same-folder`          | `docs/guides/screenshot.png`                         | yes                   |
 * | `page-assets-folder`   | `docs/guides/deploy.assets/screenshot.png`           | yes                   |
 * | `folder-assets`        | `docs/guides/assets/screenshot.png`                  | partly                |
 * | `root-assets`          | `docs/assets/screenshot.png`                         | no, links rewritten   |
 * | `root-assets-mirrored` | `docs/assets/guides/deploy/screenshot.png`           | no, links rewritten   |
 * | `custom`               | template, e.g. `{docsRoot}/_media/{pagePath}/{name}.{ext}` | depends         |
 *
 * Template variables: `{docsRoot}`, `{pageDir}`, `{pageName}`, `{pagePath}`, `{name}`, `{slug}`, `{ext}`, `{date}`
 * (`YYYY-MM-DD`), `{hash:N}` (first N hex chars of the content sha-256). See `./assets/template` for definitions.
 * Q-12: for a folder page `foo/README.md`, `{pageName}` is the folder name, so `foo.assets/` moves to
 * `foo/foo.assets/` on conversion. `folder-assets` uses `rootAssetsDir` as the per-folder folder name (`assets`).
 * A `customPath` without file variables is a folder (the `fileName` template is appended); with `{name}`, `{slug}`,
 * `{ext}` or `{hash:N}` it is the whole path.
 * Collisions append `-1`, `-2`, … before the extension (FR-ASSET-03); a name with `{hash:N}` that already exists is
 * the same content and is reused. Markdown always gets a relative link.
 */

export interface AssetNameInput {
  readonly page: RelPath;
  readonly docsRoot: RelPath;
  /** Original file name (`Screenshot 2026-09-26 at 14.32.png`) or `null` for pasted images. */
  readonly originalName: string | null;
  readonly ext: string;
  readonly now: Date;
  /** Hex sha-256 of the content (for `{hash:N}`). */
  readonly contentHash: string;
  readonly isFolderPage: boolean;
}

export interface PlannedAsset {
  readonly path: RelPath;
  /** Relative link from the page (`deploy.assets/screenshot.png`). */
  readonly link: string;
  /** The Markdown to insert: `![alt](link)` for images/diagrams, `[name](link)` for other attachments (FR-ASSET-10). */
  readonly markdown: string;
  readonly createsFolder: RelPath | null;
  /** Size above `assets.warnSizeKB` → warning, suggest LFS if configured (FR-ASSET-06). */
  readonly oversize: boolean;
  /** The path already holds this content (content-addressed `{hash:N}` names): nothing is written. */
  readonly existing?: boolean;
}

/** Extensions inserted as images (`![alt](…)`); everything else is an attachment link (FR-ASSET-10). */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'bmp', 'ico', 'drawio.svg', 'drawio.png']);

function normExt(ext: string): string {
  return ext.replace(/^\.+/, '').toLowerCase();
}

function varsFor(assets: RepoConfig['assets'], input: AssetNameInput): AssetTemplateVars {
  const ext = normExt(input.ext);
  const name =
    input.originalName !== null
      ? safeFileStem(stemOfName(basename(input.originalName.replace(/\\/g, '/'))))
      : stemOfName(pastedImageName(input.now, ext || 'png'));
  void assets;
  return {
    ...pageVars(input.page, input.docsRoot, input.isFolderPage),
    name,
    slug: slugForName(name),
    ext,
    date: localDate(input.now),
    hash: input.contentHash,
  };
}

const join = (...parts: string[]) => parts.filter((p) => p !== '').join('/');

/** Folder that holds new assets of `page` under the configured strategy. */
export function assetFolderFor(assets: RepoConfig['assets'], input: AssetNameInput): RelPath {
  const v = varsFor(assets, input);
  switch (assets.strategy) {
    case 'same-folder':
      return v.pageDir;
    case 'page-assets-folder':
      return normalizeTemplatePath(join(v.pageDir, expandAssetTemplate(assets.pageAssetsDir, v)), assets.pageAssetsDir);
    case 'folder-assets':
      return normalizeTemplatePath(join(v.pageDir, assets.rootAssetsDir), assets.rootAssetsDir);
    case 'root-assets':
      return normalizeTemplatePath(join(v.docsRoot, assets.rootAssetsDir), assets.rootAssetsDir);
    case 'root-assets-mirrored':
      return normalizeTemplatePath(join(v.docsRoot, assets.rootAssetsDir, v.pagePath), assets.rootAssetsDir);
    case 'custom': {
      const expanded = normalizeTemplatePath(expandAssetTemplate(assets.customPath, v), assets.customPath);
      return templateHasFileVars(assets.customPath) ? dirname(expanded) : expanded;
    }
  }
}

/** Inserts `-n` before the extension: `shot.png` → `shot-1.png` (compound extensions kept: `a.drawio.svg` → `a-1.drawio.svg`). */
export function withCollisionSuffix(fileName: string, n: number): string {
  const ext = extname(fileName);
  const stem = ext ? fileName.slice(0, fileName.length - ext.length) : fileName;
  return `${stem}-${n}${fileName.slice(stem.length)}`;
}

/** Expands the file-name template and resolves collisions with `exists`. */
export function assetFileName(assets: RepoConfig['assets'], input: AssetNameInput, exists: (p: RelPath) => boolean): string {
  return resolveAssetName(assets, input, exists).name;
}

function resolveAssetName(assets: RepoConfig['assets'], input: AssetNameInput, exists: (p: RelPath) => boolean): { name: string; existing: boolean } {
  const v = varsFor(assets, input);
  const full = assets.strategy === 'custom' && templateHasFileVars(assets.customPath);
  const template = full ? assets.customPath : assets.fileName;
  const expanded = expandAssetTemplate(template, v);
  const base = safeFileName(full ? basename(normalizeTemplatePath(expanded, template)) : expanded.replace(/\//g, '-'));
  const folder = assetFolderFor(assets, input);
  if (!exists(join(folder, base))) return { name: base, existing: false };
  if (templateUsesHash(template)) return { name: base, existing: true };
  for (let n = 1; ; n++) {
    const candidate = withCollisionSuffix(base, n);
    if (!exists(join(folder, candidate))) return { name: candidate, existing: false };
  }
}

function safeFileName(name: string): string {
  const ext = extname(name);
  const stem = ext ? name.slice(0, name.length - ext.length) : name;
  return `${safeFileStem(stem)}${name.slice(stem.length)}`;
}

function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, (c) => `\\${c}`);
}

export function planAssetPath(
  assets: RepoConfig['assets'],
  input: AssetNameInput,
  sizeBytes: number,
  alt: string,
  exists: (p: RelPath) => boolean,
): PlannedAsset {
  const folder = assetFolderFor(assets, input);
  const { name, existing } = resolveAssetName(assets, input, exists);
  const path = join(folder, name);
  const link = encodeLike('', relativeLink(input.page, path), { angle: false, html: false });
  const ext = normExt(extname(name) || input.ext);
  const label = input.originalName !== null ? basename(input.originalName.replace(/\\/g, '/')) : name;
  const markdown = IMAGE_EXTENSIONS.has(ext) ? `![${escapeLinkText(alt)}](${link})` : `[${escapeLinkText(label)}](${link})`;
  return {
    path,
    link,
    markdown,
    createsFolder: folder !== '' && folder !== dirname(input.page) && !exists(folder) ? folder : null,
    oversize: sizeBytes > assets.warnSizeKB * 1024,
    ...(existing ? { existing: true } : {}),
  };
}

/** Default name for pasted screenshots: `image-2026-09-26-1432.png` (local time). */
export function pastedImageName(now: Date, ext = 'png'): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `image-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.${ext}`;
}

/** How assets of a strategy travel with their page (REQUIREMENTS §9 "Travels with page on move"). */
export type AssetTravel = 'folder' | 'exclusive' | 'none';

/**
 * `folder`: the page owns its asset folder (`page-assets-folder`, custom templates with `{pageName}`/`{pagePath}`);
 * `exclusive`: assets in a shared folder travel only when no other page references them (`same-folder`,
 * `folder-assets`, custom templates with only `{pageDir}`); `none`: assets stay and links are rewritten.
 */
export function assetTravel(assets: RepoConfig['assets']): AssetTravel {
  switch (assets.strategy) {
    case 'page-assets-folder':
      return 'folder';
    case 'same-folder':
    case 'folder-assets':
      return 'exclusive';
    case 'custom': {
      // Only the folder part decides: `{pageDir}/img/{pageName}-{name}.{ext}` keeps every page's files in one shared
      // `img/` folder, which must never travel (or be deleted) as a whole with one page.
      const t = assets.customPath;
      const folderPart = templateHasFileVars(t) ? (t.includes('/') ? t.slice(0, t.lastIndexOf('/')) : '') : t;
      if (/\{(date|hash)/.test(folderPart)) return 'none';
      if (/\{(pageName|pagePath)\}/.test(folderPart)) return 'folder';
      if (/\{(pageDir|pageName|pagePath)\}/.test(t)) return 'exclusive';
      return 'none';
    }
    default:
      return 'none';
  }
}

const FOLDER_PROBE_DATE = new Date(2000, 0, 1);

/** The asset folder of a page for move planning (name-independent part of the strategy). */
export function pageAssetFolder(assets: RepoConfig['assets'], page: RelPath, docsRoot: RelPath, isFolderPage: boolean): RelPath {
  return assetFolderFor(assets, { page, docsRoot, originalName: 'x.png', ext: 'png', now: FOLDER_PROBE_DATE, contentHash: '0'.repeat(64), isFolderPage });
}

function assetsIn(tree: TreeSnapshot, folder: RelPath, directOnly: boolean): RelPath[] {
  const out: RelPath[] = [];
  for (const n of tree.nodes.values()) {
    if (n.kind !== 'asset') continue;
    if (directOnly ? dirname(n.path) !== folder : !(folder === '' || n.path.startsWith(`${folder}/`))) continue;
    out.push(n.path);
  }
  return out.sort();
}

function isFolderPageIn(tree: TreeSnapshot, page: RelPath): boolean {
  for (const n of tree.nodes.values()) if (n.pagePath === page) return n.kind === 'folderPage';
  return /(^|\/)(readme|index)\.(md|markdown)$/i.test(page);
}

/** Page-local assets that travel with `page` on move/rename/conversion (FR-ASSET-07), based on the strategy and the link index. */
export function pageLocalAssets(
  page: RelPath,
  tree: TreeSnapshot,
  assets: RepoConfig['assets'],
  referencedBy: (asset: RelPath) => readonly RelPath[],
): RelPath[] {
  const travel = assetTravel(assets);
  if (travel === 'none') return [];
  const folder = pageAssetFolder(assets, page, tree.docsRoot, isFolderPageIn(tree, page));
  if (travel === 'folder') return assetsIn(tree, folder, false);
  const direct = assets.strategy === 'same-folder';
  return assetsIn(tree, folder, direct).filter((a) => {
    const refs = referencedBy(a);
    return refs.length > 0 && refs.every((r) => r === page);
  });
}

/**
 * FR-ASSET-08: assets whose last reference disappears when `page` changes to `next` (call before
 * `links.update(page, next)`). The UI offers to delete them (`{ kind: 'delete', targets }`). Needs the index from
 * `createLinkIndex` (it answers the page's current links); other indexes give `[]`.
 */
export function assetsLosingLastReference(links: LinkIndex, page: RelPath, next: SourceMap): RelPath[] {
  if (!isWritableLinkIndex(links)) return [];
  const isAsset = (p: RelPath | null): p is RelPath => p !== null && !/\.(md|markdown)$/i.test(p);
  const kept = new Set(
    indexedLinksOf(page, next)
      .map((l) => l.target)
      .filter(isAsset),
  );
  const out = new Set<RelPath>();
  for (const l of links.linksFrom(page)) {
    if (!isAsset(l.target) || kept.has(l.target) || out.has(l.target)) continue;
    const t = links.resolve(page, l.href);
    if (t.kind !== 'asset' || !t.exists) continue;
    if (links.backlinks(t.path).some((b) => b.from !== page)) continue;
    out.add(t.path);
  }
  return [...out].sort();
}

/**
 * FR-ASSET-09 "Find unused assets": asset files at or below `scope` (default: the docs root) that no indexed page links
 * to, sorted. Only meaningful once the cold link index is complete (`links.complete`); before that it returns `[]`.
 * The UI offers bulk deletion with `{ kind: 'delete', targets }`.
 */
export function unusedAssets(tree: TreeSnapshot, links: LinkIndex, scope: RelPath = tree.docsRoot): RelPath[] {
  if (!links.complete) return [];
  const out: RelPath[] = [];
  for (const n of tree.nodes.values()) {
    if (n.kind !== 'asset' || !(scope === '' || n.path.startsWith(`${scope}/`))) continue;
    if (links.backlinks(n.path).length === 0) out.push(n.path);
  }
  return out.sort();
}

/** One asset move for a page that moves from `oldPage` to `newPage`: a whole asset folder or one file. */
export interface AssetMove {
  readonly from: RelPath;
  readonly to: RelPath;
  readonly folder: boolean;
  /** Asset files it moves (for the summary). */
  readonly files: readonly RelPath[];
}

/**
 * The asset moves that follow a page move (FR-ASSET-07, FR-TREE-07, Q-12). Paths are pre-move paths; the planner
 * maps them through earlier moves of the same edit. `isFolderPage` flags describe the page before and after.
 */
export function pageAssetMoves(
  oldPage: RelPath,
  newPage: RelPath,
  o: { readonly oldIsFolderPage: boolean; readonly newIsFolderPage: boolean },
  tree: TreeSnapshot,
  assets: RepoConfig['assets'],
  referencedBy: (asset: RelPath) => readonly RelPath[],
): AssetMove[] {
  const travel = assetTravel(assets);
  if (travel === 'none') return [];
  const oldFolder = pageAssetFolder(assets, oldPage, tree.docsRoot, o.oldIsFolderPage);
  const newFolder = pageAssetFolder(assets, newPage, tree.docsRoot, o.newIsFolderPage);
  if (oldFolder === newFolder) return [];
  if (travel === 'folder') {
    const files = assetsIn(tree, oldFolder, false);
    const known = tree.nodes.has(`${oldFolder}/`);
    return files.length || known ? [{ from: oldFolder, to: newFolder, folder: true, files }] : [];
  }
  return pageLocalAssets(oldPage, tree, assets, referencedBy).map((a) => {
    const rest = oldFolder === '' ? a : a.slice(oldFolder.length + 1);
    return { from: a, to: join(newFolder, rest), folder: false, files: [a] };
  });
}
