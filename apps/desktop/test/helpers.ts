import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRpc, type Rpc, type RpcEndpoint } from '@gitedit/rpc';
import type { HostApi, HostEvents, HostMainApi, MainForHostApi } from '@gitedit/platform-electron';
import { createHostCore, type HostConnectionInfo, type HostCore, type HostCoreOptions } from '../src/host/host-api';

export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array) => new TextDecoder().decode(b);

/** A fresh, short temp folder (Windows MAX_PATH) and its cleanup. */
export async function tempDir(prefix = 'ged-'): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  // Real path: Windows temp folders are often 8.3 short names (TILLWO~1); git reports long names.
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}

export async function waitFor<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 10_000, stepMs = 25): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waitFor timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/**
 * Isolates git from the developer's configuration (no system config, an empty global config): no credential
 * manager pop-ups, no signing, no hooks path from the machine.
 */
export async function isolateGit(dir: string): Promise<void> {
  const cfg = join(dir, 'gitconfig');
  await writeFile(cfg, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
  process.env['GIT_CONFIG_GLOBAL'] = cfg;
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  process.env['GIT_TERMINAL_PROMPT'] = '0';
}

/** Runs git like another tool would (outside the host). */
export function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8', env: { ...process.env, LANGUAGE: 'C', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A commit made by another tool that keeps the index (staged changes stay staged): commit-tree + update-ref. */
export function externalCommit(cwd: string, message: string): string {
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']).trim();
  const oid = git(cwd, ['commit-tree', tree, '-p', 'HEAD', '-m', message]).trim();
  git(cwd, ['update-ref', '-m', `commit: ${message}`, 'HEAD', oid]);
  return oid;
}

interface Manifest {
  readonly layout: { readonly repo: string; readonly remote: string };
  readonly repository: { readonly branch: string; readonly docsRoot: string };
  readonly pages: readonly { readonly path: string }[];
}

/** The design-matching fixture repository (tools/fixture-repo). */
export async function createFixture(dest: string, o: { state?: 'changes' | 'clean' | 'merge-ready' | 'merging' } = {}): Promise<Manifest> {
  const url = pathToFileURL(resolve(import.meta.dirname, '../../../tools/fixture-repo/create.mjs')).href;
  const mod = (await import(/* @vite-ignore */ url)) as { createFixture(dest: string, o: object): Promise<Manifest> };
  return mod.createFixture(dest, { quiet: true, force: true, ...(o.state ? { state: o.state } : {}) });
}

/** Two in-memory endpoints (structured clone, async delivery) whose `close()` closes both sides, like a MessagePort. */
export function createPortPair(): [RpcEndpoint, RpcEndpoint] {
  const listeners = [new Set<(d: unknown) => void>(), new Set<(d: unknown) => void>()] as const;
  const closers = [new Set<() => void>(), new Set<() => void>()] as const;
  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    for (const set of closers) for (const l of set) l();
  };
  const make = (self: 0 | 1): RpcEndpoint => ({
    post(data) {
      if (closed) return;
      const copy = structuredClone(data);
      queueMicrotask(() => {
        for (const l of listeners[self === 0 ? 1 : 0]) l(copy);
      });
    },
    on: (l) => void listeners[self].add(l),
    off: (l) => void listeners[self].delete(l),
    onClose: (l) => void closers[self].add(l),
    close: () => queueMicrotask(closeBoth),
  });
  return [make(0), make(1)];
}

export type Client = Rpc<HostApi, HostEvents>;
export type MainClient = Rpc<HostMainApi, HostEvents>;

/** Connects a client to the host core over an in-memory port pair (what main's MessageChannelMain does). */
export function connect(core: HostCore, info: HostConnectionInfo): Client {
  const [hostEnd, clientEnd] = createPortPair();
  core.connect(hostEnd, info);
  return createRpc<HostApi, Record<string, never>, HostEvents>(clientEnd, {}, { name: `test-${info.purpose}` });
}

/** The Electron main process's connection (serves the trash port, may call main-only methods). */
export function connectMain(core: HostCore, forHost: MainForHostApi): MainClient {
  const [hostEnd, clientEnd] = createPortPair();
  core.connect(hostEnd, { purpose: 'electron-main', windowId: -1 });
  return createRpc<HostMainApi, MainForHostApi, HostEvents>(clientEnd, forHost, { name: 'test-main' });
}

export function makeCore(userDataDir: string, o: Partial<HostCoreOptions> = {}): HostCore {
  return createHostCore({ userDataDir, askpass: { nodePath: process.execPath }, log: () => {}, catFileIdleMs: 500, ...o });
}
