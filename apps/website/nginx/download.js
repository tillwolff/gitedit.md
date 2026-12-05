// Desktop downloads for the GitEdit.md website (D-25): nginx runs this module with njs (`js_content`, see nginx.conf).
// `/download/<platform>` answers with a 302 to a presigned GET URL for the latest installer in the private Railway
// bucket, `/download/<platform>/<version>` with one for an earlier version, so the bytes come from the bucket (free
// egress) and no credentials leave the container. The signing is AWS Signature
// Version 4 in query-string form over WebCrypto, which njs and Node both provide, so test/download.test.ts runs this
// file unchanged.
//
// Runtime configuration (Railway references the bucket's variables, see .railway/railway.ts; nginx passes them on
// through `env` directives in the Dockerfile): DOWNLOADS_BUCKET, DOWNLOADS_ENDPOINT, DOWNLOADS_REGION,
// DOWNLOADS_ACCESS_KEY_ID, DOWNLOADS_SECRET_ACCESS_KEY.
//
// `pnpm ship` (scripts/ship.mjs, D-26) imports this file too: it uploads every installer under its versioned key
// (`objectFor(platform, version)`: `v0.6.0/GitEdit.md-Setup.exe`, so no upload replaces an earlier version) with URLs
// from `presign()`, and writes the published versions per download into the image as the channel's `versionsFile`; the redirect
// finds the latest version there and names the visitor's file after its version (`fileNameFor()`).
//
// Updates of the installed desktop app (D-35): electron-updater reads `/updates/latest.yml` (Windows) and
// `/updates/latest-linux.yml` (static files `pnpm ship` writes from electron-builder's update info, `updateInfoFor()`),
// whose files point at `v<version>/<installer>` next to them. `/updates/v<version>/<installer>[.blockmap]` redirects to
// exactly that key in the bucket (`updateFile`), so the updater gets the installer and, for differential downloads,
// its blockmap under their own names (it picks files by their extension).
//
// Release channels (D-41): everything above is the production channel. The beta is a separate app (GitEdit.md Beta)
// with its own installer names and `x.y.z-beta.n` versions under `beta/` in the bucket: `/download/beta/<platform>`
// (and `/<version>`) for visitors, `/updates/beta.yml` and `beta-linux.yml` for the installed beta, pointing at
// `/updates/beta/v<version>/<installer>[.blockmap]`, and its own versions file (`CHANNELS`).

import fs from 'fs';

/** What the visitor's file name ends with, after `GitEdit-Installer-v<version>` (or `GitEdit-Beta-Installer-v<version>`). */
const FILE_SUFFIXES = {
  windows: '.exe',
  'macos-arm64': '-arm64.dmg',
  'macos-x64': '-x64.dmg',
  'linux-deb': '-amd64.deb',
  'linux-rpm': '-x86_64.rpm',
};

/**
 * The release channels (D-41), each with:
 * - `objects`: the file name per download, as electron-builder writes it (apps/desktop/scripts/release-channels.mjs);
 *   the ids are `DownloadId` in src/platform.ts. The bucket keeps each version under `<prefix>v<version>/<name>`; the
 *   bare production name is the key of images built without `pnpm ship`.
 * - `version`: what a version of the channel looks like; `fileName`: how the visitor's file name starts.
 * - `versionsFile`: `{ "<download id>": ["<version>", ...] }`, the channel's versions in the bucket, newest first;
 *   written by `pnpm ship` (the Dockerfile copies nginx/ to /etc/nginx/njs/); missing in local images.
 * - `updateInfo`: electron-updater's update info files (`<channel>.yml`) and the downloads each one lists; macOS needs
 *   signing first (Q-03).
 */
const CHANNELS = {
  production: {
    prefix: '',
    fileName: 'GitEdit-Installer-v',
    version: /^\d+\.\d+\.\d+$/,
    versionsFile: '/etc/nginx/njs/versions.json',
    objects: {
      windows: 'GitEdit.md-Setup.exe',
      'macos-arm64': 'GitEdit.md-arm64.dmg',
      'macos-x64': 'GitEdit.md-x64.dmg',
      'linux-deb': 'gitedit-md_amd64.deb',
      'linux-rpm': 'gitedit-md.x86_64.rpm',
    },
    updateInfo: {
      'latest.yml': ['windows'],
      'latest-linux.yml': ['linux-deb', 'linux-rpm'],
    },
  },
  beta: {
    prefix: 'beta/',
    fileName: 'GitEdit-Beta-Installer-v',
    version: /^\d+\.\d+\.\d+-beta\.\d+$/,
    versionsFile: '/etc/nginx/njs/beta-versions.json',
    objects: {
      windows: 'GitEdit.md-Beta-Setup.exe',
      'macos-arm64': 'GitEdit.md-Beta-arm64.dmg',
      'macos-x64': 'GitEdit.md-Beta-x64.dmg',
      'linux-deb': 'gitedit-md-beta_amd64.deb',
      'linux-rpm': 'gitedit-md-beta.x86_64.rpm',
    },
    updateInfo: {
      'beta.yml': ['windows'],
      'beta-linux.yml': ['linux-deb', 'linux-rpm'],
    },
  },
};

/** The production channel's installer names and update info files, as before there were channels. */
const OBJECTS = CHANNELS.production.objects;
const UPDATE_CHANNELS = CHANNELS.production.updateInfo;

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** The channel named `name`, `null` for anything else. */
function channelFor(name) {
  return typeof name === 'string' && has(CHANNELS, name) ? CHANNELS[name] : null;
}

/** How long a signed URL stays valid, in seconds: enough to start the download, short enough not to be shared. */
const EXPIRES_SECONDS = 300;

const encoder = new TextEncoder();

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

async function hmac(key, text) {
  const cryptoKey = await crypto.subtle.importKey('raw', typeof key === 'string' ? encoder.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(text));
}

/** RFC 3986 encoding as SigV4 requires: everything but unreserved characters, including `!'()*`. */
function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

/** `20130524T000000Z` */
function amzDate(date) {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/**
 * The bucket key for a download id and version of a channel (`v0.6.0/GitEdit.md-Setup.exe`,
 * `beta/v0.7.0-beta.2/GitEdit.md-Beta-Setup.exe`), the bare production file name without a version, or `null` for
 * anything that is not a download id, a version of the channel or a channel.
 */
function objectFor(platform, version, channel = 'production') {
  const c = channelFor(channel);
  if (!c || !has(c.objects, platform)) return null;
  if (version === undefined) return c.prefix === '' ? c.objects[platform] : null;
  return typeof version === 'string' && c.version.test(version) ? `${c.prefix}v${version}/${c.objects[platform]}` : null;
}

/**
 * The name the visitor's browser saves a download under: `GitEdit-Installer-v0.3.0.exe`, `GitEdit-Installer-v0.3.0-arm64.dmg`,
 * `GitEdit-Beta-Installer-v0.4.0-beta.1.exe`, ... Without a valid version (an image built without `pnpm ship`) it is the
 * installer's own name.
 */
function fileNameFor(platform, version, channel = 'production') {
  const c = channelFor(channel);
  if (!c || !has(c.objects, platform)) return null;
  return typeof version === 'string' && c.version.test(version) ? `${c.fileName}${version}${FILE_SUFFIXES[platform]}` : c.objects[platform];
}

/**
 * The published versions of `platform` in `channel` from its versions file, newest first (`[]` when it lists none);
 * `null` when the file is missing or unreadable (an image built without `pnpm ship`).
 */
function publishedVersions(path, platform, channel) {
  let versions;
  try {
    versions = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (typeof versions !== 'object' || versions === null) return null;
  const list = has(versions, platform) ? versions[platform] : null;
  const pattern = CHANNELS[channel].version;
  return Array.isArray(list) ? list.filter((version) => typeof version === 'string' && pattern.test(version)) : [];
}

/**
 * Presigns a request for `key` (GET unless `method` says otherwise; `pnpm ship` uses PUT to upload) with
 * virtual-hosted-style addressing (`https://<bucket>.<endpoint host>/<key>`), as Railway buckets use. With `filename`,
 * the URL also signs `response-content-disposition` so the browser saves the file under that name. `endpoint` must be
 * `https://host` (an optional trailing slash is ignored).
 */
async function presign({ method = 'GET', endpoint, bucket, region, accessKeyId, secretAccessKey, key, now, expires, filename }) {
  const match = /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/?$/.exec(endpoint);
  if (!match) throw new Error('DOWNLOADS_ENDPOINT must be https://<host>');
  const host = `${bucket}.${match[1]}`;
  const timestamp = amzDate(now);
  const day = timestamp.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;

  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': timestamp,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  if (filename) params['response-content-disposition'] = `attachment; filename="${filename}"`;
  const query = Object.keys(params)
    .sort()
    .map((name) => `${encodeRfc3986(name)}=${encodeRfc3986(params[name])}`)
    .join('&');
  const path = '/' + key.split('/').map(encodeRfc3986).join('/');

  const canonicalRequest = [method, path, query, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, await sha256Hex(canonicalRequest)].join('\n');
  let signingKey = await hmac(`AWS4${secretAccessKey}`, day);
  for (const part of [region, 's3', 'aws4_request']) signingKey = await hmac(signingKey, part);
  const signature = hex(await hmac(signingKey, stringToSign));

  return `https://${host}${path}?${query}&X-Amz-Signature=${signature}`;
}

/**
 * `js_content` handler for `location ~ ^/download/<platform>(/<version>)?$` and, for the beta (D-41),
 * `^/download/beta/<platform>(/<version>)?$`; `versionsFile` (the channel's) is for the tests. Without a version it
 * serves the newest published one (in production the bare file name in images without a versions file); a version or
 * platform without a published build answers 404.
 */
async function redirect(r, versionsFile) {
  const channel = r.uri.startsWith('/download/beta/') ? 'beta' : 'production';
  const parts = r.uri.slice(channel === 'beta' ? '/download/beta/'.length : '/download/'.length).split('/');
  const [platform = '', requested] = parts;
  const file = versionsFile ?? CHANNELS[channel].versionsFile;
  const published = parts.length <= 2 && fileNameFor(platform, undefined, channel) ? publishedVersions(file, platform, channel) : [];
  const version = published && (requested === undefined ? published[0] : published.find((candidate) => candidate === requested));
  // Without a versions file only the bare production file name exists; with one, only the listed versions do.
  const key =
    published === null ? (requested === undefined ? objectFor(platform, undefined, channel) : null) : version ? objectFor(platform, version, channel) : null;
  if (!key) {
    r.return(404);
    return;
  }
  await signedRedirect(r, key, fileNameFor(platform, version, channel));
}

/** 302 to a presigned GET URL for `key` (saved as `filename` when given); 503 while the bucket is not configured. */
async function signedRedirect(r, key, filename) {
  const env = process.env;
  const config = {
    endpoint: env.DOWNLOADS_ENDPOINT,
    bucket: env.DOWNLOADS_BUCKET,
    region: env.DOWNLOADS_REGION,
    accessKeyId: env.DOWNLOADS_ACCESS_KEY_ID,
    secretAccessKey: env.DOWNLOADS_SECRET_ACCESS_KEY,
  };
  if (Object.keys(config).some((name) => !config[name])) {
    r.headersOut['Content-Type'] = 'text/plain; charset=utf-8';
    r.return(503, 'Downloads are not available yet.\n');
    return;
  }
  try {
    r.return(302, await presign({ ...config, key, now: new Date(), expires: EXPIRES_SECONDS, ...(filename ? { filename } : {}) }));
  } catch (error) {
    r.error(`download: cannot sign ${key}: ${error}`);
    r.return(500);
  }
}

/**
 * `js_content` handler for `location ~ ^/updates/v<version>/<file>$` (D-35) and `^/updates/beta/v<version>/<file>$`
 * (D-41): an installer or its `.blockmap` of a published version of the channel, redirected to the same key in the
 * bucket. Anything else answers 404 (also without a versions file: updates exist only in images `pnpm ship` staged).
 * `versionsFile` (the channel's) is for the tests.
 */
async function updateFile(r, versionsFile) {
  const match = /^\/updates\/(beta\/)?v(\d+\.\d+\.\d+(?:-beta\.\d+)?)\/([A-Za-z0-9._-]+)$/.exec(r.uri);
  const channel = match && match[1] ? 'beta' : 'production';
  const { objects, prefix } = CHANNELS[channel];
  const name = match ? match[3] : '';
  const installer = name.endsWith('.blockmap') ? name.slice(0, -'.blockmap'.length) : name;
  const platform = Object.keys(objects).find((id) => objects[id] === installer);
  const published = platform ? publishedVersions(versionsFile ?? CHANNELS[channel].versionsFile, platform, channel) : null;
  if (!match || !published || !published.includes(match[2])) {
    r.return(404);
    return;
  }
  await signedRedirect(r, `${prefix}v${match[2]}/${name}`, null);
}

/**
 * electron-builder's update info (`latest.yml`, `latest-linux.yml`; for the beta `beta.yml`, `beta-linux.yml`) as the
 * website serves it: every `url:` and `path:` that names an installer of the channel points at
 * `<prefix>v<version>/<installer>` (`updateFile`), the rest stays byte for byte. Throws when the text names no
 * installer, so a changed format fails `pnpm ship` instead of shipping a broken feed.
 */
function updateInfoFor(yml, version, channel = 'production') {
  const c = channelFor(channel);
  if (!c) throw new Error(`Not a channel: ${channel}`);
  if (!c.version.test(version)) throw new Error(`Not a ${channel} version: ${version}`);
  const names = Object.keys(c.objects).map((id) => c.objects[id]);
  let rewritten = 0;
  const text = yml.replace(/^(\s*(?:- )?(?:url|path): )(['"]?)([^'"\s/]+)\2[ \t]*$/gm, (line, head, quote, value) => {
    if (!names.includes(value)) return line;
    rewritten++;
    return `${head}${quote}${c.prefix}v${version}/${value}${quote}`;
  });
  if (rewritten === 0) throw new Error('The update info names none of the installers.');
  return text;
}

export default { objectFor, fileNameFor, presign, redirect, updateFile, updateInfoFor, CHANNELS, OBJECTS, UPDATE_CHANNELS };
