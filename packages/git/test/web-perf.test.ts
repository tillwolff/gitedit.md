/**
 * Web git spike measurements (D-12, IMPLEMENTATION 3.7): isomorphic-git through the FileSystem port against the CLI
 * engine on the `--pages 5000` fixture, and isomorphic-git's memory on large packs. Opt-in, like perf.test.ts (fixture
 * and pack creation take a while): `GITEDIT_PERF=1 pnpm vitest run --project git test/web-perf.test.ts`. The numbers
 * are printed, not asserted; packages/git/web-git-parity.md records them.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import * as iso from 'isomorphic-git';
import { describe, expect, it } from 'vitest';
import { createIsoGitFs } from '../src/web/fs';
import { webStatus } from '../src/web/status';
import { createHttpBackend } from './helpers/http-backend';
import { cleanupTempDirs, createTestFileSystem, git, isolatedGitEnv, openRepo, tempDir } from './helpers/node';

const enabled = process.env.GITEDIT_PERF === '1';
const MB = 1024 * 1024;

async function time<T>(f: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const v = await f();
  return [v, Math.round(performance.now() - t)];
}

/** Peak resident and array-buffer memory while `f` runs, sampled every 5 ms, in MB above the start. */
async function peak<T>(f: () => Promise<T>): Promise<{ value: T; ms: number; rssMb: number; buffersMb: number; heapMb: number }> {
  globalThis.gc?.();
  const start = process.memoryUsage();
  let rss = start.rss;
  let buffers = start.arrayBuffers;
  let heap = start.heapUsed;
  const sample = () => {
    const m = process.memoryUsage();
    rss = Math.max(rss, m.rss);
    buffers = Math.max(buffers, m.arrayBuffers);
    heap = Math.max(heap, m.heapUsed);
  };
  const timer = setInterval(sample, 5);
  try {
    const [value, ms] = await time(f);
    sample();
    return {
      value,
      ms,
      rssMb: Math.round((rss - start.rss) / MB),
      buffersMb: Math.round((buffers - start.arrayBuffers) / MB),
      heapMb: Math.round((heap - start.heapUsed) / MB),
    };
  } finally {
    clearInterval(timer);
  }
}

/** Deterministic incompressible bytes (xorshift32), so packs cannot shrink them. */
function noise(seed: number, n: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 255;
    out[i + 1] = (x >>> 8) & 255;
    out[i + 2] = (x >>> 16) & 255;
    out[i + 3] = (x >>> 24) & 255;
  }
  return out;
}

describe.runIf(enabled)('web git spike measurements', () => {
  it('status and clone on 5,000 pages: CLI engine vs isomorphic-git', async () => {
    const env = isolatedGitEnv();
    const mod = (await import(/* @vite-ignore */ pathToFileURL(nodePath.resolve(__dirname, '../../../tools/fixture-repo/create.mjs')).href)) as {
      createFixture(dest: string, o: object): Promise<{ layout: { repo: string; remote: string } }>;
    };
    const m = await mod.createFixture(nodePath.join(tempDir('gefx-'), 'f'), { pages: 5000, state: 'changes', force: true, quiet: true });
    const { repo } = await openRepo(m.layout.repo);
    const report: Record<string, unknown> = {};
    const cliRuns: number[] = [];
    for (let i = 0; i < 3; i++) cliRuns.push((await time(() => repo.status()))[1]);
    report.cliStatusMs = cliRuns;
    const fs = createIsoGitFs(await createTestFileSystem(m.layout.repo));
    const cache = {};
    const webRuns: number[] = [];
    for (let i = 0; i < 3; i++) webRuns.push((await time(() => webStatus({ fs, dir: '/', cache })))[1]);
    report.webStatusMs = webRuns; // every run hashes every file: git's index stats never match the port's, and webStatus does not refresh them
    expect(await webStatus({ fs, dir: '/', cache })).toHaveLength((await repo.status()).length);
    repo.dispose();

    const http = createHttpBackend(nodePath.resolve(m.layout.remote, '../..'), env);
    const dir = tempDir('geiso-');
    const isoFsClone = createIsoGitFs(await createTestFileSystem(dir));
    const clone = await peak(() => iso.clone({ fs: isoFsClone, http, dir: '/', url: http.url('acme/platform.git'), ref: 'docs/deploy-guide' }));
    report.cloneIso = {
      ms: clone.ms,
      rssMb: clone.rssMb,
      buffersMb: clone.buffersMb,
      heapMb: clone.heapMb,
      downloadedKb: Math.round(http.stats.bytesDown / 1024),
    };
    const ref = tempDir('gecli-');
    report.cloneCliMs = (await time(async () => git(ref, ['clone', '-q', '--no-local', m.layout.remote, '.'])))[1];
    const clonedFs = createIsoGitFs(await createTestFileSystem(dir));
    const c2 = {};
    const after: number[] = [];
    for (let i = 0; i < 2; i++) after.push((await time(() => webStatus({ fs: clonedFs, dir: '/', cache: c2 })))[1]);
    report.webStatusOnIsoCloneMs = after; // the index isomorphic-git wrote itself: stats match, nothing is hashed
    console.log('[web-perf] 5,000 pages', JSON.stringify(report));
  });

  it('memory on large packs (isomorphic-git holds whole packs in memory)', async () => {
    const env = isolatedGitEnv();
    const rows: Record<string, unknown>[] = [];
    for (const sizeMb of [50, 200]) {
      const root = tempDir('gepack-');
      const work = nodePath.join(root, 'work');
      execFileSync('git', ['init', '-q', '-b', 'main', work]);
      const files = sizeMb / 2;
      for (let i = 0; i < files; i++) writeFileSync(nodePath.join(work, `image-${i}.bin`), noise(i + 1, 2 * MB));
      writeFileSync(nodePath.join(work, 'README.md'), '# Large pack\n');
      git(work, ['add', '-A']);
      git(work, ['commit', '-q', '-m', 'images']);
      const bare = nodePath.join(root, 'srv', 'big.git');
      git(root, ['clone', '-q', '--bare', work, bare]);
      git(bare, ['repack', '-adq']);
      const packMb = Math.round(Number(git(bare, ['count-objects', '-v']).match(/size-pack: (\d+)/)![1]) / 1024);
      const http = createHttpBackend(nodePath.join(root, 'srv'), env);
      const dir = tempDir('geiso-');
      const fs = createIsoGitFs(await createTestFileSystem(dir));
      const clone = await peak(() => iso.clone({ fs, http, dir: '/', url: http.url('big.git'), noCheckout: true }));
      // Reading one small file from a fresh cache loads the pack it lives in.
      const fresh = createIsoGitFs(await createTestFileSystem(dir));
      const read = await peak(() => iso.readBlob({ fs: fresh, dir: '/', oid: git(work, ['rev-parse', 'HEAD:README.md']), cache: {} }));
      rows.push({
        packMb,
        clone: { ms: clone.ms, rssMb: clone.rssMb, buffersMb: clone.buffersMb, heapMb: clone.heapMb },
        readOneBlob: { ms: read.ms, rssMb: read.rssMb, buffersMb: read.buffersMb },
      });
    }
    expect(rows).toHaveLength(2);
    console.log('[web-perf] large packs', JSON.stringify(rows));
    await cleanupTempDirs();
  });
});
