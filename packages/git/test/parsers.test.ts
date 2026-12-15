import { describe, expect, it } from 'vitest';
import {
  RepoChangeTracker,
  answerAskpass,
  branchNameProblem,
  changedKinds,
  classifyGitDirEvents,
  classifyGitDirPath,
  classifyGitFailure,
  conflictKindFromStages,
  gitFailure,
  conflictKindFromXY,
  diffRefSnapshots,
  labelFromMergeMsg,
  parseAskpassPrompt,
  parseBlamePorcelain,
  parseFetchPorcelain,
  parseForEachRef,
  isoOffset,
  parseGitVersion,
  parseLog,
  parseMergeTree,
  parseProgressLine,
  parsePushPorcelain,
  parseRawDiff,
  parseRemoteVerbose,
  parseStashList,
  parseStatusV2,
  parseTags,
  parseTrack,
  parseWorktreeList,
  toGitDirPath,
  wellKnownGitPaths,
  type FingerprintParts,
  type RepoChange,
  type TrackerTimers,
} from '../src/index';

const enc = (s: string) => new TextEncoder().encode(s);
const O1 = 'a'.repeat(40);
const O2 = 'b'.repeat(40);
const O3 = 'c'.repeat(40);

describe('parseStatusV2', () => {
  it('parses headers and every entry type', () => {
    const out = [
      `# branch.oid ${O1}`,
      '# branch.head docs/deploy-guide',
      '# branch.upstream origin/docs/deploy-guide',
      '# branch.ab +2 -1',
      `1 M. N... 100644 100644 100644 ${O1} ${O2} docs/a b.md`,
      `2 R. N... 100644 100644 100644 ${O1} ${O1} R100 docs/new name.md`,
      'docs/old name.md',
      `u UU N... 100644 100644 100644 100644 ${O1} ${O2} ${O3} docs/glossary.md`,
      `u DU N... 100644 000000 100644 100644 ${O1} ${'0'.repeat(40)} ${O3} docs/gone.md`,
      '? docs/café.md',
      '! notes.local.md',
      '',
    ].join('\0');
    const r = parseStatusV2(enc(out));
    expect(r.branch).toEqual({ oid: O1, head: 'docs/deploy-guide', upstream: 'origin/docs/deploy-guide', ahead: 2, behind: 1 });
    expect(r.entries).toEqual([
      { path: 'docs/a b.md', kind: 'tracked', index: 'modified', worktree: 'unmodified', headOid: O1, indexOid: O2 },
      {
        path: 'docs/new name.md',
        origPath: 'docs/old name.md',
        kind: 'tracked',
        index: 'renamed',
        worktree: 'unmodified',
        score: 100,
        headOid: O1,
        indexOid: O1,
      },
      { path: 'docs/glossary.md', kind: 'unmerged', index: 'unmerged', worktree: 'unmerged', conflict: 'both-modified' },
      { path: 'docs/gone.md', kind: 'unmerged', index: 'unmerged', worktree: 'unmerged', conflict: 'deleted-by-us' },
      { path: 'docs/café.md', kind: 'untracked', index: 'unmodified', worktree: 'added' },
      { path: 'notes.local.md', kind: 'ignored', index: 'unmodified', worktree: 'unmodified' },
    ]);
  });

  it('reads what changed in a submodule from its S<c><m><u> field (FR-GIT-01)', () => {
    const out = [`1 .M SCM. 160000 160000 160000 ${O1} ${O1} docs/shared`, `1 .M S..U 160000 160000 160000 ${O2} ${O2} docs/other`, ''].join('\0');
    expect(parseStatusV2(enc(out)).entries.map((e) => [e.path, e.submodule, e.submoduleChanges])).toEqual([
      ['docs/shared', true, { commit: true, modified: true, untracked: false }],
      ['docs/other', true, { commit: false, modified: false, untracked: true }],
    ]);
  });

  it('reads an untracked folder git does not look into (a repository of its own) without its slash (FR-GIT-01)', () => {
    // With --untracked-files=all git lists each untracked file, except below a folder that is a repository of its own.
    const out = ['? docs/vendor-docs/', '? docs/new.md', ''].join('\0');
    expect(parseStatusV2(enc(out)).entries).toEqual([
      { path: 'docs/vendor-docs', kind: 'untracked', index: 'unmodified', worktree: 'added', nestedRepository: true },
      { path: 'docs/new.md', kind: 'untracked', index: 'unmodified', worktree: 'added' },
    ]);
  });

  it('handles initial and detached heads, and NFD names', () => {
    const r = parseStatusV2(enc(['# branch.oid (initial)', '# branch.head (detached)', '? caf\u0065\u0301.md', ''].join('\0')));
    expect(r.branch).toMatchObject({ oid: null, head: null });
    expect(r.entries[0]!.path).toBe('café.md');
  });

  it('maps conflict kinds', () => {
    expect(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].map(conflictKindFromXY)).toEqual([
      'both-deleted',
      'added-by-us',
      'deleted-by-them',
      'added-by-them',
      'deleted-by-us',
      'both-added',
      'both-modified',
    ]);
    expect(conflictKindFromStages(new Set([1, 2, 3]))).toBe('both-modified');
    expect(conflictKindFromStages(new Set([2, 3]))).toBe('both-added');
    expect(conflictKindFromStages(new Set([1, 2]))).toBe('deleted-by-them');
    expect(conflictKindFromStages(new Set([1, 3]))).toBe('deleted-by-us');
  });
});

describe('parseRawDiff', () => {
  it('parses raw records with renames and merges numstat', () => {
    const out = [
      `:100644 100644 ${O1} ${O2} M`,
      'docs/a.md',
      `:100644 100644 ${O1} ${O1} R087`,
      'docs/old.md',
      'docs/new.md',
      `:000000 100644 ${'0'.repeat(40)} ${O3} A`,
      'img.png',
      '3\t1\tdocs/a.md',
      '1\t0\t',
      'docs/old.md',
      'docs/new.md',
      '-\t-\timg.png',
      '',
    ].join('\0');
    expect(parseRawDiff(enc(out))).toEqual([
      { status: 'M', path: 'docs/a.md', oldOid: O1, newOid: O2, oldMode: '100644', newMode: '100644', additions: 3, deletions: 1 },
      {
        status: 'R',
        path: 'docs/new.md',
        oldPath: 'docs/old.md',
        similarity: 87,
        oldOid: O1,
        newOid: O1,
        oldMode: '100644',
        newMode: '100644',
        additions: 1,
        deletions: 0,
      },
      { status: 'A', path: 'img.png', newOid: O3, newMode: '100644', additions: 0, deletions: 0, binary: true },
    ]);
  });
});

describe('parseLog', () => {
  it('parses NUL-separated records with name-status and follow paths', () => {
    const rec = (oid: string, parents: string, subject: string, body: string, ns: string) =>
      `\x1e${oid}\0${parents}\0Ann\0ann@x\x002026-09-24T11:42:00+02:00\0Bob\0bob@x\x002026-09-24T12:00:00+02:00\0${subject}\0${body}\0\0\n${ns}`;
    const out =
      rec(O1, O2, 'second', 'body\n', 'M\0docs/guides/deploy.md\0') +
      rec(O2, O3, 'move', '', 'R092\0docs/deploy.md\0docs/guides/deploy.md\0') +
      rec(O3, '', 'first', '', 'A\0docs/deploy.md\0');
    const commits = parseLog(enc(out), { followPath: 'docs/guides/deploy.md' });
    expect(commits.map((c) => [c.oid, c.parents, c.subject, c.body, c.pathAtCommit])).toEqual([
      [O1, [O2], 'second', 'body', 'docs/guides/deploy.md'],
      [O2, [O3], 'move', '', 'docs/guides/deploy.md'],
      [O3, [], 'first', '', 'docs/deploy.md'],
    ]);
    expect(commits[1]!.changes).toEqual([{ status: 'R', path: 'docs/guides/deploy.md', oldPath: 'docs/deploy.md', similarity: 92 }]);
    expect(commits[0]!.author).toEqual({ name: 'Ann', email: 'ann@x', date: '2026-09-24T11:42:00+02:00' });
  });

  it('writes UTC as +00:00, which git 2.56 prints as Z, in log, branch, tag and stash dates', () => {
    const log = parseLog(enc(`\x1e${O1}\0\0Ann\0ann@x\x002026-12-05T21:36:54Z\0Bob\0bob@x\x002026-12-05T21:36:54+00:00\0s\0\0\0`));
    expect([log[0]!.author.date, log[0]!.committer.date]).toEqual(['2026-12-05T21:36:54+00:00', '2026-12-05T21:36:54+00:00']);
    const branches = parseForEachRef(enc(`${['refs/heads/main', O1, '*', '', '', '', '2026-12-05T21:36:54Z', 'Ann', 's', ''].join('\0')}\x1e\n`), []);
    const tags = parseTags(enc(`refs/tags/v1\0${O1}\0commit\0\x002026-12-05T21:36:54Z\x1e`));
    const stashes = parseStashList(enc(`${O1}\0On main: aside\x002026-12-05T21:36:54Z\x1e`));
    expect([branches[0]!.lastCommit.date, tags[0]!.date, stashes[0]!.date]).toEqual(Array(3).fill('2026-12-05T21:36:54+00:00'));
    expect(isoOffset('2026-12-05T22:36:54+01:00')).toBe('2026-12-05T22:36:54+01:00');
  });
});

describe('refs', () => {
  it('parses for-each-ref branches with upstream tracking and skips symrefs', () => {
    const rec = (f: string[]) => `${f.join('\0')}\x1e\n`;
    const out =
      rec([
        'refs/heads/docs/deploy-guide',
        O1,
        '*',
        'refs/remotes/origin/docs/deploy-guide',
        'origin',
        'ahead 2',
        '2026-09-30T10:12:00+02:00',
        'Maria',
        'docs: x',
        '',
      ]) +
      rec(['refs/heads/main', O2, ' ', 'refs/remotes/origin/main', 'origin', 'behind 3', '2026-09-27T09:20:00+02:00', 'Jonas', 'runbooks', '']) +
      rec(['refs/heads/gone', O2, ' ', 'refs/remotes/origin/gone', 'origin', 'gone', 'd', 'a', 's', '']) +
      rec(['refs/remotes/origin/HEAD', O2, ' ', '', '', '', 'd', 'a', 's', 'refs/remotes/origin/main']) +
      rec(['refs/remotes/my/remote/release/3.2', O3, ' ', '', '', '', 'd', 'Priya', 'notes', '']);
    const b = parseForEachRef(enc(out), ['origin', 'my/remote']);
    expect(b.map((x) => [x.name, x.kind, x.isCurrent, x.upstream?.ahead, x.upstream?.behind, x.upstream?.gone, x.remote])).toEqual([
      ['docs/deploy-guide', 'local', true, 2, 0, false, undefined],
      ['main', 'local', false, 0, 3, false, undefined],
      ['gone', 'local', false, 0, 0, true, undefined],
      ['my/remote/release/3.2', 'remote', false, undefined, undefined, undefined, 'my/remote'],
    ]);
    expect(parseTrack('ahead 2, behind 1')).toEqual({ ahead: 2, behind: 1, gone: false });
    expect(parseTrack('')).toEqual({ ahead: 0, behind: 0, gone: false });
  });

  it('marks local branches checked out in another worktree (%(worktreepath)), not the current one', () => {
    const rec = (f: string[]) => `${f.join('\0')}\x1e\n`;
    const out =
      rec(['refs/heads/main', O1, '*', '', '', '', 'd', 'a', 's', '', 'C:/src/platform']) +
      rec(['refs/heads/docs/notes', O2, ' ', '', '', '', 'd', 'a', 's', '', 'C:/src/platform notes']) +
      rec(['refs/heads/free', O2, ' ', '', '', '', 'd', 'a', 's', '', '']) +
      rec(['refs/remotes/origin/main', O1, ' ', '', '', '', 'd', 'a', 's', '', '']);
    expect(parseForEachRef(enc(out), ['origin']).map((b) => [b.name, b.worktreePath])).toEqual([
      ['main', undefined],
      ['docs/notes', 'C:/src/platform notes'],
      ['free', undefined],
      ['origin/main', undefined],
    ]);
  });

  it("splits a push line's summary from its reason without a regex (CodeQL: polynomial regex)", () => {
    const line = (summary: string) => parsePushPorcelain(enc(`!\trefs/heads/x:refs/heads/x\t${summary}\n`)).refs[0];
    expect(line('[rejected] (fetch first)')).toMatchObject({ summary: '[rejected]', reason: 'fetch first' });
    // From the first " (" to the ")" that ends the line.
    expect(line('[remote rejected] (hook (pre-receive) declined)')).toMatchObject({ summary: '[remote rejected]', reason: 'hook (pre-receive) declined' });
    expect(line('[up to date]')).toEqual({ flag: '!', from: 'refs/heads/x', to: 'refs/heads/x', summary: '[up to date]' });
    expect(line('[rejected] (unclosed')).toEqual({ flag: '!', from: 'refs/heads/x', to: 'refs/heads/x', summary: '[rejected] (unclosed' });
    expect(line('[rejected] ()')).toEqual({ flag: '!', from: 'refs/heads/x', to: 'refs/heads/x', summary: '[rejected]' });
    // The input the old regex took polynomial time on.
    const long = ` (${' (a'.repeat(20_000)}`;
    expect(line(long)).toEqual({ flag: '!', from: 'refs/heads/x', to: 'refs/heads/x', summary: long });
  });

  it('parses remotes, push and fetch porcelain, and ref snapshot diffs', () => {
    expect(parseRemoteVerbose(enc('origin\tC:/a b/remote.git (fetch)\norigin\tC:/a b/remote.git (push)\nup\thttps://x (fetch)\n'))).toEqual([
      { name: 'origin', fetchUrl: 'C:/a b/remote.git', pushUrl: 'C:/a b/remote.git' },
      { name: 'up', fetchUrl: 'https://x', pushUrl: 'https://x' },
    ]);
    expect(
      parsePushPorcelain(
        enc(
          'To https://github.com/acme/platform.git\n!\trefs/heads/x:refs/heads/x\t[rejected] (fetch first)\n*\trefs/heads/y:refs/heads/y\t[new branch]\nDone\n',
        ),
      ),
    ).toEqual({
      url: 'https://github.com/acme/platform.git',
      refs: [
        { flag: '!', from: 'refs/heads/x', to: 'refs/heads/x', summary: '[rejected]', reason: 'fetch first' },
        { flag: '*', from: 'refs/heads/y', to: 'refs/heads/y', summary: '[new branch]' },
      ],
    });
    expect(parseFetchPorcelain(enc(`  ${O1} ${O2} refs/remotes/origin/main\n* ${'0'.repeat(40)} ${O3} refs/remotes/origin/new\n`))).toEqual([
      { flag: ' ', from: O1, to: O2, ref: 'refs/remotes/origin/main' },
      { flag: '*', from: null, to: O3, ref: 'refs/remotes/origin/new' },
    ]);
    expect(
      diffRefSnapshots(
        new Map([
          ['a', O1],
          ['b', O2],
        ]),
        new Map([
          ['a', O3],
          ['c', O1],
        ]),
      ),
    ).toEqual([
      { ref: 'a', from: O1, to: O3 },
      { ref: 'b', from: O2, to: null },
      { ref: 'c', from: null, to: O1 },
    ]);
  });

  it('parses stash lists and recognizes GitEdit stashes', () => {
    const out = `${O1}\0On main: GitEdit: before merge [abcd1234]\x002026-09-30T10:00:00+02:00\x1e\n${O2}\0WIP on (no branch): 123 msg\x002026-09-30T09:00:00+02:00\x1e\n`;
    expect(parseStashList(enc(out))).toEqual([
      { oid: O1, message: 'GitEdit: before merge [abcd1234]', branch: 'main', date: '2026-09-30T10:00:00+02:00', gitEdit: true },
      { oid: O2, message: '123 msg', branch: null, date: '2026-09-30T09:00:00+02:00' },
    ]);
  });
});

describe('merge-tree, progress, blame, version', () => {
  it('parses merge-tree -z output with conflicts and messages', () => {
    const out = `${O1}\x00100644 ${O2} 1\tdocs/g.md\x00100644 ${O3} 2\tdocs/g.md\x00100644 ${O1} 3\tdocs/g.md\x00\x001\x00docs/g.md\x00Auto-merging\x00Auto-merging docs/g.md\n\x001\x00docs/g.md\x00CONFLICT (contents)\x00CONFLICT (content): Merge conflict in docs/g.md\n\x00`;
    const r = parseMergeTree(enc(out));
    expect(r.treeOid).toBe(O1);
    expect(r.stages.map((s) => [s.path, s.stage])).toEqual([
      ['docs/g.md', 1],
      ['docs/g.md', 2],
      ['docs/g.md', 3],
    ]);
    expect(r.messages).toEqual([
      { paths: ['docs/g.md'], type: 'Auto-merging', message: 'Auto-merging docs/g.md' },
      { paths: ['docs/g.md'], type: 'CONFLICT (contents)', message: 'CONFLICT (content): Merge conflict in docs/g.md' },
    ]);
    expect(parseMergeTree(enc(`${O1}\x00\x00`))).toEqual({ treeOid: O1, stages: [], messages: [] });
  });

  it('parses progress lines', () => {
    expect(parseProgressLine('Receiving objects:  45% (9/20), 1.20 MiB | 1.00 MiB/s')).toEqual({
      phase: 'receiving',
      percent: 45,
      completed: 9,
      total: 20,
      message: 'Receiving objects:  45% (9/20), 1.20 MiB | 1.00 MiB/s',
    });
    expect(parseProgressLine('remote: Counting objects: 100% (3/3), done.')).toMatchObject({ phase: 'counting', percent: 100 });
    expect(parseProgressLine('remote: Enumerating objects: 5, done.')).toMatchObject({ phase: 'enumerating', completed: 5 });
    expect(parseProgressLine('From https://github.com/acme/platform')).toBeNull();
  });

  it('parses blame porcelain into ranges', () => {
    const out = [
      `${O1} 1 1 2`,
      'author Ann',
      'author-mail <ann@x>',
      'author-time 1758700000',
      'author-tz +0200',
      'summary first',
      'filename docs/old.md',
      '\tline 1',
      `${O1} 2 2`,
      '\tline 2',
      `${O2} 3 3 1`,
      'author Bob',
      'author-mail <bob@x>',
      'author-time 1758800000',
      'author-tz -0130',
      'summary second',
      'filename docs/new.md',
      '\tline 3',
      '',
    ].join('\n');
    const r = parseBlamePorcelain(enc(out), 'docs/new.md');
    expect(r).toEqual([
      {
        oid: O1,
        startLine: 1,
        lineCount: 2,
        author: { name: 'Ann', email: 'ann@x', date: '2025-09-24T09:46:40+02:00' },
        summary: 'first',
        origPath: 'docs/old.md',
      },
      { oid: O2, startLine: 3, lineCount: 1, author: { name: 'Bob', email: 'bob@x', date: '2025-09-25T10:03:20-01:30' }, summary: 'second' },
    ]);
  });

  it('parses git versions and lists well-known locations', () => {
    expect(parseGitVersion('git version 2.52.0.windows.1\n')).toBe('2.52.0');
    expect(parseGitVersion('git version 2.39.5 (Apple Git-154)')).toBe('2.39.5');
    expect(parseGitVersion('nope')).toBeNull();
    expect(wellKnownGitPaths('win', { localAppData: 'C:\\Users\\u\\AppData\\Local' })).toContain('C:\\Users\\u\\AppData\\Local\\Programs\\Git\\cmd\\git.exe');
    expect(wellKnownGitPaths('mac')).toEqual(['/opt/homebrew/bin/git', '/usr/local/bin/git', '/opt/local/bin/git']);
    expect(wellKnownGitPaths('linux')).toContain('/usr/bin/git');
  });

  it('labels merges from MERGE_MSG', () => {
    expect(labelFromMergeMsg("Merge branch 'main' into docs/deploy-guide\n\n# Conflicts:")).toBe('main');
    expect(labelFromMergeMsg("Merge remote-tracking branch 'origin/main'")).toBe('origin/main');
    expect(labelFromMergeMsg("Merge branch 'main' of https://github.com/acme/platform")).toBeNull();
    expect(labelFromMergeMsg(`Merge commit '${O1}'`)).toBe('aaaaaaa');
  });
});

describe('classifyGitFailure', () => {
  const cases: [string, string, string][] = [
    ["fatal: Unable to create 'C:/r/.git/index.lock': File exists.\n\nAnother git process seems to be running", 'add', 'LOCKED'],
    ["fatal: detected dubious ownership in repository at 'C:/r'\nTo add an exception for this directory, call:", 'status', 'DUBIOUS_OWNERSHIP'],
    ['error: unable to create file docs/very/long/path.md: Filename too long', 'checkout', 'PATH_TOO_LONG'],
    ['fatal: not a git repository (or any of the parent directories): .git', 'status', 'NOT_A_REPOSITORY'],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", 'fetch', 'AUTH_REQUIRED'],
    ["remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/acme/platform.git/'", 'push', 'AUTH_FAILED'],
    ['git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.', 'fetch', 'AUTH_FAILED'],
    ['Host key verification failed.\nfatal: Could not read from remote repository.', 'fetch', 'AUTH_FAILED'],
    ["fatal: unable to access 'https://github.com/acme/platform.git/': Could not resolve host: github.com", 'fetch', 'NETWORK'],
    ['error: gpg failed to sign the data\nfatal: failed to write commit object', 'commit', 'SIGNING_FAILED'],
    [' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs', 'push', 'NON_FAST_FORWARD'],
    ['fatal: Not possible to fast-forward, aborting.', 'pull', 'NON_FAST_FORWARD'],
    ['error: Your local changes to the following files would be overwritten by checkout:\n\tdocs/a.md', 'switch', 'DIRTY_WORKTREE'],
    ['error: You have not concluded your merge (MERGE_HEAD exists).', 'merge', 'OPERATION_IN_PROGRESS'],
    ['CONFLICT (content): Merge conflict in docs/a.md\nAutomatic merge failed; fix conflicts and then commit the result.', 'merge', 'MERGE_CONFLICT'],
    ['There is no tracking information for the current branch.', 'pull', 'NO_UPSTREAM'],
    ["fatal: a branch named 'x' already exists", 'branch', 'BRANCH_EXISTS'],
    ["fatal: 'docs/x' is already used by worktree at 'C:/src/platform-x'", 'switch', 'BRANCH_IN_WORKTREE'],
    ["fatal: 'docs/x' is already checked out at '/home/maria/src/platform-x'", 'switch', 'BRANCH_IN_WORKTREE'],
    ["error: cannot delete branch 'docs/x' used by worktree at 'C:/src/platform-x'", 'branch', 'BRANCH_IN_WORKTREE'],
    ["error: Cannot delete branch 'docs/x' checked out at '/src/platform-x'", 'branch', 'BRANCH_IN_WORKTREE'],
    ['nothing to commit, working tree clean', 'commit', 'NOTHING_TO_COMMIT'],
    ['fatal: invalid reference: nope', 'switch', 'INVALID_REF'],
    ["fatal: path 'docs/x.md' does not exist in 'HEAD'", 'show', 'NOT_FOUND'],
    ['git-lfs filter-process: git-lfs: command not found\nfatal: the remote end hung up unexpectedly', 'checkout', 'LFS_MISSING'],
    ['remote: error: GH006: Protected branch update failed for refs/heads/main.', 'push', 'PROTECTED_BRANCH'],
    ['*** Please tell me who you are.', 'commit', 'CONFIG_INVALID'],
    ['fatal: something new', 'status', 'GIT_FAILED'],
  ];
  it.each(cases)('%s -> %s', (stderr, sub, code) => {
    expect(classifyGitFailure(stderr, 1, ['-c', 'color.ui=never', sub])).toBe(code);
  });

  it('tells a missing name or email (CONFIG_INVALID, reason identity) from other failures', () => {
    const e = gitFailure(['commit', '-F', '-'], 128, '*** Please tell me who you are.\n\nRun\n\n  git config --global user.email "you@example.com"\n');
    expect(e).toMatchObject({ code: 'CONFIG_INVALID', details: expect.objectContaining({ reason: 'identity' }) });
    expect(gitFailure(['commit'], 128, 'fatal: empty ident name (for <a@b>) not allowed').details).toMatchObject({ reason: 'identity' });
    // `user.useConfigOnly`, which GitEdit's commits set, so that git does not make up a name or email from the system.
    expect(gitFailure(['-c', 'user.useConfigOnly=true', 'commit'], 128, 'fatal: no email was given and auto-detection is disabled').details).toMatchObject({
      reason: 'identity',
    });
    expect(gitFailure(['status'], 128, 'fatal: bad config line 3 in file .git/config').details?.['reason']).toBeUndefined();
  });

  it('tells a branch deleted on the remote and a remote repository that is gone from other failures', () => {
    const gone = gitFailure(
      ['pull'],
      1,
      "Your configuration specifies to merge with the ref 'refs/heads/docs/x'\nfrom the remote, but no such ref was fetched.\n",
    );
    expect(gone).toMatchObject({
      code: 'NO_UPSTREAM',
      message: 'This branch was deleted on the remote.',
      details: expect.objectContaining({ reason: 'gone' }),
    });
    expect(gitFailure(['pull'], 1, 'There is no tracking information for the current branch.').details?.['reason']).toBeUndefined();
    for (const [sub, stderr] of [
      ['fetch', "fatal: 'C:/remotes/platform.git' does not appear to be a git repository\nfatal: Could not read from remote repository."],
      ['push', "remote: Repository not found.\nfatal: repository 'https://github.com/acme/platform.git/' not found"],
      ['fetch', 'ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights'],
    ] as const) {
      const e = gitFailure([sub], 128, stderr);
      expect(e).toMatchObject({ code: 'NOT_FOUND', details: expect.objectContaining({ reason: 'remote-missing' }) });
      expect(e.message).toMatch(/^The remote repository could not be found/);
    }
    // A network failure stays one.
    expect(gitFailure(['fetch'], 128, "fatal: unable to access 'https://github.com/acme/platform.git/': Could not resolve host: github.com").code).toBe(
      'NETWORK',
    );
  });

  it('names the branch and the worktree folder of BRANCH_IN_WORKTREE', () => {
    const e = gitFailure(['switch', '--no-guess', '--end-of-options', 'docs/x'], 128, "fatal: 'docs/x' is already used by worktree at 'C:/src/my platform'\n");
    expect(e.code).toBe('BRANCH_IN_WORKTREE');
    expect(e.details).toMatchObject({ branch: 'docs/x', worktreePath: 'C:/src/my platform' });
  });

  it("marks git's own long-path limit, which core.longpaths lifts (T23)", () => {
    expect(gitFailure(['checkout', 'main'], 1, 'error: unable to create file docs/a/b.md: Filename too long').details).toMatchObject({
      reason: 'git-long-paths',
    });
  });

  it('names the folder git does not trust as git spells it for safe.directory (T23)', () => {
    const suggest = (folder: string) =>
      `fatal: detected dubious ownership in repository at '/srv/docs'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory ${folder}\n`;
    expect(gitFailure(['status'], 128, suggest('/srv/docs')).details).toMatchObject({ safeDirectory: '/srv/docs' });
    // Quoted when the path needs it; a network share in git's `%(prefix)/` form.
    expect(gitFailure(['status'], 128, suggest("'/srv/my docs'")).details).toMatchObject({ safeDirectory: '/srv/my docs' });
    expect(gitFailure(['status'], 128, suggest("'%(prefix)///server/share/docs'")).details).toMatchObject({ safeDirectory: '%(prefix)///server/share/docs' });
    // Without git's suggestion: the folder of the first line.
    expect(gitFailure(['status'], 128, "fatal: detected dubious ownership in repository at 'C:/docs/my repo'\n").details).toMatchObject({
      safeDirectory: 'C:/docs/my repo',
    });
    // git's quoting of `'` and `!` (sq_quote_buf_pretty) is undone, also for a `'` in the first line's folder.
    expect(gitFailure(['status'], 128, suggest("'/home/bob/it'\\''s'")).details).toMatchObject({ safeDirectory: "/home/bob/it's" });
    expect(gitFailure(['status'], 128, suggest("'/srv/a'\\!'b'")).details).toMatchObject({ safeDirectory: '/srv/a!b' });
    expect(gitFailure(['status'], 128, "fatal: detected dubious ownership in repository at '/home/bob/it's'\n").details).toMatchObject({
      safeDirectory: "/home/bob/it's",
    });
    expect(gitFailure(['status'], 128, 'fatal: not a git repository').details?.['safeDirectory']).toBeUndefined();
  });
});

describe('branchNameProblem (check-ref-format --branch)', () => {
  it('accepts valid names and explains invalid ones', () => {
    for (const ok of ['main', 'docs/deploy-guide', 'release/3.2', 'feature/search-v2', 'a.b', 'ü-branch']) expect(branchNameProblem(ok)).toBeNull();
    const bad = [
      '',
      '-x',
      'HEAD',
      '@',
      'a b',
      'a..b',
      'a~1',
      'a^',
      'a:b',
      'a?',
      'a*',
      'a[b',
      'a\\b',
      '/a',
      'a/',
      'a//b',
      'a.',
      '.a',
      'a/.b',
      'a.lock',
      'a/b.lock/c',
      'a@{1}',
      'tab\there',
    ];
    expect(bad.filter((b) => branchNameProblem(b) === null)).toEqual([]);
  });
});

describe('askpass prompts', () => {
  it('classifies git and OpenSSH prompts', () => {
    expect(parseAskpassPrompt("Username for 'https://github.com': ")).toMatchObject({ kind: 'username', protocol: 'https', host: 'github.com' });
    expect(parseAskpassPrompt("Password for 'https://maria@github.com': ")).toMatchObject({ kind: 'password', host: 'github.com', username: 'maria' });
    expect(parseAskpassPrompt("Enter passphrase for key '/home/m/.ssh/id_ed25519': ")).toMatchObject({
      kind: 'passphrase',
      keyPath: '/home/m/.ssh/id_ed25519',
    });
    expect(
      parseAskpassPrompt(
        "The authenticity of host 'github.com (140.82.121.4)' can't be established.\nED25519 key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ",
      ),
    ).toMatchObject({ kind: 'host-key', host: 'github.com', keyType: 'ED25519', fingerprint: 'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU' });
    expect(parseAskpassPrompt("git@example.com's password: ")).toMatchObject({ kind: 'ssh-password', user: 'git', host: 'example.com' });
    expect(parseAskpassPrompt('Something else?')).toMatchObject({ kind: 'unknown' });
  });

  it('never accepts host keys without explicit consent', async () => {
    const prompt = "The authenticity of host 'h (1.2.3.4)' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ";
    expect(await answerAskpass(prompt, {})).toBeNull();
    expect(await answerAskpass(prompt, { onHostKey: async () => false })).toBeNull();
    expect(await answerAskpass(prompt, { onHostKey: async () => true })).toBe('yes');
    expect(await answerAskpass("Enter passphrase for key 'k': ", { onPassphrase: async () => 'pw' })).toBe('pw');
  });
});

describe('repo change detection (FR-GIT-13)', () => {
  it('classifies git-dir paths and events', () => {
    expect(classifyGitDirPath('HEAD')).toBe('head');
    expect(classifyGitDirPath('index')).toBe('index');
    expect(classifyGitDirPath('refs/heads/docs/x')).toBe('refs');
    expect(classifyGitDirPath('packed-refs')).toBe('refs');
    expect(classifyGitDirPath('config')).toBe('config');
    expect(classifyGitDirPath('FETCH_HEAD')).toBe('fetch');
    expect(classifyGitDirPath('rebase-merge/msgnum')).toBe('operation');
    expect(classifyGitDirPath('MERGE_HEAD')).toBe('operation');
    expect(classifyGitDirPath('worktrees/wt/HEAD')).toBe('worktree');
    expect(classifyGitDirPath('objects/ab/cdef')).toBeNull();
    expect(classifyGitDirPath('logs/HEAD')).toBeNull();
    expect(classifyGitDirEvents([{ type: 'create', path: 'index.lock' }])).toEqual({ kinds: [], lockReleased: false, relevant: false });
    expect(
      classifyGitDirEvents([
        { type: 'delete', path: 'index.lock' },
        { type: 'update', path: 'index' },
      ]),
    ).toEqual({ kinds: ['locks', 'index'], lockReleased: true, relevant: true });
    const loc = { gitDir: 'C:/r/.git/worktrees/wt', commonDir: 'C:/r/.git' };
    expect(toGitDirPath(loc, 'C:\\r\\.git\\worktrees\\wt\\HEAD', true)).toBe('HEAD');
    expect(toGitDirPath(loc, 'c:/R/.git/refs/heads/main', true)).toBe('refs/heads/main');
    expect(toGitDirPath(loc, '.git/index')).toBe('index');
    expect(toGitDirPath(loc, 'C:/r/docs/a.md', true)).toBeNull();
  });

  const parts = (over: Partial<FingerprintParts> = {}): FingerprintParts => ({
    head: 'h',
    index: 'i',
    refs: 'r',
    config: 'c',
    operation: '',
    fetch: 'f',
    locks: '',
    worktree: 'w',
    ...over,
  });

  function fakeTimers(): TrackerTimers & { advance(ms: number): Promise<void> } {
    let now = 0;
    let timers: { at: number; fn: () => void; id: number }[] = [];
    let id = 0;
    return {
      now: () => now,
      setTimeout: (fn, ms) => {
        timers.push({ at: now + ms, fn, id: ++id });
        return id;
      },
      clearTimeout: (h) => {
        timers = timers.filter((t) => t.id !== h);
      },
      async advance(ms) {
        const end = now + ms;
        for (;;) {
          const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
          if (!next) break;
          timers = timers.filter((t) => t !== next);
          now = next.at;
          next.fn();
          for (let i = 0; i < 10; i++) await Promise.resolve();
        }
        now = end;
        for (let i = 0; i < 10; i++) await Promise.resolve();
      },
    };
  }

  it('debounces 200 ms trailing with a 1 s maximum wait and emits only when the fingerprint changed', async () => {
    const t = fakeTimers();
    let current = parts();
    let computed = 0;
    const changes: RepoChange[] = [];
    const tracker = new RepoChangeTracker({
      fingerprint: async () => {
        computed++;
        return current;
      },
      makeChange: async (kinds, _p, own) => ({ kinds, ownOperation: own, snapshot: {} as RepoChange['snapshot'] }),
      onChange: (c) => changes.push(c),
      timers: t,
    });
    tracker.setBaseline(parts());
    // a burst of events every 100 ms for 1.5 s: the max wait forces a check at 1 s
    current = parts({ index: 'i2' });
    for (let i = 0; i < 15; i++) {
      tracker.ingest([{ type: 'update', path: 'index' }]);
      await t.advance(100);
    }
    expect(computed).toBe(1);
    expect(changes.map((c) => c.kinds)).toEqual([['index']]);
    await t.advance(300);
    expect(computed).toBe(2); // the trailing check after the burst; nothing new
    expect(changes).toHaveLength(1);
    // irrelevant events never trigger a check
    tracker.ingest([
      { type: 'create', path: 'objects/12/34' },
      { type: 'create', path: 'index.lock' },
    ]);
    await t.advance(1000);
    expect(computed).toBe(2);
    // own operations buffer events and refresh once at the end, flagged ownOperation
    const end = tracker.beginOwnOperation();
    current = parts({ index: 'i2', head: 'h2', refs: 'r2' });
    tracker.ingest([{ type: 'update', path: 'HEAD' }]);
    await t.advance(500);
    expect(computed).toBe(2);
    end();
    await t.advance(0);
    expect(changes.at(-1)).toMatchObject({ kinds: ['head', 'refs'], ownOperation: true });
    expect(changedKinds(null, parts())).toHaveLength(8);
  });

  it('moves the baseline only once a change is reported, so a takeover or a failed build does not lose it (regression)', async () => {
    const current = parts({ head: 'h2' });
    let release: () => void = () => {};
    let fail = false;
    const changes: RepoChange[] = [];
    const tracker = new RepoChangeTracker({
      fingerprint: async () => current,
      makeChange: async (kinds, _p, own) => {
        if (fail) throw new Error('git failed');
        await new Promise<void>((resolve) => (release = resolve));
        return { kinds, ownOperation: own, snapshot: {} as RepoChange['snapshot'] };
      },
      onChange: (c) => changes.push(c),
      timers: fakeTimers(),
    });
    tracker.setBaseline(parts());

    // Building the change failed: the next check finds it again.
    fail = true;
    await expect(tracker.check()).rejects.toThrow('git failed');
    expect(tracker.baseline).toEqual(parts());
    fail = false;

    // While the change is being built, the baseline (what a replacing CliRepo continues from) is still the old state.
    const pending = tracker.check();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(tracker.baseline).toEqual(parts());
    release();
    await pending;
    expect(changes.map((c) => c.kinds)).toEqual([['head']]);
    expect(tracker.baseline).toEqual(current);

    // Disposed while building (replaced): nothing reported, the baseline stays.
    const next = parts({ head: 'h3' });
    const t2 = new RepoChangeTracker({
      fingerprint: async () => next,
      makeChange: async (kinds, _p, own) => {
        await new Promise<void>((resolve) => (release = resolve));
        return { kinds, ownOperation: own, snapshot: {} as RepoChange['snapshot'] };
      },
      onChange: (c) => changes.push(c),
      timers: fakeTimers(),
    });
    t2.setBaseline(current);
    const p2 = t2.check();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    t2.dispose();
    release();
    expect(await p2).toBeNull();
    expect(changes).toHaveLength(1);
    expect(t2.baseline).toEqual(current);
  });

  it('signals released locks', () => {
    let released = 0;
    const tracker = new RepoChangeTracker({
      fingerprint: async () => parts(),
      makeChange: async () => ({}) as RepoChange,
      onChange: () => {},
      onLockReleased: () => released++,
      timers: fakeTimers(),
    });
    tracker.ingest([{ type: 'delete', path: 'refs/heads/main.lock' }]);
    expect(released).toBe(1);
  });
});

describe('parseWorktreeList (git worktree list --porcelain -z)', () => {
  it('reads the main and linked worktrees with their branch, lock and missing folder', () => {
    const z = [
      'worktree /src/platform',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /src/platform x',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/docs/x',
      'locked',
      '',
      'worktree /src/gone',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
      '',
    ].join('\0');
    expect(parseWorktreeList(z)).toEqual([
      { path: '/src/platform', head: '1111111111111111111111111111111111111111', branch: 'main', isMain: true, locked: false, missing: false },
      { path: '/src/platform x', head: '2222222222222222222222222222222222222222', branch: 'docs/x', isMain: false, locked: true, missing: false },
      { path: '/src/gone', head: '3333333333333333333333333333333333333333', branch: null, isMain: false, locked: false, missing: true },
    ]);
    expect(parseWorktreeList('')).toEqual([]);
  });
});
