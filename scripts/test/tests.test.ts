import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { freePort, planPhases, runPlan, stepsOf, SUITES, workerArgs, workerCounts } from '../lib/tests.mjs';

/**
 * `pnpm test:all` (D-41): which steps run side by side on one machine, which wait for which, and what a failure stops.
 */

type Step = ReturnType<typeof stepsOf>[number];
const labels = (plan: Step[][][]) => plan.map((lanes) => lanes.map((lane) => lane.map((step) => step.label)));

describe('planPhases', () => {
  it("builds the desktop app with the quick checks, runs the test lanes side by side, then the web app's browsers alone, and the timed suites alone at the end", () => {
    expect(labels(planPhases(stepsOf()))).toEqual([
      [['format'], ['typecheck'], ['lint'], ['e2e build']],
      [['test'], ['desktop checks', 'e2e'], ['e2e:ui', 'e2e:website']],
      [['e2e:webapp']],
      [['bench', 'e2e:editor']],
    ]);
  });

  it('runs every step one after the other in suite order with serial', () => {
    expect(labels(planPhases(stepsOf(), { serial: true }))).toEqual([
      [['format', 'typecheck', 'lint', 'test', 'bench', 'e2e build', 'desktop checks', 'e2e', 'e2e:ui', 'e2e:editor', 'e2e:website', 'e2e:webapp']],
    ]);
  });

  it('keeps only the named suites and drops empty phases', () => {
    expect(labels(planPhases(stepsOf(['lint', 'e2e:website', 'e2e:editor'])))).toEqual([[['lint']], [['e2e:website']], [['e2e:editor']]]);
    expect(labels(planPhases(stepsOf(['e2e:ui'])))).toEqual([[['e2e:ui']]]);
    expect(planPhases(stepsOf([]))).toEqual([]);
    expect(planPhases(stepsOf([]), { serial: true })).toEqual([]);
  });

  it('gives every suite a known phase and every Playwright suite that starts a dev server a port of its own', () => {
    for (const step of stepsOf()) expect(['checks', 'tests', 'browsers', 'timed']).toContain(step.phase);
    const devServers = stepsOf().filter((step) => step.ports);
    expect(devServers.map((step) => [step.label, step.ports])).toEqual([
      ['e2e', ['GITEDIT_WEB_PORT']],
      ['e2e:ui', ['GITEDIT_WEB_PORT']],
      ['e2e:editor', ['EDITOR_DEV_PORT']],
    ]);
    expect(new Set(SUITES.map((suite) => suite.name)).size).toBe(SUITES.length);
  });
});

/** A fake clock and steps that end in plan order: each step's outcome comes from `outcomes` (default: passed). */
function runner(outcomes: Record<string, boolean> = {}) {
  const ran: string[] = [];
  return {
    ran,
    runStep: async (step: Step) => {
      ran.push(step.label);
      await Promise.resolve();
      return outcomes[step.label] ?? true;
    },
  };
}

describe('runPlan', () => {
  it('runs every step and reports each one', async () => {
    const { ran, runStep } = runner();
    const results = await runPlan(planPhases(stepsOf()), runStep, { now: () => 0 });
    expect(ran).toHaveLength(12);
    expect(results.map((result) => result.status)).toEqual(Array(12).fill('passed'));
    expect(results.map((result) => result.label)).toEqual([
      'format',
      'typecheck',
      'lint',
      'e2e build',
      'test',
      'desktop checks',
      'e2e',
      'e2e:ui',
      'e2e:website',
      'e2e:webapp',
      'bench',
      'e2e:editor',
    ]);
  });

  it('goes on after a failure, but skips the later steps of the suite that failed', async () => {
    const { ran, runStep } = runner({ 'e2e build': false, lint: false });
    const results = await runPlan(planPhases(stepsOf()), runStep, { now: () => 0 });
    expect(ran).not.toContain('e2e');
    expect(ran).toContain('e2e:editor');
    expect(Object.fromEntries(results.map((result) => [result.label, result.status]))).toMatchObject({
      lint: 'failed',
      'e2e build': 'failed',
      'desktop checks': 'skipped',
      e2e: 'skipped',
      test: 'passed',
      'e2e:editor': 'passed',
    });
  });

  it('counts a step that throws as failed', async () => {
    const results = await runPlan([[[stepsOf(['lint'])[0]!]]], () => Promise.reject(new Error('spawn failed')), { now: () => 0 });
    expect(results.map((result) => result.status)).toEqual(['failed']);
  });

  it('with bail, stops the steps running beside a failure once and starts no others', async () => {
    let stops = 0;
    let releaseOthers = (_ok: boolean) => {};
    const others = new Promise<boolean>((done) => (releaseOthers = done));
    const results = await runPlan(
      planPhases(stepsOf()),
      (step: Step) => {
        if (step.label === 'typecheck') return Promise.resolve(false);
        return others;
      },
      {
        bail: true,
        onBail: () => {
          stops++;
          releaseOthers(false);
        },
        now: () => 0,
      },
    );
    expect(stops).toBe(1);
    const status = Object.fromEntries(results.map((result) => [result.label, result.status]));
    expect(status).toMatchObject({ format: 'stopped', typecheck: 'failed', lint: 'stopped', 'e2e build': 'stopped', test: 'skipped', 'e2e:editor': 'skipped' });
  });
});

describe('workerCounts', () => {
  it('shares the cores between the side-by-side steps, with at least two Vitest and app workers', () => {
    expect(workerCounts(4, {})).toEqual({ vitest: 2, app: 2, pages: 1 });
    expect(workerCounts(24, {})).toEqual({ vitest: 12, app: 6, pages: 3 });
    expect(workerCounts(32, {})).toEqual({ vitest: 16, app: 8, pages: 4 });
  });

  it('takes counts from GITEDIT_TEST_WORKERS and refuses what it cannot read', () => {
    expect(workerCounts(24, { GITEDIT_TEST_WORKERS: 'vitest:8, pages:1' })).toEqual({ vitest: 8, app: 6, pages: 1 });
    expect(() => workerCounts(24, { GITEDIT_TEST_WORKERS: 'electron:3' })).toThrow(/GITEDIT_TEST_WORKERS/);
    expect(() => workerCounts(24, { GITEDIT_TEST_WORKERS: 'vitest:0' })).toThrow(/GITEDIT_TEST_WORKERS/);
  });

  it('passes them as Vitest and Playwright flags', () => {
    const counts = { vitest: 8, app: 6, pages: 3 };
    const flags = Object.fromEntries(stepsOf().map((step) => [step.label, workerArgs(step, counts)]));
    expect(flags).toMatchObject({
      test: ['--maxWorkers=8'],
      e2e: ['--workers=6'],
      'e2e:ui': ['--workers=3'],
      'e2e:website': ['--workers=3'],
      'e2e:webapp': ['--workers=3'],
      bench: [],
      lint: [],
    });
  });
});

describe('freePort', () => {
  it('skips ports taken in this run and ports in use, with their Office viewer twin (+20000)', async () => {
    const inUse = new Set([21_000, 42_000]);
    const sequence = [25_000, 21_000, 22_000, 24_000].map((port) => (port - 20_000) / 9_152);
    let i = 0;
    const taken = new Set([25_000]);
    const port = await freePort(
      taken,
      () => sequence[i++]!,
      async (p: number) => !inUse.has(p),
    );
    expect(port).toBe(24_000);
    expect([...taken]).toEqual([25_000, 24_000, 44_000]);
  });

  it('finds a port a server can listen on, below the ports Windows hands out (49152) with its twin', async () => {
    const tries = [0.25, 0.5, 0.75, 0.999];
    let i = 0;
    const port = await freePort(new Set(), () => tries[i++ % tries.length]!);
    const server = createServer();
    await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
    await new Promise((done) => server.close(done));
    expect(port).toBeGreaterThanOrEqual(20_000);
    expect(port + 20_000).toBeLessThan(49_152);
  });

  it('gives up after a hundred tries', async () => {
    await expect(
      freePort(
        new Set(),
        () => 0.5,
        async () => false,
      ),
    ).rejects.toThrow(/no free port/);
  });
});
