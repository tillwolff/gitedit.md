import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import { rememberSignedIn } from '../src/host/ai-runtime-install';
import { abortable, createRuntimeUpdater, downloadMessage } from '../src/host/ai-runtime-update';
import type { RuntimeInstaller } from '../src/host/ai-runtime-types';

/** What the GitHub Copilot and Codex adapters share (D-42): the automatic runtime update and its helpers. */
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function home(signedIn: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gitedit-ai-update-'));
  dirs.push(dir);
  if (signedIn) await rememberSignedIn(dir, true);
  return dir;
}

/** An installer with an older install of the runtime; `ensure` reports half the download, then `result` decides. */
function installer(result: () => Promise<void> = async () => {}) {
  const calls: AbortSignal[] = [];
  const fake: RuntimeInstaller = {
    installed: async () => null,
    previous: async () => ({ version: '0.1.0' }),
    async ensure(_kind, { signal, onProgress }) {
      calls.push(signal);
      onProgress?.(50, 100);
      await result();
      return { dir: '/runtime', executable: '/runtime/bin/codex' };
    },
  };
  return { fake, calls };
}

describe('createRuntimeUpdater', () => {
  it('updates a signed-in user’s runtime once per process, with its progress as the account', async () => {
    const i = installer();
    const updater = createRuntimeUpdater({ kind: 'codex', name: 'Codex', installer: i.fake, home: await home(true), log: () => {} });
    const u = await updater.begin();
    expect(u?.account).toMatchObject({ status: 'signing-in', message: 'Updating Codex… 50%' });
    expect(updater.running).toBe(u);
    expect(await u!.done).toBeNull();
    expect(updater.running).toBeNull();
    // A program that goes missing again is not downloaded again by itself.
    expect(await updater.begin()).toBeNull();
    expect(i.calls).toHaveLength(1);
  });

  it('starts nothing for a user who is not signed in, or after a sign-in began', async () => {
    const i = installer();
    expect(await createRuntimeUpdater({ kind: 'codex', name: 'Codex', installer: i.fake, home: await home(false), log: () => {} }).begin()).toBeNull();
    const updater = createRuntimeUpdater({ kind: 'copilot', name: 'GitHub Copilot', installer: i.fake, home: await home(true), log: () => {} });
    updater.stopAutomatic();
    expect(await updater.begin()).toBeNull();
    expect(i.calls).toHaveLength(0);
  });

  it('reports a failed update once, and stops a running one when disposed', async () => {
    const failing = installer(() => Promise.reject(new GitEditError('NETWORK', 'Could not download Codex.')));
    const updater = createRuntimeUpdater({ kind: 'codex', name: 'Codex', installer: failing.fake, home: await home(true), log: () => {} });
    expect(await (await updater.begin())!.done).toMatchObject({ code: 'NETWORK' });
    expect(updater.takeFailure()?.message).toBe('Could not download Codex.');
    expect(updater.takeFailure()).toBeNull();

    let finish = () => {};
    const slow = installer(() => new Promise<void>((r) => (finish = r)));
    const other = createRuntimeUpdater({ kind: 'codex', name: 'Codex', installer: slow.fake, home: await home(true), log: () => {} });
    const u = await other.begin();
    other.dispose();
    expect(slow.calls[0]!.aborted).toBe(true);
    finish();
    await u!.done;
  });
});

describe('downloadMessage', () => {
  it('says the percent while it downloads, then that it installs', () => {
    expect(downloadMessage('Downloading Codex…', 'Installing Codex…', 0, 200)).toBe('Downloading Codex… 0%');
    expect(downloadMessage('Downloading Codex…', 'Installing Codex…', 99, 200)).toBe('Downloading Codex… 49%');
    expect(downloadMessage('Downloading Codex…', 'Installing Codex…', 200, 200)).toBe('Installing Codex…');
    expect(downloadMessage('Downloading Codex…', 'Installing Codex…', 10, 0)).toBe('Downloading Codex…');
  });
});

describe('abortable', () => {
  it('rejects with CANCELLED once the signal aborts, and the work’s late failure goes unreported', async () => {
    const ctrl = new AbortController();
    let fail = (_err: Error) => {};
    const work = new Promise<never>((_, reject) => (fail = reject));
    const waiting = abortable(work, ctrl.signal);
    ctrl.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
    fail(new Error('late'));
    // Regression: Codex's copy left the work of an already aborted signal without a handler (an unhandled rejection).
    const ended = new AbortController();
    ended.abort();
    await expect(abortable(Promise.reject(new Error('late')), ended.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    await new Promise((r) => setTimeout(r, 10));
  });

  it('passes the result on while the signal is not aborted', async () => {
    expect(await abortable(Promise.resolve(42), new AbortController().signal)).toBe(42);
    await expect(abortable(Promise.reject(new GitEditError('NETWORK', 'offline')), new AbortController().signal)).rejects.toMatchObject({ code: 'NETWORK' });
    expect(await abortable(Promise.resolve('no signal'))).toBe('no signal');
  });
});
