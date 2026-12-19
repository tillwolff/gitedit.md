// Where the pinned Hunspell dictionaries live and how they get there (D-33, FR-CHECK-13). Plain Node (no TypeScript) so
// build scripts, the root postinstall and tests can import it before anything is compiled.
//
// - `src/catalogue.json` pins every dictionary: jsDelivr URL, byte size and SHA-256 of `index.aff` and `index.dic`
//   (the same file `src/catalogue.ts` imports, so there is one source of truth).
// - `ensureDictionaries()` downloads the files of the requested languages into `packages/spell/vendor/<lang>/`,
//   verifies size and SHA-256 before a file is moved into place (atomic rename), and skips files that verify already.
//   The vendor folder is git-ignored.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** `packages/spell/vendor` — one folder per language with `index.aff` and `index.dic`. */
export const vendorDir = join(pkgRoot, 'vendor');

/** How to run `scripts/fetch.mjs`. `run` is required: `pnpm fetch` is a built-in pnpm command. */
export const FETCH_COMMAND = 'pnpm --filter @gitedit/spell run fetch';

/** Built into the app. */
export const BUNDLED_LANGS = Object.freeze(['en-US']);

/** Fetched for development and tests (the bundled language plus the English and German test set). */
export const TEST_LANGS = Object.freeze(['en-US', 'en-GB', 'de-DE', 'de-AT', 'de-CH']);

let cached;
/** The catalogue entries of `src/catalogue.json`. */
export function catalogue() {
  cached ??= JSON.parse(readFileSync(join(pkgRoot, 'src', 'catalogue.json'), 'utf8')).entries;
  return cached;
}

/** The catalogue entry of `lang` (exact tag); throws for unknown languages. */
export function catalogueEntry(lang) {
  const e = catalogue().find((x) => x.lang === lang);
  if (!e) throw new Error(`[spell] "${lang}" is not in the dictionary catalogue (packages/spell/src/catalogue.json).`);
  return e;
}

/** Paths of a language's vendored files (`license`: its licence text, fetched with `licenses: true`). */
export function dictionaryPaths(lang, root = vendorDir) {
  const dir = join(root, lang);
  return { dir, aff: join(dir, 'index.aff'), dic: join(dir, 'index.dic'), license: join(dir, 'license') };
}

/** Every language of the catalogue (the web app's build serves them all, D-60). */
export function allLangs() {
  return catalogue().map((e) => e.lang);
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** `true` when `path` exists with the pinned size and SHA-256. */
export async function verifyFile(path, expected) {
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size !== expected.bytes) return false;
    return sha256(await readFile(path)) === expected.sha256;
  } catch {
    return false;
  }
}

async function download(url, expected, o) {
  let lastError;
  for (let attempt = 0; attempt <= o.retries; attempt++) {
    try {
      const res = await o.fetch(url, { signal: AbortSignal.timeout(o.timeoutMs), redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
      const data = new Uint8Array(await res.arrayBuffer());
      if (data.length !== expected.bytes) {
        throw Object.assign(new Error(`size mismatch: expected ${expected.bytes} bytes, got ${data.length}`), { permanent: true });
      }
      const hash = sha256(data);
      if (hash !== expected.sha256) throw Object.assign(new Error(`SHA-256 mismatch: expected ${expected.sha256}, got ${hash}`), { permanent: true });
      return data;
    } catch (err) {
      lastError = err;
      if (err?.permanent) break;
    }
  }
  throw lastError;
}

/**
 * Makes sure `vendor/<lang>/index.{aff,dic}` exist and match the catalogue for every language in `langs` (default:
 * {@link TEST_LANGS}), and `vendor/<lang>/license` too with `licenses: true` (pinned as `licenseFile`); downloads what is
 * missing or wrong. Resolves with the paths per language; rejects with a message that names the URL, the problem and
 * {@link FETCH_COMMAND}.
 */
export async function ensureDictionaries(o = {}) {
  const langs = o.langs ?? TEST_LANGS;
  const log = o.log ?? ((m) => console.log(`[spell] ${m}`));
  const opts = { fetch: o.fetch ?? globalThis.fetch, retries: o.retries ?? 2, timeoutMs: o.timeoutMs ?? 60_000 };
  if (typeof opts.fetch !== 'function') throw new Error(`[spell] fetch() is not available in this Node version; run "${FETCH_COMMAND}" with Node >= 22.`);
  const out = [];
  for (const lang of langs) {
    const entry = catalogueEntry(lang);
    // `o.vendorDir`: another folder (tests, so they never touch the real one).
    const paths = dictionaryPaths(lang, o.vendorDir);
    let fetched = false;
    for (const kind of o.licenses ? ['aff', 'dic', 'license'] : ['aff', 'dic']) {
      const file = kind === 'license' ? entry.licenseFile : entry[kind];
      const target = paths[kind];
      if (await verifyFile(target, file)) continue;
      log(`downloading ${lang} ${kind} (${entry.package}@${entry.version}, ${(file.bytes / 1024).toFixed(0)} KB) from ${file.url}`);
      let data;
      try {
        data = await download(file.url, file, opts);
      } catch (err) {
        throw new Error(`[spell] could not fetch the ${lang} dictionary (${file.url}): ${err?.message ?? err}. Check the network and run "${FETCH_COMMAND}".`, {
          cause: err,
        });
      }
      await mkdir(paths.dir, { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      await writeFile(tmp, data);
      try {
        await rename(tmp, target);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      fetched = true;
    }
    out.push({ lang, dir: paths.dir, aff: paths.aff, dic: paths.dic, ...(o.licenses ? { license: paths.license } : {}), fetched });
  }
  return out;
}

/** Reads a vendored dictionary as bytes (after {@link ensureDictionaries}). */
export async function readDictionary(lang) {
  const p = dictionaryPaths(lang);
  const [aff, dic] = await Promise.all([readFile(p.aff), readFile(p.dic)]);
  return { aff: new Uint8Array(aff.buffer, aff.byteOffset, aff.byteLength), dic: new Uint8Array(dic.buffer, dic.byteOffset, dic.byteLength) };
}
