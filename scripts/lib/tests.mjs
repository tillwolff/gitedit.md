// Every check and test suite of the repository (D-41), for `pnpm test:all` and `pnpm ship`.

import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { testsPassedOn, writeTestStamp } from './release.mjs';
import { gitState, pnpmCommand, root, stepper } from './run.mjs';

const PLAYWRIGHT = ['--filter', '@gitedit/e2e', 'exec', 'playwright', 'test'];
const BENCH_FILES = '**/*bench.test.ts';

/**
 * Every suite, in the order `--serial` runs them, the quick ones first so a typo fails in seconds, not after the e2e
 * build: format:check (oxfmt), typecheck (tsc per package), lint (oxlint with the layering rules), test (every Vitest
 * project but the timed benchmarks), bench (the timed benchmarks, `*bench.test.ts`, one file at a time), e2e (builds the
 * desktop app, then Playwright web + electron), the package-level Playwright suites of @gitedit/ui and @gitedit/editor,
 * e2e:website (the website's smoke test and axe check, apps/e2e/website.config.ts) and e2e:webapp (the web app's smoke test
 * under its CSP, apps/e2e/webapp.config.ts).
 *
 * A suite is one or more steps, each a pnpm command. By default (no `--serial`) the steps run in four phases, the steps
 * of a phase at the same time on one machine (see {@link planPhases}):
 * 1. `checks`: the quick checks and the desktop build, so the Vitest files that read the built app (the MCP relay, the
 *    Trusted Types policies of the renderer bundle) test this build, never a half-written one.
 * 2. `tests`, in lanes side by side: Vitest (`unit`), the desktop app's Playwright suites (`app`) and the website's and
 *    the UI kit's (`pages`). Each Playwright suite gets a dev server on a port of its own ({@link freePort}).
 * 3. `browsers`: the web app's suite, alone: it runs Chromium, Firefox and WebKit at once, and beside Vitest and the
 *    desktop suites the machine's CPU stayed at 100% for minutes, Firefox's page loads timed out and so did Vitest's git
 *    tests (Windows, 24 cores, December 2026), while each passed alone.
 * 4. `timed`: what measures speed, alone on a quiet machine, one after the other: the Vitest benchmarks and the editor's
 *    keystroke-to-paint suite (NFR-03).
 *
 * `workers` names the share of the machine's cores a step may use while other lanes run ({@link workerArgs}).
 */
export const SUITES = [
  { name: 'format', steps: [{ phase: 'checks', args: ['format:check'] }] },
  { name: 'typecheck', steps: [{ phase: 'checks', args: ['typecheck'] }] },
  { name: 'lint', steps: [{ phase: 'checks', args: ['lint'] }] },
  { name: 'test', steps: [{ phase: 'tests', lane: 'unit', args: ['exec', 'vitest', 'run', '--exclude', BENCH_FILES], workers: 'vitest' }] },
  { name: 'bench', steps: [{ phase: 'timed', lane: 'timed', args: ['exec', 'vitest', 'run', 'bench.test', '--maxWorkers=1'] }] },
  {
    name: 'e2e',
    steps: [
      { label: 'e2e build', phase: 'checks', args: ['--filter', '@gitedit/desktop', 'build'] },
      // Not the live-ai project: it calls real models (and costs money) whenever a GITEDIT_LIVE_* key is in the environment.
      { phase: 'tests', lane: 'app', args: [...PLAYWRIGHT, '--project=web', '--project=electron'], workers: 'app', ports: ['GITEDIT_WEB_PORT'] },
    ],
  },
  { name: 'e2e:ui', steps: [{ phase: 'tests', lane: 'pages', args: ['--filter', '@gitedit/ui', 'e2e'], workers: 'pages', ports: ['GITEDIT_WEB_PORT'] }] },
  { name: 'e2e:editor', steps: [{ phase: 'timed', lane: 'timed', args: ['--filter', '@gitedit/editor', 'e2e'], ports: ['EDITOR_DEV_PORT'] }] },
  { name: 'e2e:website', steps: [{ phase: 'tests', lane: 'pages', args: ['e2e:website'], workers: 'pages' }] },
  { name: 'e2e:webapp', steps: [{ phase: 'browsers', lane: 'browsers', args: ['e2e:webapp'], workers: 'pages' }] },
];

export const PHASES = ['checks', 'tests', 'browsers', 'timed'];

export const seconds = (ms) => `${Math.round(ms / 1000)} s`;

/** The steps of the named suites (all when `only` is null), each with its suite's name and a label. */
export function stepsOf(only = null) {
  return SUITES.filter((suite) => !only || only.includes(suite.name)).flatMap((suite) =>
    suite.steps.map((step) => ({ ...step, suite: suite.name, label: step.label ?? suite.name })),
  );
}

/**
 * The run order: a list of phases, each a list of lanes that run at the same time, each lane a list of steps that run one
 * after the other. `serial` puts every step in one lane of one phase, in {@link SUITES} order. Otherwise the phases follow
 * {@link PHASES}; a step without a lane runs in a lane of its own; lanes keep the order of their first step.
 */
export function planPhases(steps, { serial = false } = {}) {
  if (serial) return steps.length ? [[steps]] : [];
  return PHASES.map((phase) => {
    const lanes = new Map();
    for (const [i, step] of steps.entries()) {
      if (step.phase !== phase) continue;
      const key = step.lane ?? `#${i}`;
      lanes.set(key, [...(lanes.get(key) ?? []), step]);
    }
    return [...lanes.values()];
  }).filter((lanes) => lanes.length > 0);
}

/**
 * Runs a plan from {@link planPhases}: `runStep(step)` resolves to true when it passed. A step whose suite already failed
 * is skipped (the e2e tests after a failed build), so is every step after a failure with `bail`, and `onBail` is called
 * once, to stop the steps still running (they end as `stopped`). Returns `{ label, suite, status, ms }` per step, in plan
 * order, the status one of `passed`, `failed`, `skipped` or `stopped`.
 */
export async function runPlan(plan, runStep, { bail = false, onBail = () => {}, now = Date.now } = {}) {
  const failedSuites = new Set();
  const results = new Map();
  let bailed = false;
  for (const lanes of plan) {
    await Promise.all(
      lanes.map(async (lane) => {
        for (const step of lane) {
          if (bailed || failedSuites.has(step.suite)) {
            results.set(step, { label: step.label, suite: step.suite, status: 'skipped', ms: 0 });
            continue;
          }
          const started = now();
          const ok = await runStep(step).catch(() => false);
          // A step stopped by a bail is not a failure of its own.
          const status = ok ? 'passed' : bailed ? 'stopped' : 'failed';
          results.set(step, { label: step.label, suite: step.suite, status, ms: now() - started });
          if (status === 'failed') {
            failedSuites.add(step.suite);
            if (bail && !bailed) {
              bailed = true;
              onBail();
            }
          }
        }
      }),
    );
  }
  return plan.flat(2).map((step) => results.get(step));
}

/**
 * Worker counts for the steps of the `tests` phase, which share the machine: Vitest gets half the logical cores, as on
 * its own (vitest.config.ts; its git integration tests wait on git far more than they compute, and starve each other's
 * processes when there are more), the app's Playwright suites a quarter (at most two Electron apps at once,
 * apps/e2e/playwright.config.ts), the page suites an eighth. Override with `GITEDIT_TEST_WORKERS=vitest:8,app:4,pages:2`.
 */
export function workerCounts(cores = availableParallelism(), env = process.env) {
  const counts = {
    vitest: Math.max(2, Math.round(cores / 2)),
    app: Math.max(2, Math.round(cores / 4)),
    pages: Math.max(1, Math.round(cores / 8)),
  };
  for (const item of (env.GITEDIT_TEST_WORKERS ?? '').split(',').filter(Boolean)) {
    const [name, value] = item.split(':').map((part) => part.trim());
    const n = Number(value);
    if (!(name in counts) || !Number.isInteger(n) || n < 1) throw new Error(`GITEDIT_TEST_WORKERS: "${item}" is not <vitest|app|pages>:<count>.`);
    counts[name] = n;
  }
  return counts;
}

/** The command-line flag that sets a step's worker count: `--maxWorkers` for Vitest, `--workers` for Playwright. */
export function workerArgs(step, counts) {
  if (!step.workers) return [];
  return [step.workers === 'vitest' ? `--maxWorkers=${counts.vitest}` : `--workers=${counts[step.workers]}`];
}

/** Whether `port` on 127.0.0.1 can be listened on now. */
function canListen(port) {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

/**
 * A free port for a dev server, not in `taken`: a random one from 20000 to 29151, so runs from two checkouts on one
 * machine do not pick the same one, whose `port + 20000` is free too (dev:web's Office viewer listens there,
 * packages/app/vite.web.config.ts); both stay below the ephemeral ports Windows hands out from 49152. The Playwright configs reuse a server
 * already listening on their port, so a fixed default port can make a run test another checkout's code.
 */
export async function freePort(taken = new Set(), random = Math.random, free = canListen) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = 20_000 + Math.floor(random() * 9_152);
    if (taken.has(port) || taken.has(port + 20_000)) continue;
    if ((await free(port)) && (await free(port + 20_000))) {
      taken.add(port).add(port + 20_000);
      return port;
    }
  }
  throw new Error('Found no free port for a dev server between 20000 and 29151.');
}

/**
 * Ends a process and every process it started (pnpm, Vitest's forks, Playwright's browsers, dev servers): taskkill /T on
 * Windows (synchronous, so it also works while this process exits); on POSIX the step's process group, which may outlive
 * its leader: SIGINT, as Ctrl+C in a terminal would send it (Playwright then stops the dev servers it started, which run
 * in groups of their own), and after `graceMs` SIGKILL.
 */
function killTree(child, graceMs = 10_000) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  const signal = (name) => {
    try {
      process.kill(-child.pid, name);
      return true;
    } catch {
      return false; // The whole group is gone.
    }
  };
  if (signal('SIGINT') && graceMs > 0) setTimeout(() => signal('SIGKILL'), graceMs).unref();
}

/**
 * Starts `pnpm <args>`. With `prefix`, its output goes to the console line by line, each line after `[<prefix>] `, and
 * whole to `log`; otherwise it shares this console. On POSIX a prefixed step leads a process group of its own, so
 * {@link killTree} reaches all of it. Resolves to whether it exited with 0.
 */
function startStep(args, { env, prefix, log, running }) {
  // A bail while this step waited for its ports: start nothing more.
  if (running.stopping) return Promise.resolve(false);
  const [command, commandArgs] = pnpmCommand(args);
  const piped = prefix !== undefined;
  const child = spawn(command, commandArgs, {
    cwd: root,
    env,
    stdio: ['ignore', piped ? 'pipe' : 'inherit', piped ? 'pipe' : 'inherit'],
    detached: piped && process.platform !== 'win32',
  });
  running.add(child);
  if (piped) {
    const file = createWriteStream(log).on('error', (error) => console.error(`[${prefix}] cannot write ${log}: ${error.message}`));
    for (const stream of [child.stdout, child.stderr]) {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        file.write(chunk);
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) process.stdout.write(`[${prefix}] ${line}\n`);
      });
      stream.on('end', () => rest && process.stdout.write(`[${prefix}] ${rest}\n`));
    }
    child.on('close', () => file.end());
  }
  return new Promise((done) => {
    child.on('error', () => done(false));
    child.on('close', (code) => {
      running.delete(child);
      done(code === 0);
    });
  });
}

export const LOG_DIR = join(root, 'node_modules/.cache/gitedit/test-all');

/**
 * Runs the suites (all, or the names in `only`) and returns the names of those that failed; with `bail` it stops at the
 * first failure. Without `serial`, the steps run in the phases of {@link SUITES}, each step's output prefixed with its
 * label and kept in node_modules/.cache/gitedit/test-all/<label>.log. A full, passing run on a clean working tree records
 * the commit, so `pnpm ship` of exactly that commit does not run them again (`node_modules/.cache/gitedit/test-all.json`).
 */
export async function testAll({ bail = false, only = null, serial = false, tag = 'test:all' } = {}) {
  const step = stepper(tag);
  const plan = planPhases(stepsOf(only), { serial });
  const counts = workerCounts();
  const taken = new Set();
  const running = Object.assign(new Set(), { stopping: false });
  const stopAll = (graceMs) => {
    running.stopping = true;
    for (const child of running) killTree(child, graceMs);
  };
  // The steps lead process groups of their own (POSIX), so Ctrl+C, a closed terminal or a crash of this process would not
  // reach them: stop them whenever this process ends, on a signal after they had up to 10 s to clean up.
  let interrupted = false;
  const onSignal = async (signal) => {
    interrupted = true;
    stopAll();
    for (let waited = 0; running.size > 0 && waited < 10_000; waited += 100) await new Promise((done) => setTimeout(done, 100));
    process.exit({ SIGINT: 130, SIGHUP: 129 }[signal] ?? 143);
  };
  const onExit = () => stopAll(0);
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (!serial) {
    await mkdir(LOG_DIR, { recursive: true });
    for (const name of signals) process.once(name, onSignal);
    process.once('exit', onExit);
    console.log(`[${tag}] ${availableParallelism()} cores; workers: Vitest ${counts.vitest}, app ${counts.app}, pages ${counts.pages} (GITEDIT_TEST_WORKERS)`);
    for (const [i, lanes] of plan.entries()) {
      console.log(`[${tag}] phase ${i + 1}: ${lanes.map((lane) => lane.map((s) => s.label).join(' > ')).join('  |  ')}`);
    }
  }
  const before = await gitState();
  const started = Date.now();
  const results = await runPlan(
    plan,
    async (s) => {
      // pnpm 11 checks the installed dependencies before every script it runs (and runs the postinstall again): a second
      // or two per call, many calls here, and parallel steps would do it at once. `pnpm test:all` already did it.
      const env = { ...process.env, pnpm_config_verify_deps_before_run: 'false' };
      for (const name of s.ports ?? []) env[name] = String(await freePort(taken));
      const args = [...s.args, ...(serial ? [] : workerArgs(s, counts))];
      step(`${s.label}: pnpm ${args.join(' ')}${s.ports ? ` (${s.ports.map((name) => `${name}=${env[name]}`).join(', ')})` : ''}`);
      const log = join(LOG_DIR, `${s.label.replace(/[^a-z0-9-]+/gi, '-')}.log`);
      return startStep(args, { env, running, ...(serial ? {} : { prefix: s.label, log }) });
    },
    { bail, onBail: () => stopAll() },
  );
  for (const name of signals) process.off(name, onSignal);
  process.off('exit', onExit);
  step('Summary');
  for (const { label, status, ms } of results) {
    const log = !serial && status === 'failed' ? `  log: ${join(LOG_DIR, `${label.replace(/[^a-z0-9-]+/gi, '-')}.log`)}` : '';
    console.log(`[${tag}] ${status === 'failed' ? 'FAILED' : status}  ${label} (${seconds(ms)})${log}`);
  }
  console.log(`[${tag}] wall time ${seconds(Date.now() - started)}`);
  const failed = [...new Set(results.filter((result) => result.status === 'failed').map((result) => result.suite))];
  const after = await gitState();
  // An interrupted step can still exit with 0 (pnpm after Ctrl+C): never record a run that was stopped.
  if (results.every((result) => result.status === 'passed') && !interrupted && !only && !before.dirty && !after.dirty && before.commit === after.commit) {
    await writeTestStamp(after.commit);
    console.log(`[${tag}] every suite passed on ${after.short}; pnpm ship of this commit will not run them again.`);
  }
  return failed;
}

/** Runs every suite unless all of them passed on `commit` with a clean working tree; throws when one fails. */
export async function ensureTestsPass({ commit, dirty }, tag) {
  const passedAt = dirty ? null : await testsPassedOn(commit);
  if (passedAt) {
    console.log(`[${tag}] every suite passed on ${commit.slice(0, 7)} at ${passedAt} (pnpm test:all); not running them again.`);
    return;
  }
  const failed = await testAll({ bail: true, tag });
  if (failed.length > 0) throw new Error(`${failed.join(', ')} failed. Fix it, commit and run the command again.`);
}
