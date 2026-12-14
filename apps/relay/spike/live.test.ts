import * as fs from 'node:fs';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRelayHttp, loadTls, type RelayHttp, type TlsInfo } from '@gitedit/tls';
import * as isogit from 'isomorphic-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { runDeviceFlow } from '../../desktop/src/main/github-device-flow';
import { GITHUB_APP_CLIENT_ID } from '../../desktop/src/main/github-app';
import { DEFAULT_ALLOWED_HOSTS, createRelay, type Relay } from '../src/relay';

/**
 * The relay spike against real hosts (D-60), run by hand on a developer machine (`pnpm --filter @gitedit/relay
 * spike:live`): a local relay with the production settings (public addresses only, port 443, Mozilla roots only) and
 * the WebAssembly TLS client.
 *
 * - badssl.com: expired, wrong-host, self-signed and untrusted-root certificates must be refused.
 * - github.com: clone a public repository through the relay (default tillwolff/gitedit.md, `SPIKE_REPO=owner/name`),
 *   and optionally a large one (`SPIKE_LARGE_REPO=owner/name`, depth 1), with timings, memory and the TLS parameters.
 * - Sign-in: GitHub's device flow through the relay. Without `SPIKE_SIGN_IN=1` it only asks for a code (proving the
 *   endpoint works); with it, it waits for you to enter the code, and with `SPIKE_PUSH_REPO=owner/name` (a repository
 *   you can write to) it pushes a commit on a new branch `increment/relay-spike-<time>` and deletes that branch again.
 *
 * The results go to the console and to `relay-spike-results.json` in the system's temp folder.
 */

const results: Record<string, unknown> = { started: new Date().toISOString(), node: process.version, platform: `${process.platform}-${process.arch}` };
let relay: Relay;
let http: RelayHttp;
const tls: Record<string, TlsInfo> = {};
const repo = process.env.SPIKE_REPO ?? 'tillwolff/gitedit.md';
const BADSSL = [
  'expired.badssl.com',
  'wrong.host.badssl.com',
  'self-signed.badssl.com',
  'untrusted-root.badssl.com',
  'revoked.badssl.com',
  'badssl.com',
  'tls-v1-2.badssl.com',
];

function mb(bytes: number): number {
  return Math.round((bytes / 1024 / 1024) * 10) / 10;
}

async function timed<T>(name: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const rssBefore = process.memoryUsage().rss;
  let peak = rssBefore;
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 50);
  try {
    return await run();
  } finally {
    clearInterval(sampler);
    results[name] = {
      ...(results[name] as object),
      seconds: Math.round(performance.now() - start) / 1000,
      peakRssMb: mb(peak),
      rssGrowthMb: mb(peak - rssBefore),
    };
    console.log(name, results[name]);
  }
}

beforeAll(async () => {
  await loadTls(readFileSync(join(import.meta.dirname, '..', '..', '..', 'packages', 'tls', 'wasm', 'gitedit_tls_bg.wasm')));
  relay = createRelay({ allowedHosts: [...DEFAULT_ALLOWED_HOSTS, ...BADSSL], allowedOrigins: ['https://app.gitedit.md'], allowMissingOrigin: true });
  await new Promise<void>((resolve) => relay.server.listen(0, '127.0.0.1', resolve));
  const address = relay.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  http = createRelayHttp({
    relayUrl: `ws://127.0.0.1:${port}`,
    webSocket: (url) => new WebSocket(url) as never,
    userAgent: 'GitEdit.md relay spike',
    onConnection: (host, info) => {
      tls[host] = info;
    },
  });
});

afterAll(async () => {
  results.tls = tls;
  results.finished = new Date().toISOString();
  const file = join(tmpdir(), 'relay-spike-results.json');
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`\nResults: ${file}\n${JSON.stringify(results, null, 2)}`);
  await relay?.close();
});

describe('certificates (badssl.com)', () => {
  it.each(['expired.badssl.com', 'wrong.host.badssl.com', 'self-signed.badssl.com', 'untrusted-root.badssl.com'])('refuses %s', async (host) => {
    const error = await http.request({ url: `https://${host}/` }).catch((e: unknown) => e);
    const details = (error as { details?: { reason?: string; tls?: string } }).details;
    results[`badssl ${host}`] = details?.tls ?? String(error);
    expect(details?.reason).toBe('tls-certificate');
  });

  it('connects to badssl.com and its TLS 1.2 host', async () => {
    for (const host of ['badssl.com', 'tls-v1-2.badssl.com']) {
      // tls-v1-2.badssl.com redirects to port 1012, which the relay does not allow: the answer itself is enough.
      const response = await http.request({ url: `https://${host}/`, followRedirects: false });
      for await (const _ of response.body) {
        // drain
      }
      expect(response.status).toBeLessThan(400);
    }
    expect(tls['tls-v1-2.badssl.com']?.protocol).toBe('TLSv1_2');
  });

  it('records what happens with a revoked certificate (no revocation checks, D-60)', async () => {
    const error = await http.request({ url: 'https://revoked.badssl.com/' }).then(
      () => 'connected (revocation is not checked)',
      (e: unknown) => String((e as { details?: { tls?: string } }).details?.tls ?? e),
    );
    results['badssl revoked.badssl.com'] = error;
    expect(error).toBeTypeOf('string');
  });
});

describe('github.com', () => {
  it(`clones ${repo} through the relay`, async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'relay-spike-'));
    try {
      await timed(`clone ${repo} (depth 1)`, () =>
        isogit.clone({ fs, http: http.git, dir, url: `https://github.com/${repo}.git`, singleBranch: true, depth: 1 }),
      );
      const files = await isogit.listFiles({ fs, dir });
      results[`clone ${repo} (depth 1)`] = { ...(results[`clone ${repo} (depth 1)`] as object), files: files.length };
      expect(files.length).toBeGreaterThan(0);
      expect(tls['github.com']?.protocol).toBe('TLSv1_3');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.env.SPIKE_LARGE_REPO !== undefined)('clones a large repository', async () => {
    const large = process.env.SPIKE_LARGE_REPO ?? '';
    const dir = fs.mkdtempSync(join(tmpdir(), 'relay-spike-large-'));
    try {
      await timed(`clone ${large} (depth 1)`, () =>
        isogit.clone({ fs, http: http.git, dir, url: `https://github.com/${large}.git`, singleBranch: true, depth: 1 }),
      );
      const files = await isogit.listFiles({ fs, dir });
      results[`clone ${large} (depth 1)`] = {
        ...(results[`clone ${large} (depth 1)`] as object),
        files: files.length,
        markdown: files.filter((f) => f.endsWith('.md')).length,
      };
      expect(files.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('signs in with the device flow through the relay', async () => {
    const signIn = process.env.SPIKE_SIGN_IN === '1';
    const controller = new AbortController();
    let code: { userCode: string; verificationUri: string } | undefined;
    const flow = runDeviceFlow({
      fetch: (url, init) => http.fetch(url, init),
      app: { clientId: GITHUB_APP_CLIENT_ID },
      signal: controller.signal,
      onCode: (c) => {
        code = c;
        console.log(
          signIn
            ? `\n>>> Enter ${c.userCode} at ${c.verificationUri} (waiting up to 15 minutes)\n`
            : `\nDevice code received (${c.userCode}); set SPIKE_SIGN_IN=1 to complete a sign-in.\n`,
        );
        if (!signIn) controller.abort();
      },
    });
    const tokens = await flow.catch((e: unknown) => {
      if (!signIn && code !== undefined) return undefined;
      throw e;
    });
    results['device flow'] = { codeReceived: code !== undefined, signedIn: tokens !== undefined };
    expect(code?.verificationUri).toMatch(/^https:\/\/github\.com\//);
    if (tokens === undefined) return;

    const pushRepo = process.env.SPIKE_PUSH_REPO;
    if (pushRepo === undefined) return;
    const dir = fs.mkdtempSync(join(tmpdir(), 'relay-spike-push-'));
    const onAuth = () => ({ username: 'x-access-token', password: tokens.accessToken });
    const branch = `increment/relay-spike-${Date.now()}`;
    try {
      await isogit.clone({ fs, http: http.git, dir, url: `https://github.com/${pushRepo}.git`, singleBranch: true, depth: 1, onAuth });
      await isogit.branch({ fs, dir, ref: branch, checkout: true });
      writeFileSync(join(dir, 'relay-spike.md'), `# Relay spike\n\nPushed through the GitEdit.md relay at ${new Date().toISOString()}.\n`);
      await isogit.add({ fs, dir, filepath: 'relay-spike.md' });
      await isogit.commit({
        fs,
        dir,
        message: 'Relay spike (D-60): push through the encrypted relay',
        author: { name: 'GitEdit.md relay spike', email: 'spike@gitedit.md' },
      });
      const pushed = await timed('push', () => isogit.push({ fs, http: http.git, dir, remote: 'origin', ref: branch, onAuth }));
      expect(pushed.ok).toBe(true);
      const deleted = await isogit.push({ fs, http: http.git, dir, remote: 'origin', ref: branch, delete: true, onAuth });
      results.push = { repo: pushRepo, branch, pushed: pushed.ok, deletedAgain: deleted.ok };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
