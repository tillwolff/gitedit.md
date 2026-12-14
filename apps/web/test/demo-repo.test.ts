// @vitest-environment node
/**
 * The demo's sample repository zip (`demo-repo.ts`, F48): a real git repository, and the same bytes on every machine,
 * in every time zone and with any git config, as the reproducible web build needs (F58, `pnpm verify:web`).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { afterAll, describe, expect, it } from 'vitest';
import { buildDemoRepoZip, DEMO_ORIGIN_URL } from '../demo-repo';

const dir = mkdtempSync(join(tmpdir(), 'ge-web-demo-zip-'));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const git = (cwd: string, args: readonly string[]) =>
  execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'empty'), LC_ALL: 'C' },
  });

/** Builds the zip with `env` set for the call (TZ and git's global config), restoring it after. */
function buildWith(env: Record<string, string>): Uint8Array {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return buildDemoRepoZip();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('the demo repository zip (F48, F58)', () => {
  it('is the same in every time zone and with any git config, and is the fixture as git sees it', () => {
    writeFileSync(join(dir, 'empty'), '');
    const odd = join(dir, 'odd-gitconfig');
    writeFileSync(
      odd,
      '[feature]\n\tmanyFiles = true\n[index]\n\tversion = 4\n[core]\n\tautocrlf = true\n\tcompression = 9\n[pack]\n\twriteReverseIndex = true\n[init]\n\tdefaultBranch = trunk\n',
    );
    const a = buildWith({ TZ: 'UTC', GIT_CONFIG_GLOBAL: join(dir, 'empty') });
    const b = buildWith({ TZ: 'Pacific/Kiritimati', GIT_CONFIG_GLOBAL: odd });
    expect(Buffer.from(b).equals(Buffer.from(a))).toBe(true);

    const entries = unzipSync(a);
    const root = join(dir, 'out');
    for (const [name, bytes] of Object.entries(entries)) {
      const full = join(root, ...name.split('/'));
      if (name.endsWith('/')) mkdirSync(full, { recursive: true });
      else {
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, bytes);
      }
    }
    const repo = join(root, 'platform');
    expect(git(repo, ['fsck', '--strict', '--full', '--no-progress'])).toBe('');
    // The Changes board's state (tools/fixture-repo --state changes), on its branch, from the pack the zip has.
    expect(git(repo, ['status', '--porcelain=v1', '--branch'])).toBe(
      [
        '## docs/deploy-guide...origin/docs/deploy-guide [ahead 2]',
        ' M docs/architecture/backend.md',
        'A  docs/guides/deploy.assets/pipeline.png',
        'M  docs/guides/deploy.md',
        '?? docs/architecture/data-model.md',
        '',
      ].join('\n'),
    );
    expect(Object.keys(entries).filter((n) => n.startsWith('platform/.git/objects/pack/'))).toHaveLength(3);
    // A version 2 index (isomorphic-git reads no version 4), with no file times of the build machine (as zipped: git
    // status above wrote its own).
    const index = Buffer.from(entries['platform/.git/index']!);
    expect(index.readUInt32BE(4)).toBe(2);
    expect(index.readUInt32BE(12 + 8)).toBe(0);
    // Only the repository's own config: the demo's remote, no executable bit, nothing of the machine.
    const config = readFileSync(join(repo, '.git', 'config'), 'utf8');
    expect(git(repo, ['config', 'remote.origin.url']).trim()).toBe(DEMO_ORIGIN_URL);
    expect(git(repo, ['config', 'core.filemode']).trim()).toBe('false');
    expect(config).not.toMatch(/ignorecase|symlinks|longpaths|precomposeunicode|manyFiles/i);
    // No hooks, logs or other leftovers.
    expect(Object.keys(entries).filter((n) => /\/\.git\/(hooks|logs|info|description|COMMIT_EDITMSG|FETCH_HEAD|ORIG_HEAD)/.test(n))).toEqual([]);
  }, 120_000);
});
