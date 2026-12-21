import { GitEditError, basename, dirname, extname, type RelPath } from '@gitedit/platform';
import { applyEdits, encode, normalizeEdits, type TextEdit } from '@gitedit/text';
import type { EditRequest, WorkspaceEdit } from '../edits';
import type { TreeNode } from '../tree';
import { pageAssetFolder, pageAssetMoves, pageLocalAssets, assetTravel } from '../assets';
import { linkEditsForFile } from '../links/rewrite';
import { isMarkdownFile, isUnder, pageStem } from '../core/paths';
import { addLinkRewrites, EditBuilder, finishEdit, folderLabel, joinPath, assertValidName, type PlanState } from './plan';
import { displayedOrder, freeName, isTracked, markdownExt, newPage, nodeLabel, slugFileStem, titleEdits, updateOrderFile } from './common';
import { orderEntryName } from './order';
import { planFrontMatterOrderForMove, planReorder } from './misc';

/** Page planners: create, child page, README, rename, move, duplicate, delete, leaf ↔ folder page (FR-TREE-02, 05..09). */

type Req<K extends EditRequest['kind']> = Extract<EditRequest, { kind: K }>;

const isFolderKind = (n: TreeNode) => n.kind === 'folderPage' || n.kind === 'plainFolder' || n.kind === 'assetFolder';

function countAssets(st: PlanState, folder: RelPath): number {
  let n = 0;
  for (const node of st.tree.nodes.values()) if (node.kind === 'asset' && isUnder(node.path, folder)) n++;
  return n;
}

// --- create ---------------------------------------------------------------------------------------------------

export async function planCreatePage(st: PlanState, req: Req<'createPage'>): Promise<WorkspaceEdit> {
  const node = st.node(req.folder);
  if (node && (node.kind === 'page' || node.kind === 'asset')) {
    throw new GitEditError('INVALID_ARGUMENT', `"${node.title}" is a page, not a folder; add a child page instead.`, { details: { folder: req.folder } });
  }
  const b = new EditBuilder();
  if (!node) {
    const e = await st.exists(req.folder);
    if (e === 'case-mismatch')
      throw new GitEditError('CASE_CLASH', `"${req.folder}" differs only in case from an existing folder.`, { details: { path: req.folder } });
    if (e === false) b.mkdir(req.folder);
  }
  const page = await newPage(st, b, node ? st.folderOf(node) : req.folder, req.title, req.fileName, req.template);
  b.creates.push({ path: page.path, bytes: page.bytes, ifExists: 'fail', isAsset: false });
  return finishEdit(st, b, {
    label: `Create "${page.title}"`,
    done: `Created "${page.title}"`,
    cause: 'create',
    request: req,
    resultPath: page.path,
    needsConfirmation: false,
  });
}

/**
 * Leaf → folder page (FR-TREE-07, Q-12): `foo.md` → `foo/README.md`; page-local assets follow the strategy
 * (`foo.assets/` → `foo/foo.assets/`). Adds the moves to `b` and returns the new folder and README path.
 */
async function addFolderPageConversion(st: PlanState, b: EditBuilder, pageNode: TreeNode): Promise<{ folder: RelPath; readme: RelPath }> {
  const page = pageNode.path;
  const folder = joinPath(dirname(page), pageStem(basename(page)));
  const readme = joinPath(folder, st.config.pages.folderPageFiles[0] ?? 'README.md');
  const existing = st.tree.nodes.get(`${folder}/`);
  if (existing?.kind === 'folderPage') {
    throw new GitEditError('ALREADY_EXISTS', `"${existing.pagePath}" already exists next to "${basename(page)}"; merge or rename one of them first.`, {
      details: { path: existing.pagePath, page },
    });
  }
  const e = await st.exists(folder);
  if (e === 'case-mismatch') throw new GitEditError('CASE_CLASH', `"${folder}" differs only in case from an existing folder.`, { details: { path: folder } });
  if (e === false) b.mkdir(folder);
  else await st.assertFree(readme);
  b.move({ from: page, to: readme, folder: false, isAsset: false, assetFiles: 0, tracked: isTracked(pageNode) });
  for (const am of pageAssetMoves(page, readme, { oldIsFolderPage: false, newIsFolderPage: true }, st.tree, st.config.assets, st.referencedBy)) {
    const from = b.map(am.from);
    if (e !== false) await st.assertFree(am.to);
    b.move({ from, to: am.to, folder: am.folder, isAsset: true, assetFiles: am.files.length, tracked: true });
  }
  return { folder, readme };
}

export async function planCreateChildPage(st: PlanState, req: Req<'createChildPage'>): Promise<WorkspaceEdit> {
  const parent = st.requireNode(req.parentPage);
  const b = new EditBuilder();
  if (parent.kind === 'folderPage' || st.isRoot(parent) || parent.kind === 'plainFolder') {
    const page = await newPage(st, b, st.folderOf(parent), req.title, req.fileName, req.template);
    b.creates.push({ path: page.path, bytes: page.bytes, ifExists: 'fail', isAsset: false });
    return finishEdit(st, b, {
      label: `Add "${page.title}" to "${nodeLabel(parent)}"`,
      done: `Added "${page.title}"`,
      cause: 'createChild',
      request: req,
      resultPath: page.path,
      needsConfirmation: false,
    });
  }
  if (parent.kind !== 'page') throw new GitEditError('INVALID_ARGUMENT', `"${parent.title}" cannot have child pages.`, { details: { path: req.parentPage } });
  const { folder } = await addFolderPageConversion(st, b, parent);
  const page = await newPage(st, b, folder, req.title, req.fileName, req.template);
  await addLinkRewrites(st, b);
  b.creates.push({ path: page.path, bytes: page.bytes, ifExists: 'fail', isAsset: false });
  return finishEdit(st, b, {
    label: `Make "${parent.title}" a folder page and add "${page.title}"`,
    done: `Added "${page.title}"`,
    cause: 'createChild',
    request: req,
    resultPath: page.path,
    needsConfirmation: true,
  });
}

export async function planToFolderPage(st: PlanState, req: Req<'toFolderPage'>): Promise<WorkspaceEdit> {
  const node = st.requireNode(req.page);
  if (node.kind !== 'page') throw new GitEditError('INVALID_ARGUMENT', `"${node.title}" is already a folder page.`, { details: { path: req.page } });
  const b = new EditBuilder();
  const { readme } = await addFolderPageConversion(st, b, node);
  await addLinkRewrites(st, b);
  return finishEdit(st, b, {
    label: `Make "${node.title}" a folder page`,
    done: `Made "${node.title}" a folder page`,
    cause: 'toFolderPage',
    request: req,
    resultPath: readme,
    needsConfirmation: true,
  });
}

/** FR-TREE-08: `foo/README.md` → `foo.md` once the folder page has no children left. */
export async function planToLeafPage(st: PlanState, req: Req<'toLeafPage'>): Promise<WorkspaceEdit> {
  const node = st.requireNode(req.folderPage);
  if (node.kind !== 'folderPage' || st.isRoot(node) || !node.pagePath) {
    throw new GitEditError('INVALID_ARGUMENT', `"${node.title}" is not a folder page.`, { details: { path: req.folderPage } });
  }
  const pageKids = st.children(node).filter((k) => k.kind === 'page' || k.kind === 'folderPage' || k.kind === 'plainFolder');
  if (pageKids.length) {
    throw new GitEditError('INVALID_ARGUMENT', `"${node.title}" still has ${pageKids.length} child ${pageKids.length === 1 ? 'page' : 'pages'}.`, {
      details: { path: req.folderPage, children: pageKids.map((k) => k.path) },
    });
  }
  const folder = node.path;
  const readme = node.pagePath;
  const leaf = joinPath(dirname(folder), `${basename(folder)}${markdownExt(readme)}`);
  await st.assertFree(leaf);
  const b = new EditBuilder();
  b.move({ from: readme, to: leaf, folder: false, isAsset: false, assetFiles: 0, tracked: isTracked(node) });
  const carried = new Set<RelPath>();
  for (const am of pageAssetMoves(readme, leaf, { oldIsFolderPage: true, newIsFolderPage: false }, st.tree, st.config.assets, st.referencedBy)) {
    await st.assertFree(am.to);
    b.move({ from: b.map(am.from), to: am.to, folder: am.folder, isAsset: true, assetFiles: am.files.length, tracked: true });
    for (const f of am.files) carried.add(f);
  }
  const remaining = st.filesUnder(folder).filter((p) => p !== readme && !carried.has(p));
  if (remaining.length) {
    throw new GitEditError(
      'INVALID_ARGUMENT',
      `"${folder}" also contains ${remaining.length} other ${remaining.length === 1 ? 'file' : 'files'}; move them first.`,
      {
        details: { folder, files: remaining },
      },
    );
  }
  const orderPath = joinPath(folder, st.config.pages.orderFile);
  const order = await st.readText(orderPath);
  if (order) b.deletes.push({ path: orderPath, expect: order.hash, tracked: true, isAsset: false, folder: false, assetFiles: 0 });
  b.rmdirs.push(folder);
  b.aliases.set(folder, leaf);
  await addLinkRewrites(st, b);
  return finishEdit(st, b, {
    label: `Make "${node.title}" a single page`,
    done: `Made "${node.title}" a single page`,
    cause: 'toLeafPage',
    request: req,
    resultPath: leaf,
    needsConfirmation: true,
  });
}

export async function planCreateFolderReadme(st: PlanState, req: Req<'createFolderReadme'>): Promise<WorkspaceEdit> {
  const node = st.requireNode(req.folder);
  if (node.pagePath) throw new GitEditError('ALREADY_EXISTS', `"${node.pagePath}" already exists.`, { details: { path: node.pagePath } });
  if (node.kind !== 'plainFolder' && !st.isRoot(node)) {
    throw new GitEditError('INVALID_ARGUMENT', `"${node.path}" is not a folder.`, { details: { path: req.folder } });
  }
  const folder = st.folderOf(node);
  const name = st.config.pages.folderPageFiles[0] ?? 'README.md';
  const path = joinPath(folder, name);
  await st.assertFree(path);
  const b = new EditBuilder();
  const title = req.title?.trim() || (st.isRoot(node) ? node.title : basename(folder)) || 'Home';
  const page = await newPage(st, b, folder, title, name);
  b.creates.push({ path, bytes: page.bytes, ifExists: 'fail', isAsset: false });
  const sibling = st.node(joinPath(dirname(folder), `${basename(folder)}.md`));
  if (sibling?.kind === 'page') {
    b.warn({
      code: 'page-and-folder-page',
      message: `"${basename(sibling.path)}" and "${basename(folder)}/${name}" will both exist; consider merging them.`,
      paths: [sibling.path, path],
    });
  }
  const rel = st.docsRoot !== '' && path.startsWith(`${st.docsRoot}/`) ? path.slice(st.docsRoot.length + 1) : path;
  return finishEdit(st, b, {
    label: `Create README for ${basename(folder) || 'the docs root'}`,
    done: `Created ${rel}`,
    cause: 'createFolderReadme',
    request: req,
    resultPath: path,
    needsConfirmation: false,
  });
}

// --- rename (Q-14) --------------------------------------------------------------------------------------------

export async function planRename(st: PlanState, req: Req<'rename'>): Promise<WorkspaceEdit> {
  const node = st.requireNode(req.target);
  const b = new EditBuilder();
  const newTitle = req.newTitle?.trim() || undefined;
  let wantFile = req.renameFile === true || (req.newFileName !== undefined && req.newFileName.trim() !== '');
  let titleChange: { edits: TextEdit[]; hash: string; page: RelPath } | null = null;
  if (newTitle !== undefined && node.pagePath && newTitle !== node.title) {
    const page = node.pagePath;
    const file = await st.requireText(page);
    const edits = await titleEdits(file.text, newTitle, st.config.pages.titleSource, async () => (await st.structure(page, file.text)).title);
    if (edits === null) wantFile = true;
    else titleChange = { edits, hash: file.hash, page: node.pagePath };
  }
  if (newTitle !== undefined && !node.pagePath) wantFile = true;
  let resultPath: RelPath = node.pagePath ?? node.path;
  let fileLabel: { from: string; to: string } | null = null;
  if (wantFile) {
    if (st.isRoot(node)) throw new GitEditError('INVALID_ARGUMENT', 'The docs root folder cannot be renamed here; change the docs root in the settings.');
    const folderNode = isFolderKind(node);
    const oldPath = folderNode ? node.path : node.path;
    let newName: string;
    if (req.newFileName !== undefined && req.newFileName.trim() !== '') newName = req.newFileName.trim();
    // A plain folder's label is its name: keep what was typed. Pages get a slug (Q-14).
    else if (newTitle !== undefined) newName = node.kind === 'plainFolder' || node.kind === 'assetFolder' ? newTitle : slugFileStem(newTitle);
    else throw new GitEditError('INVALID_ARGUMENT', 'Enter a new name.');
    if (node.kind === 'page' && !isMarkdownFile(newName)) newName += markdownExt(oldPath);
    // A folder page keeps its README; "ops.md" names the folder `ops` (a folder `ops.md/` would read as a page).
    if (node.kind === 'folderPage') newName = pageStem(newName);
    if (node.kind === 'asset' && extname(newName) === '' && extname(oldPath) !== '') newName += extname(oldPath);
    assertValidName(newName);
    const newPath = joinPath(dirname(oldPath), newName);
    if (newPath !== oldPath) {
      await st.assertFree(newPath, oldPath);
      b.move({
        from: oldPath,
        to: newPath,
        folder: folderNode,
        isAsset: node.kind === 'asset' || node.kind === 'assetFolder',
        assetFiles: node.kind === 'asset' ? 1 : node.kind === 'assetFolder' ? countAssets(st, oldPath) : 0,
        tracked: isTracked(node),
      });
      if (node.kind === 'page' || node.kind === 'folderPage') {
        const oldPage = node.pagePath!;
        const folderPage = node.kind === 'folderPage';
        for (const am of pageAssetMoves(
          oldPage,
          b.map(oldPage),
          { oldIsFolderPage: folderPage, newIsFolderPage: folderPage },
          st.tree,
          st.config.assets,
          st.referencedBy,
        )) {
          const from = b.map(am.from);
          if (from === am.to) continue;
          await st.assertFree(am.to, from); // `from` may differ only by case (case-only rename)
          b.move({ from, to: am.to, folder: am.folder, isAsset: true, assetFiles: am.files.length, tracked: true });
        }
      }
      await updateOrderFile(st, b, dirname(oldPath), { replace: { from: orderEntryName(basename(oldPath)), to: orderEntryName(newName) } });
      resultPath = b.map(resultPath);
      fileLabel = { from: basename(oldPath), to: newName };
    }
  }
  if (titleChange) b.edit(b.map(titleChange.page), titleChange.hash, titleChange.edits, { origin: titleChange.page });
  if (!titleChange && !fileLabel)
    throw new GitEditError('INVALID_ARGUMENT', 'Nothing to rename: the new name is the same as the old one.', { details: { path: req.target } });
  await addLinkRewrites(st, b);
  const label = titleChange ? `Rename "${node.title}" to "${newTitle}"` : `Rename "${fileLabel!.from}" to "${fileLabel!.to}"`;
  const done = titleChange ? `Renamed "${node.title}" to "${newTitle}"` : `Renamed "${fileLabel!.from}" to "${fileLabel!.to}"`;
  return finishEdit(st, b, { label, done, cause: 'rename', request: req, resultPath });
}

// --- move -----------------------------------------------------------------------------------------------------

export async function planMove(st: PlanState, req: Req<'move'>): Promise<WorkspaceEdit> {
  const src = st.requireNode(req.source);
  if (st.isRoot(src)) throw new GitEditError('INVALID_ARGUMENT', 'The docs root cannot be moved.');
  const srcIsFolder = isFolderKind(src);
  const srcPath = src.path;
  const b = new EditBuilder();
  let targetFolder = req.targetFolder;
  const tnode = st.node(targetFolder);
  if (tnode && !st.isRoot(tnode) && tnode.kind === 'asset') throw new GitEditError('INVALID_ARGUMENT', `"${tnode.name}" is not a folder.`);
  if (!isUnder(targetFolder, st.docsRoot))
    throw new GitEditError('INVALID_ARGUMENT', `"${targetFolder}" is outside the docs root.`, { details: { targetFolder } });
  if (srcIsFolder && isUnder(targetFolder, srcPath)) {
    throw new GitEditError('INVALID_ARGUMENT', `"${src.title}" cannot be moved into itself.`, { details: { source: srcPath, targetFolder } });
  }
  if (tnode && (tnode.kind === 'folderPage' || tnode.kind === 'plainFolder' || tnode.kind === 'assetFolder' || st.isRoot(tnode))) {
    targetFolder = st.folderOf(tnode);
  } else if (tnode?.kind === 'page' && tnode.pagePath === targetFolder) {
    if (tnode.path === srcPath) throw new GitEditError('INVALID_ARGUMENT', `"${src.title}" cannot be moved into itself.`);
    targetFolder = (await addFolderPageConversion(st, b, tnode)).folder;
  } else if (!tnode) {
    const e = await st.exists(targetFolder);
    if (e === 'case-mismatch')
      throw new GitEditError('CASE_CLASH', `"${targetFolder}" differs only in case from an existing folder.`, { details: { path: targetFolder } });
    if (e === false) b.mkdir(targetFolder);
  }
  const name = basename(srcPath);
  if (dirname(srcPath) === targetFolder) {
    if (req.before !== undefined) {
      const parent = st.node(targetFolder) ?? st.requireNode(targetFolder);
      const names = displayedOrder(st, parent).filter((n) => n !== orderEntryName(name));
      const at = req.before ? names.indexOf(orderEntryName(req.before)) : -1;
      names.splice(at >= 0 ? at : names.length, 0, orderEntryName(name));
      return planReorder(st, { kind: 'reorder', folder: targetFolder, orderedNames: names }, req);
    }
    throw new GitEditError('INVALID_ARGUMENT', `"${src.title}" is already in ${folderLabel(st, targetFolder)}.`, {
      details: { source: srcPath, targetFolder },
    });
  }
  const newPath = joinPath(targetFolder, name);
  await st.assertFree(newPath);
  b.move({
    from: srcPath,
    to: newPath,
    folder: srcIsFolder,
    isAsset: src.kind === 'asset' || src.kind === 'assetFolder',
    assetFiles: src.kind === 'asset' ? 1 : srcIsFolder ? countAssets(st, srcPath) : 0,
    tracked: isTracked(src),
  });
  if (src.kind === 'page') {
    for (const am of pageAssetMoves(srcPath, newPath, { oldIsFolderPage: false, newIsFolderPage: false }, st.tree, st.config.assets, st.referencedBy)) {
      const from = b.map(am.from);
      if (from === am.to) continue;
      await st.assertFree(am.to);
      b.move({ from, to: am.to, folder: am.folder, isAsset: true, assetFiles: am.files.length, tracked: true });
    }
  }
  await addLinkRewrites(st, b);
  await updateOrderFile(st, b, dirname(srcPath), { remove: orderEntryName(name) });
  const targetNode = st.node(targetFolder);
  await updateOrderFile(
    st,
    b,
    targetFolder,
    { insert: orderEntryName(name), before: req.before ?? null },
    req.before !== undefined && targetNode && targetNode.kind !== 'page' ? displayedOrder(st, targetNode) : undefined,
  );
  await planFrontMatterOrderForMove(st, b, src, targetNode, req.before);
  const title = nodeLabel(src);
  return finishEdit(st, b, {
    label: `Move "${title}" to ${folderLabel(st, targetFolder)}`,
    done: `Moved "${title}"`,
    cause: 'move',
    request: req,
    resultPath: b.map(src.pagePath ?? srcPath),
  });
}

// --- duplicate ------------------------------------------------------------------------------------------------

export async function planDuplicate(st: PlanState, req: Req<'duplicate'>): Promise<WorkspaceEdit> {
  const node = st.requireNode(req.page);
  if (!node.pagePath) throw new GitEditError('INVALID_ARGUMENT', 'Only pages can be duplicated.', { details: { path: req.page } });
  const src = node.pagePath;
  const file = await st.requireText(src);
  const folderPage = node.kind === 'folderPage' && !st.isRoot(node);
  const dir = folderPage ? dirname(node.path) : dirname(src);
  const baseStem = folderPage ? basename(node.path) : pageStem(basename(src));
  const b = new EditBuilder();
  const name = await freeName(st, b, dir, `${baseStem}-copy`, markdownExt(src));
  const newPath = joinPath(dir, name);
  // Relative links are rebased when the copy lives in another folder (a folder page's copy sits next to its folder).
  const structure = await st.structure(src, file.text);
  const links = linkEditsForFile(file.text, structure.map, src, newPath, (p) => p, { actualPath: st.actualPath }).edits;
  const title = (await titleEdits(file.text, `${node.title} (copy)`, st.config.pages.titleSource, async () => structure.title)) ?? [];
  const merged = [...title];
  for (const e of links) if (!merged.some((x) => e.from < x.to && x.from < e.to)) merged.push(e);
  const text = applyEdits(file.text, normalizeEdits(merged));
  b.creates.push({ path: newPath, bytes: encode(text, file.encoding), ifExists: 'fail', isAsset: false });
  return finishEdit(st, b, {
    label: `Duplicate "${node.title}"`,
    done: `Duplicated "${node.title}"`,
    cause: 'duplicate',
    request: req,
    resultPath: newPath,
    needsConfirmation: false,
  });
}

// --- delete (NFR-05) ------------------------------------------------------------------------------------------

export async function planDelete(st: PlanState, req: Req<'delete'>): Promise<WorkspaceEdit> {
  if (req.targets.length === 0) throw new GitEditError('INVALID_ARGUMENT', 'Nothing to delete.');
  const nodes = req.targets.map((t) => st.requireNode(t));
  for (const n of nodes) if (st.isRoot(n)) throw new GitEditError('INVALID_ARGUMENT', 'The docs root cannot be deleted.');
  const b = new EditBuilder();
  const deletedFolders: RelPath[] = [];
  const deletedFiles = new Set<RelPath>();
  const targets: { node: TreeNode; path: RelPath; folder: boolean }[] = [];
  /** Everything removed whose incoming links break: the targets plus the page-local assets that go with them. */
  const removed: { path: RelPath; folder: boolean }[] = [];
  // Folders first, so pages inside them are not listed twice.
  const sorted = [...nodes].sort((a, c) => a.path.length - c.path.length);
  for (const n of sorted) {
    const folder = isFolderKind(n);
    if (deletedFolders.some((f) => isUnder(n.path, f))) continue;
    if (folder) {
      deletedFolders.push(n.path);
      for (const f of st.filesUnder(n.path)) deletedFiles.add(f);
      b.deletes.push({
        path: n.path,
        expect: null,
        tracked: isTracked(n),
        isAsset: n.kind === 'assetFolder',
        folder: true,
        assetFiles: countAssets(st, n.path),
      });
    } else {
      const t = n.kind === 'page' ? await st.readText(n.path) : null;
      deletedFiles.add(n.path);
      b.deletes.push({
        path: n.path,
        expect: t?.hash ?? null,
        tracked: isTracked(n),
        isAsset: n.kind === 'asset',
        folder: false,
        assetFiles: n.kind === 'asset' ? 1 : 0,
      });
      if (n.kind === 'page') {
        const travel = assetTravel(st.config.assets);
        const assetFolder = pageAssetFolder(st.config.assets, n.path, st.docsRoot, false);
        if (travel === 'folder' && st.tree.nodes.has(`${assetFolder}/`) && !deletedFolders.includes(assetFolder)) {
          deletedFolders.push(assetFolder);
          for (const f of st.filesUnder(assetFolder)) deletedFiles.add(f);
          b.deletes.push({ path: assetFolder, expect: null, tracked: true, isAsset: true, folder: true, assetFiles: countAssets(st, assetFolder) });
          removed.push({ path: assetFolder, folder: true });
        } else if (travel === 'exclusive') {
          for (const a of pageLocalAssets(n.path, st.tree, st.config.assets, st.referencedBy)) {
            if (deletedFiles.has(a)) continue;
            deletedFiles.add(a);
            b.deletes.push({ path: a, expect: null, tracked: true, isAsset: true, folder: false, assetFiles: 1 });
            removed.push({ path: a, folder: false });
          }
        }
      }
    }
    targets.push({ node: n, path: n.path, folder });
    removed.push({ path: n.path, folder });
  }
  // .order entries of deleted children (FR-TREE-04).
  for (const t of targets) {
    const parent = dirname(t.path);
    if (deletedFolders.some((f) => isUnder(parent, f))) continue;
    await updateOrderFile(st, b, parent, { remove: orderEntryName(basename(t.path)) });
  }
  // Incoming links that will break (FR-LINK-03).
  const broken = new Set<RelPath>();
  for (const t of removed) for (const f of st.referencingFiles(t.path, t.folder)) if (!deletedFiles.has(f)) broken.add(f);
  if (broken.size) {
    const n = broken.size;
    b.warn({
      code: 'broken-links',
      message: `${n} ${n === 1 ? 'page links' : 'pages link'} to ${targets.length === 1 ? `"${nodeLabel(targets[0]!.node)}"` : 'these pages'}; those links will break.`,
      paths: [...broken].sort(),
    });
  }
  // FR-TREE-08: offer to turn a folder page back into a leaf when its last child goes.
  const followUps: { label: string; request: EditRequest }[] = [];
  for (const t of targets) {
    const parent = t.node.parentId ? st.tree.nodes.get(t.node.parentId) : undefined;
    if (!parent || parent.kind !== 'folderPage' || st.isRoot(parent) || !parent.pagePath) continue;
    if (followUps.some((f) => f.request.kind === 'toLeafPage' && f.request.folderPage === parent.pagePath)) continue;
    const kids = st.children(parent).filter((k) => k.kind === 'page' || k.kind === 'folderPage' || k.kind === 'plainFolder');
    if (kids.length > 0 && kids.every((k) => targets.some((x) => x.node.id === k.id))) {
      followUps.push({ label: `Make "${parent.title}" a single page`, request: { kind: 'toLeafPage', folderPage: parent.pagePath } });
    }
  }
  const one = targets.length === 1 ? nodeLabel(targets[0]!.node) : null;
  // Only files (the "Find unused files" report, FR-ASSET-09): say so.
  const many = `${targets.length} ${targets.every((t) => t.node.kind === 'asset') ? 'files' : 'items'}`;
  return finishEdit(st, b, {
    label: one !== null ? `Delete "${one}"` : `Delete ${many}`,
    done: one !== null ? `Deleted "${one}"` : `Deleted ${many}`,
    cause: 'delete',
    request: req,
    resultPath: null,
    needsConfirmation: true,
    extra: followUps.length ? { followUps } : {},
  });
}
