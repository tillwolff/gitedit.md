import { describe, expect, it } from 'vitest';
import { buildSourceMap, parse } from '@gitedit/markdown';
import {
  PageMetaCache,
  createMemoryAppData,
  createMemoryFileSystem,
  createMemoryGitRepo,
  createMemoryWatcher,
  loadResolvedConfig,
  loadTree,
  openWorkspace,
} from '../src/index';
import { createCliGitPort } from './core-node-ports';
import { createHarness } from './edits-harness';
import { hasGit, setupTreeFixture } from './tree-repo';

describe.skipIf(!hasGit || process.env['GITEDIT_SKIP_BENCH'] === '1')('NFR-02: 5,000-page tree in under 2 s (cold, from the object database)', () => {
  const fixture = setupTreeFixture(5000);

  // Timings are the fastest of RUNS attempts (each starts cold: fresh app data and caches). Under a parallel
  // `pnpm test` run other workspace tests share the machine, so the 2 s budget is scaled by a load factor:
  // the loader's I/O floor (list the index, read every page blob once) measured now, against its idle cost. On an idle
  // machine the factor is 1 and the budget is exactly NFR-02's 2 s.
  it('cold and warm builds', async () => {
    const RUNS = 3;
    const { manifest, fs } = fixture();
    const repo = manifest.layout.repo;
    const config = await loadResolvedConfig(fs);
    const profile = { titleSource: config.repo.pages.titleSource, orderKey: config.repo.pages.orderKey };

    // 1. End to end through the facade, cold (empty app data).
    let firstMs = Infinity;
    let completeMs = Infinity;
    for (let i = 0; i < RUNS && completeMs >= 2000; i++) {
      const t0 = performance.now();
      const ws = await openWorkspace(
        { repoId: 'bench', fs, git: createCliGitPort(repo), watcher: createMemoryWatcher(), appData: createMemoryAppData() },
        { overrides: {}, watch: false },
      );
      const first = performance.now() - t0;
      await ws.idle();
      const complete = performance.now() - t0;
      expect(ws.tree.get().pageCount).toBeGreaterThanOrEqual(5000);
      expect(ws.tree.get().titlesComplete).toBe(true);
      ws.dispose();
      if (complete < completeMs) [firstMs, completeMs] = [first, complete];
    }

    // 2. The loader alone, cold cache (listing + one blob batch + dirty files from disk + build).
    let cold: Awaited<ReturnType<typeof loadTree>> | null = null;
    let appData: ReturnType<typeof createMemoryAppData> | null = null;
    for (let i = 0; i < RUNS && (!cold || cold.timings.totalMs >= 2000); i++) {
      const data = createMemoryAppData();
      const cache = new PageMetaCache(data, 'repo/bench/page-meta', profile);
      const r = await loadTree({ git: createCliGitPort(repo), fs, cache }, config);
      expect(r.snapshot.titlesComplete).toBe(true);
      await cache.save();
      if (!cold || r.timings.totalMs < cold.timings.totalMs) [cold, appData] = [r, data];
    }

    // 3. Warm: metadata from the OID cache (as persisted in app data), no blob reads.
    let warm: Awaited<ReturnType<typeof loadTree>> | null = null;
    for (let i = 0; i < RUNS && (!warm || warm.timings.totalMs >= 2000); i++) {
      const r = await loadTree({ git: createCliGitPort(repo), fs, cache: new PageMetaCache(appData!, 'repo/bench/page-meta', profile) }, config);
      expect(r.stats.blobReads).toBe(0);
      if (!warm || r.timings.totalMs < warm.timings.totalMs) warm = r;
    }

    // I/O floor: what any loader must do. Idle it is a few hundred ms (IDLE_FLOOR_MS, generous).
    const IDLE_FLOOR_MS = 600;
    let floorMs = Infinity;
    for (let i = 0; i < RUNS; i++) {
      const git = createCliGitPort(repo);
      const t0 = performance.now();
      const oids: string[] = [];
      for await (const e of git.indexEntries()) if (/.md$/i.test(e.path)) oids.push(e.oid);
      for await (const _ of git.readBlobs(oids)) void _;
      floorMs = Math.min(floorMs, performance.now() - t0);
    }
    const budget = 2000 * Math.max(1, floorMs / IDLE_FLOOR_MS);

    const report = {
      pages: cold!.snapshot.pageCount,
      nodes: cold!.snapshot.nodes.size,
      facadeCold: { firstSnapshotMs: Math.round(firstMs), titlesCompleteMs: Math.round(completeMs) },
      loaderCold: { ...round(cold!.timings), blobReads: cold!.stats.blobReads, diskReads: cold!.stats.diskReads },
      loaderWarm: { ...round(warm!.timings), cacheHits: warm!.stats.cacheHits },
      ioFloorMs: Math.round(floorMs),
      budgetMs: Math.round(budget),
    };
    console.info(`[NFR-02] ${JSON.stringify(report)}`);
    expect(completeMs).toBeLessThan(budget);
    expect(cold!.timings.totalMs).toBeLessThan(budget);
    expect(warm!.timings.totalMs).toBeLessThan(budget);
  }, 300_000);
});

function round(t: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, Math.round(v)]));
}

describe('structural edits', () => {
  // Building the 2,000-page tree and cold index is setup (not measured); under a parallel test run it can take > 5 s.
  it('plans a folder move in a 2,000-page docs root within the S-6 budget', { timeout: 120_000 }, async () => {
    const files: Record<string, string> = { '.gitedit/config.yml': 'spaces:\n  - name: Docs\n    root: docs\n' };
    for (let a = 0; a < 20; a++) {
      for (let p = 0; p < 100; p++) {
        files[`docs/area-${a}/page-${p}.md`] =
          `# Page ${a}.${p}\n\nSee [next](page-${(p + 1) % 100}.md), [other area](../area-${(a + 1) % 20}/page-${p}.md#page) and ![img](page-${p}.assets/x.png).\n`;
      }
    }
    const fs = createMemoryFileSystem(files);
    const git = createMemoryGitRepo(fs);
    const h = await createHarness({ fs, git });
    // Fastest of up to 5 plans (each a fresh plan state, so nothing is cached between them); the first one under
    // budget ends the loop. Under a parallel `pnpm test` run the 1 s budget is scaled by a load factor: parsing the
    // 200 pages the plan reads (most of its cost) measured now, against its idle cost. Idle, the budget is S-6's 1 s.
    let ms = Infinity;
    let plan = null as Awaited<ReturnType<typeof h.plan>> | null;
    for (let i = 0; i < 5 && ms >= 1000; i++) {
      const t0 = performance.now();
      const p = await h.plan({ kind: 'move', source: 'docs/area-3', targetFolder: 'docs/area-7' });
      const t = performance.now() - t0;
      if (t < ms) [ms, plan] = [t, p];
    }
    const IDLE_PARSE_MS = 250;
    const read = Object.keys(files).filter((f) => f.startsWith('docs/area-3/') || f.startsWith('docs/area-2/'));
    let parseMs = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      for (const f of read) buildSourceMap(parse(files[f]!));
      parseMs = Math.min(parseMs, performance.now() - t0);
    }
    const budget = 1000 * Math.max(1, parseMs / IDLE_PARSE_MS);
    console.log(`plan folder move (2,000 pages, fastest run): ${ms.toFixed(0)} ms; parsing its pages ${parseMs.toFixed(0)} ms; budget ${budget.toFixed(0)} ms`);
    // 100 cross-area links inside the moved pages are rebased, 100 incoming links follow; same-folder links stay
    expect(plan!.summary.linksRewritten).toBe(200);
    expect(plan!.summary.files).toBe(201); // the folder move + 100 rebased pages + 100 linking pages
    expect(ms).toBeLessThan(budget);
  });
});
