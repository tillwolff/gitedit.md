// The Microsoft Store submission (D-53): after a production release the Release workflow hands the new Store
// packages to Partner Center through the Microsoft Store submission API, so nobody uploads them by hand. The steps
// follow https://learn.microsoft.com/windows/uwp/monetize/manage-app-submissions: a token for the Entra application
// that Partner Center lists under User management, a new submission (a copy of the last published one), its packages
// replaced, the ZIP with the packages uploaded to the submission's blob, commit, and the status until Microsoft has taken
// the submission into pre-processing. Certification and publishing then run in Partner Center (hours to 3 days).

import { open, stat } from 'node:fs/promises';

/** The submission API's base address. */
export const STORE_API = 'https://manage.devcenter.microsoft.com/v1.0/my';

/** The resource the Entra token is asked for. */
export const STORE_RESOURCE = 'https://manage.devcenter.microsoft.com';

/** Blocks of the ZIP upload (Azure Blob Storage "Put Block"): 64 MiB, well under the service's 4000 MiB limit. */
export const BLOCK_SIZE = 64 * 1024 * 1024;

/** The Blob Storage REST version the upload asks for (block uploads, 64 MiB blocks). */
const BLOB_API_VERSION = '2021-08-06';

/** Statuses after a commit that mean Microsoft has the submission (MANAGE "status" values). */
const TAKEN = new Set(['PreProcessing', 'Certification', 'Release', 'PendingPublication', 'Publishing', 'Published']);

/** Statuses after a commit that mean it failed. */
const FAILED = new Set(['CommitFailed', 'PreProcessingFailed', 'CertificationFailed', 'ReleaseFailed', 'PublishFailed', 'Canceled']);

/**
 * Why a new submission cannot be created for `app` (the "get an app" resource), or `null`. A pending submission is a
 * draft or a submission in certification, made in Partner Center or by an earlier run; the API keeps one at a time, and
 * deleting someone's draft is not the workflow's call.
 */
export function pendingProblem(app) {
  const pending = app?.pendingApplicationSubmission;
  if (!pending?.id) return null;
  return (
    `GitEdit.md has a pending submission in Partner Center (${pending.id}): a draft, or a submission still in ` +
    'certification. Finish or delete it there (Apps and games › GitEdit.md), then re-run the job "Submit to the ' +
    'Microsoft Store" (docs/RELEASING.md).'
  );
}

/** The device families `allowTargetFutureDeviceFamilies` must name, all of them (D-53). */
const NO_FUTURE_FAMILIES = { Desktop: false, Mobile: false, Xbox: false, Holographic: false };

/**
 * The submission to send back for a new version: every package of the copied submission marked `PendingDelete`, one new
 * `PendingUpload` package per file in `fileNames` (named as in the ZIP's root), published as soon as it passes
 * certification and offered on Windows 10/11 desktops (Packages › Device family availability: the first submission
 * showed that box unticked). Everything else (listings, pricing, age ratings) stays as it was last published.
 */
export function submissionUpdate(submission, fileNames) {
  if (!fileNames.length) throw new Error('No Store packages to submit.');
  // Every package already in the submission stays in the update, marked PendingDelete: the API refuses an update that
  // leaves one out (0.15.1: "Please keep all file entries for existing packages"). The new ones are uploaded under
  // names of their own (store-submit.mjs puts the version in them), so no name is both deleted and uploaded.
  const existing = submission.applicationPackages ?? [];
  const reused = existing.filter((pkg) => fileNames.includes(pkg.fileName)).map((pkg) => pkg.fileName);
  if (reused.length) throw new Error(`The submission already has packages named ${reused.join(', ')}: upload the new ones under other names.`);
  return {
    ...submission,
    targetPublishMode: 'Immediate',
    // The API wants every family named (0.15.0: "was not updated with all supported platform(s)"), even when the copied
    // submission names only some.
    allowTargetFutureDeviceFamilies: { ...NO_FUTURE_FAMILIES, ...submission.allowTargetFutureDeviceFamilies, Desktop: true },
    applicationPackages: [
      ...existing.map((pkg) => ({ ...pkg, fileStatus: 'PendingDelete' })),
      ...fileNames.map((fileName) => ({ fileName, fileStatus: 'PendingUpload', minimumDirectXVersion: 'None', minimumSystemRam: 'None' })),
    ],
  };
}

/** `'done'` when Microsoft has the committed submission, `'waiting'` while the commit runs; throws when it failed. */
export function commitOutcome(status) {
  if (TAKEN.has(status?.status)) return 'done';
  if (FAILED.has(status?.status)) {
    const errors = (status.statusDetails?.errors ?? []).map((e) => `${e.code}: ${e.details}`);
    throw new Error(`The submission is ${status.status}${errors.length ? `:\n  ${errors.join('\n  ')}` : '.'}`);
  }
  return 'waiting';
}

/** Block IDs for the upload: base64 of a fixed-length counter, as Blob Storage wants them all the same length. */
export function blockId(index) {
  return Buffer.from(`block-${String(index).padStart(6, '0')}`).toString('base64');
}

/** The "Put Block List" body that commits `count` blocks in order. */
export function blockListXml(count) {
  const ids = Array.from({ length: count }, (_, i) => `<Latest>${blockId(i)}</Latest>`).join('');
  return `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids}</BlockList>`;
}

/** `url` with `comp=…` (and more) added to the SAS URL's own query. */
export function blobUrl(sasUrl, params) {
  const url = new URL(sasUrl);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/**
 * Submits the packages: `zipPath` is the ZIP with exactly `fileNames` at its root. `fetch` and `sleep` are injectable
 * for the tests; `log` gets one line per step. Returns the submission's ID and its status once Microsoft has it.
 */
export async function submitToStore({
  tenantId,
  clientId,
  clientSecret,
  storeId,
  zipPath,
  fileNames,
  fetch = globalThis.fetch,
  sleep,
  log = console.log,
  pollSeconds = 30,
  maxPolls = 60,
  blockSize = BLOCK_SIZE,
}) {
  const wait = sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const token = await accessToken({ tenantId, clientId, clientSecret, fetch });
  const api = (path, init = {}) => storeApi(fetch, token, `${STORE_API}/applications/${storeId}${path}`, init);

  const app = await api('');
  const problem = pendingProblem(app);
  if (problem) throw new Error(problem);
  log(`last published submission: ${app.lastPublishedApplicationSubmission?.id ?? 'none'}`);

  const created = await api('/submissions', { method: 'POST' });
  log(`new submission ${created.id}`);
  try {
    const update = submissionUpdate(created, fileNames);
    await api(`/submissions/${created.id}`, { method: 'PUT', body: JSON.stringify(update) });
    log(`packages: ${fileNames.join(', ')} (replacing ${update.applicationPackages.filter((p) => p.fileStatus === 'PendingDelete').length})`);
    await uploadZip({ sasUrl: created.fileUploadUrl, zipPath, fetch, log, blockSize });
    await api(`/submissions/${created.id}/commit`, { method: 'POST' });
  } catch (error) {
    // The draft is this run's own: delete it, so that a re-run of the job is not stopped by it (pendingProblem).
    await api(`/submissions/${created.id}`, { method: 'DELETE' }).then(
      () => log(`deleted the draft submission ${created.id}`),
      (err) => log(`could not delete the draft submission ${created.id} (delete it in Partner Center): ${err.message}`),
    );
    throw error;
  }
  log('committed');

  for (let poll = 0; poll < maxPolls; poll++) {
    const status = await api(`/submissions/${created.id}/status`);
    if (commitOutcome(status) === 'done') {
      for (const w of status.statusDetails?.warnings ?? []) log(`warning ${w.code}: ${w.details}`);
      return { id: created.id, status: status.status };
    }
    await wait(pollSeconds * 1000);
  }
  throw new Error(`Submission ${created.id} is still committing after ${(maxPolls * pollSeconds) / 60} minutes; see Partner Center.`);
}

async function accessToken({ tenantId, clientId, clientSecret, fetch }) {
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, resource: STORE_RESOURCE });
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token)
    throw new Error(`Microsoft Entra refused the token (${res.status}): ${json.error_description ?? json.error ?? 'no access_token'}`);
  return json.access_token;
}

async function storeApi(fetch, token, url, { method = 'GET', body } = {}) {
  const auth = { Authorization: `Bearer ${token}` };
  const res = await fetch(url, body === undefined ? { method, headers: auth } : { method, headers: { ...auth, 'Content-Type': 'application/json' }, body });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url.slice(STORE_API.length)} failed (${res.status}): ${text.slice(0, 500) || res.statusText}`);
  return text ? JSON.parse(text) : {};
}

/** Uploads the ZIP to the submission's blob in blocks (64 MiB in a release), then commits the block list. */
async function uploadZip({ sasUrl, zipPath, fetch, log, blockSize }) {
  if (!sasUrl) throw new Error('The new submission has no fileUploadUrl.');
  const { size } = await stat(zipPath);
  const count = Math.max(1, Math.ceil(size / blockSize));
  const file = await open(zipPath, 'r');
  try {
    for (let i = 0; i < count; i++) {
      const length = Math.min(blockSize, size - i * blockSize);
      const chunk = Buffer.alloc(length);
      await file.read(chunk, 0, length, i * blockSize);
      const res = await fetch(blobUrl(sasUrl, { comp: 'block', blockid: blockId(i) }), {
        method: 'PUT',
        headers: { 'x-ms-version': BLOB_API_VERSION, 'Content-Length': String(length) },
        body: chunk,
      });
      if (!res.ok) throw new Error(`Uploading block ${i + 1} of ${count} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
  } finally {
    await file.close();
  }
  const res = await fetch(blobUrl(sasUrl, { comp: 'blocklist' }), {
    method: 'PUT',
    headers: { 'x-ms-version': BLOB_API_VERSION, 'Content-Type': 'application/xml' },
    body: blockListXml(count),
  });
  if (!res.ok) throw new Error(`Committing the upload failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  log(`uploaded ${(size / 1024 / 1024).toFixed(1)} MB in ${count} block${count === 1 ? '' : 's'}`);
}
