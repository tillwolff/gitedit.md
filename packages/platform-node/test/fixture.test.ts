import * as fsp from 'node:fs/promises';
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WatchEvent } from '@gitedit/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeFileSystem, createNodeProcessRunner, createNodeWatcher, type NodeFileSystem, type NodeWatchHandle } from '../src/index';
import { enc, tempDir, waitFor } from './helpers';

interface ManifestPage {
  readonly path: string;
  readonly file: { readonly bytes: number; readonly bom: boolean; readonly eol: 'lf' | 'crlf' | 'mixed' };
}
interface Manifest {
  readonly layout: { readonly repo: string };
  readonly repository: { readonly branch: string; readonly docsRoot: string };
  readonly pages: readonly ManifestPage[];
}

/** The design-matching fixture repository (tools/fixture-repo, a plain Node script without types). */
type CreateFixture = (dest: string, o: { quiet?: boolean; force?: boolean }) => Promise<unknown>;
const FIXTURE_MODULE = pathToFileURL(nodePath.resolve(import.meta.dirname, '../../../tools/fixture-repo/create.mjs')).href;

let cleanup: () => Promise<void>;
let manifest: Manifest;
let repo: string;
let fs: NodeFileSystem;

beforeAll(async () => {
  const t = await tempDir('gepf-');
  cleanup = t.cleanup;
  const { createFixture } = (await import(/* @vite-ignore */ FIXTURE_MODULE)) as { createFixture: CreateFixture };
  manifest = (await createFixture(nodePath.join(t.dir, 'fx'), { quiet: true, force: true })) as Manifest;
  repo = manifest.layout.repo;
  fs = await createNodeFileSystem({ root: repo, probe: true });
}, 120_000);

afterAll(async () => {
  await cleanup?.();
});

const git = createNodeProcessRunner();
// The git driver's environment rules (IMPLEMENTATION 3.7): English messages, no optional locks.
const GIT_ENV = { LANGUAGE: 'C', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };

describe('against the fixture repository (tools/fixture-repo)', () => {
  it('walks the docs root and finds every Markdown page of the manifest', async () => {
    const found: string[] = [];
    for await (const p of fs.walk(manifest.repository.docsRoot)) if (p.endsWith('.md')) found.push(p);
    expect(found.toSorted()).toEqual(manifest.pages.map((p) => p.path.normalize('NFC')).toSorted());
  });

  it('reads every page byte-exact (size, BOM, line endings)', async () => {
    const bytes = await fs.readMany(manifest.pages.map((p) => p.path.normalize('NFC')));
    const facts = manifest.pages.map((p) => {
      const b = bytes.get(p.path.normalize('NFC'));
      const text = b ? Buffer.from(b).toString('latin1') : '';
      const crlf = text.includes('\r\n');
      const lone = /\n/.test(text.replace(/\r\n/g, ''));
      return {
        path: p.path,
        bytes: b?.byteLength,
        bom: b ? b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf : null,
        eol: crlf && lone ? 'mixed' : crlf ? 'crlf' : 'lf',
      };
    });
    expect(facts).toEqual(manifest.pages.map((p) => ({ path: p.path, bytes: p.file.bytes, bom: p.file.bom, eol: p.file.eol })));
  });

  it('runs git through the process runner (argv only, LANGUAGE=C)', async () => {
    const branch = await git.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo, env: GIT_ENV, timeoutMs: 30_000 });
    expect(branch.exitCode).toBe(0);
    expect(new TextDecoder().decode(branch.stdout).trim()).toBe(manifest.repository.branch);
    const status = await git.run('git', ['status', '--porcelain=v1', '-z'], { cwd: repo, env: GIT_ENV, timeoutMs: 30_000 });
    expect(status.exitCode).toBe(0);
    expect(new TextDecoder().decode(status.stdout)).toContain('docs/guides/deploy.md');
    const bad = await git.run('git', ['rev-parse', '--verify', 'no-such-ref'], { cwd: repo, env: GIT_ENV, timeoutMs: 30_000 });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr).toMatch(/fatal|Needed a single revision/);
  });

  it('watches the working tree and the git dir of the clone', async () => {
    const batches: WatchEvent[][] = [];
    const h: NodeWatchHandle = await createNodeWatcher(repo).watch({ ignore: ['**/node_modules/**'], gitDir: true }, (b) => batches.push(b));
    try {
      const has = (path: string) => batches.flat().some((e) => 'path' in e && e.path === path);
      await fs.writeFile('docs/guides/watch-probe.md', enc('# Probe\n'));
      await waitFor(() => has('docs/guides/watch-probe.md'));
      const created = await git.run('git', ['branch', 'watch-probe-branch'], { cwd: repo, env: GIT_ENV, timeoutMs: 30_000 });
      expect(created.exitCode).toBe(0);
      await waitFor(() => has('.git/refs/heads/watch-probe-branch'));
      await fs.remove('docs/guides/watch-probe.md');
      await waitFor(() => batches.flat().some((e) => e.type === 'delete' && 'path' in e && e.path === 'docs/guides/watch-probe.md'));
      expect(batches.flat().some((e) => 'path' in e && e.path.startsWith('.git/objects/'))).toBe(false);
    } finally {
      await h.close();
      await git.run('git', ['branch', '-D', 'watch-probe-branch'], { cwd: repo, env: GIT_ENV, timeoutMs: 30_000 });
      await fsp.rm(nodePath.join(repo, 'docs', 'guides', 'watch-probe.md'), { force: true });
    }
  }, 30_000);
});
