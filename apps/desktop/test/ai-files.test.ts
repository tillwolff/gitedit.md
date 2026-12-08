import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodeFileSystem } from '@gitedit/platform-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAiFiles } from '../src/host/ai-files';

// Every test runs real git many times: a loaded Windows PC needs more than the default 5 s.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Whole-repository reads for AI (FR-AI-11, FR-AI-20): the scope and never-read checks run on the path the agent names,
 * so the host reads a file only by its own path. Regression: a junction in the docs, an NTFS stream (`x.pem::$DATA`), a
 * trailing dot or another letter case reached files the checks had not seen (.env, *.pem).
 */
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5 });
});

const git = (root: string, args: readonly string[]) =>
  new Promise<{ stdout: Uint8Array; stderr: string; exitCode: number }>((resolve) => {
    execFile('git', [...args], { cwd: root, encoding: 'buffer' }, (err, stdout, stderr) =>
      resolve({ stdout: new Uint8Array(stdout), stderr: stderr.toString('utf8'), exitCode: err ? ((err as { code?: number }).code ?? 1) : 0 }),
    );
  });

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'gaif-'));
  dirs.push(root);
  await git(root, ['init', '-q']);
  await mkdir(join(root, 'docs'));
  await mkdir(join(root, 'secrets'));
  await writeFile(join(root, 'docs', 'page.md'), '# Page\n');
  await writeFile(join(root, 'secrets', 'server.pem'), '-----BEGIN PRIVATE KEY-----\n');
  await symlink(join(root, 'secrets'), join(root, 'docs', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  return { root, files: createAiFiles({ git }) };
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe('AI file reads (FR-AI-11)', () => {
  it('reads a file by its own path', async () => {
    const { root, files } = await repo();
    expect(text(await files.readFile(root, 'docs/page.md'))).toBe('# Page\n');
  });

  it('refuses another name for a file and says its own path', async () => {
    const { root, files } = await repo();
    await expect(files.readFile(root, 'docs/linked/server.pem')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: 'docs/linked/server.pem is another name for secrets/server.pem. Read it by its own path, secrets/server.pem.',
    });
  });

  it('checks a page AI reads through the workspace the same way: own path, not ignored; a missing file passes', async () => {
    const { root, files } = await repo();
    await expect(files.checkPath(root, 'docs/page.md')).resolves.toBeUndefined();
    await expect(files.checkPath(root, 'docs/linked/server.pem')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await writeFile(join(root, '.gitignore'), 'docs/private.md\n');
    await writeFile(join(root, 'docs', 'private.md'), '# Private\n');
    await expect(files.checkPath(root, 'docs/private.md')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(files.checkPath(root, 'docs/new.md')).resolves.toBeUndefined();
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('refuses another letter case on a case-insensitive volume', async () => {
    const { root, files } = await repo();
    await expect(files.readFile(root, 'docs/PAGE.md')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it.runIf(process.platform === 'win32')('refuses NTFS stream and trailing-dot names on Windows', async () => {
    const { root, files } = await repo();
    await expect(files.readFile(root, 'secrets/server.pem::$DATA')).rejects.toMatchObject({ code: expect.stringMatching(/PERMISSION_DENIED|NOT_FOUND/) });
    await expect(files.readFile(root, 'secrets/server.pem.')).rejects.toMatchObject({ code: expect.stringMatching(/PERMISSION_DENIED|NOT_FOUND/) });
  });
});

/**
 * RelPaths are NFC, but a name can be stored in NFD on disk (macOS tools, HFS+, a cloned repository on Linux). The
 * workspace opens such an entry by its NFC path, so the host checks must look at that same entry. Regression: the
 * check called the NFC path missing on a normalization-sensitive volume (NTFS, Linux) and skipped the own-path and
 * ignore checks, while the workspace then read an ignored file or followed a link to `.env`; and on macOS, where
 * realpath returns the stored NFD name, an ordinary NFD page counted as "another name" for itself.
 */
describe('AI file checks with NFD names on disk (FR-AI-11)', () => {
  const nfc = 'résumé'.normalize('NFC');
  const nfd = nfc.normalize('NFD');

  /** What the workspace reads for `path` (the same file system the pages and diagrams services use). */
  const workspaceRead = async (root: string, path: string) => text(await (await createNodeFileSystem({ root })).readFile(path));

  it('checks and reads an ordinary page whose name is stored in NFD by its NFC path', async () => {
    const { root, files } = await repo();
    await writeFile(join(root, 'docs', `${nfd}.md`), '# CV\n');
    await expect(files.checkPath(root, `docs/${nfc}.md`)).resolves.toBeUndefined();
    expect(text(await files.readFile(root, `docs/${nfc}.md`))).toBe('# CV\n');
  });

  it('refuses an ignored file whose name is stored in NFD', async () => {
    const { root, files } = await repo();
    await writeFile(join(root, '.gitignore'), 'docs/drafts/\n');
    await mkdir(join(root, 'docs', 'drafts'));
    await writeFile(join(root, 'docs', 'drafts', `${nfd}.md`), 'IGNORED SECRET\n');
    expect(await workspaceRead(root, `docs/drafts/${nfc}.md`)).toBe('IGNORED SECRET\n');
    await expect(files.checkPath(root, `docs/drafts/${nfc}.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(files.readFile(root, `docs/drafts/${nfc}.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  // git compares ignore patterns with the name's bytes, except on macOS, where it precomposes names to NFC first.
  it.runIf(process.platform !== 'darwin')('refuses a file that git ignores by the NFD spelling of its name', async () => {
    const { root, files } = await repo();
    await writeFile(join(root, '.gitignore'), `docs/${nfd}.md\n`);
    await writeFile(join(root, 'docs', `${nfd}.md`), 'IGNORED SECRET\n');
    await expect(files.checkPath(root, `docs/${nfc}.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('refuses a folder link with an NFD name that leads into an ignored folder', async () => {
    const { root, files } = await repo();
    await writeFile(join(root, '.gitignore'), 'config/\n');
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'secrets.md'), 'TOKEN=abc\n');
    await symlink(join(root, 'config'), join(root, 'docs', nfd), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await workspaceRead(root, `docs/${nfc}/secrets.md`)).toBe('TOKEN=abc\n');
    await expect(files.checkPath(root, `docs/${nfc}/secrets.md`)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: `docs/${nfc}/secrets.md is another name for config/secrets.md. Read it by its own path, config/secrets.md.`,
    });
  });

  it('refuses a file link with an NFD name that leads to .env', async (ctx) => {
    const { root, files } = await repo();
    await writeFile(join(root, '.env'), 'TOKEN=abc\n');
    // Windows creates file symbolic links only in Developer Mode or as administrator.
    try {
      await symlink(join(root, '.env'), join(root, 'docs', `${nfd}.md`), 'file');
    } catch {
      return ctx.skip();
    }
    await expect(files.checkPath(root, `docs/${nfc}.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('lets a path that does not exist under any normalization through', async () => {
    const { root, files } = await repo();
    await expect(files.checkPath(root, `docs/${nfc}/new.md`)).resolves.toBeUndefined();
  });

  // Regression: a folder whose NFC name is a link to nothing made the check stop there and call the path missing, while
  // the workspace passes such a folder by and reads the NFD folder next to it. macOS volumes keep only one of two names
  // that differ in normalization, so the layout exists on Windows and Linux (a cloned repository can bring it).
  it.skipIf(process.platform === 'darwin')('looks past a dangling link with the NFC name to the NFD folder the workspace reads', async () => {
    const { root, files } = await repo();
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await writeFile(join(root, '.gitignore'), 'secret.md\n');
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'token.md'), 'TOKEN=abc\n');
    await mkdir(join(root, 'docs', nfd));
    await writeFile(join(root, 'docs', nfd, 'secret.md'), 'IGNORED SECRET\n');
    await symlink(join(root, 'config'), join(root, 'docs', nfd, 'sub'), linkType);
    await symlink(join(root, 'nowhere'), join(root, 'docs', nfc), linkType);
    expect(await workspaceRead(root, `docs/${nfc}/secret.md`)).toBe('IGNORED SECRET\n');
    expect(await workspaceRead(root, `docs/${nfc}/sub/token.md`)).toBe('TOKEN=abc\n');
    await expect(files.checkPath(root, `docs/${nfc}/secret.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(files.checkPath(root, `docs/${nfc}/sub/token.md`)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: `docs/${nfc}/sub/token.md is another name for config/token.md. Read it by its own path, config/token.md.`,
    });
    await expect(files.readFile(root, `docs/${nfc}/sub/token.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  // Regression: one `git check-ignore` for both spellings dies with 128 when git refuses the NFC one, and so never said
  // that it ignores the NFD name the workspace reads. git refuses a path inside a gitlink ("is in submodule") and, on
  // Linux or with real symbolic links on Windows, a path beyond a link ("is beyond a symbolic link"); a cloned
  // repository can bring both. macOS volumes keep only one of two names that differ in normalization, and git there
  // precomposes every name to NFC, so both spellings get the same answer.
  describe.skipIf(process.platform === 'darwin')('when git refuses the NFC spelling of a name stored in NFD', () => {
    const ignored = (path: string) => ({ code: 'PERMISSION_DENIED', message: `${path} is ignored by git, so AI does not read it.` });
    const unchecked = (path: string) => ({ code: 'PERMISSION_DENIED', message: `git could not tell whether it ignores ${path}, so AI does not read it.` });

    /** `docs/<nfd>/` with an ignored `secret.md` and an ordinary `page.md`. */
    async function nfdFolder(root: string) {
      await writeFile(join(root, '.gitignore'), 'secret.md\n');
      await mkdir(join(root, 'docs', nfd));
      await writeFile(join(root, 'docs', nfd, 'secret.md'), 'IGNORED SECRET\n');
      await writeFile(join(root, 'docs', nfd, 'page.md'), '# Page\n');
    }

    /** Makes git refuse every NFC path below `docs/<nfc>` with exit 128: a gitlink at that name in the index. */
    async function gitlinkAtNfcName(root: string) {
      const oid = text((await git(root, ['hash-object', '-w', '.gitignore'])).stdout).trim();
      expect((await git(root, ['update-index', '--add', '--cacheinfo', `160000,${oid},docs/${nfc}`])).exitCode).toBe(0);
    }

    /** A real folder link (`dir`), which git treats as a link, unlike a junction; the test is skipped where none can be made. */
    async function dirLink(target: string, path: string, skip: () => void): Promise<void> {
      try {
        await symlink(target, path, 'dir');
      } catch {
        skip();
      }
    }

    it('refuses a file that git ignores by the stored spelling, inside a gitlink with the NFC name', async () => {
      const { root, files } = await repo();
      await nfdFolder(root);
      await gitlinkAtNfcName(root);
      expect(await workspaceRead(root, `docs/${nfc}/secret.md`)).toBe('IGNORED SECRET\n');
      await expect(files.checkPath(root, `docs/${nfc}/secret.md`)).rejects.toMatchObject(ignored(`docs/${nfc}/secret.md`));
      await expect(files.readFile(root, `docs/${nfc}/secret.md`)).rejects.toMatchObject(ignored(`docs/${nfc}/secret.md`));
    });

    it('refuses a file that git could not check by the name the agent used', async () => {
      const { root, files } = await repo();
      await nfdFolder(root);
      await gitlinkAtNfcName(root);
      expect(await workspaceRead(root, `docs/${nfc}/page.md`)).toBe('# Page\n');
      await expect(files.checkPath(root, `docs/${nfc}/page.md`)).rejects.toMatchObject(unchecked(`docs/${nfc}/page.md`));
      await expect(files.readFile(root, `docs/${nfc}/page.md`)).rejects.toMatchObject(unchecked(`docs/${nfc}/page.md`));
    });

    it('refuses an ignored file behind a folder link with the NFC name to its NFD twin', async (ctx) => {
      const { root, files } = await repo();
      await nfdFolder(root);
      await dirLink(join(root, 'docs', nfd), join(root, 'docs', nfc), () => ctx.skip());
      expect(await workspaceRead(root, `docs/${nfc}/secret.md`)).toBe('IGNORED SECRET\n');
      await expect(files.checkPath(root, `docs/${nfc}/secret.md`)).rejects.toMatchObject(ignored(`docs/${nfc}/secret.md`));
      await expect(files.readFile(root, `docs/${nfc}/secret.md`)).rejects.toMatchObject(ignored(`docs/${nfc}/secret.md`));
    });

    it('refuses an ignored file in the NFD folder behind a dangling folder link with the NFC name', async (ctx) => {
      const { root, files } = await repo();
      await nfdFolder(root);
      await dirLink(join(root, 'nowhere'), join(root, 'docs', nfc), () => ctx.skip());
      expect(await workspaceRead(root, `docs/${nfc}/secret.md`)).toBe('IGNORED SECRET\n');
      await expect(files.checkPath(root, `docs/${nfc}/secret.md`)).rejects.toMatchObject(ignored(`docs/${nfc}/secret.md`));
      await expect(files.readFile(root, `docs/${nfc}/secret.md`)).rejects.toMatchObject(ignored(`docs/${nfc}/secret.md`));
    });
  });

  it('refuses a missing file that git ignores', async () => {
    const { root, files } = await repo();
    await writeFile(join(root, '.gitignore'), 'secret.md\n');
    await expect(files.checkPath(root, 'docs/secret.md')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: 'docs/secret.md is ignored by git, so AI does not read it.',
    });
  });
});

/**
 * Files inside a submodule: the superproject's git cannot check them ("is in submodule", exit 128), and listing,
 * search and the page tree never show them (FR-REPO-13), so AI does not read them (FR-AI-11). Regression: a name with
 * one spelling (ASCII, or stored in NFC) got a single `git check-ignore`, whose exit 128 counted as "not ignored", so
 * AI read a file that the submodule's own `.gitignore` ignores.
 */
describe('AI file checks inside a submodule (FR-AI-11)', () => {
  const unchecked = (path: string) => ({ code: 'PERMISSION_DENIED', message: `git could not tell whether it ignores ${path}, so AI does not read it.` });

  /** `vendor/`: a repository of its own whose `.gitignore` ignores `local-settings.json`, as a gitlink in the index. */
  async function submodule(root: string) {
    const sub = join(root, 'vendor');
    await mkdir(sub);
    await git(sub, ['init', '-q']);
    await writeFile(join(sub, '.gitignore'), 'local-settings.json\n');
    await writeFile(join(sub, 'local-settings.json'), '{ "token": "abc" }\n');
    await writeFile(join(sub, 'README.md'), '# Vendor\n');
    expect((await git(sub, ['check-ignore', '-q', '--', 'local-settings.json'])).exitCode).toBe(0);
    // The gitlink `git submodule add` leaves in the index (git only looks at the mode, not at the commit).
    const oid = text((await git(root, ['hash-object', '-w', 'docs/page.md'])).stdout).trim();
    expect((await git(root, ['update-index', '--add', '--cacheinfo', `160000,${oid},vendor`])).exitCode).toBe(0);
  }

  it('refuses a file that the submodule ignores', async () => {
    const { root, files } = await repo();
    await submodule(root);
    await expect(files.checkPath(root, 'vendor/local-settings.json')).rejects.toMatchObject(unchecked('vendor/local-settings.json'));
    await expect(files.readFile(root, 'vendor/local-settings.json')).rejects.toMatchObject(unchecked('vendor/local-settings.json'));
  });

  it('refuses a file in the submodule that it does not ignore, and a new one', async () => {
    const { root, files } = await repo();
    await submodule(root);
    await expect(files.checkPath(root, 'vendor/README.md')).rejects.toMatchObject(unchecked('vendor/README.md'));
    await expect(files.readFile(root, 'vendor/README.md')).rejects.toMatchObject(unchecked('vendor/README.md'));
    await expect(files.checkPath(root, 'vendor/new.md')).rejects.toMatchObject(unchecked('vendor/new.md'));
  });

  it('still reads the files next to the submodule', async () => {
    const { root, files } = await repo();
    await submodule(root);
    expect(text(await files.readFile(root, 'docs/page.md'))).toBe('# Page\n');
    await expect(files.checkPath(root, 'docs/new.md')).resolves.toBeUndefined();
  });
});

/**
 * git reads a path that starts with `:` as pathspec magic, also after `--`. Regression: `git check-ignore` then checked
 * another path (`:memory:` as `memory:`, `:cache/x.md` as `cache/x.md`) or could not check it at all (`:^x.md`), so a
 * file git ignores under such a name passed. Windows cannot store `:` in a name, so the checks run on missing files,
 * which are refused when git ignores their path, as an existing one is.
 */
describe('AI file checks of names that start with a colon (FR-AI-11)', () => {
  it('asks git about the name itself, not about the pathspec it spells', async () => {
    const { root, files } = await repo();
    await writeFile(join(root, '.gitignore'), ':memory:\n/:cache/\ntoken.md\n');
    for (const path of [':memory:', ':cache/token2.md', ':^x/token.md', ':!x/token.md'])
      await expect(files.checkPath(root, path)).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: `${path} is ignored by git, so AI does not read it.`,
      });
    await expect(files.checkPath(root, ':notes.md')).resolves.toBeUndefined();
    await expect(files.checkPath(root, 'memory:')).resolves.toBeUndefined();
  });
});

/**
 * Without `--no-index`, `git check-ignore` counts a path as tracked when it matches the index as a glob, not only by its
 * own name. Regression: an ignored, untracked `docs/[ab].secret` was read because the glob matched the force-added
 * `docs/a.secret`. `[` and `]` are valid in names everywhere; `*` and `?` everywhere but Windows.
 */
describe('AI file checks of names with glob characters (FR-AI-11)', () => {
  const ignored = (path: string) => ({ code: 'PERMISSION_DENIED', message: `${path} is ignored by git, so AI does not read it.` });
  const names = ['[ab].secret', ...(process.platform === 'win32' ? [] : ['*.secret', '?.secret'])];

  it('refuses an ignored file whose name, as a glob, matches a tracked file; the tracked file is still read', async () => {
    const { root, files } = await repo();
    await writeFile(join(root, '.gitignore'), '*.secret\n');
    await writeFile(join(root, 'docs', 'a.secret'), 'tracked\n');
    expect((await git(root, ['add', '-f', '--', 'docs/a.secret'])).exitCode).toBe(0);
    for (const name of names) {
      const path = `docs/${name}`;
      await expect(files.checkPath(root, path)).rejects.toMatchObject(ignored(path));
      await writeFile(join(root, 'docs', name), 'TOKEN\n');
      await expect(files.checkPath(root, path)).rejects.toMatchObject(ignored(path));
      await expect(files.readFile(root, path)).rejects.toMatchObject(ignored(path));
    }
    expect(text(await files.readFile(root, 'docs/a.secret'))).toBe('tracked\n');
    await expect(files.checkPath(root, 'docs/a.secret')).resolves.toBeUndefined();
  });
});

/**
 * When git cannot read an ignore file, it warns ("unable to access '<file>'") and answers without its rules. On Windows
 * without `core.longpaths` (the default) that is every `.gitignore` beyond MAX_PATH ("Filename too long"), which Node
 * reads without trouble. Regression: `git check-ignore` then said "not ignored", and AI read a file that such a
 * `.gitignore` ignores.
 */
describe('AI file checks with an ignore file git cannot read (FR-AI-11)', () => {
  const unchecked = (path: string) => ({ code: 'PERMISSION_DENIED', message: `git could not tell whether it ignores ${path}, so AI does not read it.` });

  it.runIf(process.platform === 'win32')('refuses a file that a .gitignore beyond the Windows path limit ignores', async () => {
    const { root } = await repo();
    // git as on a machine without `core.longpaths`: a setting the AI's calls give comes after this one and wins.
    const files = createAiFiles({ git: (dir, args) => git(dir, ['-c', 'core.longpaths=false', ...args]) });
    const folders = Array.from({ length: 12 }, (_, i) => `folder-number-${i}-abcdefghij`);
    const deep = join(root, ...folders);
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, '.gitignore'), 'secret.md\n');
    await writeFile(join(deep, 'secret.md'), 'TOKEN\n');
    await writeFile(join(deep, 'page.md'), '# Page\n');
    expect(join(deep, '.gitignore').length).toBeGreaterThan(260);
    const rel = folders.join('/');
    const message = `${rel}/secret.md is ignored by git, so AI does not read it.`;
    await expect(files.readFile(root, `${rel}/secret.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message });
    await expect(files.checkPath(root, `${rel}/secret.md`)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message });
    expect(text(await files.readFile(root, `${rel}/page.md`))).toBe('# Page\n');
    expect((await files.listFiles(root, rel)).map((f) => f.path)).toEqual([`${rel}/.gitignore`, `${rel}/page.md`]);
  });

  it('refuses a file, a listing and a search when git says it could not read an ignore file', async () => {
    const { root } = await repo();
    const warning = "warning: unable to access 'docs/.gitignore': Permission denied\n";
    const files = createAiFiles({
      git: async (dir, args) => {
        const r = await git(dir, args);
        return args.includes('check-ignore') || args.includes('ls-files') || args.includes('grep') ? { ...r, stderr: `${r.stderr}${warning}` } : r;
      },
    });
    await expect(files.readFile(root, 'docs/page.md')).rejects.toMatchObject(unchecked('docs/page.md'));
    await expect(files.checkPath(root, 'docs/page.md')).rejects.toMatchObject(unchecked('docs/page.md'));
    await expect(files.listFiles(root, 'docs')).rejects.toMatchObject({ code: 'GIT_FAILED' });
    await expect(files.searchFiles(root, 'Page', { folder: 'docs', limit: 10 })).rejects.toMatchObject({ code: 'GIT_FAILED' });
  });

  it('refuses a file when the excludes file or info/exclude is a link that loops: only an in-tree .gitignore is never followed', async () => {
    const { root } = await repo();
    for (const warning of [
      "warning: unable to access '/home/user/.config/git/ignore': Too many levels of symbolic links\n",
      "warning: unable to access '.git/info/exclude': Too many levels of symbolic links\n",
      "warning: unable to access 'docs/.gitignore-shared': Too many levels of symbolic links\n",
      // Regression: an excludes file named .gitignore (`~/.gitignore`) passed as an in-tree one. git prints it by the
      // path it is configured with (`~` expanded), an in-tree one relative to the work tree.
      "warning: unable to access '/home/user/.gitignore': Too many levels of symbolic links\n",
      "warning: unable to access '/Users/me/.gitignore': Symbolic link loop\n",
      "warning: unable to access 'C:/Users/me/.gitignore': Too many levels of symbolic links\n",
      "warning: unable to access 'C:\\Users\\me\\.gitignore': Too many levels of symbolic links\n",
      "warning: unable to access '//server/share/.gitignore': Too many levels of symbolic links\n",
    ]) {
      const files = createAiFiles({
        git: async (dir, args) => {
          const r = await git(dir, args);
          return args.includes('check-ignore') || args.includes('ls-files') || args.includes('grep') ? { ...r, stderr: `${r.stderr}${warning}` } : r;
        },
      });
      await expect(files.readFile(root, 'docs/page.md')).rejects.toMatchObject(unchecked('docs/page.md'));
      await expect(files.listFiles(root, '')).rejects.toMatchObject({ code: 'GIT_FAILED' });
      await expect(files.searchFiles(root, 'Page', { folder: null, limit: 10 })).rejects.toMatchObject({ code: 'GIT_FAILED' });
    }
  });

  // Regression: since git 2.32, git never follows an in-tree `.gitignore` or `.gitattributes` that is a symbolic link and
  // warns about it on every call ("unable to access '<file>': Too many levels of symbolic links", ELOOP, also from Git
  // for Windows). Its rules apply nowhere, so git's answer is final, but AI refused every file in that folder and failed
  // whole-repository listing and search. Attributes do not decide what git ignores, so a `.gitattributes` git cannot
  // read does not count either.
  // Git for Windows words ELOOP its own way (Git for Windows 2.5x on GitHub's windows-2025 runner).
  it.each(['Too many levels of symbolic links', 'too many symbolic link levels'])(
    'reads, lists and searches when git refuses a symbolic-link .gitignore (%s) or cannot read a .gitattributes',
    async (reason) => {
      const { root } = await repo();
      await writeFile(join(root, '.gitignore'), 'secret.md\n');
      await writeFile(join(root, 'docs', 'secret.md'), 'TOKEN\n');
      const refused = `warning: unable to access 'docs/.gitignore': ${reason}\n`;
      const attributes = "warning: unable to access 'docs/.gitattributes': Permission denied\n";
      const files = createAiFiles({
        git: async (dir, args) => {
          const r = await git(dir, args);
          const extra = args.includes('grep') ? `${refused}${attributes}` : args.includes('check-ignore') || args.includes('ls-files') ? refused : '';
          return { ...r, stderr: `${r.stderr}${extra}` };
        },
      });
      expect(text(await files.readFile(root, 'docs/page.md'))).toBe('# Page\n');
      await expect(files.checkPath(root, 'docs/page.md')).resolves.toBeUndefined();
      expect((await files.listFiles(root, '')).map((f) => f.path)).toEqual(expect.arrayContaining(['docs/page.md']));
      expect((await files.searchFiles(root, '# Page', { folder: null, limit: 10 })).map((r) => r.path)).toEqual(['docs/page.md']);
      // The rules git reads still apply.
      await expect(files.readFile(root, 'docs/secret.md')).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
        message: 'docs/secret.md is ignored by git, so AI does not read it.',
      });
      expect((await files.listFiles(root, '')).map((f) => f.path)).not.toContain('docs/secret.md');
    },
  );

  it('reads, lists and searches a repository with a .gitignore and a .gitattributes that are symbolic links', async (ctx) => {
    const { root } = await repo();
    // As the host runs git: the warning in English.
    const gitC = (dir: string, args: readonly string[]) =>
      new Promise<{ stdout: Uint8Array; stderr: string; exitCode: number }>((resolve) => {
        execFile('git', [...args], { cwd: dir, encoding: 'buffer', env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' } }, (err, stdout, stderr) =>
          resolve({ stdout: new Uint8Array(stdout), stderr: stderr.toString('utf8'), exitCode: err ? ((err as { code?: number }).code ?? 1) : 0 }),
        );
      });
    const files = createAiFiles({ git: gitC });
    await mkdir(join(root, 'shared'));
    await writeFile(join(root, 'shared', 'gitignore'), 'secret.md\n');
    await writeFile(join(root, 'shared', 'gitattributes'), '*.md text\n');
    await writeFile(join(root, 'docs', 'secret.md'), 'TOKEN\n');
    // Windows creates file symbolic links only in Developer Mode or as administrator.
    try {
      await symlink(join('..', 'shared', 'gitignore'), join(root, 'docs', '.gitignore'), 'file');
      await symlink(join('..', 'shared', 'gitattributes'), join(root, 'docs', '.gitattributes'), 'file');
    } catch {
      return ctx.skip();
    }
    // git refuses the links and warns (it applies no rules from them: docs/secret.md is not ignored).
    const warned = await gitC(root, ['check-ignore', '-q', '--', './docs/page.md']);
    expect(warned.exitCode).toBe(1);
    // ELOOP in the C library's words: glibc, or Git for Windows' own.
    expect(warned.stderr).toMatch(/unable to access 'docs\/\.gitignore': (Too many levels of symbolic links|too many symbolic link levels)/);
    expect(text(await files.readFile(root, 'docs/page.md'))).toBe('# Page\n');
    await expect(files.checkPath(root, 'docs/page.md')).resolves.toBeUndefined();
    expect((await files.listFiles(root, '')).map((f) => f.path)).toEqual(expect.arrayContaining(['docs/page.md', 'docs/secret.md']));
    expect((await files.searchFiles(root, '# Page', { folder: null, limit: 10 })).map((r) => r.path)).toEqual(['docs/page.md']);
  });
});

/**
 * Listing and search give git the folder as a pathspec, which git reads as magic when it starts with `:` (also after
 * `--`) and as a glob when it has `*`, `?` or `[`. Regression: `:docs` listed `docs/`, `:!docs` everything but
 * `docs/`, and `d*` every folder whose name starts with `d`. Windows cannot store `:`, `*` or `?` in a name, so there
 * such a folder does not exist and nothing is listed.
 */
describe('AI listing and search of a folder by its own name (FR-AI-11)', () => {
  const listed = async (files: ReturnType<typeof createAiFiles>, root: string, folder: string) => (await files.listFiles(root, folder)).map((f) => f.path);
  const found = async (files: ReturnType<typeof createAiFiles>, root: string, folder: string | null, query = '#') =>
    (await files.searchFiles(root, query, { folder, limit: 10 })).map((r) => `${r.path}:${r.line}:${r.text}`);

  it('lists and searches no other folder than the one it names', async () => {
    const { root, files } = await repo();
    await mkdir(join(root, 'other'));
    await writeFile(join(root, 'other', 'b.md'), '# b\n');
    for (const folder of [':docs', ':!docs', ':^docs', ':(glob)docs', ':other', 'd*', 'o?her', '[o]ther']) {
      expect(await listed(files, root, folder)).toEqual([]);
      expect(await found(files, root, folder)).toEqual([]);
    }
    expect(await listed(files, root, 'other')).toEqual(['other/b.md']);
    expect(await found(files, root, 'other')).toEqual(['other/b.md:1:# b']);
    expect(await listed(files, root, '')).toEqual(expect.arrayContaining(['docs/page.md', 'other/b.md']));
    expect(await found(files, root, null, '# b')).toEqual(['other/b.md:1:# b']);
  });

  it.skipIf(process.platform === 'win32')('lists and searches a folder whose name starts with a colon or has glob characters', async () => {
    const { root, files } = await repo();
    for (const name of [':x', 'd*', '[d]ocs']) {
      await mkdir(join(root, name));
      await writeFile(join(root, name, 'n.md'), `# n in ${name}\n`);
      expect(await listed(files, root, name)).toEqual([`${name}/n.md`]);
      expect(await found(files, root, name)).toEqual([`${name}/n.md:1:# n in ${name}`]);
    }
  });
});
