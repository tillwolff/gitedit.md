// Thin wrapper around the git CLI. Every call passes -c overrides so the user's global git
// config (autocrlf, signing, hooks, fsmonitor, conflict style) cannot change the result.

import { spawnSync } from 'node:child_process';

const OVERRIDES = [
  'core.autocrlf=false',
  'core.safecrlf=false',
  'core.eol=lf',
  'core.fsmonitor=false',
  'core.longpaths=true',
  'core.quotepath=false',
  'core.hooksPath=.gitedit-fixture-no-hooks',
  'commit.gpgsign=false',
  'tag.gpgsign=false',
  'gc.auto=0',
  'maintenance.auto=false',
  'merge.conflictStyle=merge',
  'merge.renames=true',
  'diff.renames=true',
  'init.defaultBranch=main',
  'advice.detachedHead=false',
  'color.ui=false',
  'push.autoSetupRemote=false',
  'pull.rebase=false',
];

const BASE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
  LANG: 'C',
};

/**
 * Variables that point git at another repository. Run from a git hook or `git bisect run`, git exports some of them,
 * and `git init --bare` then re-initialised the repository being bisected (core.bare=true) instead of making the
 * fixture's remote. The fixture only ever works in the folders it is given.
 */
const REPOSITORY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];

/** `process.env` without {@link REPOSITORY_ENV} (any letter case: Windows environment names are not case sensitive). */
function cleanEnv() {
  const drop = new Set(REPOSITORY_ENV);
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.has(k.toUpperCase()) && !/^GIT_CONFIG_(KEY|VALUE)_\d+$/i.test(k)));
}

export function personEnv(author, authorAt, committer = author, committerAt = authorAt) {
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: authorAt.git,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
    GIT_COMMITTER_DATE: committerAt.git,
  };
}

/**
 * Run git and return stdout as a string (or Buffer with raw: true).
 * @param {string} cwd
 * @param {string[]} args
 * @param {{env?: object, input?: Buffer|string, allowFail?: boolean, raw?: boolean}} [o]
 */
export function git(cwd, args, o = {}) {
  const argv = [];
  for (const kv of OVERRIDES) argv.push('-c', kv);
  argv.push(...args);
  const t0 = process.env.FIXTURE_DEBUG ? Date.now() : 0;
  const r = spawnSync('git', argv, {
    cwd,
    env: { ...cleanEnv(), ...BASE_ENV, ...(o.env ?? {}) },
    input: o.input,
    maxBuffer: 1 << 30,
    windowsHide: true,
  });
  if (r.error) throw r.error;
  if (t0) process.stderr.write(`[git ${Date.now() - t0} ms] ${args.join(' ').slice(0, 120)}
`);
  if (r.status !== 0 && !o.allowFail) {
    const err = new Error(`git ${args.join(' ')} failed with exit code ${r.status}\n${r.stderr.toString('utf8')}`);
    err.status = r.status;
    throw err;
  }
  if (o.allowFail) return { status: r.status, stdout: r.stdout.toString('utf8'), stderr: r.stderr.toString('utf8') };
  return o.raw ? r.stdout : r.stdout.toString('utf8');
}

export function gitLines(cwd, args, o) {
  return git(cwd, args, o)
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l !== '');
}

/** NUL-separated output. */
export function gitZ(cwd, args, o) {
  return git(cwd, args, o).split('\0').filter((l) => l !== '');
}
