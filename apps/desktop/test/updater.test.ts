import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitEditError, isGitEditError } from '@gitedit/platform';
import type { UpdateState } from '@gitedit/platform-electron';
import {
  NO_INSTALLATION_ID,
  cachedBlockmapPath,
  createUpdater,
  forgetInstallationId,
  updateError,
  withoutInstallationId,
  type AppUpdaterLike,
  type CheckResultLike,
  type Updater,
  type UpdaterDeps,
} from '../src/main/updater';
import { tempDir, waitFor } from './helpers';

/**
 * Updates of the installed app (D-35): the layer over electron-updater's `autoUpdater` (a fake here, driven by the
 * events electron-updater emits): the state the windows see, drafts written before the installer runs, failures in the
 * app's words, the automatic setting and its timer.
 */

class FakeUpdater extends EventEmitter implements AppUpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = true;
  disableWebInstaller = false;
  disableDifferentialDownload = true;
  checks = 0;
  installs: [boolean | undefined, boolean | undefined][] = [];
  /** What `checkForUpdates` answers: set it to hand out a download (electron-updater does with `autoDownload`). */
  nextResult: CheckResultLike | null = null;
  override on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }
  async checkForUpdates() {
    this.checks++;
    this.emit('checking-for-update');
    return this.nextResult;
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.installs.push([isSilent, isForceRunAfter]);
  }
}

const info = (version: string) => ({ version, files: [{ url: 'GitEdit.md-Setup.exe', size: 1000 }] });

/** A download as electron-updater hands it out: cancelling it settles its promise (it rejects with `cancelled`). */
function fakeDownload() {
  let settle!: () => void;
  const download = {
    cancelled: false,
    downloadPromise: new Promise<void>((resolve) => (settle = resolve)),
    cancellationToken: {
      cancel: () => {
        download.cancelled = true;
        settle();
      },
    },
  };
  return download;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).toReversed()) await c();
});

async function make(o: Partial<UpdaterDeps> & { fake?: FakeUpdater | null } = {}) {
  const t = await tempDir('geup-');
  cleanups.push(t.cleanup);
  const fake = o.fake === undefined ? new FakeUpdater() : o.fake;
  const states: UpdateState[] = [];
  const calls: string[] = [];
  const updater: Updater = createUpdater({
    updater: fake,
    unsupported: null,
    currentVersion: '0.8.0',
    asksForPassword: false,
    settingsDir: join(t.dir, 'updates'),
    releaseNotesUrl: (v) => `https://site.example/release-notes#v${v}`,
    downloadUrl: (v) => `https://site.example/download/windows/${v}`,
    prepareInstall: async () => void calls.push('drafts'),
    installFailed: () => void calls.push('install-failed'),
    onState: (s) => states.push(s),
    log: () => {},
    now: () => new Date('2026-10-15T10:00:00Z'),
    firstCheckDelayMs: 60_000,
    ...o,
  });
  cleanups.push(() => updater.dispose());
  return { updater, fake: fake!, states, calls, dir: join(t.dir, 'updates') };
}

describe('the updater over electron-updater', () => {
  it('downloads what it finds but installs only when asked', async () => {
    const { fake } = await make();
    expect(fake.autoDownload).toBe(true);
    expect(fake.autoInstallOnAppQuit).toBe(false);
    expect(fake.disableWebInstaller).toBe(true);
    expect(fake.disableDifferentialDownload).toBe(false);
  });

  it('follows a check through download to ready, and installs after the drafts are written', async () => {
    const { updater, fake, states, calls } = await make();
    await updater.start();
    expect(updater.state()).toMatchObject({ supported: true, unsupportedReason: null, phase: 'idle', automatic: true });
    await updater.check();
    expect(fake.checks).toBe(1);
    expect(updater.state().phase).toBe('checking');
    fake.emit('update-available', info('0.9.0'));
    expect(updater.state()).toMatchObject({
      phase: 'downloading',
      available: {
        version: '0.9.0',
        size: 1000,
        releaseNotesUrl: 'https://site.example/release-notes#v0.9.0',
        downloadUrl: 'https://site.example/download/windows/0.9.0',
      },
      progress: { received: 0, total: 1000 },
      lastCheckedAt: '2026-10-15T10:00:00.000Z',
    });
    fake.emit('download-progress', { transferred: 400, total: 1000 });
    expect(updater.state().progress).toEqual({ received: 400, total: 1000 });
    // No second check while one runs.
    await updater.check();
    expect(fake.checks).toBe(1);
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/GitEdit.md-Setup.exe' });
    expect(updater.state()).toMatchObject({ phase: 'ready', progress: null, installerReady: true });
    expect(updater.installerFile()).toBe('/cache/GitEdit.md-Setup.exe');
    expect(states.map((s) => s.phase)).toEqual(['checking', 'downloading', 'downloading', 'ready']);

    await updater.install();
    expect(calls).toEqual(['drafts']);
    expect(fake.installs).toEqual([[true, true]]);
    expect(updater.state().phase).toBe('installing');
  });

  it('forgets the cached blockmap before every check, and checks even when that fails', async () => {
    const order: string[] = [];
    let fail = false;
    const fake = new FakeUpdater();
    const checkForUpdates = fake.checkForUpdates.bind(fake);
    fake.checkForUpdates = async () => (order.push('check'), checkForUpdates());
    const logged: string[] = [];
    const { updater } = await make({
      fake,
      forgetCachedBlockmap: () => {
        order.push('forget');
        if (fail) throw new Error('EBUSY');
      },
      log: (message) => void logged.push(message),
    });
    await updater.check();
    fake.emit('update-not-available', info('0.8.0'));
    fail = true;
    await updater.check();
    expect(order).toEqual(['forget', 'check', 'forget', 'check']);
    expect(logged).toEqual(['could not remove the cached blockmap']);
  });

  it('keeps a ready update offered while it asks again', async () => {
    const { updater, fake } = await make();
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/a.exe' });
    await updater.check();
    expect(updater.state().phase).toBe('ready');
    fake.emit('update-available', info('0.9.0'));
    expect(updater.state()).toMatchObject({ phase: 'ready', installerReady: true });
    // A newer release replaces it.
    fake.emit('update-available', info('0.10.0'));
    expect(updater.state()).toMatchObject({ phase: 'downloading', available: { version: '0.10.0' }, installerReady: false });
  });

  // electron-updater (AppUpdater.executeDownload) empties its pending folder, the waiting installer with it, before it
  // downloads another version: when that download fails, nothing is left to install.
  it('offers the website, not "Restart to update", when a newer download fails while an update waited', async () => {
    const { updater, fake, calls } = await make();
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/pending/GitEdit.md-Setup.exe' });
    await updater.check();
    fake.emit('update-available', info('0.10.0'));
    fake.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    expect(updater.state()).toMatchObject({
      phase: 'idle',
      available: { version: '0.10.0', downloadUrl: 'https://site.example/download/windows/0.10.0' },
      installerReady: false,
      error: { code: 'NETWORK', message: 'The connection broke off during the download.' },
    });
    expect(updater.installerFile()).toBeNull();
    await expect(updater.install()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fake.installs).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('says when this is the newest version', async () => {
    const { updater, fake } = await make();
    await updater.check();
    fake.emit('update-not-available', info('0.8.0'));
    expect(updater.state()).toMatchObject({ phase: 'idle', available: null, error: null, lastCheckedAt: '2026-10-15T10:00:00.000Z' });
    await expect(updater.install()).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('reports failures in words and keeps a downloaded update after a failed install', async () => {
    const { updater, fake, calls } = await make();
    await updater.check();
    fake.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    expect(updater.state()).toMatchObject({ phase: 'idle', error: { code: 'NETWORK' } });

    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/a.deb' });
    await updater.install();
    fake.emit('error', new Error('Command failed: pkexec dpkg -i /cache/a.deb'));
    expect(calls).toEqual(['drafts', 'install-failed']);
    expect(updater.state()).toMatchObject({
      phase: 'ready',
      installerReady: true,
      error: { code: 'IO_ERROR', message: 'The update could not be installed: Command failed: pkexec dpkg -i /cache/a.deb' },
    });
  });

  it('does not run the installer when the drafts could not be written', async () => {
    const { updater, fake, calls } = await make({
      prepareInstall: async () => {
        throw new Error('host gone');
      },
    });
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/a.exe' });
    await expect(updater.install()).rejects.toThrow('host gone');
    expect(fake.installs).toEqual([]);
    // What the flush marked is undone, so closing a window writes its drafts again.
    expect(calls).toEqual(['install-failed']);
    expect(updater.state()).toMatchObject({ phase: 'ready', error: { code: 'IO_ERROR' } });
  });

  it('keeps the update ready without an error when the user keeps a window whose changes could not be written (D-36)', async () => {
    const { updater, fake, calls } = await make({
      prepareInstall: async () => {
        throw new GitEditError('CANCELLED', 'Some changes could not be saved yet.');
      },
    });
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/a.exe' });
    await expect(updater.install()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(fake.installs).toEqual([]);
    expect(calls).toEqual(['install-failed']);
    expect(updater.state()).toMatchObject({ phase: 'ready', error: null });
  });

  // A company network answered each range of the differential download with the whole installer: electron-updater
  // counted every copy and the percentage grew without end (1122 % from 0.11.0-beta.3 to beta.5).
  it('downloads the whole installer when the differential download receives more than it asked for', async () => {
    const { updater, fake } = await make();
    const first = fakeDownload();
    fake.nextResult = first;
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('download-progress', { transferred: 80, total: 100 });
    expect(updater.state().progress).toEqual({ received: 80, total: 100 });
    const second = fakeDownload();
    fake.nextResult = second;
    fake.emit('download-progress', { transferred: 1122, total: 100 });
    expect(first.cancelled).toBe(true);
    expect(fake.disableDifferentialDownload).toBe(true);
    expect(updater.state()).toMatchObject({ phase: 'downloading', progress: { received: 0, total: 1000 }, error: null });
    // Once the cancelled download settled, a new one starts: the whole installer this time.
    await waitFor(() => fake.checks === 2);
    fake.emit('update-available', info('0.9.0'));
    fake.emit('download-progress', { transferred: 500, total: 1000 });
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/GitEdit.md-Setup.exe' });
    expect(second.cancelled).toBe(false);
    expect(updater.state()).toMatchObject({ phase: 'ready', installerReady: true, error: null });
  });

  it('stops a whole download that overruns too, and offers the installer on the website', async () => {
    const { updater, fake } = await make();
    fake.disableDifferentialDownload = true;
    const download = fakeDownload();
    fake.nextResult = download;
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    await new Promise((r) => setTimeout(r, 0));
    // More than the installer's size, even when the response claims more.
    fake.emit('download-progress', { transferred: 1500, total: 2000 });
    expect(download.cancelled).toBe(true);
    expect(updater.state()).toMatchObject({
      phase: 'idle',
      progress: null,
      available: { version: '0.9.0', downloadUrl: 'https://site.example/download/windows/0.9.0' },
      error: { code: 'NETWORK', message: expect.stringContaining('a firewall or proxy') },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.checks).toBe(1);
    // The next check tries again, and clears the error.
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    expect(updater.state()).toMatchObject({ phase: 'downloading', error: null });
  });

  it('stops a download that receives nothing for a while', async () => {
    const { updater, fake } = await make({ stallMs: 100 });
    const download = fakeDownload();
    fake.nextResult = download;
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    // Progress keeps it alive.
    for (let i = 1; i <= 3; i++) {
      await new Promise((r) => setTimeout(r, 40));
      fake.emit('download-progress', { transferred: i * 10, total: 1000 });
    }
    expect(updater.state().phase).toBe('downloading');
    await waitFor(() => updater.state().phase === 'idle');
    expect(download.cancelled).toBe(true);
    expect(updater.state().error).toMatchObject({ code: 'NETWORK', message: expect.stringContaining('stopped receiving data') });
  });

  it('does not stop a download that finished', async () => {
    const { updater, fake } = await make({ stallMs: 20 });
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('update-downloaded', { ...info('0.9.0'), downloadedFile: '/cache/a.exe' });
    await new Promise((r) => setTimeout(r, 50));
    expect(updater.state()).toMatchObject({ phase: 'ready', error: null });
  });

  it('says that a failed download failed, not the check', async () => {
    const { updater, fake } = await make();
    await updater.check();
    fake.emit('update-available', info('0.9.0'));
    fake.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    expect(updater.state()).toMatchObject({
      phase: 'idle',
      available: { version: '0.9.0' },
      error: { code: 'NETWORK', message: 'The connection broke off during the download.' },
    });
  });

  it('cannot update a copy that cannot, and says why', async () => {
    const { updater } = await make({ fake: null, unsupported: 'unsigned' });
    await updater.start();
    expect(updater.state()).toMatchObject({ supported: false, unsupportedReason: 'unsigned' });
    const err = await updater.check().catch((e: unknown) => e);
    expect(isGitEditError(err, 'UNSUPPORTED')).toBe(true);
  });

  it('keeps the automatic setting and checks on its own while it is on', async () => {
    const first = await make({ firstCheckDelayMs: 10, intervalMs: 60_000 });
    await first.updater.start();
    await waitFor(() => first.fake.checks === 1);
    await first.updater.setAutomatic(false);
    expect(JSON.parse(await readFile(join(first.dir, 'settings.json'), 'utf8'))).toEqual({ automatic: false });

    const again = await make({ settingsDir: first.dir, firstCheckDelayMs: 10 });
    await again.updater.start();
    expect(again.updater.state().automatic).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    expect(again.fake.checks).toBe(0);
  });
});

describe('electron-updater failures in words', () => {
  it('names network problems, missing feeds and checksum mismatches', () => {
    expect(updateError(new Error('getaddrinfo ENOTFOUND site.example'), 'check').code).toBe('NETWORK');
    expect(updateError(new Error('Cannot find channel "latest.yml" update info: HttpError: 404'), 'check').code).toBe('NOT_FOUND');
    expect(updateError(new Error('sha512 checksum mismatch, expected x, got y'), 'check').code).toBe('CONFLICT');
    expect(updateError(new Error('odd\nstack'), 'check')).toEqual({ code: 'INTERNAL', message: 'Updating failed: odd' });
    expect(updateError('spawn EACCES', 'install')).toEqual({ code: 'IO_ERROR', message: 'The update could not be installed: spawn EACCES' });
    expect(updateError(new Error('Cannot download "https://x/a.exe", status 403: Forbidden'), 'download')).toEqual({
      code: 'NETWORK',
      message: 'The download failed: Cannot download "https://x/a.exe", status 403: Forbidden',
    });
    expect(updateError(new Error('sha512 checksum mismatch'), 'download').code).toBe('CONFLICT');
  });
});

describe('cachedBlockmapPath', () => {
  it("names electron-updater's cached blockmap from app-update.yml", () => {
    const yml = "provider: generic\nurl: https://site.example/updates\nuseMultipleRangeRequest: false\nupdaterCacheDirName: '@giteditdesktop-updater'\n";
    const local = String.raw`C:\Users\a\AppData\Local`;
    expect(cachedBlockmapPath(yml, local)).toBe(join(local, '@giteditdesktop-updater', 'current.blockmap'));
    expect(cachedBlockmapPath(yml.replaceAll('\n', '\r\n'), '/l')).toBe(join('/l', '@giteditdesktop-updater', 'current.blockmap'));
  });

  it('names nothing without a plain folder name', () => {
    expect(cachedBlockmapPath('provider: generic\n', '/l')).toBeNull();
    expect(cachedBlockmapPath('updaterCacheDirName: ../x\n', '/l')).toBeNull();
    expect(cachedBlockmapPath('updaterCacheDirName: ..\n', '/l')).toBeNull();
  });
});

describe('update checks send no installation id (privacy policy)', () => {
  it("replaces electron-updater's per-installation id with the same id for every copy, and writes no file", async () => {
    let written = false;
    const updater = withoutInstallationId({
      getOrCreateStagingUserId: async () => {
        written = true;
        return 'a-random-uuid';
      },
    });
    expect(await updater.getOrCreateStagingUserId()).toBe(NO_INSTALLATION_ID);
    expect(written).toBe(false);
  });

  it('the installed electron-updater still reads the id through the method it replaces, lazily on the first check', async () => {
    const source = await readFile(join(createRequire(import.meta.url).resolve('electron-updater'), '..', 'AppUpdater.js'), 'utf8');
    expect(source).toContain('new lazy_val_1.Lazy(() => this.getOrCreateStagingUserId())');
    expect(source).toContain('"x-user-staging-id": stagingUserId');
  });
});

describe('forgetInstallationId', () => {
  it('removes the installation id that earlier versions saved, and is fine when there is none', async () => {
    const { dir, cleanup } = await tempDir('geid-');
    cleanups.push(cleanup);
    await writeFile(join(dir, '.updaterId'), 'a-random-uuid');
    await forgetInstallationId(dir);
    expect(existsSync(join(dir, '.updaterId'))).toBe(false);
    await expect(forgetInstallationId(dir)).resolves.toBeUndefined();
  });

  it('logs and does not throw when the file cannot be removed', async () => {
    const { dir, cleanup } = await tempDir('geid-');
    cleanups.push(cleanup);
    await mkdir(join(dir, '.updaterId', 'x'), { recursive: true });
    const logged: string[] = [];
    await forgetInstallationId(dir, (m) => logged.push(m));
    expect(logged).toEqual(['could not remove the old installation id']);
  });
});
