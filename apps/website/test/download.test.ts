import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builderConfig } from '../../desktop/scripts/release-channels.mjs';
import download, { type NjsRequest } from '../nginx/download.js';
import { DOWNLOAD_IDS, type DownloadId } from '../src/platform';

/** AWS's published example for a presigned GET (Signature Version 4, "Authenticating Requests: Using Query Parameters"). */
const AWS_EXAMPLE = {
  endpoint: 'https://s3.amazonaws.com',
  bucket: 'examplebucket',
  region: 'us-east-1',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  key: 'test.txt',
  now: new Date('2013-05-24T00:00:00Z'),
  expires: 86400,
};

const ALL_IDS: readonly DownloadId[] = DOWNLOAD_IDS;

function fakeRequest(uri: string): NjsRequest & { status?: number; body?: string } {
  const r: NjsRequest & { status?: number; body?: string } = {
    uri,
    headersOut: {},
    return(status, body) {
      r.status = status;
      r.body = body;
    },
    error() {},
  };
  return r;
}

describe('presign (D-25)', () => {
  it('matches the AWS Signature Version 4 example', async () => {
    expect(await download.presign(AWS_EXAMPLE)).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z' +
        '&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });

  it('signs the method, so an upload URL (pnpm ship) cannot be used to download and vice versa', async () => {
    expect(await download.presign({ ...AWS_EXAMPLE, method: 'GET' })).toBe(await download.presign(AWS_EXAMPLE));
    const put = new URL(await download.presign({ ...AWS_EXAMPLE, method: 'PUT' }));
    const get = new URL(await download.presign(AWS_EXAMPLE));
    expect(put.origin + put.pathname).toBe(get.origin + get.pathname);
    expect(put.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(put.searchParams.get('X-Amz-Signature')).not.toBe(get.searchParams.get('X-Amz-Signature'));
  });

  it('signs the download file name into the URL', async () => {
    const url = new URL(await download.presign({ ...AWS_EXAMPLE, filename: 'GitEdit.md-Setup.exe' }));
    expect(url.searchParams.get('response-content-disposition')).toBe('attachment; filename="GitEdit.md-Setup.exe"');
    expect(url.searchParams.get('X-Amz-Signature')).not.toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
    expect(url.search).not.toMatch(/[ "!'()*]/);
  });

  it('accepts a trailing slash on the endpoint and rejects anything but https://host', async () => {
    expect(await download.presign({ ...AWS_EXAMPLE, endpoint: 'https://s3.amazonaws.com/' })).toBe(await download.presign(AWS_EXAMPLE));
    await expect(download.presign({ ...AWS_EXAMPLE, endpoint: 'http://s3.amazonaws.com' })).rejects.toThrow(/DOWNLOADS_ENDPOINT/);
    await expect(download.presign({ ...AWS_EXAMPLE, endpoint: 'https://evil.example/path' })).rejects.toThrow(/DOWNLOADS_ENDPOINT/);
  });
});

describe('objectFor', () => {
  it('has a bucket key for every download on the page and nothing else', () => {
    expect(Object.keys(download.OBJECTS).sort()).toEqual([...ALL_IDS].sort());
    for (const id of ALL_IDS) expect(download.objectFor(id)).toBe(download.OBJECTS[id]);
    for (const other of ['', 'toString', '__proto__', 'constructor', 'windows/../x', 'WINDOWS']) expect(download.objectFor(other)).toBeNull();
  });

  it('keeps every version under its own key, so no upload replaces an earlier version', () => {
    expect(download.objectFor('windows', '0.6.0')).toBe('v0.6.0/GitEdit.md-Setup.exe');
    expect(download.objectFor('linux-rpm', '10.20.30')).toBe('v10.20.30/gitedit-md.x86_64.rpm');
    for (const version of ['', '0.6', '../0.6.0', '0.6.0/x', '1.0.0-beta', 6]) expect(download.objectFor('windows', version)).toBeNull();
    expect(download.objectFor('solaris', '0.6.0')).toBeNull();
  });

  it('uses the installer names electron-builder writes, so uploads need no renaming (D-26, D-41)', () => {
    // Each download: its electron-builder target, and ${ext} and ${arch} as electron-builder fills them there.
    const targets = {
      windows: ['nsis', 'exe', ''],
      'macos-arm64': ['dmg', 'dmg', 'arm64'],
      'macos-x64': ['dmg', 'dmg', 'x64'],
      'linux-deb': ['deb', 'deb', 'amd64'],
      'linux-rpm': ['rpm', 'rpm', 'x86_64'],
    } as const;
    const yml = readFileSync(new URL('../../desktop/electron-builder.yml', import.meta.url), 'utf8');
    const beta = builderConfig('beta', '0.11.0-beta.1', '0.10.1');
    for (const id of ALL_IDS) {
      const [target, ext, arch] = targets[id];
      const fill = (name: string | undefined) => (name ?? '').replaceAll('${ext}', ext).replaceAll('${arch}', arch);
      expect(fill(yml.match(new RegExp(`^${target}:\\n {2}artifactName: (.+)$`, 'm'))?.[1])).toBe(download.OBJECTS[id]);
      expect(fill(beta[target]?.artifactName)).toBe(download.CHANNELS.beta.objects[id]);
    }
  });

  it('keeps the beta (D-41) under beta/ with its own installer names and versions', () => {
    expect(Object.keys(download.CHANNELS.beta.objects).sort()).toEqual([...ALL_IDS].sort());
    for (const id of ALL_IDS) expect(download.CHANNELS.beta.objects[id]).not.toBe(download.OBJECTS[id]);
    expect(download.objectFor('windows', '0.11.0-beta.2', 'beta')).toBe('beta/v0.11.0-beta.2/GitEdit.md-Beta-Setup.exe');
    expect(download.objectFor('linux-deb', '1.2.0-beta.10', 'beta')).toBe('beta/v1.2.0-beta.10/gitedit-md-beta_amd64.deb');
    // A beta never has a bare key, and the channels never take each other's versions.
    for (const version of [undefined, '0.11.0', '0.11.0-beta', '0.11.0-beta.1/x', '0.11.0-alpha.1'])
      expect(download.objectFor('windows', version, 'beta')).toBeNull();
    expect(download.objectFor('windows', '0.11.0-beta.2')).toBeNull();
    expect(download.objectFor('windows', '0.11.0', 'nightly')).toBeNull();
    expect(download.objectFor('windows', '0.11.0', '__proto__')).toBeNull();
  });
});

describe('fileNameFor', () => {
  it('names every download after its version', () => {
    expect(Object.fromEntries(ALL_IDS.map((id) => [id, download.fileNameFor(id, '0.3.0')]))).toEqual({
      windows: 'GitEdit-Installer-v0.3.0.exe',
      'macos-arm64': 'GitEdit-Installer-v0.3.0-arm64.dmg',
      'macos-x64': 'GitEdit-Installer-v0.3.0-x64.dmg',
      'linux-deb': 'GitEdit-Installer-v0.3.0-amd64.deb',
      'linux-rpm': 'GitEdit-Installer-v0.3.0-x86_64.rpm',
    });
  });

  it('falls back to the bucket key without a valid version, and knows no other platforms', () => {
    for (const version of [undefined, '', '0.3', '0.3.0"; x="', '1.0.0-beta', 3]) expect(download.fileNameFor('windows', version)).toBe('GitEdit.md-Setup.exe');
    expect(download.fileNameFor('solaris', '0.3.0')).toBeNull();
    expect(download.fileNameFor('__proto__', '0.3.0')).toBeNull();
  });

  it('names beta downloads as the beta, after their version (D-41)', () => {
    expect(download.fileNameFor('windows', '0.11.0-beta.2', 'beta')).toBe('GitEdit-Beta-Installer-v0.11.0-beta.2.exe');
    expect(download.fileNameFor('macos-arm64', '0.11.0-beta.2', 'beta')).toBe('GitEdit-Beta-Installer-v0.11.0-beta.2-arm64.dmg');
    expect(download.fileNameFor('windows', '0.11.0', 'beta')).toBe('GitEdit.md-Beta-Setup.exe');
    expect(download.fileNameFor('solaris', '0.11.0-beta.2', 'beta')).toBeNull();
  });
});

describe('redirect', () => {
  const env = {
    DOWNLOADS_BUCKET: 'gitedit-downloads-abc',
    DOWNLOADS_ENDPOINT: 'https://t3.storageapi.dev',
    DOWNLOADS_REGION: 'auto',
    DOWNLOADS_ACCESS_KEY_ID: 'tid_example',
    DOWNLOADS_SECRET_ACCESS_KEY: 'tsec_example',
  };

  async function withEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
    const saved = { ...process.env };
    Object.assign(process.env, values);
    try {
      return await run();
    } finally {
      for (const name of Object.keys(values)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  }

  it('redirects to a presigned bucket URL', async () => {
    const r = fakeRequest('/download/macos-arm64');
    await withEnv(env, () => download.redirect(r));
    expect(r.status).toBe(302);
    const url = new URL(r.body ?? '');
    expect(url.origin).toBe('https://gitedit-downloads-abc.t3.storageapi.dev');
    expect(url.pathname).toBe('/GitEdit.md-arm64.dmg');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^tid_example\/\d{8}\/auto\/s3\/aws4_request$/);
  });

  describe('with the versions file (pnpm ship)', () => {
    let dir = '';
    let versionsFile = '';
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'gitedit-versions-'));
      versionsFile = join(dir, 'versions.json');
      writeFileSync(versionsFile, JSON.stringify({ windows: ['0.6.0', '0.5.0', 'not a version'], 'macos-arm64': 'not a list', 'linux-deb': [] }));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    /** The status, the bucket path and the signed file name `uri` leads to. */
    const follow = async (uri: string, file = versionsFile) => {
      const r = fakeRequest(uri);
      await withEnv(env, () => download.redirect(r, file));
      if (r.status !== 302) return { status: r.status };
      const url = new URL(r.body ?? '');
      return { status: r.status, path: url.pathname, disposition: url.searchParams.get('response-content-disposition') };
    };

    it('serves the newest version without a version in the path, named after it', async () => {
      expect(await follow('/download/windows')).toEqual({
        status: 302,
        path: '/v0.6.0/GitEdit.md-Setup.exe',
        disposition: 'attachment; filename="GitEdit-Installer-v0.6.0.exe"',
      });
    });

    it('serves every published version under /download/<platform>/<version>', async () => {
      expect(await follow('/download/windows/0.5.0')).toEqual({
        status: 302,
        path: '/v0.5.0/GitEdit.md-Setup.exe',
        disposition: 'attachment; filename="GitEdit-Installer-v0.5.0.exe"',
      });
    });

    it('answers 404 for versions and platforms without a published build', async () => {
      for (const uri of [
        '/download/windows/0.4.0',
        '/download/windows/not a version',
        '/download/windows/0.6.0/x',
        '/download/macos-arm64',
        '/download/linux-deb',
      ]) {
        expect(await follow(uri)).toEqual({ status: 404 });
      }
      expect(await follow('/download/macos-arm64/0.6.0')).toEqual({ status: 404 });
    });

    it('serves installers and blockmaps of published versions to the desktop updater under /updates/ (D-35)', async () => {
      const update = async (uri: string, file = versionsFile) => {
        const r = fakeRequest(uri);
        await withEnv(env, () => download.updateFile(r, file));
        return r.status === 302
          ? { status: 302, path: new URL(r.body ?? '').pathname, disposition: new URL(r.body ?? '').searchParams.get('response-content-disposition') }
          : { status: r.status };
      };
      expect(await update('/updates/v0.6.0/GitEdit.md-Setup.exe')).toEqual({ status: 302, path: '/v0.6.0/GitEdit.md-Setup.exe', disposition: null });
      expect(await update('/updates/v0.5.0/GitEdit.md-Setup.exe.blockmap')).toEqual({
        status: 302,
        path: '/v0.5.0/GitEdit.md-Setup.exe.blockmap',
        disposition: null,
      });
      for (const uri of [
        '/updates/v0.4.0/GitEdit.md-Setup.exe',
        '/updates/v0.6.0/gitedit-md_amd64.deb',
        '/updates/v0.6.0/other.exe',
        '/updates/v0.6.0/downloads.json',
        '/updates/0.6.0/GitEdit.md-Setup.exe',
        '/updates/v0.6.0/../downloads.json',
      ]) {
        expect(await update(uri)).toEqual({ status: 404 });
      }
      expect(await update('/updates/v0.6.0/GitEdit.md-Setup.exe', join(dir, 'missing.json'))).toEqual({ status: 404 });
    });

    it('falls back to the bare file name when the versions file is missing or unreadable', async () => {
      const fallback = { status: 302, path: '/GitEdit.md-Setup.exe', disposition: 'attachment; filename="GitEdit.md-Setup.exe"' };
      expect(await follow('/download/windows', join(dir, 'missing.json'))).toEqual(fallback);
      expect(await follow('/download/windows/0.6.0', join(dir, 'missing.json'))).toEqual({ status: 404 });
      writeFileSync(versionsFile, 'not json');
      expect(await follow('/download/windows')).toEqual(fallback);
    });
  });

  describe('the beta (D-41)', () => {
    let dir = '';
    let betaFile = '';
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'gitedit-beta-versions-'));
      betaFile = join(dir, 'beta-versions.json');
      writeFileSync(betaFile, JSON.stringify({ windows: ['0.11.0-beta.3', '0.11.0-beta.2', '0.10.0'] }));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const follow = async (uri: string, handler: 'redirect' | 'updateFile' = 'redirect', file = betaFile) => {
      const r = fakeRequest(uri);
      await withEnv(env, () => download[handler](r, file));
      if (r.status !== 302) return { status: r.status };
      const url = new URL(r.body ?? '');
      return { status: r.status, path: url.pathname, disposition: url.searchParams.get('response-content-disposition') };
    };

    it('serves the newest beta under /download/beta/<platform>, and every beta under its version', async () => {
      expect(await follow('/download/beta/windows')).toEqual({
        status: 302,
        path: '/beta/v0.11.0-beta.3/GitEdit.md-Beta-Setup.exe',
        disposition: 'attachment; filename="GitEdit-Beta-Installer-v0.11.0-beta.3.exe"',
      });
      expect(await follow('/download/beta/windows/0.11.0-beta.2')).toMatchObject({ status: 302, path: '/beta/v0.11.0-beta.2/GitEdit.md-Beta-Setup.exe' });
    });

    it('answers 404 for betas that are not published, production versions and a missing versions file', async () => {
      for (const uri of [
        '/download/beta/windows/0.11.0-beta.1',
        '/download/beta/windows/0.10.0',
        '/download/beta/windows/0.11.0-beta.3/x',
        '/download/beta/macos-arm64',
        '/download/beta/solaris',
        '/download/beta/',
      ]) {
        expect(await follow(uri)).toEqual({ status: 404 });
      }
      expect(await follow('/download/beta/windows', 'redirect', join(dir, 'missing.json'))).toEqual({ status: 404 });
    });

    it('serves the installed beta its installers and blockmaps under /updates/beta/', async () => {
      expect(await follow('/updates/beta/v0.11.0-beta.3/GitEdit.md-Beta-Setup.exe', 'updateFile')).toEqual({
        status: 302,
        path: '/beta/v0.11.0-beta.3/GitEdit.md-Beta-Setup.exe',
        disposition: null,
      });
      expect(await follow('/updates/beta/v0.11.0-beta.2/GitEdit.md-Beta-Setup.exe.blockmap', 'updateFile')).toMatchObject({
        path: '/beta/v0.11.0-beta.2/GitEdit.md-Beta-Setup.exe.blockmap',
      });
      for (const uri of [
        '/updates/beta/v0.11.0-beta.1/GitEdit.md-Beta-Setup.exe',
        '/updates/beta/v0.11.0-beta.3/GitEdit.md-Setup.exe',
        '/updates/beta/v0.10.0/GitEdit.md-Beta-Setup.exe',
        '/updates/v0.11.0-beta.3/GitEdit.md-Beta-Setup.exe',
        '/updates/beta/v0.11.0-beta.3/../downloads.json',
      ]) {
        expect(await follow(uri, 'updateFile')).toEqual({ status: 404 });
      }
    });
  });

  it('answers 404 for unknown platforms', async () => {
    for (const uri of ['/download/solaris', '/download/solaris/0.6.0', '/download/__proto__']) {
      const r = fakeRequest(uri);
      await withEnv(env, () => download.redirect(r));
      expect(r.status).toBe(404);
    }
  });

  it('answers 503 while the bucket is not configured', async () => {
    const r = fakeRequest('/download/windows');
    await withEnv({ ...env, DOWNLOADS_SECRET_ACCESS_KEY: '' }, () => download.redirect(r));
    expect(r.status).toBe(503);
    expect(r.body).toContain('not available');
  });
});

describe('updateInfoFor (D-35)', () => {
  // As electron-builder 26 writes them.
  const windows = [
    'version: 0.9.0',
    'files:',
    '  - url: GitEdit.md-Setup.exe',
    '    sha512: AAAA==',
    '    size: 274812416',
    'path: GitEdit.md-Setup.exe',
    'sha512: AAAA==',
    "releaseDate: '2026-10-15T10:00:00.000Z'",
    '',
  ].join('\n');

  it('points every installer at its versioned key next to the feed and keeps the rest', () => {
    expect(download.updateInfoFor(windows, '0.9.0')).toBe(windows.replaceAll(': GitEdit.md-Setup.exe', ': v0.9.0/GitEdit.md-Setup.exe'));
    const linux =
      'version: 0.9.0\nfiles:\n  - url: gitedit-md_amd64.deb\n    size: 1\n  - url: "gitedit-md.x86_64.rpm"\n    size: 2\npath: gitedit-md_amd64.deb\n';
    expect(download.updateInfoFor(linux, '0.9.0')).toBe(
      'version: 0.9.0\nfiles:\n  - url: v0.9.0/gitedit-md_amd64.deb\n    size: 1\n  - url: "v0.9.0/gitedit-md.x86_64.rpm"\n    size: 2\npath: v0.9.0/gitedit-md_amd64.deb\n',
    );
  });

  it('fails on text that names no installer and on bad versions', () => {
    expect(() => download.updateInfoFor('version: 0.9.0\nfiles: []\n', '0.9.0')).toThrow(/none of the installers/);
    expect(() => download.updateInfoFor(windows, '0.9')).toThrow(/version/);
    expect(() => download.updateInfoFor(windows, '0.9.0-beta.1')).toThrow(/version/);
  });

  it('points the beta feed at the beta installers under beta/ (D-41)', () => {
    const beta = windows.replaceAll('0.9.0', '0.10.0-beta.4').replaceAll('GitEdit.md-Setup.exe', 'GitEdit.md-Beta-Setup.exe');
    expect(download.updateInfoFor(beta, '0.10.0-beta.4', 'beta')).toBe(
      beta.replaceAll(': GitEdit.md-Beta-Setup.exe', ': beta/v0.10.0-beta.4/GitEdit.md-Beta-Setup.exe'),
    );
    expect(() => download.updateInfoFor(windows, '0.9.0-beta.1', 'beta')).toThrow(/none of the installers/);
    expect(() => download.updateInfoFor(beta, '0.10.0', 'beta')).toThrow(/version/);
  });

  it('has a feed for every download but macOS (which needs signing first), in both channels', () => {
    expect(Object.values(download.UPDATE_CHANNELS).flat().sort()).toEqual(['linux-deb', 'linux-rpm', 'windows']);
    expect(download.CHANNELS.production.updateInfo).toBe(download.UPDATE_CHANNELS);
    // electron-updater asks for <channel>.yml on Windows and <channel>-linux.yml on Linux.
    expect(download.CHANNELS.beta.updateInfo).toEqual({ 'beta.yml': ['windows'], 'beta-linux.yml': ['linux-deb', 'linux-rpm'] });
  });
});
