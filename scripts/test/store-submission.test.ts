import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { blobUrl, blockId, blockListXml, commitOutcome, pendingProblem, STORE_API, submissionUpdate, submitToStore } from '../lib/store-submission.mjs';

/**
 * The Microsoft Store submission of the Release workflow (D-53): a new submission per production release with the
 * packages replaced, the ZIP uploaded in blocks, committed, and nothing left behind when a step fails.
 */

const NAMES = ['GitEdit.md-Store-0.15.2-arm64.appx', 'GitEdit.md-Store-0.15.2-x64.appx'];

describe('submissionUpdate', () => {
  it('deletes the published packages, adds the new ones and publishes once certified', () => {
    const copied = {
      id: '1',
      targetPublishMode: 'Manual',
      listings: { 'en-us': { baseListing: { title: 'GitEdit.md' } } },
      applicationPackages: [
        {
          id: 'a',
          fileName: 'GitEdit.md-Store-x64.appx',
          fileStatus: 'Uploaded',
          version: '0.14.0.0',
          minimumDirectXVersion: 'None',
          minimumSystemRam: 'None',
        },
        { id: 'b', fileName: 'old.appx', fileStatus: 'Uploaded', version: '0.14.0.0', minimumDirectXVersion: 'None', minimumSystemRam: 'None' },
      ],
    };
    const update = submissionUpdate(copied, NAMES);
    expect(update.targetPublishMode).toBe('Immediate');
    expect(update.listings).toEqual(copied.listings);
    expect(update.applicationPackages).toEqual([
      {
        id: 'a',
        fileName: 'GitEdit.md-Store-x64.appx',
        fileStatus: 'PendingDelete',
        version: '0.14.0.0',
        minimumDirectXVersion: 'None',
        minimumSystemRam: 'None',
      },
      { id: 'b', fileName: 'old.appx', fileStatus: 'PendingDelete', version: '0.14.0.0', minimumDirectXVersion: 'None', minimumSystemRam: 'None' },
      { fileName: NAMES[0], fileStatus: 'PendingUpload', minimumDirectXVersion: 'None', minimumSystemRam: 'None' },
      { fileName: NAMES[1], fileStatus: 'PendingUpload', minimumDirectXVersion: 'None', minimumSystemRam: 'None' },
    ]);
    // The API refuses an update without every existing package (the 0.15.1 release): none is left out, and a new package
    // never takes an existing one's name.
    expect(update.applicationPackages.filter((p: { fileStatus: string }) => p.fileStatus === 'PendingDelete')).toHaveLength(2);
    expect(() => submissionUpdate(copied, ['GitEdit.md-Store-x64.appx'])).toThrow(/already has packages named GitEdit\.md-Store-x64\.appx/);
    expect(() => submissionUpdate(copied, [])).toThrow(/No Store packages/);
  });

  it('offers the app on Windows 10/11 desktops and keeps the other device families as they were', () => {
    // The first submission's Packages page showed "Windows 10/11 Desktop" unticked.
    const unticked = { id: '1', allowTargetFutureDeviceFamilies: { Desktop: false, Mobile: false, Xbox: false, Holographic: false }, applicationPackages: [] };
    expect(submissionUpdate(unticked, NAMES).allowTargetFutureDeviceFamilies).toEqual({ Desktop: true, Mobile: false, Xbox: false, Holographic: false });
    // The API refuses an update that does not name every family (the 0.15.0 release).
    const all = { Desktop: true, Mobile: false, Xbox: false, Holographic: false };
    expect(submissionUpdate({ id: '1', applicationPackages: [] }, NAMES).allowTargetFutureDeviceFamilies).toEqual(all);
    expect(
      submissionUpdate({ id: '1', allowTargetFutureDeviceFamilies: { Desktop: true }, applicationPackages: [] }, NAMES).allowTargetFutureDeviceFamilies,
    ).toEqual(all);
  });
});

describe('pendingProblem and commitOutcome', () => {
  it('stops at a pending submission and says where to finish it', () => {
    expect(pendingProblem({ lastPublishedApplicationSubmission: { id: '1' } })).toBeNull();
    expect(pendingProblem({ pendingApplicationSubmission: { id: '42' } })).toMatch(/pending submission .*42.*re-run/s);
  });

  it('waits while the commit runs, is done in pre-processing and reports the errors of a failed commit', () => {
    expect(commitOutcome({ status: 'CommitStarted' })).toBe('waiting');
    expect(commitOutcome({ status: 'PreProcessing' })).toBe('done');
    expect(commitOutcome({ status: 'Certification' })).toBe('done');
    expect(() => commitOutcome({ status: 'CommitFailed', statusDetails: { errors: [{ code: 'MissingFiles', details: 'x.appx' }] } })).toThrow(
      /CommitFailed:\n {2}MissingFiles: x\.appx/,
    );
  });
});

describe('the block upload', () => {
  it('uses block IDs of one length and lists them in order, on the SAS URL', () => {
    expect(new Set([0, 9, 10, 999].map((i) => blockId(i).length)).size).toBe(1);
    expect(blockListXml(2)).toBe(`<?xml version="1.0" encoding="utf-8"?><BlockList><Latest>${blockId(0)}</Latest><Latest>${blockId(1)}</Latest></BlockList>`);
    const url = new URL(blobUrl('https://store.blob.core.windows.net/c/b?sv=2020&sig=abc%2B', { comp: 'block', blockid: blockId(3) }));
    expect(url.searchParams.get('sig')).toBe('abc+');
    expect(url.searchParams.get('comp')).toBe('block');
    expect(url.searchParams.get('blockid')).toBe(blockId(3));
  });
});

describe('submitToStore', () => {
  let dir: string;
  let zipPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gitedit-store-test-'));
    zipPath = join(dir, 'upload.zip');
    await writeFile(zipPath, Buffer.from('0123456789'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const app = `${STORE_API}/applications/9PJRSG8ZS5MB`;
  const sas = 'https://store.blob.core.windows.net/c/sub.zip?sig=s';

  /** A fake of Entra, the submission API and Blob Storage: `routes` answer `METHOD url-without-query`. */
  function fakeFetch(routes: Record<string, (body: unknown) => unknown>) {
    const calls: { method: string; url: string; body?: unknown; headers: Record<string, string> }[] = [];
    const fetch = async (url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, body: init.body, headers: init.headers ?? {} });
      const key = `${method} ${url.split('?')[0]}`;
      const route = routes[key];
      if (!route) return new Response(`no route ${key}`, { status: 404 });
      const out = route(init.body);
      return out instanceof Response ? out : new Response(out === undefined ? '' : JSON.stringify(out), { status: 200 });
    };
    return { fetch, calls };
  }

  const base = (overrides: Record<string, (body: unknown) => unknown> = {}) => {
    const statuses = ['CommitStarted', 'PreProcessing'];
    return {
      'POST https://login.microsoftonline.com/tenant/oauth2/token': () => ({ access_token: 'T' }),
      [`GET ${app}`]: () => ({ lastPublishedApplicationSubmission: { id: '1' } }),
      [`POST ${app}/submissions`]: () => ({
        id: '2',
        fileUploadUrl: sas,
        applicationPackages: [{ fileName: 'GitEdit.md-Store-x64.appx', fileStatus: 'Uploaded' }],
      }),
      [`PUT ${app}/submissions/2`]: (body: unknown) => JSON.parse(String(body)),
      'PUT https://store.blob.core.windows.net/c/sub.zip': () => undefined,
      [`POST ${app}/submissions/2/commit`]: () => ({ status: 'CommitStarted' }),
      [`GET ${app}/submissions/2/status`]: () => ({ status: statuses.shift(), statusDetails: { errors: [], warnings: [{ code: 'W', details: 'w' }] } }),
      [`DELETE ${app}/submissions/2`]: () => undefined,
      ...overrides,
    };
  };

  const args = (fetch: unknown, log: string[] = []) => ({
    tenantId: 'tenant',
    clientId: 'client',
    clientSecret: 'secret',
    storeId: '9PJRSG8ZS5MB',
    zipPath,
    fileNames: NAMES,
    fetch: fetch as typeof globalThis.fetch,
    sleep: async () => {},
    log: (line: string) => log.push(line),
    blockSize: 4,
  });

  it('creates, updates, uploads in blocks, commits and waits for pre-processing', async () => {
    const { fetch, calls } = fakeFetch(base());
    const log: string[] = [];
    await expect(submitToStore(args(fetch, log))).resolves.toEqual({ id: '2', status: 'PreProcessing' });

    const token = calls[0]!;
    expect(String(token.body)).toContain('resource=https%3A%2F%2Fmanage.devcenter.microsoft.com');
    expect(calls.filter((c) => c.url.startsWith(STORE_API)).every((c) => c.headers.Authorization === 'Bearer T')).toBe(true);

    const put = JSON.parse(String(calls.find((c) => c.method === 'PUT' && c.url === `${app}/submissions/2`)!.body));
    expect(put.applicationPackages.map((p: { fileName: string; fileStatus: string }) => `${p.fileName} ${p.fileStatus}`)).toEqual([
      'GitEdit.md-Store-x64.appx PendingDelete',
      `${NAMES[0]} PendingUpload`,
      `${NAMES[1]} PendingUpload`,
    ]);

    // 10 bytes in blocks of 4: three blocks, then the list, all before the commit.
    const blob = calls.filter((c) => new URL(c.url).host === 'store.blob.core.windows.net');
    expect(blob.map((c) => new URL(c.url).searchParams.get('comp'))).toEqual(['block', 'block', 'block', 'blocklist']);
    expect(blob.slice(0, 3).map((c) => Buffer.from(c.body as Buffer).toString())).toEqual(['0123', '4567', '89']);
    expect(blob.every((c) => new URL(c.url).searchParams.get('sig') === 's' && c.headers['x-ms-version'])).toBe(true);
    expect(calls.findIndex((c) => c.url.endsWith('/commit'))).toBeGreaterThan(calls.indexOf(blob[3]!));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(log).toContain('warning W: w');
  });

  it('creates nothing while a submission is pending', async () => {
    const { fetch, calls } = fakeFetch(base({ [`GET ${app}`]: () => ({ pendingApplicationSubmission: { id: '9' } }) }));
    await expect(submitToStore(args(fetch))).rejects.toThrow(/pending submission in Partner Center \(9\)/);
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/submissions'))).toBe(false);
  });

  it('deletes its own draft when the upload fails, so that the job can be re-run', async () => {
    const { fetch, calls } = fakeFetch(base({ 'PUT https://store.blob.core.windows.net/c/sub.zip': () => new Response('denied', { status: 403 }) }));
    await expect(submitToStore(args(fetch))).rejects.toThrow(/Uploading block 1 of 3 failed \(403\)/);
    expect(calls.some((c) => c.method === 'DELETE' && c.url === `${app}/submissions/2`)).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/commit'))).toBe(false);
  });

  it('fails with the errors of a failed commit, and on a refused token', async () => {
    const failed = fakeFetch(
      base({ [`GET ${app}/submissions/2/status`]: () => ({ status: 'CommitFailed', statusDetails: { errors: [{ code: 'MissingFiles', details: 'x' }] } }) }),
    );
    await expect(submitToStore(args(failed.fetch))).rejects.toThrow(/CommitFailed:\n {2}MissingFiles: x/);

    const refused = fakeFetch(
      base({
        'POST https://login.microsoftonline.com/tenant/oauth2/token': () => new Response(JSON.stringify({ error_description: 'bad secret' }), { status: 401 }),
      }),
    );
    await expect(submitToStore(args(refused.fetch))).rejects.toThrow(/refused the token \(401\): bad secret/);
  });

  it('gives up after the last poll instead of waiting forever', async () => {
    const { fetch } = fakeFetch(base({ [`GET ${app}/submissions/2/status`]: () => ({ status: 'CommitStarted' }) }));
    await expect(submitToStore({ ...args(fetch), maxPolls: 3 })).rejects.toThrow(/still committing after/);
  });
});
