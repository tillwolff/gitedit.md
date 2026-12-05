/**
 * NFR-02 / IMPLEMENTATION 3.7 measurements on the `--pages 5000` fixture. Opt-in (fixture creation takes ~10 s):
 * `GITEDIT_PERF=1 pnpm vitest run --project git test/perf.test.ts`.
 */
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cleanupTempDirs, isolatedGitEnv, openRepo, tempDir } from './helpers/node';

const enabled = process.env.GITEDIT_PERF === '1';

async function time<T>(f: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const v = await f();
  return [v, Math.round(performance.now() - t)];
}

describe.runIf(enabled)('performance on 5,000 pages', () => {
  it('measures status, ls-files and cat-file', async () => {
    isolatedGitEnv();
    const mod = (await import(/* @vite-ignore */ pathToFileURL(nodePath.resolve(__dirname, '../../../tools/fixture-repo/create.mjs')).href)) as {
      createFixture(dest: string, o: object): Promise<{ layout: { repo: string } }>;
    };
    const m = await mod.createFixture(nodePath.join(tempDir('gefx-'), 'f'), { pages: 5000, state: 'changes', force: true, quiet: true });
    const { repo } = await openRepo(m.layout.repo);
    const report: Record<string, number[] | number> = {};
    const runs = 5;
    const status: number[] = [];
    let entries = 0;
    for (let i = 0; i < runs; i++) {
      const [st, ms] = await time(() => repo.status());
      status.push(ms);
      entries = st.length;
    }
    report.statusMs = status;
    const lsFiles: number[] = [];
    let indexCount = 0;
    const oids: string[] = [];
    for (let i = 0; i < runs; i++) {
      const [list, ms] = await time(async () => {
        const out: { oid: string; path: string }[] = [];
        for await (const e of repo.indexEntries()) out.push(e);
        return out;
      });
      lsFiles.push(ms);
      indexCount = list.length;
      if (i === 0) oids.push(...list.filter((e) => e.path.startsWith('docs/')).map((e) => e.oid));
    }
    report.lsFilesMs = lsFiles;
    const cat: number[] = [];
    let bytes = 0;
    for (let i = 0; i < runs; i++) {
      const [n, ms] = await time(async () => {
        let b = 0;
        for await (const [, data] of repo.readBlobs(oids)) b += data.length;
        return b;
      });
      cat.push(ms);
      bytes = n;
    }
    report.readBlobsMs = cat;
    const [, docsTreeMs] = await time(async () => {
      let n = 0;
      for await (const _ of repo.listTree('HEAD', 'docs')) n++;
      return n;
    });
    report.listDocsTreeMs = docsTreeMs;
    const [, logMs] = await time(async () => {
      let n = 0;
      for await (const _ of repo.log({ limit: 50, paths: ['docs/guides/deploy.md'], follow: true })) n++;
      return n;
    });
    report.logFollowMs = logMs;
    console.log(JSON.stringify({ indexEntries: indexCount, statusEntries: entries, blobs: oids.length, blobBytes: bytes, ...report }));
    expect(indexCount).toBeGreaterThan(5000);
    expect(oids.length).toBeGreaterThanOrEqual(5000);
    repo.dispose();
    await cleanupTempDirs();
  }, 300_000);
});
