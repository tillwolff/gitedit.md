import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FETCH_COMMAND,
  LIBAVOID_BUNDLE,
  LIBAVOID_FILE,
  checkoutCommit,
  checkoutGaps,
  checkoutGapsIn,
  checkoutProblem,
  installedMatches,
  manifestOf,
  replaceLibavoid,
  webappDir,
} from '../scripts/webapp.mjs';

// Regression: a checkout under a deep worktree path left three files over Windows' MAX_PATH unwritten, git exited 0,
// and the pruned tree (2,789 instead of 2,792 files) was recorded as the pinned manifest.
const LONG = 'src/main/webapp/img/lib/azure2/ai_machine_learning/Machine_Learning_Studio_Classic_Web_Services.svg';

describe('checkoutGaps', () => {
  it('is empty for a clean work tree', () => {
    expect(checkoutGaps('')).toEqual({ missing: [], changed: [] });
  });

  it('separates missing files from other differences', () => {
    const status = [` D ${LONG}`, 'D  LICENSE', ' M src/main/webapp/js/app.min.js', '?? src/main/webapp/stray.txt', 'R  new.js', 'old.js', ''].join('\0');
    expect(checkoutGaps(status)).toEqual({
      missing: [LONG, 'LICENSE'],
      changed: ['src/main/webapp/js/app.min.js', 'src/main/webapp/stray.txt', 'new.js'],
    });
  });
});

describe('checkoutProblem', () => {
  it('accepts a clean checkout', () => {
    expect(checkoutProblem({ missing: [], changed: [] }, 'cache')).toBeNull();
  });

  it('names the missing files, the longest path and the long-path remedies', () => {
    const cache = join('C:', 'deep', 'vendor', '.cache', '0f419a92c769adb5fb20f2b18053a5ae8c7e4993');
    const message = checkoutProblem({ missing: [LONG], changed: [] }, cache);
    expect(message).toContain('incomplete');
    expect(message).toContain(LONG);
    expect(message).toContain(`${join(cache, ...LONG.split('/')).length} characters`);
    expect(message).toContain('LongPathsEnabled');
    expect(message).toContain('core.longpaths');
    expect(message).toContain(FETCH_COMMAND);
  });

  it('shortens long lists', () => {
    const missing = Array.from({ length: 13 }, (_, i) => `f${i}.svg`);
    expect(checkoutProblem({ missing, changed: [] }, 'cache')).toContain('f9.svg, and 3 more');
  });

  it('reports other differences with the cache to delete', () => {
    expect(checkoutProblem({ missing: [], changed: ['stray.txt'] }, 'cache')).toContain('Delete cache');
  });
});

// Real git runs: a loaded Windows PC needs more than the default 5 s.
describe('checkoutGapsIn (real git)', { timeout: 30_000 }, () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
  };

  it('finds a tracked file the checkout did not write', () => {
    dir = mkdtempSync(join(tmpdir(), 'gedio-'));
    git('init', '-q');
    mkdirSync(join(dir, 'src', 'main', 'webapp', 'img'), { recursive: true });
    writeFileSync(join(dir, 'LICENSE'), 'license\n');
    writeFileSync(join(dir, 'src', 'main', 'webapp', 'img', 'a.svg'), '<svg/>\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'pin');
    expect(checkoutGapsIn(dir)).toEqual({ missing: [], changed: [] });

    rmSync(join(dir, 'src', 'main', 'webapp', 'img', 'a.svg'));
    writeFileSync(join(dir, 'src', 'main', 'webapp', 'stray.txt'), 'x\n');
    expect(checkoutGapsIn(dir)).toEqual({ missing: ['src/main/webapp/img/a.svg'], changed: ['src/main/webapp/stray.txt'] });
  });
});

describe('checkoutCommit: byte for byte, whatever the git configuration (real git)', { timeout: 30_000 }, () => {
  // Regression: the pinned manifest was recorded from a CRLF checkout (core.autocrlf=true on Windows), so the fetch
  // failed with "draw.io webapp manifest mismatch" on every machine that checks out LF.
  const env = { ...process.env };
  let root = '';
  afterEach(() => {
    process.env = { ...env };
    rmSync(root, { recursive: true, force: true });
  });

  const FILES: Record<string, string> = {
    LICENSE: 'License line 1\nline 2\n',
    'src/main/webapp/js/app.min.js': 'var a = 1;\nvar b = 2;\n',
    'src/main/webapp/index.html': '<p>\n$Id$\n</p>\n',
    'README.md': 'outside the sparse checkout\n',
  };
  const run = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  /** An "upstream" repository with LF files, served over file:// with blob filters and fetches by commit allowed. */
  const upstream = () => {
    root = mkdtempSync(join(tmpdir(), 'gedio-raw-'));
    const dir = join(root, 'upstream');
    for (const [rel, text] of Object.entries(FILES)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    run(dir, '-c', 'core.autocrlf=false', 'init', '-q');
    run(dir, '-c', 'core.autocrlf=false', 'add', '-A');
    run(dir, '-c', 'core.autocrlf=false', 'commit', '-q', '-m', 'pin');
    run(dir, 'config', 'uploadpack.allowFilter', 'true');
    run(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    return { repository: pathToFileURL(dir).href, commit: run(dir, 'rev-parse', 'HEAD') };
  };
  /** The user's git configuration converts to CRLF and expands $Id$, as some Windows set-ups do. */
  const hostileGit = () => {
    const attributes = join(root, 'attributes');
    writeFileSync(attributes, '* text eol=crlf ident\n');
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'core.autocrlf',
      GIT_CONFIG_VALUE_0: 'true',
      GIT_CONFIG_KEY_1: 'core.eol',
      GIT_CONFIG_VALUE_1: 'crlf',
      GIT_CONFIG_KEY_2: 'core.attributesFile',
      GIT_CONFIG_VALUE_2: attributes,
    });
  };
  const expectBlobs = (cache: string) => {
    for (const [rel, text] of Object.entries(FILES)) {
      if (rel === 'README.md') expect(existsSync(join(cache, rel))).toBe(false);
      else expect(readFileSync(join(cache, rel), 'utf8')).toBe(text);
    }
    expect(checkoutGapsIn(cache)).toEqual({ missing: [], changed: [] });
  };

  it('checks out the blobs as committed under a configuration that converts to CRLF', async () => {
    const pin = upstream();
    hostileGit();
    const cache = join(root, 'cache');
    await checkoutCommit(pin, cache);
    expect(readFileSync(join(cache, 'LICENSE'), 'utf8')).not.toContain('\r');
    expectBlobs(cache);
  });

  it('writes a cache from before again (CRLF that git status cannot see), without the network', async () => {
    const pin = upstream();
    hostileGit();
    const cache = join(root, 'cache');
    // The checkout the earlier fetch made: the user's settings applied.
    mkdirSync(cache, { recursive: true });
    run(cache, 'init', '-q');
    run(cache, 'remote', 'add', 'origin', pin.repository);
    run(cache, 'sparse-checkout', 'set', '--no-cone', '/src/main/webapp/', '/LICENSE');
    run(cache, 'fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', pin.commit);
    run(cache, '-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD');
    expect(readFileSync(join(cache, 'LICENSE'), 'utf8')).toBe('License line 1\r\nline 2\r\n');
    expect(checkoutGapsIn(cache)).toEqual({ missing: [], changed: [] }); // looks clean
    run(cache, 'remote', 'set-url', 'origin', pathToFileURL(join(root, 'gone')).href);
    await checkoutCommit(pin, cache);
    expectBlobs(cache);
  });

  it('leaves a byte-for-byte cache alone', async () => {
    const pin = upstream();
    const cache = join(root, 'cache');
    await checkoutCommit(pin, cache);
    const before = statSync(join(cache, 'LICENSE')).mtimeMs;
    hostileGit();
    run(cache, 'remote', 'set-url', 'origin', pathToFileURL(join(root, 'gone')).href);
    await checkoutCommit(pin, cache);
    expect(statSync(join(cache, 'LICENSE')).mtimeMs).toBe(before);
    expectBlobs(cache);
  });
});

describe('FETCH_COMMAND', () => {
  it('uses "run": "pnpm fetch" is a built-in that rejects --update-manifest', () => {
    expect(FETCH_COMMAND).toBe('pnpm --filter @gitedit/drawio run fetch');
  });
});

// LGPL-2.1 section 6: the app can be built with the user's own libavoid (GITEDIT_LIBAVOID in apps/desktop/scripts/build.mjs).
describe('replaceLibavoid', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** A webapp folder shaped like draw.io's: libavoid on its own and joined into the extensions bundle. */
  function webapp(bundle: (libavoid: string) => string) {
    const dir = mkdtempSync(join(tmpdir(), 'gitedit-libavoid-'));
    made.push(dir);
    const libavoid = 'var initAvoidModule=(()=>{/* JGraph build */})();\n(function(){window.Avoid={}})();\n';
    mkdirSync(join(dir, 'js', 'libavoid-js'), { recursive: true });
    writeFileSync(join(dir, LIBAVOID_FILE), libavoid);
    writeFileSync(join(dir, LIBAVOID_BUNDLE), bundle(libavoid));
    return dir;
  }

  it("puts the user's script in place of draw.io's, in the bundle and in the file", async () => {
    const dir = webapp((l) => `Bridge.init();\n${l}/*\n * libavoid-routing.js */\nvar AvoidRouting={};`);
    await replaceLibavoid(dir, 'window.Avoid = myOwnBuild()\n');
    expect(readFileSync(join(dir, LIBAVOID_BUNDLE), 'utf8')).toBe(
      'Bridge.init();\nwindow.Avoid = myOwnBuild()\n;\n/*\n * libavoid-routing.js */\nvar AvoidRouting={};',
    );
    expect(readFileSync(join(dir, LIBAVOID_FILE), 'utf8')).toBe('window.Avoid = myOwnBuild()\n;\n');
  });

  it("fails when the bundle does not hold draw.io's libavoid exactly once", async () => {
    await expect(
      replaceLibavoid(
        webapp(() => 'Bridge.init();'),
        'window.Avoid={}',
      ),
    ).rejects.toThrow(/exactly once/);
    await expect(
      replaceLibavoid(
        webapp((l) => l + l),
        'window.Avoid={}',
      ),
    ).rejects.toThrow(/exactly once/);
  });

  it('keeps the bundle code after a script that ends in a comment or has CRLF line endings', async () => {
    const dir = webapp((l) => `Bridge.init();\n${l}var AvoidRouting={};`);
    await replaceLibavoid(dir, 'window.Avoid = own();\r\n// built by me\r\n');
    const bundle = readFileSync(join(dir, LIBAVOID_BUNDLE), 'utf8');
    // The newline after draw.io's libavoid stays, so the comment cannot swallow the next part of the bundle.
    expect(bundle).toBe('Bridge.init();\nwindow.Avoid = own();\r\n// built by me\n;\nvar AvoidRouting={};');
  });

  // After a draw.io pin update: the bundle draw.io loads must still hold libavoid.min.js exactly once.
  const vendor = webappDir();
  it.skipIf(!existsSync(join(vendor, LIBAVOID_BUNDLE)))('works on the pinned draw.io webapp', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitedit-libavoid-real-'));
    made.push(dir);
    mkdirSync(join(dir, 'js', 'libavoid-js'), { recursive: true });
    for (const rel of [LIBAVOID_FILE, LIBAVOID_BUNDLE]) writeFileSync(join(dir, rel), readFileSync(join(vendor, rel)));
    const before = readFileSync(join(dir, LIBAVOID_BUNDLE), 'utf8');
    await replaceLibavoid(dir, 'window.Avoid = { own: true };');
    const after = readFileSync(join(dir, LIBAVOID_BUNDLE), 'utf8');
    expect(after).toContain('window.Avoid = { own: true };');
    expect(after).not.toContain('var initAvoidModule=');
    // Everything around libavoid stays: draw.io's code before it and the routing core after it.
    expect(after.startsWith(before.slice(0, 2000))).toBe(true);
    expect(after.endsWith(before.slice(-2000))).toBe(true);
  });

  it('refuses an empty script', async () => {
    await expect(
      replaceLibavoid(
        webapp((l) => l),
        '  \n',
      ),
    ).rejects.toThrow(/empty/);
  });
});

// A webapp folder restored from elsewhere (CI's Actions cache) is checked file by file against the pinned manifest, not
// trusted for its stamp: a changed, removed or added file of the webapp makes ensureWebapp fetch it again.
describe('installedMatches', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitedit-webapp-match-'));
    made.push(dir);
    mkdirSync(join(dir, 'js'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!doctype html>');
    writeFileSync(join(dir, 'js', 'app.min.js'), 'var App = {};');
    return dir;
  };

  it('accepts the pinned files with the stamp and our overlay files next to them', async () => {
    const dir = folder();
    const pinned = await manifestOf(dir);
    writeFileSync(join(dir, '.gitedit-manifest.json'), JSON.stringify(pinned));
    writeFileSync(join(dir, 'gitedit.html'), '<!doctype html><title>ours</title>');
    expect(await installedMatches(dir, pinned)).toBe(true);
  });

  it('refuses a changed, a missing or an added file', async () => {
    const changed = folder();
    const pinned = await manifestOf(changed);
    writeFileSync(join(changed, 'js', 'app.min.js'), 'var App = {}; steal();');
    expect(await installedMatches(changed, pinned)).toBe(false);
    const missing = folder();
    rmSync(join(missing, 'index.html'));
    expect(await installedMatches(missing, pinned)).toBe(false);
    const added = folder();
    writeFileSync(join(added, 'js', 'extra.js'), 'steal();');
    expect(await installedMatches(added, pinned)).toBe(false);
  });

  it('leaves out only the exact overlay paths, so an extra file under gitedit/ fails', async () => {
    const dir = folder();
    const pinned = await manifestOf(dir);
    mkdirSync(join(dir, 'gitedit'), { recursive: true });
    writeFileSync(join(dir, 'gitedit', 'shim.js'), '// ours');
    expect(await installedMatches(dir, pinned)).toBe(true);
    writeFileSync(join(dir, 'gitedit', 'extra.js'), 'steal();');
    expect(await installedMatches(dir, pinned)).toBe(false);
  });

  // Symlinks are skipped by the manifest, but the desktop build copies them and electron-builder packs their targets.
  it.skipIf(process.platform === 'win32')('refuses a symlinked file or folder added next to the pinned files', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'gitedit-webapp-outside-'));
    made.push(outside);
    writeFileSync(join(outside, 'evil.js'), 'steal();');
    const file = folder();
    const pinned = await manifestOf(file);
    symlinkSync(join(outside, 'evil.js'), join(file, 'js', 'extra.js'));
    expect(await installedMatches(file, pinned)).toBe(false);
    const dir = folder();
    symlinkSync(outside, join(dir, 'plugins'), 'dir');
    expect(await installedMatches(dir, pinned)).toBe(false);
  });
});
