import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import * as fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { displayNameFor, globToRegExp, readWithLockRetry, repoIdFor } from '../src/host/host-api';
import { GitEditError } from '@gitedit/platform';
import { launcherScript, startAskpassServer } from '../src/host/askpass';
import { aiRuntimesDir } from '../src/host/ai-account-providers';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';

/** `sh` as git runs it: on PATH, else Git for Windows' own (`<git>/usr/bin/sh.exe`). */
async function shellPath(): Promise<string> {
  if (process.platform !== 'win32') return '/bin/sh';
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  for (let d = execPath; d !== dirname(d); d = dirname(d)) {
    const sh = resolve(d, 'usr/bin/sh.exe');
    if (existsSync(sh)) return sh;
  }
  return 'sh';
}
import { HOST_SCHEMA, validateHostCall } from '../src/host/validate';
import { askpassInvocation, runAskpassClient } from '../src/main/askpass-client';
import { createRepositoryFolderGrants } from '../src/main/folder-grants';
import { createRestartBudget, HOST_RESTART_LIMIT, HOST_RESTART_WINDOW_MS, inChunks } from '../src/main/host-restart';
import { createRecentRepositoryStore } from '../src/main/recent';
import {
  APP_ID,
  appIdFor,
  BETA_APP_ID,
  installerDownloadUrl,
  releaseChannelOf,
  STORE_APP_USER_MODEL_ID,
  STORE_EXECUTION_ALIAS,
  WEBSITE_URL,
} from '../src/shared/constants';
import { builderConfig, PRODUCT_NAMES, STORE_IDENTITY, storeConfig, updateInfoFiles } from '../scripts/release-channels.mjs';
import { tempDir } from './helpers';

/** What installer.nsh adds to electron-builder's finish page for the privacy policy (the update check, D-35). */
const PRIVACY_LINES =
  /\n\s*Function (OpenPrivacyPolicy|FinishPageShow)\n[\s\S]*?FunctionEnd|\n\s*!define (MUI_FINISHPAGE_TEXT|MUI_FINISHPAGE_TEXT_LARGE|MUI_FINISHPAGE_LINK|MUI_FINISHPAGE_LINK_LOCATION|MUI_PAGE_CUSTOMFUNCTION_SHOW)\b[^\n]*/g;

describe('restarting the host after a crash (B3)', () => {
  it('allows a few restarts a minute, then stops until the oldest is a minute old', () => {
    let now = 1_000_000;
    const budget = createRestartBudget({ now: () => now });
    for (let i = 0; i < HOST_RESTART_LIMIT; i++) {
      expect(budget.take()).toBe(true);
      now += 1000;
    }
    expect(budget.take()).toBe(false);
    now += HOST_RESTART_WINDOW_MS - HOST_RESTART_LIMIT * 1000;
    // The first restart is a minute old now: one more.
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(false);
  });

  it('splits the grants handed to a restarted host into calls the host takes', () => {
    expect(inChunks([], 2)).toEqual([]);
    expect(inChunks([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe('validateHostCall (schema-validated IPC, NFR-07)', () => {
  it('accepts well-formed calls, including omitted optional arguments', () => {
    expect(() => validateHostCall('fsReadFile', ['abc123', 'docs/a.md'])).not.toThrow();
    expect(() => validateHostCall('fsReadFile', ['abc123', 'docs/a.md', undefined])).not.toThrow();
    expect(() => validateHostCall('fsWalk', ['abc123', '', { cursor: null, limit: 10, ignore: ['**/node_modules/**'] }])).not.toThrow();
    expect(() => validateHostCall('gitCommit', ['abc123', 't1', { message: 'x', sign: 'config', only: ['docs/a.md'] }])).not.toThrow();
    expect(() => validateHostCall('gitResolve3', ['abc123', 'docs/a.md', { take: 'ours' }])).not.toThrow();
    expect(() => validateHostCall('gitConflictMarkerSizes', ['abc123', ['docs/a.md', 'b.md'], { signal: undefined }])).not.toThrow();
    expect(() => validateHostCall('answerCredentialRequest', ['r1', { accept: false }])).not.toThrow();
    expect(() => validateHostCall('cloneRepository', ['t1', 'https://github.com/acme/docs.git', 'C:/src/docs'])).not.toThrow();
    expect(() => validateHostCall('cloneRepository', ['t1', 'git@github.com:acme/docs.git', '/home/a/src/docs'])).not.toThrow();
    expect(() => validateHostCall('cloneRepository', ['t1', 'ssh://git@example.com:2222/docs.git', '/home/a/src/docs'])).not.toThrow();
    expect(() => validateHostCall('draftPut', [{ repoId: 'abc', path: 'docs/a.md', baseBlobOid: null, text: '', savedAt: 1 }])).not.toThrow();
    // FR-AI-27: who made the last edit travels with the draft.
    expect(() => validateHostCall('draftPut', [{ repoId: 'abc', path: 'docs/a.md', baseBlobOid: null, text: '', savedAt: 1, lastEditBy: 'ai' }])).not.toThrow();
    expect(() => validateHostCall('draftPut', [{ repoId: 'abc', path: 'docs/a.md', baseBlobOid: null, text: '', savedAt: 1, lastEditBy: 'robot' }])).toThrow(
      /lastEditBy must be one of you, ai/,
    );
  });

  it.each([
    ['a path escaping the worktree', 'fsReadFile', ['abc', '../etc/passwd'], 'OUTSIDE_WORKSPACE'],
    ['a drive path', 'fsReadFile', ['abc', 'C:/Windows'], 'OUTSIDE_WORKSPACE'],
    ['a backslash path', 'fsWriteFile', ['abc', 'docs\\a.md', new Uint8Array()], 'OUTSIDE_WORKSPACE'],
    ['the git dir', 'fsWriteFile', ['abc', '.git/hooks/pre-commit', new Uint8Array()], 'OUTSIDE_WORKSPACE'],
    ['a nested git dir alias', 'gitStage', ['abc', ['sub/GIT~1/config']], 'OUTSIDE_WORKSPACE'],
    ['a non-canonical path', 'fsStat', ['abc', './docs'], 'OUTSIDE_WORKSPACE'],
    ['a bad repo id', 'fsStat', ['../x', 'a.md'], 'INVALID_ARGUMENT'],
    ['text instead of bytes', 'fsWriteFile', ['abc', 'a.md', 'text'], 'INVALID_ARGUMENT'],
    ['an unknown option', 'fsRemove', ['abc', 'a.md', { force: true }], 'INVALID_ARGUMENT'],
    ['an option-like revision', 'gitReadBlob', ['abc', '--output=x', 'a.md'], 'INVALID_ARGUMENT'],
    ['a relative absolute path', 'openRepository', ['repo'], 'INVALID_ARGUMENT'],
    ['an ext:: clone source', 'cloneRepository', ['t1', 'ext::sh -c touch% /tmp/pwned', '/tmp/x'], 'INVALID_ARGUMENT'],
    ['an fd:: clone source', 'cloneRepository', ['t1', 'fd::3', '/tmp/x'], 'INVALID_ARGUMENT'],
    ['a file:// clone source', 'cloneRepository', ['t1', 'file:///C:/Users/a/secret-repo', 'C:/tmp/x'], 'INVALID_ARGUMENT'],
    ['a local path clone source', 'cloneRepository', ['t1', 'C:/Users/a/secret-repo', 'C:/tmp/x'], 'INVALID_ARGUMENT'],
    ['an option-like scp source', 'cloneRepository', ['t1', '-oProxyCommand@x:y', '/tmp/x'], 'INVALID_ARGUMENT'],
    ['too many arguments', 'gitSnapshot', ['abc', 'extra'], 'INVALID_ARGUMENT'],
    ['an unknown method', 'evalScript', ['1+1'], 'UNSUPPORTED'],
    ['a prototype key as method', 'constructor', [], 'UNSUPPORTED'],
    ['a main-only method from a renderer', 'readAsset', ['abc', 'worktree', 'a.png'], 'PERMISSION_DENIED'],
    ['a repository-folder grant from a renderer', 'allowRepositoryFolders', [['C:/Users/a']], 'PERMISSION_DENIED'],
    ['a git program from a renderer', 'setGitProgram', ['C:/Program Files/Git/cmd/git.exe'], 'PERMISSION_DENIED'],
    ['arguments to the git program state', 'gitProgram', ['C:/x/git.exe'], 'INVALID_ARGUMENT'],
    ['arguments to "use the git found automatically"', 'useAutomaticGit', ['C:/x/git.exe'], 'INVALID_ARGUMENT'],
    ['a bad credential answer', 'answerCredentialRequest', ['r1', { value: 1 }], 'INVALID_ARGUMENT'],
    ['a marker-size path outside the worktree', 'gitConflictMarkerSizes', ['abc', ['docs/a.md', '../b.md']], 'OUTSIDE_WORKSPACE'],
    ['marker-size paths that are no list', 'gitConflictMarkerSizes', ['abc', 'docs/a.md'], 'INVALID_ARGUMENT'],
    // #188: each argument shape the schema claims to check.
    ['a flag that is not true or false', 'fsMkdir', ['abc', 'docs', { recursive: 'yes' }], 'INVALID_ARGUMENT'],
    ['a negative byte limit', 'fsReadMany', ['abc', ['a.md'], { maxBytes: -1 }], 'INVALID_ARGUMENT'],
    ['a fractional page size', 'fsWalk', ['abc', '', { cursor: null, limit: 1.5 }], 'INVALID_ARGUMENT'],
    ['a page cursor that is no text', 'fsWalk', ['abc', '', { cursor: 42 }], 'INVALID_ARGUMENT'],
    ['a walk without its cursor', 'fsWalk', ['abc', '', {}], 'INVALID_ARGUMENT'],
    ['options that are a list', 'fsRemove', ['abc', 'a.md', [true]], 'INVALID_ARGUMENT'],
    ['a string with a NUL', 'gitStashPush', ['abc', 'Before\0pull'], 'INVALID_ARGUMENT'],
    ['app data over 16 MB', 'appDataSet', ['k', 'x'.repeat(16 * 1024 * 1024 + 1)], 'INVALID_ARGUMENT'],
    ['a stash that is no object id', 'gitStashPop', ['abc', 'HEAD~1'], 'INVALID_ARGUMENT'],
    ['an option-like object id', 'gitReadBlobs', ['abc', ['--all']], 'INVALID_ARGUMENT'],
    ['an option-like revision to merge', 'gitMerge', ['abc', 't1', '-X theirs'], 'INVALID_ARGUMENT'],
    ['a revision with a newline', 'gitResolve', ['abc', 'HEAD\nrm -rf'], 'INVALID_ARGUMENT'],
    ['an empty branch name', 'gitCreateBranch', ['abc', ''], 'INVALID_ARGUMENT'],
    ['a pull strategy git does not know', 'gitPull', ['abc', 't1', { strategy: 'octopus' }], 'INVALID_ARGUMENT'],
    ['an AbortSignal look-alike', 'fsReadFile', ['abc', 'a.md', { signal: { aborted: false } }], 'INVALID_ARGUMENT'],
    ['a task id over 256 characters', 'taskCancel', ['t'.repeat(257)], 'INVALID_ARGUMENT'],
    ['a git config key that can hold secrets', 'gitConfig', ['abc', 'http.extraHeader'], 'INVALID_ARGUMENT'],
    ['an image address that is no URL', 'downloadImage', ['https://'], 'INVALID_ARGUMENT'],
    ['an image address with a user name', 'downloadImage', ['https://user:pw@img.example/a.png'], 'INVALID_ARGUMENT'],
    ['an image address on the disk', 'downloadImage', ['file:///etc/passwd'], 'INVALID_ARGUMENT'],
    ['an image address with a space', 'downloadImage', ['https://img.example/a b.png'], 'INVALID_ARGUMENT'],
    ['a conflict resolution that is no object', 'gitResolve3', ['abc', 'a.md', 'ours'], 'INVALID_ARGUMENT'],
    ['a conflict resolution with text instead of bytes', 'gitResolve3', ['abc', 'a.md', { content: 'text' }], 'INVALID_ARGUMENT'],
    ['a conflict resolution that keeps the file deleted "false"', 'gitResolve3', ['abc', 'a.md', { delete: false }], 'INVALID_ARGUMENT'],
    ['a conflict resolution taking two sides', 'gitResolve3', ['abc', 'a.md', { take: 'ours', content: new Uint8Array() }], 'INVALID_ARGUMENT'],
    ['a credential answer that is no object', 'answerCredentialRequest', ['r1', null], 'INVALID_ARGUMENT'],
    ['a credential answer that both answers and cancels', 'answerCredentialRequest', ['r1', { value: 'pw', cancel: true }], 'INVALID_ARGUMENT'],
    ['a draft with a base that is no object id', 'draftPut', [{ repoId: 'abc', path: 'a.md', baseBlobOid: 'HEAD', text: '', savedAt: 1 }], 'INVALID_ARGUMENT'],
    ['a draft whose text is no text', 'draftPut', [{ repoId: 'abc', path: 'a.md', baseBlobOid: null, text: 42, savedAt: 1 }], 'INVALID_ARGUMENT'],
    ['a draft inside the git dir', 'draftPut', [{ repoId: 'abc', path: '.git/config', baseBlobOid: null, text: '', savedAt: 1 }], 'OUTSIDE_WORKSPACE'],
    ['a draft without its time', 'draftPut', [{ repoId: 'abc', path: 'a.md', baseBlobOid: null, text: '' }], 'INVALID_ARGUMENT'],
    ['a signing setting that is neither a flag nor "config"', 'gitCommit', ['abc', 't1', { message: 'x', sign: 'always' }], 'INVALID_ARGUMENT'],
    ['a commit of a path inside the git dir', 'gitCommit', ['abc', 't1', { message: 'x', only: ['.git/HEAD'] }], 'OUTSIDE_WORKSPACE'],
    ['a recorded move into the git dir', 'gitRecordMoves', ['abc', [{ from: 'a.md', to: '.git/a.md' }]], 'OUTSIDE_WORKSPACE'],
    ['a picked file named by a relative path', 'readPickedFile', [{ path: 'photo.png' }], 'INVALID_ARGUMENT'],
    ['a dictionary outside the catalogue', 'dictionaryInstall', ['xx-EVIL', 't1'], 'INVALID_ARGUMENT'],
    ['an AI file search outside the repository', 'aiSearchFiles', ['abc', 'deploy', { folder: '../x', limit: 10 }], 'OUTSIDE_WORKSPACE'],
    ['an AI file search over 1000 results', 'aiSearchFiles', ['abc', 'deploy', { folder: null, limit: 1001 }], 'INVALID_ARGUMENT'],
    [
      'an MCP window state with a relative repository path',
      'mcpPublish',
      [{ repository: { name: 'r', absPath: 'r', docsRoots: [] }, access: 'read', wholeRepository: false, approvals: [] }],
      'INVALID_ARGUMENT',
    ],
    [
      'an MCP access level the app does not offer',
      'mcpPublish',
      [{ repository: { name: 'r', absPath: '/r', docsRoots: [] }, access: 'admin', wholeRepository: false, approvals: [] }],
      'INVALID_ARGUMENT',
    ],
    ['an MCP answer that is no object', 'mcpRespond', ['k', 'ok'], 'INVALID_ARGUMENT'],
    ['an MCP answer with a list as result', 'mcpRespond', ['k', { ok: [] }], 'INVALID_ARGUMENT'],
    ['an MCP answer that is both a result and an error', 'mcpRespond', ['k', { ok: {}, error: 'x' }], 'INVALID_ARGUMENT'],
  ])('rejects %s', (_name, method, args, code) => {
    expect(() => validateHostCall(method as string, args as unknown[])).toThrowError(expect.objectContaining({ code }));
  });

  it('lets main call main-only methods', () => {
    expect(() => validateHostCall('readAsset', ['abc', 'worktree', 'a.png'], { fromMain: true })).not.toThrow();
    expect(() => validateHostCall('allowRepositoryFolders', [['C:/Users/a/docs', '/home/a/docs']], { fromMain: true })).not.toThrow();
    expect(() => validateHostCall('allowRepositoryFolders', [['Users/a']], { fromMain: true })).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
    );
    expect(() => validateHostCall('setGitProgram', ['C:\\Program Files\\Git\\cmd\\git.exe'], { fromMain: true })).not.toThrow();
    expect(() => validateHostCall('setGitProgram', ['/usr/bin/git'], { fromMain: true })).not.toThrow();
    for (const bad of [['git'], ['bin/git'], [''], [42], ['/usr/bin/git\0'], ['/usr/bin/git', 'extra'], []]) {
      expect(() => validateHostCall('setGitProgram', bad, { fromMain: true })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('accepts every other shape the schema allows (#188)', () => {
    const ok = (method: string, args: unknown[], o?: { fromMain?: boolean }) => expect(() => validateHostCall(method, args, o)).not.toThrow();
    ok('gitResolve3', ['abc', 'a.md', { content: new Uint8Array([1]) }]);
    ok('gitResolve3', ['abc', 'a.md', { delete: true }]);
    ok('answerCredentialRequest', ['r1', { value: 'pw' }]);
    ok('answerCredentialRequest', ['r1', { cancel: true }]);
    ok('gitCommit', ['abc', 't1', { message: 'x', sign: true, signal: new AbortController().signal }]);
    ok('fsWriteFile', ['abc', 'a.md', new Uint8Array(), { ifMtime: null }]);
    ok('draftPut', [{ repoId: 'abc', path: 'a.md', baseBlobOid: 'a'.repeat(40), text: 'x', savedAt: 1, mode: 'source', history: '[]' }]);
    ok('downloadImage', ['https://img.example/a.png?size=2']);
    ok('aiSearchFiles', ['abc', 'deploy', { folder: null, limit: 10 }]);
    ok('aiSearchFiles', ['abc', 'deploy', { folder: 'docs', limit: 10 }]);
    ok('mcpPublish', [null]);
    ok('mcpPublish', [{ repository: { name: 'r', absPath: 'C:\\r', docsRoots: ['docs'] }, access: 'edit', wholeRepository: true, approvals: ['write'] }]);
    ok('mcpRespond', ['k', { ok: { content: [] } }]);
    ok('mcpRespond', ['k', { error: 'Refused' }]);
    // Main signs in to GitHub and out again (FR-REPO-03): a token with its login, or nothing.
    ok('githubUseAccount', [{ token: 'ghp_x', login: 'octo' }], { fromMain: true });
    ok('githubUseAccount', [null], { fromMain: true });
    for (const bad of [[{ token: 'ghp_x' }], [{ token: 'ghp_x', login: 'octo', scope: 'repo' }], ['ghp_x'], [{ token: '', login: 'octo' }]])
      expect(() => validateHostCall('githubUseAccount', bad, { fromMain: true })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => validateHostCall('githubUseAccount', [null])).toThrowError(expect.objectContaining({ code: 'PERMISSION_DENIED' }));
  });

  it('lets every connection read the git program and go back to the git found automatically', () => {
    expect(() => validateHostCall('gitProgram', [])).not.toThrow();
    expect(() => validateHostCall('useAutomaticGit', [])).not.toThrow();
  });

  it('has a schema for every HostApi method the proxies use', async () => {
    const src = await readFile(join(import.meta.dirname, '../../../packages/platform-electron/src/renderer/proxies.ts'), 'utf8');
    const used = new Set([...src.matchAll(/\br\.(\w+)\(/g)].map((m) => m[1]!));
    for (const m of used) expect(Object.keys(HOST_SCHEMA)).toContain(m);
  });
});

describe('host helpers', () => {
  it('repoIdFor is stable, URL-host safe and case-insensitive where the OS is', () => {
    const a = repoIdFor('C:/src/platform');
    expect(a).toMatch(/^[0-9a-f]{20}$/);
    expect(repoIdFor('C:/src/platform/')).toBe(a);
  });

  it.runIf(process.platform === 'win32')('repoIdFor ignores case and separators on Windows', () => {
    expect(repoIdFor('c:\\SRC\\platform')).toBe(repoIdFor('C:/src/platform'));
  });

  it('globToRegExp follows picomatch for **, * and ?', () => {
    const nm = globToRegExp('**/node_modules/**');
    expect(nm.test('node_modules/x')).toBe(true);
    expect(nm.test('a/b/node_modules/x/y')).toBe(true);
    expect(nm.test('a/node_modules_x/y')).toBe(false);
    expect(globToRegExp('docs/*.md').test('docs/a.md')).toBe(true);
    expect(globToRegExp('docs/*.md').test('docs/x/a.md')).toBe(false);
    expect(globToRegExp('a?.md').test('ab.md')).toBe(true);
    expect(globToRegExp('a.(md)').test('a.(md)')).toBe(true);
  });

  it('displayNameFor uses owner/name from the origin, else the folder', () => {
    expect(displayNameFor('git@github.com:acme/platform.git', '/x/y')).toBe('acme/platform');
    expect(displayNameFor('https://gitlab.example.com/group/docs.git', '/x/y')).toBe('group/docs');
    expect(displayNameFor('C:/fx/remotes/acme/platform.git', '/x/y')).toBe('acme/platform');
    // Host and path only: no user name, and never a password or token, whoever calls (NFR-07).
    expect(displayNameFor('https://git.example.com/handbook.git', '/x/y')).toBe('git.example.com/handbook');
    expect(displayNameFor('ssh://maria@git.example.com/handbook.git', '/x/y')).toBe('git.example.com/handbook');
    expect(displayNameFor('ssh://git@github.com/acme/platform.git', '/x/y')).toBe('acme/platform');
    expect(displayNameFor('maria@git.example.com:docs/handbook.git', '/x/y')).toBe('docs/handbook');
    expect(displayNameFor('https://maria:SECRET@git.example.com/handbook.git', '/x/y')).toBe('git.example.com/handbook');
    expect(displayNameFor('https://SECRET@git.example.com/handbook.git', '/x/y')).toBe('git.example.com/handbook');
    expect(displayNameFor('ssh://maria:SECRET@git.example.com/handbook.git', '/x/y')).toBe('git.example.com/handbook');
    expect(displayNameFor('https:\\\\maria:SECRET@git.example.com\\handbook.git', '/x/y')).toBe('git.example.com/handbook');
    expect(displayNameFor('https://git.example.com/a@b/handbook.git', '/x/y')).toBe('a@b/handbook');
    expect(displayNameFor(null, 'C:\\src\\handbook\\')).toBe('handbook');
    expect(displayNameFor(null, '\\\\server\\share\\handbook')).toBe('handbook');
    // On Linux and macOS a backslash belongs to the folder's name.
    expect(displayNameFor(null, '/home/u/notes\\2026')).toBe('notes\\2026');
    expect(displayNameFor(null, '/home/u/handbook/')).toBe('handbook');
  });
  it('readWithLockRetry reads a file another program still holds again, a little later (FR-REPO-09)', async () => {
    // An image editor or a sync client still writing the image when the watcher reported it: a Windows sharing violation.
    const busy = new GitEditError('IO_ERROR', 'in use', { retryable: true, details: { errno: 'EBUSY' } });
    let n = 0;
    const read = async () => {
      if (++n < 3) throw n === 1 ? busy : new GitEditError('PERMISSION_DENIED', 'EPERM', { details: { errno: 'EPERM' } });
      return 'bytes';
    };
    expect(await readWithLockRetry(read, { delays: [1, 1, 1], windows: true })).toBe('bytes');
    expect(n).toBe(3);
    // Elsewhere a permission error is one; a missing file is never retried; the last failure goes through.
    n = 0;
    await expect(readWithLockRetry(read, { delays: [1, 1, 1], windows: false })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(n).toBe(2);
    let missing = 0;
    const gone = async () => {
      missing++;
      throw new GitEditError('NOT_FOUND', 'gone');
    };
    await expect(readWithLockRetry(gone, { delays: [1, 1] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(missing).toBe(1);
    let held = 0;
    const always = async () => {
      held++;
      throw busy;
    };
    await expect(readWithLockRetry(always, { delays: [1, 1] })).rejects.toBe(busy);
    expect(held).toBe(3);
    // No permission (EACCES) and other failures (a full file table) fail at once, also on Windows.
    for (const err of [
      new GitEditError('PERMISSION_DENIED', 'EACCES', { details: { errno: 'EACCES' } }),
      new GitEditError('IO_ERROR', 'EMFILE', { retryable: true, details: { errno: 'EMFILE' } }),
    ]) {
      let tries = 0;
      const denied = async () => {
        tries++;
        throw err;
      };
      await expect(readWithLockRetry(denied, { delays: [1, 1], windows: true })).rejects.toBe(err);
      expect(tries).toBe(1);
    }
  });
});

describe('askpass', () => {
  it('server: answers a client with the right token, refuses unknown tokens and malformed lines', async () => {
    const t = await tempDir('gda-');
    const server = await startAskpassServer({ dir: t.dir, nodePath: process.execPath });
    const reg = server.register({ onCredentialRequest: async (r) => (r.field === 'username' ? 'bob' : null) });
    const runClient = (env: Record<string, string>, prompt: string) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const child = spawn(process.execPath, [env['GITEDIT_ASKPASS_MAIN']!, prompt], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        child.stdout.on('data', (d: Buffer) => (out += d.toString()));
        child.on('close', (code) => done({ code, out }));
      });
    try {
      expect(await runClient(reg.env, "Username for 'https://github.com':")).toEqual({ code: 0, out: 'bob\n' });
      expect((await runClient(reg.env, "Password for 'https://bob@github.com':")).code).toBe(1);
      expect((await runClient({ ...reg.env, GITEDIT_ASKPASS_TOKEN: 'forged' }, "Username for 'https://github.com':")).code).toBe(1);
      reg.dispose();
      expect((await runClient(reg.env, "Username for 'https://github.com':")).code).toBe(1);
      expect(await readFile(join(t.dir, 'askpass.sh'), 'utf8')).toContain('ELECTRON_RUN_AS_NODE=1');
    } finally {
      await server.close();
      await t.cleanup();
    }
  });

  it('launcher: passes the first non-blank output line (packaged Electron prints a stray CRLF first) and the exit code', async () => {
    const t = await tempDir('gdl-');
    try {
      const { writeFile: write } = await import('node:fs/promises');
      const launcher = join(t.dir, 'askpass.sh');
      await write(launcher, launcherScript());
      const fake = join(t.dir, 'fake-client.cjs');
      await write(fake, "process.stdout.write(process.argv[2] === 'no' ? '\\r\\n' : '\\r\\n  p w \\r\\n'); process.exit(process.argv[2] === 'no' ? 1 : 0);");
      const sh = await shellPath();
      const run = (arg: string) =>
        new Promise<{ code: number | null; out: string }>((done) => {
          // PATH holds only Node: the launcher must not need `tr`/`sed`, which Git for Windows' `sh` often cannot find.
          const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
          const env = { ...base, PATH: dirname(process.execPath), GITEDIT_ASKPASS_NODE: process.execPath, GITEDIT_ASKPASS_MAIN: fake };
          const child = spawn(sh, [launcher, arg], { env, stdio: ['ignore', 'pipe', 'ignore'] });
          let out = '';
          child.stdout.on('data', (d: Buffer) => (out += d.toString()));
          child.on('close', (code) => done({ code, out }));
        });
      expect(await run('yes')).toEqual({ code: 0, out: '  p w \n' });
      expect((await run('no')).code).toBe(1);
    } finally {
      await t.cleanup();
    }
  });

  // Opt-in: GITEDIT_PACKAGED_EXE=apps/desktop/release/win-unpacked/GitEdit.md.exe (after `pnpm --filter @gitedit/desktop package:dir`).
  const packagedExe = process.env['GITEDIT_PACKAGED_EXE'];
  it.skipIf(!packagedExe)(
    'packaged binary (RunAsNode fuse off) answers through the launcher like git runs it',
    async () => {
      const t = await tempDir('gdk-');
      const server = await startAskpassServer({ dir: t.dir, nodePath: resolve(packagedExe!) });
      const reg = server.register({ onCredentialRequest: async () => 'alice' });
      try {
        const sh = await shellPath();
        const r = await new Promise<{ code: number | null; out: string }>((done) => {
          const c = spawn(sh, [reg.env['GIT_ASKPASS']!, "Username for 'https://example.com':"], {
            env: { ...process.env, ...reg.env },
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          let out = '';
          c.stdout.on('data', (d: Buffer) => (out += d.toString()));
          c.on('close', (code) => done({ code, out }));
        });
        expect(r).toEqual({ code: 0, out: 'alice\n' });
      } finally {
        await server.close();
        await t.cleanup();
      }
    },
    30_000,
  );

  it('main recognises the packaged-app askpass invocation and speaks the same protocol', async () => {
    const env = { GITEDIT_ASKPASS_MAIN: '/ud/askpass/askpass-main.cjs', GITEDIT_ASKPASS_PIPE: '/tmp/p' };
    expect(askpassInvocation(['GitEdit.exe', '/ud/askpass/askpass-main.cjs', 'Username for x:'], env)).toEqual({ prompt: 'Username for x:' });
    expect(askpassInvocation(['GitEdit.exe', '.'], env)).toBeNull();
    expect(askpassInvocation(['GitEdit.exe', '/ud/askpass/askpass-main.cjs'], {})).toBeNull();

    const t = await tempDir('gdb-');
    const server = await startAskpassServer({ dir: t.dir, nodePath: process.execPath });
    const reg = server.register({ onPassphrase: async () => 'pw' });
    try {
      const writes: string[] = [];
      const orig = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string, cb?: () => void) => {
        writes.push(String(chunk));
        cb?.();
        return true;
      }) as typeof process.stdout.write;
      const code = await new Promise<number>((done) => runAskpassClient("Enter passphrase for key '/home/u/.ssh/id_ed25519':", { ...reg.env }, done)).finally(
        () => {
          process.stdout.write = orig;
        },
      );
      expect(code).toBe(0);
      expect(writes.join('')).toBe('pw\n');
    } finally {
      await server.close();
      await t.cleanup();
    }
  });
});

describe('recent repositories (main)', () => {
  it('keeps the newest first, deduplicates and persists', async () => {
    const t = await tempDir('gdr-');
    try {
      let n = 0;
      const store = createRecentRepositoryStore(join(t.dir, 'recent.json'), { max: 2, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++)) });
      await store.touch('/r/a', 'a');
      await store.touch('/r/b', 'b');
      await store.touch('/r/a', 'a2');
      await store.touch('/r/c', 'c');
      expect((await store.list()).map((r) => r.title)).toEqual(['c', 'a2']);
      const again = createRecentRepositoryStore(join(t.dir, 'recent.json'));
      expect((await again.list()).map((r) => r.absPath)).toEqual(['/r/c', '/r/a']);
      await again.remove('/r/c');
      expect((await again.list()).map((r) => r.absPath)).toEqual(['/r/a']);
    } finally {
      await t.cleanup();
    }
  });
});

describe('repository folder grants (main, NFR-07)', () => {
  const setup = (recentPaths: readonly string[] = []) => {
    const granted: string[] = [];
    const asked: string[] = [];
    const state = { answer: false };
    const grants = createRepositoryFolderGrants({
      // The host discovers the repository root above a granted `…/sub` folder.
      allowInHost: async (paths) => (granted.push(...paths), paths.filter((p) => p.endsWith('sub')).map((p) => dirname(p))),
      recent: { list: async () => recentPaths.map((absPath) => ({ absPath, title: 't', lastOpenedAt: '2026-01-01T00:00:00.000Z' })) },
    });
    const ask = async (p: string, purpose: string) => (asked.push(`${purpose} ${p}`), state.answer);
    return { grants, granted, asked, ask, state };
  };
  const repo = resolve('/r/repo');

  it('grants dialog results and the repository roots above them without asking', async () => {
    const t = setup();
    // The roots come back: a launch path inside a repository finds that repository's window (and is not confirmed).
    expect(await t.grants.grant([resolve(repo, 'sub')])).toEqual([repo]);
    expect(t.grants.isTrusted(repo)).toBe(true);
    expect(await t.grants.confirm(repo, 'open', t.ask)).toBe(true);
    expect(t.asked).toEqual([]);
    expect(t.granted).toEqual([resolve(repo, 'sub'), repo]);
  });

  it('grants every folder again in a restarted host (B3)', async () => {
    const t = setup();
    await t.grants.regrant();
    // Nothing granted yet: the new host is not asked.
    expect(t.granted).toEqual([]);
    await t.grants.grant([resolve(repo, 'sub')]);
    t.state.answer = true;
    const other = resolve('/home/a/notes');
    expect(await t.grants.confirm(other, 'open', t.ask)).toBe(true);
    t.granted.length = 0;
    await t.grants.regrant();
    expect(t.granted).toEqual([resolve(repo, 'sub'), other]);
  });

  it('grants them again in parts the host takes (at most 100 a call, B3)', async () => {
    const calls: number[] = [];
    const grants = createRepositoryFolderGrants({ allowInHost: async (paths) => (calls.push(paths.length), []), recent: { list: async () => [] } });
    await grants.grant(Array.from({ length: 150 }, (_, i) => resolve(`/r/repo-${i}`)));
    calls.length = 0;
    await grants.regrant();
    expect(calls).toEqual([100, 50]);
  });

  it('asks about any other path; declining grants nothing, allowing grants and trusts it', async () => {
    const t = setup();
    const home = resolve('/home/a');
    expect(await t.grants.confirm(home, 'init', t.ask)).toBe(false);
    expect(t.granted).toEqual([]);
    expect(t.grants.isTrusted(home)).toBe(false);
    t.state.answer = true;
    expect(await t.grants.confirm(home, 'open', t.ask)).toBe(true);
    expect(t.granted).toEqual([home]);
    expect(t.grants.isTrusted(home)).toBe(true);
    expect(t.asked).toEqual([`init ${home}`, `open ${home}`]);
  });

  it("trusts launch paths, main's recent list (for opening) and new folders inside a picked clone parent", async () => {
    const recentRepo = resolve('/r/recent');
    const t = setup([recentRepo]);
    // The recent list is a reason to open, not to create a repository.
    expect(await t.grants.confirm(recentRepo, 'init', t.ask)).toBe(false);
    expect(t.asked).toEqual([`init ${recentRepo}`]);
    t.grants.trust([resolve('/r/launch')]);
    expect(await t.grants.confirm(resolve('/r/launch'), 'open', t.ask)).toBe(true);
    expect(await t.grants.confirm(recentRepo, 'open', t.ask)).toBe(true);
    t.grants.allowCloneParent(resolve('/src'));
    expect(await t.grants.confirm(resolve('/src/platform'), 'clone', t.ask)).toBe(true);
    expect(t.asked).toHaveLength(1);
    // Only a new folder directly inside the parent, and only for cloning.
    expect(await t.grants.confirm(resolve('/src/a/b'), 'clone', t.ask)).toBe(false);
    expect(await t.grants.confirm(resolve('/src/platform2'), 'open', t.ask)).toBe(false);
    expect(t.asked).toHaveLength(3);
    expect(t.granted).toEqual([resolve('/r/launch'), recentRepo, resolve('/src/platform')]);
  });

  it.runIf(process.platform === 'win32')('trusts a launch path given as an 8.3 short name for the long root git reports, without asking', async () => {
    const d = await tempDir();
    try {
      const long = join(d.dir, 'A Long Repository Folder');
      await mkdir(long);
      const script = `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${long.replace(/'/g, "''")}').ShortPath`;
      const short = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true }).trim();
      const t = setup();
      t.grants.trust([short]);
      expect(await t.grants.confirm(long, 'open', t.ask)).toBe(true);
      expect(t.asked).toEqual([]);
    } finally {
      await d.cleanup();
    }
  });

  it('rejects relative paths and unknown purposes', async () => {
    const t = setup();
    await expect(t.grants.confirm('repo', 'open', t.ask)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(t.grants.confirm(repo, 'delete' as 'open', t.ask)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(t.asked).toEqual([]);
  });

  // Windows signs in to a network share as soon as a path on it is opened, a realpath in main included.
  it.runIf(process.platform === 'win32')('looks up a share the renderer names only once main trusts that spelling or the user allowed it', async () => {
    const realpath = fs.realpathSync.native;
    const looked: string[] = [];
    // A share is never contacted here: each of its paths counts as missing.
    const spy = vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => {
      if (!/^[\\/]{2}/.test(String(p))) return realpath(p);
      looked.push(String(p));
      throw Object.assign(new Error(`ENOENT: ${String(p)}`), { code: 'ENOENT' });
    }) as typeof realpath);
    try {
      const t = setup([String.raw`\\nas\docs\handbook`]);
      const attacker = String.raw`\\attacker\share\repo`;
      // Regression: the trust check and the recent list resolved the share before the user was asked.
      expect(t.grants.isTrusted(attacker)).toBe(false);
      expect(await t.grants.confirm(attacker, 'open', t.ask)).toBe(false);
      expect(await t.grants.confirm('//attacker/share/new', 'clone', t.ask)).toBe(false);
      expect(t.asked).toEqual([`open ${attacker}`, String.raw`clone \\attacker\share\new`]);
      expect(looked).toEqual([]);
      // Shares main trusts by their spelling: the recent list, a picked clone parent, a confirmed folder.
      expect(await t.grants.confirm('//NAS/docs/handbook', 'open', t.ask)).toBe(true);
      t.grants.allowCloneParent(String.raw`\\nas\src`);
      expect(await t.grants.confirm(String.raw`\\nas\src\platform`, 'clone', t.ask)).toBe(true);
      t.state.answer = true;
      expect(await t.grants.confirm(attacker, 'open', t.ask)).toBe(true);
      expect(t.grants.isTrusted(String.raw`\\?\UNC\attacker\share\repo`)).toBe(true);
      expect(t.asked).toHaveLength(3);
      expect(t.granted).toEqual([String.raw`\\NAS\docs\handbook`, String.raw`\\nas\src\platform`, attacker]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Windows installer (electron-builder.yml)', () => {
  const config = () => readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8');

  it('uses the AppUserModelID main sets as appId, so the running app groups with pinned shortcuts', async () => {
    expect((await config()).match(/^appId: (.+)$/m)?.[1]).toBe(APP_ID);
  });

  it('publishes the update feed on the website the app links to (D-35)', async () => {
    const publish = (await config()).match(/^publish:\n {2}provider: (.+)\n {2}url: (.+)$/m);
    expect(publish?.[1]).toBe('generic');
    expect(publish?.[2]).toBe(`${WEBSITE_URL}/updates`);
  });

  it('asks the bucket for one range per request, so differential Windows updates do not fall back to the full installer', async () => {
    // The bucket answers multi-range requests with 416 (found testing the update on Windows).
    expect((await config()).match(/^publish:\n(?: {2}.+\n)*? {2}useMultipleRangeRequest: (.+)$/m)?.[1]).toBe('false');
  });

  it('installs the native file watcher for every architecture an installer contains', async () => {
    // The arm64 app of the Windows installer shipped with only the x64 @parcel/watcher binary: pnpm installs the
    // per-CPU packages of the build machine alone unless `supportedArchitectures` lists the others.
    const targeted = new Set([...(await config()).matchAll(/^ {6}arch: \[(.+)\]$/gm)].flatMap((m) => m[1]!.split(/,\s*/)));
    const workspace = await readFile(new URL('../../../pnpm-workspace.yaml', import.meta.url), 'utf8');
    const cpu = workspace.match(/^supportedArchitectures:\n(?: {2}.+\n)*? {2}cpu: \[(.+)\]$/m)?.[1]?.split(/,\s*/) ?? [];
    expect([...targeted].sort()).toEqual(['arm64', 'x64']);
    for (const arch of targeted) expect(cpu).toContain(arch);
  });

  it('ships only the native file watcher as node_modules; the bundled GitHub Copilot SDK stays out (D-42)', async () => {
    // electron-builder packs the production tree of "dependencies" into app.asar. With the Copilot SDK listed there, the
    // installer carried the SDK, zod, vscode-jsonrpc, koffi and koffi's native FFI binaries (@koromix/koffi-<os>-<arch>),
    // none of them ever loaded: dist/host bundles the SDK and stubs its koffi import.
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, Record<string, string>>;
    expect(Object.keys(pkg['dependencies'] ?? {})).toEqual(['@parcel/watcher']);
    // Exact, as the Copilot runtime GitEdit downloads is pinned to it (scripts/ai-runtimes.mjs).
    expect(pkg['devDependencies']?.['@github/copilot-sdk']).toMatch(/^\d+\.\d+\.\d+$/);
    const files = (await config()).match(/^files:\n((?: {2}.*\n)+)/m)?.[1] ?? '';
    for (const name of ['@github', 'koffi', '@koromix']) expect(files).toContain(`  - '!**/node_modules/${name}/**'\n`);
  });

  it('keeps the shortcuts and the taskbar pin when installing over an older version', async () => {
    const include = (await config()).match(/^ {2}include: (.+)$/m)?.[1];
    expect(include).toBe('build/installer.nsh');
    const nsh = await readFile(new URL(`../${include}`, import.meta.url), 'utf8');
    expect(nsh).toMatch(/!macro customPageAfterChangeDir\s+!ifdef allowToChangeInstallationDirectory\s+!undef allowToChangeInstallationDirectory/);
  });

  it('removes the AI runtimes it downloaded on uninstall, but not when a new version is installed over it (D-42)', async () => {
    const nsh = await readFile(new URL('../build/installer.nsh', import.meta.url), 'utf8');
    const macro = nsh.match(/^!macro customUnInstall\n([\s\S]*?)\n!macroend$/m)?.[1] ?? '';
    expect(macro).toMatch(/^\s*\$\{ifNot\} \$\{isUpdated\}/);
    expect(macro).toContain('RMDir /r "$LOCALAPPDATA\\${APP_PACKAGE_NAME}\\ai\\runtimes"');
    expect(macro).toContain('RMDir /r "$LOCALAPPDATA\\${APP_PACKAGE_NAME}\\ai\\cache"');
    // Nothing else of %LOCALAPPDATA% is removed recursively (electron-updater's cache, other apps); the parents only
    // when empty (no /r), the scope folder named after the package's scope.
    expect([...macro.matchAll(/RMDir \/r "([^"]+)"/g)].map((m) => m[1])).toHaveLength(2);
    const pkgName = (JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { name: string }).name;
    expect(macro).toContain(`RMDir "$LOCALAPPDATA\\${pkgName.split('/')[0]}"`);
    // The folder the host downloads into is the same: %APPDATA%\<package name> mapped to %LOCALAPPDATA%.
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { name: string };
    const env = { APPDATA: 'C:\\Users\\a\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' };
    const userData = `${env.APPDATA}\\${pkg.name.replace(/\//g, '\\')}`;
    expect(aiRuntimesDir({ platform: 'win32', env, userDataDir: userData })).toBe(`${env.LOCALAPPDATA}\\${pkg.name.replace(/\//g, '\\')}\\ai\\runtimes`);
    // The uninstaller only knows these folders by APP_PACKAGE_NAME: electron-builder must still define it.
    const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
    const nsis = await readFile(join(dirname(builder.resolve('app-builder-lib/package.json')), 'out/targets/nsis/NsisTarget.js'), 'utf8');
    expect(nsis).toContain('APP_PACKAGE_NAME:');
  });

  it('closes the installer when Finish starts the app, on the finish page electron-builder would build', async () => {
    // Finish with "Run GitEdit.md" checked froze the installer's last page until the app had started (seconds on the
    // first start after an install). The include hides the window first; apart from that it must stay electron-builder's
    // own page, so an electron-builder update that changes how the page starts the app shows up here.
    const nsh = await readFile(new URL('../build/installer.nsh', import.meta.url), 'utf8');
    const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
    const template = await readFile(join(dirname(builder.resolve('app-builder-lib/package.json')), 'templates/nsis/assistedInstaller.nsh'), 'utf8');
    const lines = (block: string | undefined) =>
      (block ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '' && !l.startsWith('#'));
    // NSIS comments (`;`) and the privacy policy's lines (next test) aside.
    const ours = lines(nsh.match(/^!macro customFinishPage\n([\s\S]*?)\n!macroend$/m)?.[1]?.replace(PRIVACY_LINES, '')).filter((l) => !l.startsWith(';'));
    const theirs = lines(template.match(/!ifmacrodef customFinishPage\n\s*!insertmacro customFinishPage\n\s*!else\n([\s\S]*?)\n\s*!endif\n!else\n/)?.[1]);
    expect(theirs).toContain('Function StartApp');
    expect(ours).toEqual(theirs.toSpliced(theirs.indexOf('Function StartApp') + 1, 0, 'HideWindow'));
  });

  it('shows the privacy policy on the finish page, opened as the signed-in user', async () => {
    // Signed software that sends data to a system the user did not choose (the update check, D-35) must show its privacy
    // policy during installation and say how to turn that off.
    const nsh = await readFile(new URL('../build/installer.nsh', import.meta.url), 'utf8');
    const macro = nsh.match(/^!macro customFinishPage\n([\s\S]*?)\n!macroend$/m)?.[1] ?? '';
    expect(macro).toContain('!define MUI_FINISHPAGE_LINK_LOCATION "https://gitedit.md/privacy"');
    expect(macro).toMatch(/!define MUI_FINISHPAGE_TEXT ".*checks gitedit\.md for new versions\. You can turn this off in Settings › Updates\."/);
    // MUI's own link handler (ExecShell) would start the browser as administrator after an install for all users.
    expect(macro).toContain('!define MUI_PAGE_CUSTOMFUNCTION_SHOW FinishPageShow');
    expect(macro).toMatch(/Function FinishPageShow\s+\$\{NSD_OnClick\} \$mui\.FinishPage\.Link OpenPrivacyPolicy\s+FunctionEnd/);
    expect(macro).toMatch(/Function OpenPrivacyPolicy\s+\$\{StdUtils\.ExecShellAsUser\} \$0 "https:\/\/gitedit\.md\/privacy" "open" ""\s+FunctionEnd/);
    // The functions follow the page, which declares $mui.FinishPage.Link (makensis runs with -WX).
    expect(macro.indexOf('!insertmacro MUI_PAGE_FINISH')).toBeLessThan(macro.indexOf('Function FinishPageShow'));
  });
});

describe('release channels (D-41, scripts/release-channels.mjs)', () => {
  it('knows the channel of every version, and the AppUserModelID each channel runs with', () => {
    expect(releaseChannelOf('0.10.1')).toBe('production');
    expect(releaseChannelOf('0.11.0-beta.3')).toBe('beta');
    for (const other of ['0.11.0-beta', '0.11.0-alpha.1', '0.11.0-beta.3+x', '']) expect(releaseChannelOf(other)).toBe('production');
    expect(appIdFor('production')).toBe(APP_ID);
    expect(appIdFor('beta')).toBe(BETA_APP_ID);
    expect(BETA_APP_ID).not.toBe(APP_ID);
  });

  it("links each channel's installer of a version on the website, for installing an update by hand (D-35)", () => {
    expect(installerDownloadUrl('0.10.1', 'windows')).toBe(`${WEBSITE_URL}/download/windows/0.10.1`);
    expect(installerDownloadUrl('0.11.0-beta.5', 'windows')).toBe(`${WEBSITE_URL}/download/beta/windows/0.11.0-beta.5`);
    expect(installerDownloadUrl('0.10.1', 'linux-rpm')).toBe(`${WEBSITE_URL}/download/linux-rpm/0.10.1`);
    // The paths the website's nginx serves (apps/website/nginx.conf).
    expect(new URL(installerDownloadUrl('0.10.1', 'linux-deb')).pathname).toMatch(/^\/download\/[a-z0-9-]+\/[0-9]+\.[0-9]+\.[0-9]+$/);
    expect(new URL(installerDownloadUrl('0.11.0-beta.5', 'windows')).pathname).toMatch(/^\/download\/beta\/[a-z0-9-]+\/[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$/);
  });

  it('builds production from electron-builder.yml as it is, at the version in package.json', () => {
    expect(builderConfig('production', undefined, '0.10.1')).toEqual({ appId: APP_ID });
    expect(builderConfig('production', '0.10.1', '0.10.1')).toEqual({ appId: APP_ID });
    expect(() => builderConfig('production', '0.11.0', '0.10.1')).toThrow(/package\.json/);
    expect(() => builderConfig('nightly', '0.11.0', '0.10.1')).toThrow(/channel/);
  });

  it('builds the beta as a separate app with its own id, name, settings folder, installers and feed', () => {
    const beta = builderConfig('beta', '0.11.0-beta.2', '0.10.1');
    expect(beta.appId).toBe(BETA_APP_ID);
    expect(beta.productName).toBe(PRODUCT_NAMES.beta);
    expect(PRODUCT_NAMES.beta).not.toBe(PRODUCT_NAMES.production);
    // The package name is Electron's app name (userData, single-instance lock) and electron-updater's cache folder.
    expect(beta.extraMetadata).toEqual({ name: '@gitedit/desktop-beta', version: '0.11.0-beta.2' });
    // Same /updates/ URL as production (electron-builder.yml), read as beta.yml / beta-linux.yml.
    expect(beta.publish).toEqual({ channel: 'beta' });
    expect(updateInfoFiles('beta')).toEqual(['beta.yml', 'beta-linux.yml']);
    expect(updateInfoFiles('production')).toEqual(['latest.yml', 'latest-linux.yml']);
    for (const version of [undefined, '0.11.0', '0.11.0-beta', '0.11.0-rc.1']) expect(() => builderConfig('beta', version, '0.10.1')).toThrow(/beta/);
  });

  it('gives the beta its own app icon: the page with an orange BETA banner (build/beta/, from build/icons.mjs, D-51)', async () => {
    const beta = builderConfig('beta', '0.11.0-beta.2', '0.10.1');
    expect(beta.win).toEqual({ icon: 'build/beta/icon.ico' });
    expect(beta.mac).toEqual({ icon: 'build/beta/icon.icns' });
    expect(beta.linux).toEqual({ icon: 'build/beta/icons', executableName: 'gitedit-md-beta' });
    const yml = await readFile(new URL('../electron-builder.yml', import.meta.url), 'utf8');
    for (const icon of ['build/icon.ico', 'build/icon.icns', 'build/icons']) expect(yml).toContain(`icon: ${icon}\n`);
    expect(yml).toContain('executableName: gitedit-md\n');
    // Every file the production build uses has a beta twin that differs from it (the colours).
    const files = ['icon.ico', 'icon.icns', 'icon.png', 'icon.svg', ...[16, 32, 48, 64, 128, 256, 512, 1024].map((n) => `icons/${n}x${n}.png`)];
    for (const file of files) {
      const production = await readFile(new URL(`../build/${file}`, import.meta.url));
      const betaFile = await readFile(new URL(`../build/beta/${file}`, import.meta.url));
      expect(betaFile.equals(production) ? file : null).toBeNull();
    }
    const svg = await readFile(new URL('../build/beta/icon.svg', import.meta.url), 'utf8');
    expect(svg).toMatch(/<rect [^>]*fill="#E8590C"[^>]*clip-path="url\(#page\)"/);
    expect(svg).toContain('<title>GitEdit.md Beta</title>');
    const production = await readFile(new URL('../build/icon.svg', import.meta.url), 'utf8');
    expect(production).not.toContain('<rect');
    expect([...production.matchAll(/<path fill="(#[0-9A-F]{6})"/g)].map((m) => m[1])).toEqual(['#FFFFFF', '#0A0A0A']);
    // The window icons on a dark taskbar (src/main/window-icon.ts): the inverted page, for each channel.
    for (const dir of ['dark', 'beta/dark']) {
      const dark = await readFile(new URL(`../build/${dir}/icon.svg`, import.meta.url), 'utf8');
      expect([...dark.matchAll(/<path fill="(#[0-9A-F]{6})"/g)].map((m) => m[1]).slice(0, 2)).toEqual(['#0A0A0A', '#FFFFFF']);
      for (const file of ['icon.ico', 'icon.png']) await readFile(new URL(`../build/${dir}/${file}`, import.meta.url));
    }
  });

  it('builds the Microsoft Store package as GitEdit.md with the identity Partner Center reserved and no update feed (D-53)', async () => {
    const store = storeConfig();
    expect(store.appId).toBe(APP_ID);
    // The Store updates the app: no app-update.yml, so electron-updater stays off in it.
    expect(store.publish).toBeNull();
    expect(store.appx).toMatchObject({
      identityName: 'TillWolff.GitEdit.md',
      publisher: 'CN=52246906-DF92-4D1E-8BD7-DC653EBBE851',
      publisherDisplayName: 'Till Wolff',
      displayName: PRODUCT_NAMES.production,
      artifactName: 'GitEdit.md-Store-${arch}.${ext}',
    });
    expect(STORE_IDENTITY.storeId).toMatch(/^9[A-Z0-9]{11}$/);
    // The manifest's user-facing description, not package.json's developer one, and a current MaxVersionTested.
    expect(store.extraMetadata.description).toBe('A WYSIWYG Markdown editor for docs in git.');
    expect(store.appx.maxVersionTested).toMatch(/^10\.0\.2\d{4}\.0$/);
    // Neither package carries a file watcher binary for any processor: the Store's "platform appropriate files" test.
    expect(store.files).toEqual(['!**/node_modules/@parcel/watcher-*/**']);
    // AI tools start the MCP relay through the package's app execution alias, the one main hands them.
    const extensions = fs.readFileSync(new URL(`../${store.appx.customExtensionsPath}`, import.meta.url), 'utf8');
    expect(extensions).toContain(`Alias="${STORE_EXECUTION_ALIAS}"`);
    expect(extensions).toContain(`Executable="app\\${PRODUCT_NAMES.production}.exe"`);
    expect(extensions).not.toMatch(/<!--(?:(?!-->)[\s\S])*--(?!>)/);
    // electron-builder: letters and digits, each dot-separated part starting with a letter.
    expect(store.appx.applicationId).toMatch(/^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/);
  });

  it('sets the AppUserModelID Windows gives the Store package: its family name and application ID (D-53)', () => {
    // The publisher ID in a package family name: the first 8 bytes of SHA-256 over the UTF-16LE publisher, as 13
    // characters of Windows' base32 alphabet.
    const hash = createHash('sha256').update(Buffer.from(STORE_IDENTITY.publisher, 'utf16le')).digest().subarray(0, 8);
    const bits = [...hash].map((b) => b.toString(2).padStart(8, '0')).join('') + '0';
    const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
    const publisherId = Array.from({ length: 13 }, (_, i) => alphabet[Number.parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join('');
    expect(STORE_APP_USER_MODEL_ID).toBe(`${STORE_IDENTITY.identityName}_${publisherId}!${storeConfig().appx.applicationId}`);
  });

  it('gives the Store package its logos and the small icon for light and dark taskbars (build/appx/, from build/icons.mjs, D-53)', async () => {
    const iconsModule: string = '../build/icons.mjs';
    const { storeAssets } = (await import(iconsModule)) as { storeAssets: () => { name: string; width: number; height: number }[] };
    const assets = storeAssets();
    // Every logo the package's manifest names, at the scales and target sizes electron-builder hands to makepri.
    for (const logo of ['StoreLogo', 'Square44x44Logo', 'Square150x150Logo', 'Wide310x150Logo'])
      expect({ logo, scales: assets.filter((a) => a.name.startsWith(`${logo}.scale-`)).length }).toEqual({ logo, scales: 3 });
    for (const size of [16, 24, 32, 48, 256])
      for (const form of ['', '_altform-unplated', '_altform-lightunplated'])
        expect(assets.some((a) => a.name === `Square44x44Logo.targetsize-${size}${form}.png`)).toBe(true);
    for (const { name, width, height } of assets) {
      const png = await readFile(new URL(`../build/appx/${name}`, import.meta.url));
      // PNG signature, then the IHDR chunk's width and height.
      expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
      expect({ name, size: [png.readUInt32BE(16), png.readUInt32BE(20)] }).toEqual({ name, size: [width, height] });
    }
    expect(fs.readdirSync(new URL('../build/appx/', import.meta.url)).sort()).toEqual(assets.map((a) => a.name).sort());
    // On a dark taskbar the inverted page, on a light one the black page.
    const dark = await readFile(new URL('../build/appx/Square44x44Logo.targetsize-32_altform-unplated.png', import.meta.url));
    const light = await readFile(new URL('../build/appx/Square44x44Logo.targetsize-32_altform-lightunplated.png', import.meta.url));
    expect(dark.equals(light)).toBe(false);
  });

  it('lets the page fill the app icon edge to edge, like other apps on the Windows taskbar (D-51)', async () => {
    const iconsModule: string = '../build/icons.mjs';
    const { renderAppIcon, ICON_STYLES } = (await import(iconsModule)) as {
      renderAppIcon: (canvas: number, box?: number, style?: unknown) => Buffer;
      ICON_STYLES: Record<'production' | 'dark' | 'beta', unknown>;
    };
    // The taskbar's 24 px icon: the page reaches every edge (mid-edge pixels opaque), only its rounded corners are clear.
    const icon = renderAppIcon(24, 24, ICON_STYLES.dark);
    const alpha = (x: number, y: number) => icon[(y * 24 + x) * 4 + 3]!;
    expect([alpha(0, 12), alpha(23, 12), alpha(8, 0), alpha(8, 23)].every((a) => a > 240)).toBe(true);
    expect(alpha(0, 0)).toBe(0);
    // The committed 1024 px icons are what build/icons.mjs draws now (run `node apps/desktop/build/icons.mjs` after a change).
    for (const [file, style] of [
      ['icon.png', ICON_STYLES.production],
      ['dark/icon.png', ICON_STYLES.dark],
      ['beta/icon.png', ICON_STYLES.beta],
    ] as const) {
      const png = await readFile(new URL(`../build/${file}`, import.meta.url));
      expect({ file, size: [png.readUInt32BE(16), png.readUInt32BE(20)] }).toEqual({ file, size: [1024, 1024] });
      // encodePng writes every row with filter 0 (none), so the inflated data is the pixels after one byte per row.
      const raw = inflateSync(Buffer.concat(pngChunks(png, 'IDAT')));
      expect({ file, length: raw.length, filters: Array.from({ length: 1024 }, (_, y) => raw[y * 4097]).some((f) => f !== 0) }).toEqual({
        file,
        length: 1024 * 4097,
        filters: false,
      });
      const pixels = Buffer.concat(Array.from({ length: 1024 }, (_, y) => raw.subarray(y * 4097 + 1, (y + 1) * 4097)));
      expect({ file, current: pixels.equals(renderAppIcon(1024, 1024, style)) }).toEqual({ file, current: true });
    }
  });

  it('draws the app icon in @gitedit/ui with the same paths as build/icons.mjs (D-51)', async () => {
    // A plain .mjs script without types: the constants this test reads.
    const iconsModule: string = '../build/icons.mjs';
    const icons = (await import(iconsModule)) as {
      MARK_PATH: string;
      CUT_FILL_PATH: string;
      BETA_TEXT_PATH: string;
      BANNER_TOP: number;
      PAGE_BOX: { x: number; y: number; size: number };
      ICON_STYLES: { beta: { banner: string } };
    };
    const ui = await readFile(new URL('../../../packages/ui/src/icons.tsx', import.meta.url), 'utf8');
    for (const path of [icons.MARK_PATH, icons.CUT_FILL_PATH, icons.BETA_TEXT_PATH]) expect(ui).toContain(`'${path}'`);
    expect(ui).toContain(`y={${icons.BANNER_TOP}}`);
    // The page fills the icon: AppIcon's viewBox is the page's square.
    const { x, y, size } = icons.PAGE_BOX;
    expect(ui).toContain(`viewBox="${x} ${y} ${size} ${size}"`);
    expect(ui).toContain(`fill="${icons.ICON_STYLES.beta.banner}"`);
  });
});

/** The data of every `type` chunk of a PNG file, in order. */
function pngChunks(png: Buffer, type: string): Buffer[] {
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === type) chunks.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return chunks;
}
