/**
 * Integration tests on the real fixture repository (tools/fixture-repo) with the git CLI. The tree must match the
 * manifest (order, kinds, titles, badges, change dots, warnings) and Setup counts must match `markdownCounts`.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCliGitEngine } from '@gitedit/git';
import {
  PageMetaCache,
  createMemoryAppData,
  createMemoryFileSystem,
  createMemoryGitRepo,
  createMemoryWatcher,
  flattenTree,
  listDocsRootCandidates,
  loadResolvedConfig,
  loadTree,
  openWorkspace,
  previewDocsRoot,
  type TreeNode,
  type TreeSnapshot,
} from '../src/index';
import { createNodeFileSystem, createNodeProcessRunner } from './core-node-ports';
import { hasGit, setupTreeFixture, type ManifestNode } from './tree-repo';

const KIND: Record<ManifestNode['kind'], TreeNode['kind']> = {
  home: 'folderPage',
  page: 'page',
  folder: 'plainFolder',
  folderPage: 'folderPage',
  assetFolder: 'assetFolder',
  asset: 'asset',
};
const WARNING: Record<string, string> = { 'page-next-to-folder': 'page-and-folder-page', 'readme-and-index': 'multiple-folder-page-files' };

/** Compares the manifest's expected tree with the snapshot, level by level (title-mode order incl. assets). */
function compareTree(tree: TreeSnapshot, expected: ManifestNode[]): string[] {
  const problems: string[] = [];
  const root = tree.nodes.get(tree.rootId)!;
  const home = expected.find((n) => n.kind === 'home');
  if (home) {
    if (root.pagePath !== home.path) problems.push(`home: ${root.pagePath} != ${home.path}`);
    if (root.title !== home.title) problems.push(`home title: ${root.title} != ${home.title}`);
  }
  const visit = (parent: TreeNode, kids: ManifestNode[]) => {
    const want = kids.filter((k) => k.kind !== 'home').map((k) => k.path);
    const got = parent.children.title as string[];
    if (JSON.stringify(want) !== JSON.stringify(got)) problems.push(`order of ${parent.id}:\n  want ${want.join(', ')}\n  got  ${got.join(', ')}`);
    for (const k of kids) {
      if (k.kind === 'home') continue;
      const n = tree.nodes.get(k.path);
      if (!n) {
        problems.push(`missing ${k.path}`);
        continue;
      }
      if (n.kind !== KIND[k.kind]) problems.push(`kind of ${n.id}: ${n.kind} != ${k.kind}`);
      if (n.title !== k.title) problems.push(`title of ${n.id}: ${n.title} != ${k.title}`);
      if ((n.status ?? null) !== (k.status ?? null) && k.kind !== 'folder' && k.kind !== 'folderPage' && k.kind !== 'assetFolder')
        problems.push(`status of ${n.id}: ${n.status} != ${k.status}`);
      if (k.draft !== undefined && n.draft !== k.draft) problems.push(`draft of ${n.id}`);
      if (k.pageFile !== undefined && (k.pageFile ?? null) !== n.pagePath) problems.push(`page file of ${n.id}: ${n.pagePath} != ${k.pageFile}`);
      if (k.containsChanges !== undefined) {
        const has = n.descendantChanges.pages || n.descendantChanges.assets;
        if (has !== k.containsChanges) problems.push(`changes of ${n.id}: ${has} != ${k.containsChanges}`);
      }
      if (k.warnings) {
        const wantCodes = k.warnings.map((w) => WARNING[w.code] ?? w.code).sort();
        const gotCodes = n.warnings.map((w) => w.code).sort();
        if (JSON.stringify(wantCodes) !== JSON.stringify(gotCodes)) problems.push(`warnings of ${n.id}: ${gotCodes.join(',')} != ${wantCodes.join(',')}`);
      }
      if (k.children) visit(n, k.children);
    }
  };
  visit(root, expected);
  return problems;
}

describe.skipIf(!hasGit)('fixture repository (tools/fixture-repo) with the git CLI', () => {
  const fixture = setupTreeFixture();

  it('builds the tree the manifest expects (order, kinds, titles, badges, dots, warnings)', async () => {
    const { manifest, fs, git } = fixture();
    const ws = await openWorkspace({ repoId: 'fx', fs, git, watcher: createMemoryWatcher(), appData: createMemoryAppData() }, { overrides: {}, watch: false });
    await ws.idle();
    const tree = ws.tree.get();
    expect(tree.docsRoot).toBe('docs');
    expect(compareTree(tree, manifest.tree)).toEqual([]);
    expect(tree.changes).toEqual({ changeCount: manifest.workingTree.summary.changes, pageCount: manifest.workingTree.summary.pages });
    expect(tree.nodes.has('docs/_drafts/')).toBe(false); // excluded by config
    expect(tree.nodes.has('docs/notes.local.md')).toBe(false); // ignored by git
    expect(tree.nodes.get('docs/style-guide/examples/café.md')?.title).toBe('Café');
    expect(tree.agentFiles?.map((a) => a.path)).toContain('AGENTS.md');
    const rows = flattenTree(tree, { labels: 'title', showAssets: false, collapsed: {} });
    expect(rows.slice(0, 3).map((r) => r.label)).toEqual(['Platform docs', 'adr', 'Record architecture decisions']);
    const idx = await ws.folderIndex('docs/guides');
    expect(idx.pages.map((p) => p.title)).toEqual(['Deploy to production', 'Local development', 'Testing']);
    const local = idx.pages[1]!.lastChange;
    expect(local?.kind).toBe('commit');
    expect(local?.kind === 'commit' && local.date).toBe(manifest.pageHistory['docs/guides/local-development.md']![0]!.date);
    ws.dispose();
  }, 60_000);

  it('the in-memory FsPort/GitPort fakes reproduce the same tree from the fixture content', async () => {
    const { manifest } = fixture();
    const repo = manifest.layout.repo;
    const disk: Record<string, Uint8Array> = {};
    for (const e of readdirSync(repo, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      const rel = path.relative(repo, path.join(e.parentPath, e.name)).split(path.sep).join('/').normalize('NFC');
      if (rel.startsWith('.git/')) continue;
      disk[rel] = new Uint8Array(readFileSync(path.join(e.parentPath, e.name)));
    }
    const { staged, unstaged, untracked } = manifest.workingTree;
    const head = (p: string): Uint8Array | null => {
      try {
        return new Uint8Array(execFileSync('git', ['-C', repo, 'show', `HEAD:${p}`], { maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }));
      } catch {
        return null;
      }
    };
    const initial: Record<string, Uint8Array> = { ...disk };
    for (const e of [...staged, ...unstaged, ...untracked]) {
      const h = head(e.path);
      if (h) initial[e.path] = h;
      else delete initial[e.path];
    }
    const mfs = createMemoryFileSystem(initial);
    const mgit = createMemoryGitRepo(mfs);
    await mgit.commitAll('HEAD');
    for (const e of [...staged, ...unstaged, ...untracked]) await mfs.writeFile(e.path, disk[e.path]!, { mkdirp: true });
    await mgit.add(staged.map((e) => e.path));
    const ws = await openWorkspace(
      { repoId: 'mem', fs: mfs, git: mgit, watcher: createMemoryWatcher(), appData: createMemoryAppData() },
      { overrides: {}, watch: false },
    );
    await ws.idle();
    expect(compareTree(ws.tree.get(), manifest.tree)).toEqual([]);
    expect(ws.tree.get().changes).toEqual({ changeCount: manifest.workingTree.summary.changes, pageCount: manifest.workingTree.summary.pages });
    expect(ws.tree.get().nodes.has('docs/notes.local.md')).toBe(false); // .gitignore through the fake (`ignore` package)
    ws.dispose();
  }, 60_000);

  it('counts Markdown files per candidate like the manifest and previews docs/', async () => {
    const { manifest, fs, git } = fixture();
    const c = await listDocsRootCandidates({ fs, git });
    const counts = Object.fromEntries(c.map((x) => [x.path === '' ? '(repo root, total)' : `${x.path}/`, x.markdownFileCount]));
    const expected = { ...manifest.markdownCounts };
    delete expected['/'];
    expect(counts).toEqual(expected);
    expect(c.find((x) => x.suggested)?.path).toBe('docs');
    const p = await previewDocsRoot({ fs, git }, 'docs');
    expect(p.nodes?.[0]).toEqual({ kind: 'page', title: 'Platform docs', meta: 'README.md', depth: 0 });
    expect(p.nodes?.map((n) => n.title)).toEqual(['Platform docs', 'adr', 'Architecture', 'Getting started', 'Glossary', 'guides', 'Runbooks', 'Style guide']);
  }, 60_000);

  it('builds the same tree with the production git CLI engine', async () => {
    const { manifest, fs } = fixture();
    const engine = createCliGitEngine({
      runner: createNodeProcessRunner(),
      openFileSystem: async (root) => createNodeFileSystem(root),
      os: process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux',
      cwd: manifest.layout.repo,
    });
    const loc = await engine.discover(manifest.layout.repo);
    if (!loc) throw new Error('fixture not discovered');
    const repo = await engine.open(loc);
    try {
      const config = await loadResolvedConfig(fs);
      const r = await loadTree({ git: repo, fs, cache: new PageMetaCache(null, '', { titleSource: 'frontmatter-h1-filename', orderKey: 'order' }) }, config);
      expect(compareTree(r.snapshot, manifest.tree)).toEqual([]);
      expect(r.snapshot.changes).toEqual({ changeCount: manifest.workingTree.summary.changes, pageCount: manifest.workingTree.summary.pages });
    } finally {
      repo.dispose();
    }
  }, 60_000);
});
