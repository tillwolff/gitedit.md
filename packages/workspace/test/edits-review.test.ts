/**
 * Adversarial regression tests for the structural-edit pipeline (FR-LINK-02, FR-TREE-07/09, FR-ASSET-07, NFR-05):
 * every link keeps resolving to the same target after an edit, no byte outside a destination range changes, and
 * nothing is lost (preflight refuses, undo and recovery restore exact bytes).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { relativeLink, type RelPath } from '@gitedit/platform';
import { buildSourceMap, parse } from '@gitedit/markdown';
import { decode } from '@gitedit/text';
import { createMemoryAppData, createMemoryFileSystem, createMemoryGitRepo, type EditRequest, type MemoryGitRepo } from '../src/index';
import { mapThrough } from '../src/edits/plan';
import { applyAndRefresh, createHarness, snapshotFiles, type Harness } from './edits-harness';
import { PNG } from './edits-fixture';

const enc = new TextEncoder();

async function setup(files: Record<string, string | Uint8Array>, o: { caseSensitive?: boolean } = {}) {
  const fs = createMemoryFileSystem(files, o.caseSensitive === undefined ? {} : { caseSensitive: o.caseSensitive });
  const repo: MemoryGitRepo = createMemoryGitRepo(fs);
  await repo.commitAll('initial');
  const appData = createMemoryAppData();
  const h = await createHarness({ fs, git: repo, appData });
  return { h, fs, repo, appData };
}

/** Every link destination of every page with what it resolves to (path + existence). */
function linkTargets(h: Harness): Map<string, { target: string; ok: boolean }> {
  const out = new Map<string, { target: string; ok: boolean }>();
  for (const from of h.links.indexedPaths().sort()) {
    h.links.linksFrom(from).forEach((l, i) => {
      const t = h.links.resolve(from, l.href);
      const target = 'path' in t ? `${t.kind}:${t.path}${t.kind === 'page' && t.anchor ? `#${t.anchor}` : ''}` : `${t.kind}`;
      const ok = 'exists' in t ? t.exists : t.kind === 'anchor' ? t.slugExists : true;
      out.set(`${from}#${i}`, { target, ok });
    });
  }
  return out;
}

/** The text of a file with every destination cut out (what must never change). */
function skeleton(text: string): string[] {
  const map = buildSourceMap(parse(text, { rawSyntax: 'none' }));
  const ranges = [
    ...map.links.filter((l) => l.destRange && l.kind !== 'autolink' && l.kind !== 'literal').map((l) => l.destRange!),
    ...map.definitions.map((d) => d.destRange),
  ].sort((a, b) => a.from - b.from);
  const parts: string[] = [];
  let at = 0;
  for (const r of ranges) {
    parts.push(text.slice(at, r.from));
    at = r.to;
  }
  parts.push(text.slice(at));
  return parts;
}

/**
 * Applies `req`, then checks: links resolve to the mapped targets with the same existence, files keep their
 * encoding and everything outside destinations, and undo restores every byte.
 */
async function checkEdit(h: Harness, req: EditRequest, mapPathArg?: (p: string) => string) {
  const beforeFiles = await snapshotFiles(h.fs);
  const beforeLinks = linkTargets(h);
  const texts = new Map<RelPath, Uint8Array>();
  for (const p of h.links.indexedPaths()) texts.set(p, await h.fs.readFile(p));
  const applier = h.applier();
  const edit = await h.plan(req);
  const moves = edit.ops.filter((o) => o.op === 'move');
  const aliases = new Map<string, string>();
  if (req.kind === 'toLeafPage') aliases.set(req.folderPage.slice(0, req.folderPage.lastIndexOf('/')), mapThrough(moves, req.folderPage));
  const mapPath = mapPathArg ?? ((p: string) => aliases.get(p) ?? mapThrough(moves, p));
  const applied = await applyAndRefresh(h, edit, applier);
  const afterLinks = linkTargets(h);
  const mapKey = (k: string) => {
    const [file, i] = k.split('#') as [string, string];
    return `${mapPath(file)}#${i}`;
  };
  const mapTarget = (t: string) => {
    const m = /^(page|asset|folder):([^#]*)(#.*)?$/.exec(t);
    return m ? `${m[1]}:${mapPath(m[2]!)}${m[3] ?? ''}` : t;
  };
  const problems: string[] = [];
  for (const [k, v] of beforeLinks) {
    const a = afterLinks.get(mapKey(k));
    if (!a) {
      problems.push(`${k}: link vanished`);
      continue;
    }
    const want = mapTarget(v.target);
    if (a.target !== want && !(want.startsWith('folder:') && a.target.startsWith('page:'))) problems.push(`${k}: ${v.target} → ${a.target} (want ${want})`);
    // a folder emptied by the edit disappears with it: links to it break by necessity
    const emptied = want.startsWith('folder:') && !(await h.fs.stat(want.slice('folder:'.length)));
    if (a.ok !== v.ok && !emptied) problems.push(`${k}: ${v.target} ok ${v.ok} → ${a.ok}`);
  }
  for (const [p, bytes] of texts) {
    const np = mapPath(p);
    let after: Uint8Array;
    try {
      after = await h.fs.readFile(np);
    } catch {
      continue;
    }
    const d0 = decode(bytes);
    const d1 = decode(after);
    if (JSON.stringify(d0.encoding) !== JSON.stringify(d1.encoding) && d0.encoding.eolOverrides.length === 0) problems.push(`${p}: encoding changed`);
    if (d0.encoding.bom !== d1.encoding.bom || d0.encoding.eol !== d1.encoding.eol) problems.push(`${p}: bom/eol changed`);
    const s0 = skeleton(d0.text);
    const s1 = skeleton(d1.text);
    if (JSON.stringify(s0) !== JSON.stringify(s1) && req.kind !== 'rename')
      problems.push(`${p}: bytes outside destinations changed:\n${d0.text}\n---\n${d1.text}`);
  }
  await applier.undo(applied);
  await h.refresh();
  const restored = await snapshotFiles(h.fs);
  if (JSON.stringify([...restored]) !== JSON.stringify([...beforeFiles])) problems.push('undo did not restore every byte');
  return { edit, applied, problems };
}

const prefixMap = (from: string, to: string) => (p: string) => (p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);

describe('link rewrites keep every target and every byte outside destinations', () => {
  it('moves a folder with nested pages and many link styles', async () => {
    const files: Record<string, string | Uint8Array> = {
      'docs/README.md': [
        '# Home',
        '',
        '[a](guides/a.md) [b](<guides/sub dir/b c.md> "T") [c](guides/sub%20dir/b%20c.md?x=1#B-C) [d](guides/) [e](./guides/sub%20dir/)',
        '[f][ref] ![img](guides/img.png) [g](guides/a.md#top "a (b)") [h](/docs/guides/a.md) [i](guides\\/a.md)',
        '<a href="guides/a.md#top">x</a> <img src="guides/img.png" srcset="guides/img.png 1x, guides/sub%20dir/i2.png 2x">',
        '',
        "[ref]: <guides/sub dir/b c.md> 'Title'",
        '',
      ].join('\n'),
      'docs/guides/a.md': '# Top\n\n[up](../README.md) [self](a.md#top) [sib](sub%20dir/b%20c.md) [anchor](#top) [root](/docs/README.md)\n',
      'docs/guides/sub dir/b c.md': '# B c\n\n[a](../a.md) [home](../../README.md "home") [img](../img.png)\n',
      'docs/guides/sub dir/i2.png': PNG,
      'docs/guides/img.png': PNG,
      'docs/other/x.md': '﻿# X\r\n\r\n[a](../guides/a.md)\r\n[b c](<../guides/sub dir/b c.md>)\r\n',
    };
    const { h } = await setup(files);
    const { problems } = await checkEdit(h, { kind: 'move', source: 'docs/guides', targetFolder: 'docs/other' }, prefixMap('docs/guides', 'docs/other/guides'));
    expect(problems).toEqual([]);
  });
});

const STRATEGIES: { name: string; yaml: string; own: string; shared?: string }[] = [
  { name: 'same-folder', yaml: 'strategy: same-folder', own: 'docs/guides/shot.png', shared: 'docs/guides/shared.png' },
  { name: 'page-assets-folder', yaml: 'strategy: page-assets-folder', own: 'docs/guides/deploy.assets/shot.png' },
  { name: 'folder-assets', yaml: 'strategy: folder-assets', own: 'docs/guides/assets/shot.png', shared: 'docs/guides/assets/shared.png' },
  { name: 'root-assets', yaml: 'strategy: root-assets', own: 'docs/assets/shot.png', shared: 'docs/assets/shared.png' },
  { name: 'root-assets-mirrored', yaml: 'strategy: root-assets-mirrored', own: 'docs/assets/guides/deploy/shot.png' },
  { name: 'custom default', yaml: 'strategy: custom', own: 'docs/_media/guides/deploy/shot.png' },
  { name: 'custom pageDir', yaml: "strategy: custom\n  customPath: '{pageDir}/{pageName}-files'", own: 'docs/guides/deploy-files/shot.png' },
  { name: 'custom file vars', yaml: "strategy: custom\n  customPath: '{pageDir}/img/{pageName}-{name}.{ext}'", own: 'docs/guides/img/deploy-shot.png' },
];

function strategyRepo(s: (typeof STRATEGIES)[number]): Record<string, string | Uint8Array> {
  const rel = (from: string, to: string) => {
    const a = from.split('/').slice(0, -1);
    const b = to.split('/');
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
  };
  const files: Record<string, string | Uint8Array> = {
    '.gitedit/config.yml': `version: 1\nspaces:\n  - name: Docs\n    root: docs\nassets:\n  ${s.yaml}\n`,
    'docs/README.md': `# Home\n\n[Deploy](guides/deploy.md) ![s](${rel('docs/README.md', s.own)})\n`,
    'docs/guides/deploy.md': `# Deploy\n\n![shot](${rel('docs/guides/deploy.md', s.own)} "Shot")\n${s.shared ? `![shared](<${rel('docs/guides/deploy.md', s.shared)}>)\n` : ''}[setup](setup.md#local-setup)\n`,
    'docs/guides/setup.md': `# Local setup\n\n[deploy](./deploy.md)\n${s.shared ? `![shared](${rel('docs/guides/setup.md', s.shared)})\n` : ''}`,
    'docs/runbooks/README.md': '# Runbooks\n',
    [s.own]: PNG,
  };
  if (s.shared) files[s.shared] = PNG;
  return files;
}

describe('page-local assets follow every structural edit under every strategy (FR-TREE-07, FR-ASSET-07)', () => {
  for (const s of STRATEGIES) {
    it(`${s.name}`, async () => {
      const all: string[] = [];
      const reqs: EditRequest[] = [
        { kind: 'toFolderPage', page: 'docs/guides/deploy.md' },
        { kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Child' },
        { kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' },
        { kind: 'move', source: 'docs/guides', targetFolder: 'docs/runbooks' },
        { kind: 'rename', target: 'docs/guides/deploy.md', newFileName: 'ship' },
        { kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks/README.md' },
        { kind: 'delete', targets: ['docs/guides/setup.md'] },
        { kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/guides/deploy.md' },
        { kind: 'rename', target: 'docs/guides', newFileName: 'manuals' },
        { kind: 'duplicate', page: 'docs/guides/deploy.md' },
      ];
      for (const req of reqs) {
        const { h } = await setup(strategyRepo(s));
        const { problems } = await checkEdit(h, req);
        all.push(...problems.map((p) => `${req.kind}: ${p}`).filter((p) => !(req.kind === 'delete' && p.includes('setup.md'))));
      }
      // folder page back to a leaf
      const { h } = await setup(strategyRepo(s));
      await applyAndRefresh(h, await h.plan({ kind: 'toFolderPage', page: 'docs/guides/deploy.md' }));
      const { problems } = await checkEdit(h, { kind: 'toLeafPage', folderPage: 'docs/guides/deploy/README.md' });
      all.push(...problems.map((p) => `toLeafPage: ${p}`));
      expect(all).toEqual([]);
    });
  }
});

const BASE: Record<string, string | Uint8Array> = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Home\n\n[Deploy](guides/deploy.md) ![p](guides/deploy.assets/p.png)\n',
  'docs/guides/deploy.md': '# Deploy\n\n![p](deploy.assets/p.png) [setup](setup.md)\n',
  'docs/guides/deploy.assets/p.png': PNG,
  'docs/guides/setup.md': '# Setup\n\n[deploy](deploy.md)\n',
  'docs/runbooks/README.md': '# Runbooks\n\n![p](../guides/deploy.assets/p.png)\n',
};

describe('the applier never loses concurrent changes (NFR-05)', () => {
  it('refuses to delete a page that changed after preflight', async () => {
    const { h, fs } = await setup(BASE);
    const edit = await h.plan({ kind: 'delete', targets: ['docs/guides/setup.md'] });
    const step = `delete:${edit.ops.findIndex((o) => o.op === 'delete')}`;
    const applier = h.applier({
      beforeStep: async (s) => {
        if (s === step) await fs.writeFile('docs/guides/setup.md', enc.encode('# Setup\n\nimportant new text\n'));
      },
    });
    await expect(applier.apply(edit)).rejects.toMatchObject({ code: 'STALE_PLAN' });
    expect(await h.text('docs/guides/setup.md')).toBe('# Setup\n\nimportant new text\n');
  });

  it('refuses to delete a folder when a file inside changed or appeared after preflight', async () => {
    for (const change of ['modify', 'add'] as const) {
      const { h, fs } = await setup(BASE);
      const edit = await h.plan({ kind: 'delete', targets: ['docs/guides'] });
      const step = `delete:${edit.ops.findIndex((o) => o.op === 'delete' && o.path === 'docs/guides')}`;
      const target = change === 'modify' ? 'docs/guides/setup.md' : 'docs/guides/new.md';
      const applier = h.applier({
        beforeStep: async (s) => {
          if (s === step) await fs.writeFile(target, enc.encode('# new work\n'));
        },
      });
      await expect(applier.apply(edit)).rejects.toMatchObject({ code: 'STALE_PLAN' });
      expect(await h.text(target)).toBe('# new work\n');
    }
  });

  it('warns when deleting a page breaks links to its page-local assets', async () => {
    const { h } = await setup(BASE);
    const edit = await h.plan({ kind: 'delete', targets: ['docs/guides/deploy.md'] });
    expect(edit.ops.some((o) => o.op === 'delete' && o.path === 'docs/guides/deploy.assets')).toBe(true);
    expect(edit.warnings.find((w) => w.code === 'broken-links')?.paths).toEqual(['docs/README.md', 'docs/guides/setup.md', 'docs/runbooks/README.md']);
  });
});

describe('regressions found in review', () => {
  it('keeps a relative link that still reaches its target after the containing folder moved (minimal rewrite)', async () => {
    const { h } = await setup({
      '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
      'docs/guides/a.md': '# A\n\n[b](../guides/b.md) [b2](./b.md) [home](../README.md)\n',
      'docs/guides/b.md': '# B\n',
      'docs/README.md': '# Home\n',
      'docs/other/README.md': '# Other\n',
    });
    await applyAndRefresh(h, await h.plan({ kind: 'move', source: 'docs/guides', targetFolder: 'docs/other' }));
    expect(await h.text('docs/other/guides/a.md')).toBe('# A\n\n[b](../guides/b.md) [b2](./b.md) [home](../../README.md)\n');
  });

  it('never names a new page after a reserved Windows device or beyond the file-name limit (NFR-10)', async () => {
    const { h } = await setup(BASE);
    for (const title of ['CON', 'aux', 'Nul', 'com1', 'LPT9']) {
      const edit = await h.plan({ kind: 'createPage', folder: 'docs', title });
      const path = edit.resultPath!;
      expect(`${title}: ${path}`).not.toMatch(/: docs\/(con|aux|nul|com1|lpt9)\.md$/i);
      expect(path).toMatch(/^docs\/[a-z0-9-]+\.md$/);
    }
    const long = await h.plan({ kind: 'createPage', folder: 'docs', title: 'word '.repeat(80) });
    expect(long.resultPath!.length - 'docs/'.length).toBeLessThanOrEqual(120);
    const child = await h.plan({ kind: 'createChildPage', parentPage: 'docs/runbooks/README.md', title: 'prn' });
    expect(child.resultPath).not.toBe('docs/runbooks/prn.md');
  });

  it('never stores an asset under a reserved Windows device name (NFR-10)', async () => {
    const { h } = await setup(BASE);
    for (const fileName of ['CON.png', 'aux.pdf', 'nul.tar.gz']) {
      const edit = await h.plan({ kind: 'insertAsset', page: 'docs/guides/setup.md', fileName, bytes: PNG });
      const name = edit.asset!.path.split('/').pop()!;
      expect(name.split('.')[0]).not.toMatch(/^(con|aux|nul)$/i);
    }
  });

  it('percent-encodes characters that would end an unquoted HTML attribute value', async () => {
    const { h } = await setup({
      '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
      'docs/README.md': '# Home\n\n<img src=a.png> <a href=b.md>b</a>\n',
      'docs/a.png': PNG,
      'docs/b.md': '# B\n',
    });
    await applyAndRefresh(h, await h.plan({ kind: 'rename', target: 'docs/a.png', newFileName: 'x=1`y.png' }));
    await applyAndRefresh(h, await h.plan({ kind: 'rename', target: 'docs/b.md', newFileName: 'c=d' }));
    expect(h.links.brokenLinks()).toEqual([]);
    expect(h.links.linksFrom('docs/README.md').map((l) => l.target)).toEqual(['docs/x=1`y.png', 'docs/c=d.md']);
  });

  it('a custom template with the page name only in the file name keeps the shared folder in place (FR-ASSET-07)', async () => {
    const files = {
      '.gitedit/config.yml':
        "version: 1\nspaces:\n  - name: Docs\n    root: docs\nassets:\n  strategy: custom\n  customPath: '{pageDir}/img/{pageName}-{name}.{ext}'\n",
      'docs/guides/deploy.md': '# Deploy\n\n![a](img/deploy-a.png)\n',
      'docs/guides/setup.md': '# Setup\n\n![b](img/setup-b.png)\n',
      'docs/guides/img/deploy-a.png': PNG,
      'docs/guides/img/setup-b.png': PNG,
      'docs/runbooks/README.md': '# Runbooks\n',
    };
    const { h } = await setup(files);
    const del = await h.plan({ kind: 'delete', targets: ['docs/guides/setup.md'] });
    expect(del.ops.map((o) => ('path' in o ? o.path : o.from))).toEqual(['docs/guides/setup.md', 'docs/guides/img/setup-b.png']);
    const move = await h.plan({ kind: 'move', source: 'docs/guides/deploy.md', targetFolder: 'docs/runbooks' });
    expect(move.ops.filter((o) => o.op === 'move').map((o) => (o.op === 'move' ? `${o.from} → ${o.to}` : ''))).toEqual([
      'docs/guides/deploy.md → docs/runbooks/deploy.md',
      'docs/guides/img/deploy-a.png → docs/runbooks/img/deploy-a.png',
    ]);
  });
});

describe('encodings survive link rewrites (FR-EDIT-02)', () => {
  it('mixed line endings, CR only, BOM, UTF-16 and no final newline', async () => {
    const utf16 = (s: string) => {
      const out = new Uint8Array(2 + s.length * 2);
      out[0] = 0xff;
      out[1] = 0xfe;
      for (let i = 0; i < s.length; i++) {
        out[2 + i * 2] = s.charCodeAt(i) & 0xff;
        out[3 + i * 2] = s.charCodeAt(i) >> 8;
      }
      return out;
    };
    const { h } = await setup({
      '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
      'docs/guides/a.md': '# A\n',
      'docs/mixed.md': '# M\r\n\nx [a](guides/a.md)\r\n[b](guides/a.md)\ry\n[c]: guides/a.md',
      'docs/cr.md': '# CR\r[a](guides/a.md)\r',
      'docs/bom.md': '﻿# B\n\n[a](<guides/a.md>)\n',
      'docs/u16.md': utf16('# U\r\n\r\n[a](guides/a.md) é\r\n'),
      'docs/other/README.md': '# Other\n',
    });
    const { problems, edit } = await checkEdit(h, { kind: 'move', source: 'docs/guides', targetFolder: 'docs/other' });
    expect(problems).toEqual([]);
    expect(edit.summary.linksRewritten).toBe(5); // `[c]: …` after a paragraph line is text, not a definition
  });
});

describe('crash at any step, then recovery and undo (NFR-05)', () => {
  const ORDERED: Record<string, string | Uint8Array> = {
    ...BASE,
    '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\npages:\n  order: orderFile\n',
    'docs/guides/.order': 'setup\ndeploy\n',
    'docs/runbooks/.order': 'README\n',
    'docs/runbooks/b/README.md': '# B\n\n![p](b.assets/p.png) [deploy](../../guides/deploy.md)\n',
    'docs/runbooks/b/b.assets/p.png': PNG,
    'docs/runbooks/b/.order': '\n',
  };
  const cases: { name: string; req: EditRequest; caseSensitive?: boolean }[] = [
    { name: 'folder move', req: { kind: 'move', source: 'docs/guides', targetFolder: 'docs/runbooks' } },
    { name: 'page move into a leaf page', req: { kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/guides/deploy.md' } },
    { name: 'folder page back to a leaf', req: { kind: 'toLeafPage', folderPage: 'docs/runbooks/b/README.md' } },
    { name: 'delete a folder', req: { kind: 'delete', targets: ['docs/guides'] } },
    { name: 'case-only folder rename', req: { kind: 'rename', target: 'docs/guides', newFileName: 'Guides' }, caseSensitive: false },
    { name: 'case-only page rename', req: { kind: 'rename', target: 'docs/guides/deploy.md', newFileName: 'Deploy' }, caseSensitive: false },
  ];
  for (const c of cases) {
    it(`${c.name}`, { timeout: 60_000 }, async () => {
      const opts = c.caseSensitive === undefined ? {} : { caseSensitive: c.caseSensitive };
      const reference = await setup(ORDERED, opts);
      const original = await snapshotFiles(reference.h.fs);
      await applyAndRefresh(reference.h, await reference.h.plan(c.req));
      const expected = await snapshotFiles(reference.h.fs);
      const steps: string[] = [];
      {
        const t = await setup(ORDERED, opts);
        await t.h.applier({ beforeStep: (x) => void steps.push(x) }).apply(await t.h.plan(c.req));
      }
      expect(steps.length).toBeGreaterThan(0);
      for (const crashAt of steps) {
        const { h, repo, appData, fs } = await setup(ORDERED, opts);
        const indexBefore: Record<string, string> = {};
        for await (const e of repo.indexEntries()) indexBefore[e.path] = e.oid;
        const edit = await h.plan(c.req);
        const crashing = h.applier({
          beforeStep: (s) => {
            if (s === crashAt) throw Object.assign(new Error('power loss'), { crash: true });
          },
        });
        await expect(crashing.apply(edit)).rejects.toThrow('power loss');
        const h2 = await createHarness({ fs, git: repo, appData });
        const applier2 = h2.applier();
        const recovered = await applier2.recover();
        expect({ crashAt, n: recovered.length }).toEqual({ crashAt, n: 1 });
        expect({ crashAt, files: [...(await snapshotFiles(fs))] }).toEqual({ crashAt, files: [...expected] });
        await h2.refresh();
        await applier2.undo(recovered[0]!);
        const indexAfter: Record<string, string> = {};
        for await (const e of repo.indexEntries()) indexAfter[e.path] = e.oid;
        expect({ crashAt, files: [...(await snapshotFiles(fs))], index: indexAfter }).toEqual({ crashAt, files: [...original], index: indexBefore });
      }
    });
  }
});

describe('more regressions found in review', () => {
  it('refuses a case-only rename onto an existing twin on a case-sensitive volume', async () => {
    const { h } = await setup({ ...BASE, 'docs/guides/Setup.md': '# Other setup\n' });
    await expect(h.plan({ kind: 'rename', target: 'docs/guides/setup.md', newFileName: 'Setup' })).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });

  it('renames a page case-only together with its asset folder on a case-insensitive volume', async () => {
    const { h, repo } = await setup(BASE, { caseSensitive: false });
    const applied = await applyAndRefresh(h, await h.plan({ kind: 'rename', target: 'docs/guides/deploy.md', newFileName: 'Deploy' }));
    expect(applied.moves).toEqual([
      { from: 'docs/guides/deploy.md', to: 'docs/guides/Deploy.md' },
      { from: 'docs/guides/deploy.assets', to: 'docs/guides/Deploy.assets' },
    ]);
    expect(await h.text('docs/README.md')).toBe('# Home\n\n[Deploy](guides/Deploy.md) ![p](guides/Deploy.assets/p.png)\n');
    const idx: string[] = [];
    for await (const e of repo.indexEntries('docs/guides')) idx.push(e.path);
    expect(idx.sort()).toEqual(['docs/guides/Deploy.assets/p.png', 'docs/guides/Deploy.md', 'docs/guides/setup.md']);
  });

  it('tells the caller when an apply first finished an interrupted change', async () => {
    const { h, fs, repo, appData } = await setup(BASE);
    const edit = await h.plan({ kind: 'move', source: 'docs/guides/setup.md', targetFolder: 'docs/runbooks' });
    const crashAt = `edit:${edit.ops.findIndex((o) => o.op === 'edit')}`;
    const crashing = h.applier({
      beforeStep: (s) => {
        if (s === crashAt) throw Object.assign(new Error('power loss'), { crash: true });
      },
    });
    await expect(crashing.apply(edit)).rejects.toThrow('power loss');
    const h2 = await createHarness({ fs, git: repo, appData });
    const next = await h2.plan({ kind: 'createPage', folder: 'docs', title: 'New' });
    const applied = await h2.applier().apply(next);
    expect(applied.warnings).toEqual(['Finished an interrupted change: Moved "Setup" · 2 links in 2 files']);
  });
});

describe('planned paths are reserved like existing ones', () => {
  it('refuses a child page named like the folder page the parent becomes', async () => {
    const { h } = await setup(BASE);
    await expect(h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Readme', fileName: 'README' })).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
    });
    await expect(h.plan({ kind: 'createChildPage', parentPage: 'docs/guides/deploy.md', title: 'Readme', fileName: 'readme.md' })).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
    });
  });
});

describe('property: random repositories and structural edits keep every link (FR-LINK-02, FR-TREE-09)', () => {
  const FOLDERS = ['docs', 'docs/a', 'docs/a/sub dir', 'docs/b', 'docs/b/c'];
  const NAMES = ['x.md', 'y z.md', 'é.md', 'p(1).md', 'README.md'];
  type LinkSpec = { target: number; style: number; suffix: number };
  const relTo = (from: string, to: string) => relativeLink(from, to) || '.';
  const write = (from: string, target: string, isFolder: boolean, s: LinkSpec, i: number): { inline: string; def?: string } => {
    let rel = relTo(from, target).replace(/\/$/, '') + (isFolder ? '/' : '');
    const suffix = isFolder || target.endsWith('.png') ? '' : ['', '#top', '?v=1', '?v=1#top'][s.suffix % 4]!;
    switch (s.style % 7) {
      case 0:
        return { inline: `[l${i}](${rel.replace(/ /g, '%20').replace(/[()]/g, (c) => `\\${c}`)}${suffix})` };
      case 1:
        if (!rel.startsWith('../') && rel !== '.') rel = `./${rel}`;
        return { inline: `[l${i}](${rel.replace(/ /g, '%20').replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))}${suffix} "t ${i}")` };
      case 2:
        return { inline: `[l${i}](<${rel}${suffix}>)` };
      case 3:
        return { inline: `[l${i}](/${target.replace(/ /g, '%20').replace(/[()]/g, (c) => `\\${c}`)}${isFolder ? '/' : ''}${suffix})` };
      case 4:
        return { inline: `[l${i}][r${i}]`, def: `[r${i}]: <${rel}${suffix}> 'd'` };
      case 5:
        return { inline: `<a href="${rel.replace(/ /g, '%20')}${suffix}">h${i}</a>` };
      default:
        return { inline: `<img src='${rel.replace(/ /g, '%20')}' alt="i${i}">` };
    }
  };
  const repoArb = fc
    .record({
      pages: fc.uniqueArray(fc.tuple(fc.integer({ min: 0, max: FOLDERS.length - 1 }), fc.integer({ min: 0, max: NAMES.length - 1 })), {
        minLength: 3,
        maxLength: 9,
        selector: ([f, n]) => `${f}/${n}`,
      }),
      assets: fc.array(fc.boolean(), { minLength: 9, maxLength: 9 }),
      links: fc.array(fc.array(fc.record({ target: fc.nat(), style: fc.nat(), suffix: fc.nat() }), { maxLength: 4 }), { minLength: 9, maxLength: 9 }),
      op: fc.record({ kind: fc.nat(5), a: fc.nat(), b: fc.nat(), name: fc.constantFrom('moved', 'Moved Name', 'é2', 'q(2)', 'X', 'A', 'Sub Dir', 'C') }),
    })
    .map(({ pages, assets, links, op }) => {
      const files: Record<string, string | Uint8Array> = { '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n' };
      const pagePaths = pages.map(([f, n]) => `${FOLDERS[f]}/${NAMES[n]}`);
      const assetPaths: string[] = [];
      pagePaths.forEach((p, i) => {
        if (assets[i] && !p.endsWith('README.md')) {
          const a = `${p.replace(/\.md$/, '')}.assets/p.png`;
          files[a] = PNG;
          assetPaths.push(a);
        }
      });
      const targets: { path: string; folder: boolean }[] = [
        ...pagePaths.map((path) => ({ path, folder: false })),
        ...assetPaths.map((path) => ({ path, folder: false })),
        ...FOLDERS.filter((f) => f !== 'docs' && pagePaths.some((p) => p.startsWith(`${f}/`))).map((path) => ({ path, folder: true })),
      ];
      pagePaths.forEach((p, i) => {
        const inline: string[] = [];
        const defs: string[] = [];
        (links[i] ?? []).forEach((l, k) => {
          const t = targets[l.target % targets.length]!;
          const w = write(p, t.path, t.folder, l, k);
          inline.push(w.inline);
          if (w.def) defs.push(w.def);
        });
        files[p] = `# Top\n\n${inline.join(' and ')}\n${defs.length ? `\n${defs.join('\n')}\n` : ''}`;
      });
      const pick = <T>(xs: T[], n: number) => xs[n % xs.length]!;
      const folders = FOLDERS.filter((f) => f === 'docs' || pagePaths.some((p) => p.startsWith(`${f}/`)));
      const leaves = pagePaths.filter((p) => !p.endsWith('README.md'));
      let req: EditRequest;
      switch (op.kind) {
        case 0:
          req = { kind: 'move', source: pick(pagePaths, op.a), targetFolder: pick(folders, op.b) };
          break;
        case 1:
          req = { kind: 'move', source: pick(folders.filter((f) => f !== 'docs').concat(pagePaths), op.a), targetFolder: pick(folders, op.b) };
          break;
        case 2:
          req = { kind: 'rename', target: pick(pagePaths.concat(folders.filter((f) => f !== 'docs')), op.a), newFileName: op.name };
          break;
        case 3:
          req = leaves.length ? { kind: 'toFolderPage', page: pick(leaves, op.a) } : { kind: 'rename', target: pick(pagePaths, op.a), newFileName: op.name };
          break;
        case 4:
          req = leaves.length
            ? { kind: 'createChildPage', parentPage: pick(leaves, op.a), title: 'Child' }
            : { kind: 'move', source: pick(pagePaths, op.a), targetFolder: pick(folders, op.b) };
          break;
        default:
          req = { kind: 'move', source: pick(pagePaths, op.a), targetFolder: pick(leaves.length ? leaves : pagePaths, op.b) };
      }
      return { files, req };
    });

  for (const caseSensitive of [true, false]) {
    it(
      `links resolve to the moved targets, bytes outside destinations stay, undo restores everything (${caseSensitive ? 'case-sensitive' : 'case-insensitive'})`,
      { timeout: 300_000 },
      async () => {
        let applied = 0;
        await fc.assert(
          fc.asyncProperty(repoArb, async ({ files, req }) => {
            const { h } = await setup(files, { caseSensitive });
            let result;
            try {
              result = await checkEdit(h, req);
            } catch (err) {
              const code = (err as { code?: string }).code;
              if (code === 'INVALID_ARGUMENT' || code === 'ALREADY_EXISTS' || code === 'CASE_CLASH' || code === 'NOT_FOUND') return;
              throw err;
            }
            applied++;
            expect({ req, problems: result.problems }).toEqual({ req, problems: [] });
          }),
          { numRuns: 120, seed: 20261001 },
        );
        expect(applied).toBeGreaterThan(60);
      },
    );
  }
});

describe('a refused delete rolls back the deletes before it', () => {
  it('restores the page when its asset changed before the asset folder was deleted', async () => {
    const { h, fs } = await setup(BASE);
    const before = await snapshotFiles(fs);
    const edit = await h.plan({ kind: 'delete', targets: ['docs/guides/deploy.md'] });
    const step = `delete:${edit.ops.findIndex((o) => o.op === 'delete' && o.path === 'docs/guides/deploy.assets')}`;
    const changed = new Uint8Array([...PNG, 1]);
    const applier = h.applier({
      beforeStep: async (s) => {
        if (s === step) await fs.writeFile('docs/guides/deploy.assets/p.png', changed);
      },
    });
    await expect(applier.apply(edit)).rejects.toMatchObject({ code: 'STALE_PLAN' });
    const after = await snapshotFiles(fs);
    expect(after.get('docs/guides/deploy.md')).toBe(before.get('docs/guides/deploy.md'));
    expect(Buffer.from(await fs.readFile('docs/guides/deploy.assets/p.png'))).toEqual(Buffer.from(changed));
    expect([...after.keys()]).toEqual([...before.keys()]);
  });
});

describe('folder names', () => {
  it('a folder page renamed to "name.md" keeps being a folder that folder links reach', async () => {
    const { h } = await setup({ ...BASE, 'docs/README.md': '# Home\n\n[Runbooks](runbooks/) [rb](runbooks/README.md)\n' });
    const edit = await h.plan({ kind: 'rename', target: 'docs/runbooks/README.md', newFileName: 'ops.md' });
    await applyAndRefresh(h, edit);
    expect(await h.text('docs/README.md')).toBe('# Home\n\n[Runbooks](ops/) [rb](ops/README.md)\n');
    expect(h.links.brokenLinks()).toEqual([]);
  });
});
