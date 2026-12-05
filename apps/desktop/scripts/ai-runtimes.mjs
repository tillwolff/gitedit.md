// Writes src/host/ai-runtimes.json (D-42): per AI account runtime and platform, the npm tarball GitEdit.md downloads on
// first use, its size, npm's sha512 integrity and the main executable inside it. GitHub Copilot's runtime is
// `@github/copilot-sdk-<platform>` at the version of `@github/copilot-sdk` in package.json (the SDK and its runtime are
// released together); Codex is `@openai/codex@<CODEX_VERSION>-<platform>`. Run it after changing either version and
// review the diff like a dependency update:
//
//   node scripts/ai-runtimes.mjs              reads the registry and downloads every tarball to check it (about 1.4 GB)
//   node scripts/ai-runtimes.mjs --no-verify  reads the registry only; executables follow the known layouts
//
// The check reads each tarball with the host's own tar reader (src/host/tar.ts, loaded with Node's type
// stripping): the integrity must match npm's, the executable must be a regular file with its executable bit, no entry
// may be a link (the installer skips them) or an unsafe path, and every leave-out pattern must still match something.
// Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1, so the script restarts itself with it behind a proxy.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createGunzip } from 'node:zlib';
import { entrySegments, pathMatcher, readTar } from '../src/host/tar.ts';

if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
  process.exit(r.status ?? 1);
}

const CODEX_VERSION = '0.163.0';
const REGISTRY = 'https://registry.npmjs.org';
const PLATFORMS = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];
/** Codex's Rust targets per platform (the `@openai/codex` launcher's table; Linux builds are static musl binaries). */
const CODEX_TARGETS = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
};
const exe = (platform) => (platform.startsWith('win32') ? '.exe' : '');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'src/host/ai-runtimes.json');
const { values } = parseArgs({ options: { 'no-verify': { type: 'boolean', default: false } } });
const verify = !values['no-verify'];

const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
// A devDependency (the host bundle carries it; nothing is packed as node_modules), read from either field.
const sdkVersion = pkg.devDependencies?.['@github/copilot-sdk'] ?? pkg.dependencies?.['@github/copilot-sdk'];
if (!/^\d+\.\d+\.\d+$/.test(sdkVersion ?? '')) throw new Error(`Pin @github/copilot-sdk to an exact version in package.json (found ${sdkVersion}).`);

/**
 * What the installer leaves out: Codex's `voice/` folder (realtime voice, which GitEdit does not use; it holds LGPL
 * GStreamer libraries and a Visual C++ runtime its own notice does not let anyone pass on) and its README. Copilot's
 * platform package stays whole, as GitHub tests it (its SDK keeps the package folder intact; trimming the docs and type
 * declarations would save 2 of 160 MB). Everything else stays, also tools GitEdit switches off: the runtimes may look
 * for them when they start.
 */
const RUNTIMES = {
  copilot: {
    name: 'GitHub Copilot',
    version: sdkVersion,
    package: (platform) => ({ name: `@github/copilot-sdk-${platform}`, version: sdkVersion }),
    executable: (platform) => `prebuilds/${platform}/copilot-runtime${exe(platform)}`,
    leaveOut: [],
  },
  codex: {
    name: 'Codex',
    version: CODEX_VERSION,
    package: (platform) => ({ name: '@openai/codex', version: `${CODEX_VERSION}-${platform}` }),
    executable: (platform) => `vendor/${CODEX_TARGETS[platform]}/bin/codex${exe(platform)}`,
    leaveOut: ['README.md', 'vendor/*/codex-resources/voice/**'],
  },
};

const manifest = {};
for (const [kind, runtime] of Object.entries(RUNTIMES)) {
  const platforms = {};
  for (const platform of PLATFORMS) {
    const { name, version } = runtime.package(platform);
    const meta = await json(`${REGISTRY}/${name.replace('/', '%2f')}/${version}`);
    const dist = meta.dist ?? {};
    if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(dist.integrity ?? '')) throw new Error(`${name}@${version} has no sha512 integrity.`);
    if (!dist.tarball?.startsWith(`${REGISTRY}/`)) throw new Error(`${name}@${version} has an unexpected tarball URL: ${dist.tarball}`);
    // The installer's free-space check adds it to the download size (a missing one would turn the check off).
    if (!Number.isSafeInteger(dist.unpackedSize) || dist.unpackedSize <= 0) throw new Error(`${name}@${version} has no unpackedSize (${dist.unpackedSize}).`);
    const executable = runtime.executable(platform);
    const size = verify ? await check(runtime, dist, executable) : await contentLength(dist.tarball);
    platforms[platform] = {
      package: `${name}@${version}`,
      tarball: dist.tarball,
      integrity: dist.integrity,
      size,
      unpackedSize: dist.unpackedSize,
      executable,
    };
    console.log(`[ai-runtimes] ${kind} ${platform}: ${name}@${version}, ${(size / 1e6).toFixed(1)} MB${verify ? ', checked' : ''}`);
  }
  manifest[kind] = { name: runtime.name, version: runtime.version, leaveOut: runtime.leaveOut, platforms };
}

const note = 'Written by apps/desktop/scripts/ai-runtimes.mjs from registry.npmjs.org (D-42). Do not edit; run the script.';
await writeFile(out, `${format({ note, ...manifest })}\n`);
console.log(`[ai-runtimes] wrote ${out}`);

// ---------------------------------------------------------------------------------------------------- helpers

async function json(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}.`);
  return res.json();
}

async function contentLength(url) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  ctrl.abort();
  const n = Number(res.headers.get('content-length'));
  if (!res.ok || !Number.isSafeInteger(n) || n <= 0) throw new Error(`${url} did not tell its size (${res.status}).`);
  return n;
}

/** Downloads one tarball and checks it as described at the top; returns its size in bytes. */
async function check(runtime, dist, executable) {
  const res = await fetch(dist.tarball);
  if (!res.ok) throw new Error(`${dist.tarball} answered ${res.status}.`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const problems = [];
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (integrity !== dist.integrity) problems.push(`integrity ${integrity} differs from npm's ${dist.integrity}`);
  const leftOut = pathMatcher(runtime.leaveOut);
  const unused = new Set(runtime.leaveOut);
  let found = null;
  let codexPackage = null;
  await readTar(Readable.from([bytes]).pipe(createGunzip()), async (entry, body) => {
    const segments = entrySegments(entry.path);
    if (!segments) return void problems.push(`unsafe path ${entry.path}`);
    if (segments[0] !== 'package') return void problems.push(`entry outside package/: ${entry.path}`);
    const path = segments.slice(1).join('/');
    const directory = entry.type === 'directory';
    if (entry.type === 'symlink' || entry.type === 'hardlink') problems.push(`${entry.type} ${path} (the installer skips links)`);
    for (const pattern of unused) if (pathMatcher([pattern])(path, directory)) unused.delete(pattern);
    if (path === executable) {
      found = entry;
      if (leftOut(path, false)) problems.push(`a leave-out pattern matches the executable ${path}`);
    }
    if (/^vendor\/[^/]+\/codex-package\.json$/.test(path)) {
      const parts = [];
      for await (const part of body) parts.push(part);
      codexPackage = JSON.parse(Buffer.concat(parts).toString('utf8'));
    }
  });
  if (!found) problems.push(`no executable at ${executable}`);
  else if (found.type !== 'file' || (found.mode & 0o111) === 0)
    problems.push(`${executable} is not an executable file (${found.type}, mode ${found.mode.toString(8)})`);
  if (runtime === RUNTIMES.codex) {
    if (!codexPackage) problems.push('no vendor/<target>/codex-package.json');
    else {
      const named = `vendor/${codexPackage.target}/${codexPackage.entrypoint}`;
      if (named !== executable && `${named}.exe` !== executable) problems.push(`codex-package.json names ${named}, not ${executable}`);
      if (codexPackage.version !== runtime.version) problems.push(`codex-package.json is version ${codexPackage.version}`);
    }
  }
  for (const pattern of unused) problems.push(`the leave-out pattern ${pattern} matches nothing (did the layout change?)`);
  if (problems.length) throw new Error(`${dist.tarball}:\n  ${problems.join('\n  ')}`);
  return bytes.length;
}

/** JSON as oxfmt prints it: objects one member per line, arrays of plain values on one line when they fit. */
function format(value, indent = '', prefix = 0) {
  if (Array.isArray(value)) {
    const inline = `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
    if (indent.length + prefix + inline.length + 1 <= 160 && value.every((v) => typeof v !== 'object' || v === null)) return inline;
    return `[\n${value.map((v) => `${indent}  ${format(v, `${indent}  `)}`).join(',\n')}\n${indent}]`;
  }
  if (value && typeof value === 'object') {
    const members = Object.entries(value).map(([k, v]) => `${indent}  ${JSON.stringify(k)}: ${format(v, `${indent}  `, JSON.stringify(k).length + 2)}`);
    return `{\n${members.join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}
