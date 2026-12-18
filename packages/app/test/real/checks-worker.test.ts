/// <reference types="node" />
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { createLoopbackPair, createRpc, type Rpc } from '@gitedit/rpc';
import { resolveConfigText } from '@gitedit/workspace';
import {
  grammarKey,
  MAX_CHECKS_FILE_BYTES,
  parseChecksConfig,
  parseWordList,
  type GrammarChecker,
  type GrammarInput,
  type GrammarLint,
  type Problem,
} from '@gitedit/checks';
import type { ChecksRunRequest, ChecksRunResult, ChecksWorkerApi, ChecksWorkerEvents, CheckScopeResolved, IgnoredKey } from '../../src/workers/api';
import { createChecksWorkerApi, pageFilter, type ChecksWorkerOptions } from '../../src/workers/checksCore';
import { ignoredKeyOf, ignoredPredicate, matchesIgnoredKey, quoteHash, storedIgnoredKey } from '../../src/workers/checksIgnore';
import { sha256HexSync } from '../../src/workers/sha256';
import { createMemoryHost, REPO_ID, type MemoryHost } from './harness';
import { bundledEnglish, vendorDictionary } from './dictionaries';
import { mockGrammarLints } from '../../src/services/mock/data/grammar';

// The two parsers of the checks files are watched (and work as they are), to see when the worker parses again (R3-9).
vi.mock('@gitedit/checks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@gitedit/checks')>();
  return { ...actual, parseChecksConfig: vi.fn(actual.parseChecksConfig), parseWordList: vi.fn(actual.parseWordList) };
});

/**
 * The checks worker core (D-33; FR-CHECK-01..15) in-process behind a structured-cloning loopback RPC, over the
 * in-memory host, with the real English (US) and German (Germany) dictionaries of packages/spell/vendor.
 */

const DOCS: Readonly<Record<RelPath, string | Uint8Array>> = {
  'README.md': '# Acme\n\nStart with the [guide](docs/guide.md).\n',
  'docs/index.md': '# Docs\n\n- [Guide](guide.md)\n- [Einleitung](de/einleitung.md)\n- [Deploy](guide.md#deploy-steps)\n',
  'docs/guide.md':
    '# Guide\n\nWe recieve requests through Acmeflow and Zorblax.\n\n## Deploy steps\n\nRead the [missing page](missing.md) and the [setup](setup.md#install).\n',
  'docs/setup.md': '# Setup\n\n## Installation\n\nRun the installer.\n',
  'docs/de/einleitung.md': '---\nlang: de\n---\n# Einleitung\n\nDer Wohnungsschlüssel liegt im Rythmus der Stadt.\n',
  'docs/fr.md': '---\nlang: fr\n---\n# Bonjour\n\nLe texte.\n',
  'docs/orphan.md': '# Lonely\n\nNobody links here.\n',
  '.gitedit/dictionary.txt': '# Project words\nAcmeflow\n',
};

const pages = (...paths: RelPath[]): CheckScopeResolved => ({ kind: 'pages', paths, label: 'page' });

interface Setup {
  readonly host: MemoryHost;
  readonly worker: Rpc<ChecksWorkerApi, ChecksWorkerEvents>;
  readonly remote: Rpc<ChecksWorkerApi, ChecksWorkerEvents>['remote'];
  readonly events: ChecksWorkerEvents['checks-progress'][];
  /** `checks-progress` as the worker emitted it, with the worker clock at that moment. */
  readonly emitted: { readonly at: number; readonly payload: ChecksWorkerEvents['checks-progress'] }[];
  readonly errors: unknown[];
  run(scope: CheckScopeResolved, o?: Partial<ChecksRunRequest>, signal?: AbortSignal): Promise<ChecksRunResult>;
  dispose(): void;
}

let open: Setup[] = [];
let runCounter = 0;

async function setup(
  files: Readonly<Record<RelPath, string | Uint8Array>> = DOCS,
  o: { installed?: readonly string[]; options?: Partial<ChecksWorkerOptions>; clock?: () => number; docsRoot?: RelPath; configYml?: string } = {},
): Promise<Setup> {
  const host = await createMemoryHost(files, { commit: false });
  for (const lang of o.installed ?? ['de-DE']) host.dictionaries.set(lang, await vendorDictionary(lang));
  const [a, b] = createLoopbackPair();
  const errors: unknown[] = [];
  const emitted: Setup['emitted'] = [];
  let server: Rpc<Record<string, never>, Record<string, never>, ChecksWorkerEvents> | null = null;
  let now = 0;
  const clock = o.clock ?? (() => performance.now());
  const core = createChecksWorkerApi({
    emit: (event, payload) => {
      emitted.push({ at: now, payload: payload as ChecksWorkerEvents['checks-progress'] });
      server?.emit(event, payload as never);
    },
    host: host.connect(),
    loadBundledDictionary: bundledEnglish,
    onError: (err) => void errors.push(err),
    now: () => (now = clock()),
    ...o.options,
  });
  server = createRpc<Record<string, never>, typeof core, Record<string, never>, ChecksWorkerEvents>(b, core, { name: 'checks-worker' });
  const worker = createRpc<ChecksWorkerApi, Record<string, never>, ChecksWorkerEvents>(a, {}, { name: 'test->checks-worker' });
  const events: ChecksWorkerEvents['checks-progress'][] = [];
  worker.on('checks-progress', (p) => events.push(p));
  const config = o.configYml !== undefined ? resolveConfigText(o.configYml) : null;
  await worker.remote.setRepository({ repoId: REPO_ID, docsRoot: o.docsRoot ?? 'docs', config });
  await worker.remote.setFiles(1, Object.keys(files));
  await worker.remote.setLanguages({ defaultLanguages: ['en-US'], personalWords: ['Zorblax'] });
  const s: Setup = {
    host,
    worker,
    remote: worker.remote,
    events,
    emitted,
    errors,
    run: (scope, ro = {}, signal) =>
      worker.remote.run({ runId: `run-${++runCounter}`, scope, buffers: [], ignored: [], external: false, ...ro }, signal ? { signal } : undefined),
    dispose() {
      worker.close();
      core.dispose();
    },
  };
  open.push(s);
  return s;
}

const of = (r: ChecksRunResult, page: RelPath, rule?: string) => r.problems.filter((p) => p.page === page && (rule === undefined || p.rule === rule));
const words = (ps: readonly Problem[]) => ps.map((p) => p.data?.word);

beforeAll(async () => {
  // Load (and, when missing, fetch) the real dictionaries once, outside the per-test timeouts.
  await Promise.all(['en-US', 'de-DE'].map(vendorDictionary));
}, 120_000);

afterEach(() => {
  for (const s of open) s.dispose();
  open = [];
});

describe('checks worker: a run over several pages (FR-CHECK-01, 10, 12..15)', () => {
  it('reports links and spelling in English and German, accepts project and personal words, flags missing dictionaries', async () => {
    const s = await setup();
    const r = await s.run(pages('docs/guide.md', 'docs/de/einleitung.md', 'docs/fr.md'));

    expect(r.checked).toEqual(['docs/guide.md', 'docs/de/einleitung.md', 'docs/fr.md']);
    expect(r.failed).toEqual([]);
    expect(r.configDiagnostics).toEqual([]);
    expect(r.unreadableFiles).toEqual([]);
    expect(r.external).toBeNull();
    expect(r.languagesMissing).toEqual(['fr']);

    // English page: "recieve" is wrong; the project word (dictionary.txt) and the personal word are accepted.
    const guideSpelling = of(r, 'docs/guide.md', 'spelling/misspelled');
    expect(words(guideSpelling)).toEqual(['recieve']);
    expect(guideSpelling[0]).toMatchObject({ severity: 'warning', data: { word: 'recieve', lang: 'en-US' }, line: 3 });
    const guide = DOCS['docs/guide.md'] as string;
    expect(guide.slice(guideSpelling[0]!.from, guideSpelling[0]!.to)).toBe('recieve');

    // Links: a missing page, and an anchor on a page outside the run (its headings were read lazily).
    expect(of(r, 'docs/guide.md', 'link/broken-internal').map((p) => p.data?.href)).toEqual(['missing.md']);
    const anchor = of(r, 'docs/guide.md', 'link/broken-anchor');
    expect(anchor.map((p) => p.data?.href)).toEqual(['setup.md#install']);
    expect(anchor[0]!.message).toContain('install');

    // German page (front matter `lang: de` → de-DE): compounds are fine, "Rythmus" is not.
    const german = of(r, 'docs/de/einleitung.md', 'spelling/misspelled');
    expect(words(german)).toEqual(['Rythmus']);
    expect(german[0]!.data?.lang).toBe('de-DE');

    // French has no installed dictionary: one page-level problem with the install action.
    const fr = of(r, 'docs/fr.md');
    expect(fr.map((p) => p.rule)).toEqual(['spelling/dictionary-missing']);
    expect(fr[0]).toMatchObject({ from: 0, to: 0, data: { lang: 'fr' } });
    expect(fr[0]!.actions).toContain('install-dictionary');

    // Sorted by page, then offset; English came from the bundle, German through the host (once).
    const order = r.problems.map((p) => `${p.page}:${String(p.from).padStart(5, '0')}`);
    expect(order).toEqual([...order].sort());
    expect(s.host.calls.filter((c) => c.startsWith('dictionary-read'))).toEqual(['dictionary-read de-DE', 'dictionary-read fr']);
    expect(s.errors).toEqual([]);

    // Ids are deterministic across runs of unchanged text (FR-CHECK-02); dictionaries are cached.
    const again = await s.run(pages('docs/guide.md', 'docs/de/einleitung.md', 'docs/fr.md'));
    expect(again.problems).toEqual(r.problems);
    expect(s.host.calls.filter((c) => c === 'dictionary-read de-DE')).toHaveLength(1);
  });

  it('open editor buffers win over the disk, for checked pages and for link targets', async () => {
    const s = await setup();
    const r = await s.run(pages('docs/guide.md'), {
      buffers: [
        { path: 'docs/guide.md', text: '# Guide\n\nWe receive teh requests. See [setup](setup.md#install).\n' },
        // Not checked, but its heading in the open editor makes the anchor valid.
        { path: 'docs/setup.md', text: '# Setup\n\n## Install\n' },
      ],
    });
    expect(words(of(r, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['teh']);
    expect(of(r, 'docs/guide.md', 'link/broken-anchor')).toEqual([]);
    expect(of(r, 'docs/guide.md', 'link/broken-internal')).toEqual([]);
    expect(r.checked).toEqual(['docs/guide.md']);
  });

  it('reads checks.json and dictionary.txt fresh for every run', async () => {
    const s = await setup();
    const first = await s.run(pages('docs/guide.md'));
    expect(words(of(first, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['recieve']);

    await s.host.writeExternal('.gitedit/dictionary.txt', 'recieve\n');
    await s.host.writeExternal('.gitedit/checks.json', '{ "rules": { "link/broken-internal": "off" }, "nope": 1 }\n');
    const second = await s.run(pages('docs/guide.md'));
    // "Acmeflow" left the project dictionary, "recieve" joined it; the broken-link rule is off.
    expect(words(of(second, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['Acmeflow']);
    expect(of(second, 'docs/guide.md', 'link/broken-internal')).toEqual([]);
    expect(second.configDiagnostics.map((d) => d.pointer)).toContain('/nope');

    await s.host.writeExternal('.gitedit/dictionary.txt', '[de-DE]\nRythmus\n');
    const third = await s.run(pages('docs/guide.md', 'docs/de/einleitung.md'));
    // A `[de-DE]` section applies to German pages only.
    expect(words(of(third, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['recieve', 'Acmeflow']);
    expect(of(third, 'docs/de/einleitung.md', 'spelling/misspelled')).toEqual([]);
  });

  it('parses checks.json and dictionary.txt again only when one of them changed (R3-9)', async () => {
    const s = await setup();
    const parses = () => [vi.mocked(parseChecksConfig).mock.calls.length, vi.mocked(parseWordList).mock.calls.length];
    const before = parses();
    const since = () => parses().map((n, i) => n - before[i]!);
    const first = await s.run(pages('docs/guide.md'));
    expect(since()).toEqual([1, 1]);
    // Further runs and the checks while typing read the files and find them unchanged.
    const second = await s.run(pages('docs/guide.md'));
    await s.remote.checkText({ path: 'docs/guide.md', text: 'We recieve requests through Acmeflow.\n', live: true });
    await s.remote.checkText({ path: 'docs/guide.md', text: 'We recieve requests through Acmeflow!\n', live: true });
    expect(since()).toEqual([1, 1]);
    expect(second.problems).toEqual(first.problems);

    // A change of the same length is still a change.
    await s.host.writeExternal('.gitedit/dictionary.txt', '# Project words\nAcmeflox\n');
    const third = await s.run(pages('docs/guide.md'));
    expect(since()).toEqual([2, 2]);
    expect(words(of(third, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['recieve', 'Acmeflow']);
  });

  it('does not read a checks file of more than a megabyte, and says which one (R3-9)', async () => {
    const filler = (bytes: number) => `# ${'x'.repeat(bytes - 3)}\n`;
    const words1Mb = `Acmeflow\n${filler(MAX_CHECKS_FILE_BYTES - 'Acmeflow\n'.length)}`;
    expect(new TextEncoder().encode(words1Mb).length).toBe(MAX_CHECKS_FILE_BYTES);
    const s = await setup({ ...DOCS, '.gitedit/dictionary.txt': words1Mb });
    // What the host is asked for: both files in one read, and no more of either than a megabyte and one byte (P9 of the
    // review of the round 3 fixes: without the limit the whole of a file of any size crossed to the worker).
    const asked: { paths: readonly string[]; maxBytes: number | undefined }[] = [];
    const readMany = s.host.api.fsReadMany;
    s.host.api.fsReadMany = async (repoId, paths, ro) => {
      if (paths.includes('.gitedit/checks.json' as RelPath)) asked.push({ paths: [...paths], maxBytes: ro?.maxBytes });
      return readMany(repoId, paths, ro);
    };
    // Exactly a megabyte is read.
    const atLimit = await s.run(pages('docs/guide.md'));
    expect(asked).toEqual([{ paths: ['.gitedit/checks.json', '.gitedit/dictionary.txt'], maxBytes: MAX_CHECKS_FILE_BYTES + 1 }]);
    expect(atLimit.tooLargeFiles).toEqual([]);
    expect(words(of(atLimit, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['recieve']);

    await s.host.writeExternal('.gitedit/dictionary.txt', `${words1Mb}#\n`);
    const over = await s.run(pages('docs/guide.md'));
    expect(over.tooLargeFiles).toEqual(['.gitedit/dictionary.txt']);
    expect(over.unreadableFiles).toEqual([]);
    // Its words are not used; the page is still checked.
    expect(words(of(over, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['recieve', 'Acmeflow']);

    await s.host.writeExternal('.gitedit/checks.json', `{ "rules": { "spelling": "off" } }\n// ${'x'.repeat(MAX_CHECKS_FILE_BYTES)}\n`);
    const both = await s.run(pages('docs/guide.md'));
    expect(both.tooLargeFiles).toEqual(['.gitedit/checks.json', '.gitedit/dictionary.txt']);
    expect(both.configDiagnostics).toEqual([]);
    // The settings of the file are not used either: spelling is still checked.
    expect(words(of(both, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['recieve', 'Acmeflow']);
  });

  it('personal words and the "Check spelling" switch come from setLanguages', async () => {
    const s = await setup();
    await s.remote.setLanguages({ defaultLanguages: ['en-US'], personalWords: ['recieve'] });
    const r = await s.run(pages('docs/guide.md'));
    expect(words(of(r, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['Zorblax']);

    await s.remote.setLanguages({ defaultLanguages: ['en-US'], personalWords: [], enabled: false });
    const off = await s.run(pages('docs/guide.md', 'docs/fr.md'));
    expect(off.problems.filter((p) => p.category === 'spelling' && p.rule !== 'spelling/repeated-word')).toEqual([]);
    expect(off.languagesMissing).toEqual([]);
  });

  it('several default languages are checked together', async () => {
    const s = await setup({
      'docs/mixed.md': '# Notes\n\nThe Wohnungsschlüssel and the house key, but not the Wohnungschlüssel.\n',
    });
    await s.remote.setLanguages({ defaultLanguages: ['en-US', 'de'], personalWords: [] });
    const r = await s.run(pages('docs/mixed.md'));
    expect(words(of(r, 'docs/mixed.md', 'spelling/misspelled'))).toEqual(['Wohnungschlüssel']);
    expect(of(r, 'docs/mixed.md', 'spelling/misspelled')[0]!.data?.lang).toBe('en-US,de-DE');
  });
});

describe('checks worker: dictionaries (FR-CHECK-13, 14)', () => {
  it('a language without an installed dictionary gives dictionary-missing until it is installed, and again after removal', async () => {
    const s = await setup(DOCS, { installed: [] });
    const missing = await s.run(pages('docs/de/einleitung.md'));
    expect(of(missing, 'docs/de/einleitung.md').map((p) => p.rule)).toEqual(['spelling/dictionary-missing']);
    // The problem names the page's tag; the run lists the catalogue language to install.
    expect(of(missing, 'docs/de/einleitung.md')[0]!.data?.lang).toBe('de');
    expect(missing.languagesMissing).toEqual(['de-DE']);

    s.host.dictionaries.set('de-DE', await vendorDictionary('de-DE'));
    const installed = await s.run(pages('docs/de/einleitung.md'));
    expect(words(of(installed, 'docs/de/einleitung.md', 'spelling/misspelled'))).toEqual(['Rythmus']);
    expect(installed.languagesMissing).toEqual([]);

    s.host.dictionaries.delete('de-DE');
    const removed = await s.run(pages('docs/de/einleitung.md'));
    expect(removed.languagesMissing).toEqual(['de-DE']);
  });

  it('English (US) comes from the bundle; without a bundle loader it is read from the host like any other language', async () => {
    const s = await setup(DOCS, { options: { loadBundledDictionary: async () => null } });
    const r = await s.run(pages('docs/guide.md'));
    expect(r.languagesMissing).toEqual(['en-US']);
    s.host.dictionaries.set('en-US', await vendorDictionary('en-US'));
    const r2 = await s.run(pages('docs/guide.md'));
    expect(words(of(r2, 'docs/guide.md', 'spelling/misspelled'))).toEqual(['recieve']);
  });

  it('suggest: case fixes from the engine; several languages; unknown languages give none', async () => {
    const s = await setup();
    expect(await s.remote.suggest({ word: 'github', lang: 'en-US', max: 5 })).toContain('GitHub');
    expect(await s.remote.suggest({ word: 'rhythmus', lang: 'en-US,de-DE', max: 5 })).toContain('Rhythmus');
    expect(await s.remote.suggest({ word: 'github', lang: 'xx', max: 5 })).toEqual([]);
    expect(await s.remote.suggest({ word: 'github', lang: 'en-US', max: 0 })).toEqual([]);
  });

  it('a misspelling that only differs by case has an autofix (github → GitHub)', async () => {
    const s = await setup({ 'docs/a.md': '# A\n\nWe host on github today.\n' });
    const r = await s.run(pages('docs/a.md'));
    const p = of(r, 'docs/a.md', 'spelling/misspelled')[0]!;
    expect(p.data?.word).toBe('github');
    expect(p.fixes[0]).toMatchObject({ label: 'GitHub', autofix: true });
  });
});

describe('checks worker: ignore once (FR-CHECK-08)', () => {
  it('ignored keys drop exactly their problems; keys match by quote, not by id', async () => {
    const s = await setup();
    const r = await s.run(pages('docs/guide.md'));
    const spelling = of(r, 'docs/guide.md', 'spelling/misspelled')[0]!;
    const key = ignoredKeyOf(spelling);
    const r2 = await s.run(pages('docs/guide.md'), { ignored: [key] });
    expect(of(r2, 'docs/guide.md', 'spelling/misspelled')).toEqual([]);
    expect(r2.problems).toEqual(r.problems.filter((p) => p.id !== spelling.id));

    // Text before the word changed (the id moves with the occurrence index only): the quote still matches on one side.
    const moved: IgnoredKey = { ...key, id: 'pother', prefixHash: quoteHash('prefix', 'something else') };
    expect(matchesIgnoredKey(moved, spelling)).toBe(true);
    expect(matchesIgnoredKey({ ...moved, suffixHash: quoteHash('suffix', 'x') }, spelling)).toBe(false);
    expect(matchesIgnoredKey({ ...key, page: 'docs/other.md' }, spelling)).toBe(false);
    expect(ignoredPredicate([])(spelling)).toBe(false);
    expect(ignoredPredicate([moved])(spelling)).toBe(true);
    expect(ignoredPredicate([{ ...moved, suffixHash: 'x' }])(spelling)).toBe(false);
    // The id alone never matches: another occurrence can take it over (see the next test).
    expect(matchesIgnoredKey({ ...key, exactHash: quoteHash('exact', 'other') }, spelling)).toBe(false);
  });

  it('a new occurrence of an ignored word above it is still reported (regression: ids follow the occurrence index)', async () => {
    const before = '# A\n\nIntro paragraph.\n\nThe teh word is a known example we keep.\n';
    const s = await setup({ 'docs/teh.md': before });
    const r = await s.run(pages('docs/teh.md'));
    const teh = of(r, 'docs/teh.md', 'spelling/misspelled').filter((p) => p.quote.exact === 'teh');
    expect(teh).toHaveLength(1);
    const key = ignoredKeyOf(teh[0]!);
    const after = before.replace('Intro paragraph.\n\n', 'Intro paragraph.\n\nNew text: fix teh build.\n\n');
    const r2 = await s.run(pages('docs/teh.md'), { ignored: [key], buffers: [{ path: 'docs/teh.md', text: after }] });
    const left = of(r2, 'docs/teh.md', 'spelling/misspelled').filter((p) => p.quote.exact === 'teh');
    expect(left).toHaveLength(1);
    expect(after.slice(left[0]!.from - 4, left[0]!.to + 6)).toBe('fix teh build');
  });

  it('keys keep the quote as hashes only, never its text (a secret stays out of app data)', async () => {
    const token = `ghp_${'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF2hJ4'}`;
    const s = await setup({ 'docs/secret.md': `# Setup\n\nUse teh token: ${token} for the API.\n` });
    const r = await s.run(pages('docs/secret.md'));
    const secret = of(r, 'docs/secret.md', 'safety/secret')[0]!;
    expect(secret.quote.exact).toBe(token);
    // The misspelling next to the token quotes part of it as its context.
    const teh = of(r, 'docs/secret.md', 'spelling/misspelled').find((p) => p.quote.exact === 'teh')!;
    expect(teh.quote.suffix).toContain('ghp_aB3dE5gH7jK9mN1pQ3');
    // Regression: a key held the quote's text (for a secret: the whole token, and the text around it).
    for (const p of [secret, teh]) {
      const stored = JSON.stringify(ignoredKeyOf(p));
      for (let i = 0; i + 8 <= token.length; i++) expect(stored).not.toContain(token.slice(i, i + 8));
      expect(stored).not.toContain('Use teh');
      expect(Object.keys(ignoredKeyOf(p)).sort()).toEqual(['exactHash', 'id', 'page', 'prefixHash', 'rule', 'suffixHash']);
    }
    // A stored key still drops its problem through the hashed quote, also when the id changed.
    const tehKey = JSON.parse(JSON.stringify(ignoredKeyOf(teh))) as IgnoredKey;
    for (const k of [tehKey, { ...tehKey, id: 'pother' }]) {
      const r2 = await s.run(pages('docs/secret.md'), { ignored: [k] });
      expect(of(r2, 'docs/secret.md', 'spelling/misspelled').filter((p) => p.quote.exact === 'teh')).toEqual([]);
    }
    const key = ignoredKeyOf(secret);
    // A key of an earlier version (the quote as text) still matches, and comes back hashed.
    const legacy = { id: 'pold', rule: secret.rule, page: secret.page, ...secret.quote };
    expect(storedIgnoredKey(legacy)).toEqual({ key: { ...key, id: 'pold' }, legacy: true });
    expect(storedIgnoredKey(key)).toEqual({ key, legacy: false });
    expect(storedIgnoredKey({ id: 'p1' })).toBeNull();
  });

  it('SHA-256 matches the FIPS 180-4 test vectors', () => {
    expect(sha256HexSync('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256HexSync('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256HexSync('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    expect(sha256HexSync('a'.repeat(1000))).toBe('41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3');
    // UTF-8 of text beyond ASCII (surrogate pairs included), over several blocks.
    expect(sha256HexSync('é€😀'.repeat(30))).toBe('030f11f54d4137037e75f3cb9c95bfeb4662eadc0b6d8c5d6a512a1ce34ca172');
    expect(sha256HexSync('abc', 128)).toBe('ba7816bf8f01cfea414140de5dae2223');
  });
});

describe('checks worker: scopes and orphans', () => {
  it('"All pages" uses the docs root filter and reports pages nobody links to (links from outside the docs root count)', async () => {
    const s = await setup(
      { ...DOCS, 'docs/drafts/wip.md': '# WIP\n', 'docs/image.png': new Uint8Array([1, 2, 3]) },
      { configYml: 'spaces:\n  - name: Docs\n    root: docs\nexclude:\n  - "docs/drafts/**"\n' },
    );
    const r = await s.run({ kind: 'all' });
    expect(r.checked).toEqual(['docs/index.md', 'docs/guide.md', 'docs/setup.md', 'docs/de/einleitung.md', 'docs/fr.md', 'docs/orphan.md']);
    const orphans = r.problems.filter((p) => p.rule === 'link/orphan-page').map((p) => p.page);
    // guide.md: linked from index.md and from README.md (outside the docs root); index.md is a folder page.
    expect(orphans).toEqual(['docs/fr.md', 'docs/orphan.md']);
    // The other problems of an orphan page are kept when it is checked again with the orphan rule.
    expect(of(r, 'docs/fr.md').map((p) => p.rule)).toEqual(['link/orphan-page', 'spelling/dictionary-missing']);

    // A single-page run never reports orphans; checkText keeps the last "All pages" count for the page.
    const single = await s.run(pages('docs/orphan.md'));
    expect(of(single, 'docs/orphan.md', 'link/orphan-page')).toEqual([]);
    const text = await s.remote.checkText({ path: 'docs/orphan.md', text: '# Lonely\n\nStill alone.\n' });
    expect(text.map((p) => p.rule)).toEqual(['link/orphan-page']);
  });

  it('pages: label "all" counts links too; missing pages and non-Markdown paths are skipped, duplicates collapse', async () => {
    const s = await setup();
    const r = await s.run({ kind: 'pages', paths: ['docs/orphan.md', 'docs/gone.md', 'docs/orphan.md', 'docs/image.png'], label: 'all' });
    expect(r.checked).toEqual(['docs/orphan.md']);
    expect(r.problems.map((p) => p.rule)).toEqual(['link/orphan-page']);
  });

  it('pageFilter without a config keeps Markdown under the docs root, never .gitedit', () => {
    const f = pageFilter({ repoId: REPO_ID, docsRoot: 'docs', config: null });
    expect(['docs/a.md', 'docs/x/b.markdown', 'README.md', 'docs/a.png', '.gitedit/x.md'].map(f)).toEqual([true, true, false, false, false]);
    const all = pageFilter({ repoId: REPO_ID, docsRoot: '', config: null });
    expect(['README.md', '.gitedit/x.md', 'a/.git/x.md'].map(all)).toEqual([true, false, false]);
  });

  it('a stale file list never replaces a newer one', async () => {
    const s = await setup();
    await s.remote.setFiles(5, ['docs/guide.md', 'docs/setup.md']);
    await s.remote.setFiles(2, Object.keys(DOCS));
    const r = await s.run({ kind: 'all' });
    expect(r.checked).toEqual(['docs/guide.md', 'docs/setup.md']);
  });
});

describe('checks worker: external links (FR-CHECK-11)', () => {
  const page = [
    '# Links',
    '',
    'See [moved](https://acme.test/moved), [gone](https://acme.test/gone#top), [slow](https://slow.test/) and <https://acme.test/ok>.',
    'Ignored by default: [example](https://example.com/x).',
    '',
  ].join('\n');

  it('asks the host only when the run opts in, once per URL, and reports broken links and permanent redirects', async () => {
    const s = await setup({ 'docs/links.md': page, 'docs/also.md': '# Also\n\n[gone again](https://acme.test/gone)\n' });
    s.host.externalLinks.set('https://acme.test/moved', { url: 'https://acme.test/moved', status: 'redirect', code: 301, location: 'https://acme.test/new' });
    s.host.externalLinks.set('https://acme.test/gone', { url: 'https://acme.test/gone', status: 'broken', code: 404 });
    s.host.externalLinks.set('https://slow.test/', { url: 'https://slow.test/', status: 'timeout' });

    const offline = await s.run(pages('docs/links.md'));
    expect(offline.external).toBeNull();
    expect(offline.problems.filter((p) => p.rule.startsWith('link/external'))).toEqual([]);
    expect(s.host.calls.filter((c) => c.startsWith('external-links'))).toEqual([]);

    const r = await s.run(pages('docs/links.md', 'docs/also.md'), { external: true });
    expect(s.host.calls.filter((c) => c.startsWith('external-links'))).toEqual([
      'external-links https://acme.test/moved https://acme.test/gone https://slow.test/ https://acme.test/ok',
    ]);
    expect(r.external).toEqual({ urls: 4, error: null });
    expect(r.checked).toEqual(['docs/links.md', 'docs/also.md']);
    const redirect = of(r, 'docs/links.md', 'link/external-redirect');
    expect(redirect).toHaveLength(1);
    expect(redirect[0]!.fixes[0]).toMatchObject({ label: 'Change to https://acme.test/new', autofix: true });
    const broken = of(r, 'docs/links.md', 'link/external-broken');
    expect(broken.map((p) => [p.data?.target, p.severity])).toEqual([
      ['https://acme.test/gone', 'error'],
      ['https://slow.test/', 'warning'],
    ]);
    expect(of(r, 'docs/also.md', 'link/external-broken')).toHaveLength(1);

    // checkText reuses the last run's results without asking the host again.
    const calls = s.host.calls.length;
    const text = await s.remote.checkText({ path: 'docs/also.md', text: '# Also\n\n[gone again](https://acme.test/gone)\n' });
    expect(text.map((p) => p.rule)).toEqual(['link/external-broken']);
    expect(s.host.calls.slice(calls).filter((c) => c.startsWith('external-links'))).toEqual([]);
  });

  it('a failing host check is reported in the result; the pages are still checked', async () => {
    const s = await setup({ 'docs/links.md': page });
    s.host.api.checkExternalLinks = async () => {
      throw new Error('offline');
    };
    const r = await s.run(pages('docs/links.md'), { external: true });
    expect(r.external).toEqual({ urls: 4, error: 'offline' });
    expect(r.checked).toEqual(['docs/links.md']);
    expect(r.failed).toEqual([]);
  });

  it('sends at most 2000 URLs per host call and never URLs the host would refuse', async () => {
    const links = Array.from({ length: 2005 }, (_, i) => `<https://acme.test/${i}>`).join('\n');
    const s = await setup({ 'docs/many.md': `# Many\n\n${links}\n\n[spaced](<https://acme.test/a b>) and [long](https://acme.test/${'x'.repeat(2100)})\n` });
    s.host.externalLinks.set('https://acme.test/2004', { url: 'https://acme.test/2004', status: 'broken', code: 404 });
    const r = await s.run(pages('docs/many.md'), { external: true });
    const calls = s.host.calls.filter((c) => c.startsWith('external-links ')).map((c) => c.slice('external-links '.length).split(' '));
    expect(calls.map((c) => c.length)).toEqual([2000, 5]);
    expect(calls.flat().every((u) => /^https:\/\/acme\.test\/\d+$/.test(u))).toBe(true);
    expect(r.external).toEqual({ urls: 2005, error: null });
    expect(of(r, 'docs/many.md', 'link/external-broken').map((p) => p.data?.target)).toEqual(['https://acme.test/2004']);
  });
});

describe('checks worker: grammar (FR-CHECK-22)', () => {
  const GRAMMAR_DOCS: Readonly<Record<RelPath, string>> = {
    'docs/en.md': '# Notes\n\nThis is a example. Their is a cat, and also a dog.\n',
    'docs/de.md': '---\nlang: de\n---\n# Notizen\n\nDas ist a example.\n',
  };

  /** A checker over the mock's stand-in, counting loads and the texts it was asked for. */
  function fakeChecker(o: { fail?: 'load' | 'lint' } = {}) {
    const seen: GrammarInput[] = [];
    let loads = 0;
    let disposes = 0;
    const checker: GrammarChecker = {
      async lint(inputs) {
        if (o.fail === 'lint') throw new GitEditError('INTERNAL', 'The checker broke.');
        seen.push(...inputs);
        return new Map(inputs.map((i): [string, readonly GrammarLint[]] => [grammarKey(i), mockGrammarLints(i.text)]));
      },
      async dispose() {
        disposes++;
      },
    };
    return {
      seen,
      loads: () => loads,
      disposes: () => disposes,
      loadGrammar: async () => {
        loads++;
        if (o.fail === 'load') throw new GitEditError('INTERNAL', 'The grammar checker could not be loaded.');
        return checker;
      },
    };
  }

  it('is off until "Check grammar" is on, then checks English pages and loads the checker once', async () => {
    const fake = fakeChecker();
    const s = await setup(GRAMMAR_DOCS, { options: { loadGrammar: fake.loadGrammar } });
    const off = await s.run(pages('docs/en.md', 'docs/de.md'));
    expect(off.problems.filter((p) => p.category === 'grammar')).toEqual([]);
    expect(off.grammar).toBeNull();
    expect(fake.loads()).toBe(0);

    await s.remote.setLanguages({ defaultLanguages: ['en-US'], personalWords: [], grammar: true });
    const on = await s.run(pages('docs/en.md', 'docs/de.md'));
    expect(on.grammar).toEqual({ error: null });
    const text = GRAMMAR_DOCS['docs/en.md']!;
    expect(on.problems.filter((p) => p.category === 'grammar').map((p) => [p.page, p.rule, text.slice(p.from, p.to)])).toEqual([
      ['docs/en.md', 'grammar/grammar', 'a'],
      ['docs/en.md', 'grammar/word-choice', 'Their'],
      ['docs/en.md', 'grammar/style', 'and also'],
    ]);
    expect(fake.seen.map((i) => i.text)).toEqual(['Notes', 'This is a example. Their is a cat, and also a dog.']);
    await s.run(pages('docs/en.md'));
    expect(fake.loads()).toBe(1);

    // After a fix: the page in memory is checked with grammar too.
    const fixed = await s.remote.checkText({ path: 'docs/en.md', text: text.replace('a example', 'an example') });
    expect(fixed.filter((p) => p.category === 'grammar').map((p) => p.rule)).toEqual(['grammar/word-choice', 'grammar/style']);
  });

  it('leaves grammar out where the request says so (the summary before a commit)', async () => {
    const fake = fakeChecker();
    const s = await setup(GRAMMAR_DOCS, { options: { loadGrammar: fake.loadGrammar } });
    await s.remote.setLanguages({ defaultLanguages: ['en-US'], personalWords: [], grammar: true });
    const r = await s.run(pages('docs/en.md'), { grammar: false });
    expect(r.grammar).toBeNull();
    expect(r.problems.filter((p) => p.category === 'grammar')).toEqual([]);
    expect(fake.loads()).toBe(0);
  });

  it('checks the pages without grammar when the checker fails to load or lint, and loads it again on the next run', async () => {
    const fake = fakeChecker({ fail: 'load' });
    const s = await setup(GRAMMAR_DOCS, { options: { loadGrammar: fake.loadGrammar } });
    await s.remote.setLanguages({ defaultLanguages: ['en-US'], personalWords: [], grammar: true });
    const r = await s.run(pages('docs/en.md', 'docs/de.md'));
    expect(r.grammar).toEqual({ error: 'The grammar checker could not be loaded.' });
    expect(r.checked).toEqual(['docs/en.md', 'docs/de.md']);
    expect(r.failed).toEqual([]);
    expect(fake.loads()).toBe(1);
    await s.run(pages('docs/en.md'));
    expect(fake.loads()).toBe(2);

    const broken = fakeChecker({ fail: 'lint' });
    const t = await setup(GRAMMAR_DOCS, { options: { loadGrammar: broken.loadGrammar } });
    await t.remote.setLanguages({ defaultLanguages: ['en-US'], personalWords: [], grammar: true });
    expect((await t.run(pages('docs/en.md'))).grammar).toEqual({ error: 'The checker broke.' });
    expect(broken.loads()).toBe(1);
    // The broken checker is disposed and a new one loaded.
    expect(broken.disposes()).toBe(1);
    await t.run(pages('docs/en.md'));
    expect(broken.loads()).toBe(2);
  });
});

describe('checks worker: robustness, progress and cancelling (FR-CHECK-01, NFR-03)', () => {
  const many = (n: number) => {
    const out: Record<RelPath, string> = {};
    for (let i = 0; i < n; i++)
      out[`docs/p${String(i).padStart(3, '0')}.md`] = `# Page ${i}\n\nSome text with a mistaek and a [link](p${String(i + 1).padStart(3, '0')}.md).\n`;
    return out;
  };

  it('a page that cannot be read is skipped and listed; the run goes on', async () => {
    const s = await setup({ ...DOCS, 'docs/broken.md': new Uint8Array([0x23, 0x20, 0xc3, 0x28, 0x0a]) });
    const r = await s.run(pages('docs/broken.md', 'docs/guide.md'));
    expect(r.failed).toEqual([{ path: 'docs/broken.md', message: 'The page is not valid text, so it was not checked.' }]);
    expect(r.checked).toEqual(['docs/guide.md']);
  });

  it('a page the host fails to read is skipped and logged; its neighbours in the same read are checked', async () => {
    const s = await setup();
    const original = s.host.api.fsReadMany;
    s.host.api.fsReadMany = async (repoId, paths, ro) => {
      if (paths.includes('docs/setup.md')) throw new Error('disk on fire');
      return original(repoId, paths, ro);
    };
    const r = await s.run(pages('docs/setup.md', 'docs/fr.md'));
    expect(r.failed).toEqual([{ path: 'docs/setup.md', message: 'disk on fire' }]);
    expect(r.checked).toEqual(['docs/fr.md']);
    expect(s.errors.length).toBeGreaterThan(0);
  });

  it('progress events come at most every 100 ms (worker clock) and count pages', async () => {
    let t = 0;
    const s = await setup(many(60), { clock: () => (t += 9) });
    const r = await s.run({ kind: 'all' });
    expect(r.checked).toHaveLength(60);
    expect(s.emitted.length).toBeGreaterThan(3);
    for (let i = 1; i < s.emitted.length; i++) expect(s.emitted[i]!.at - s.emitted[i - 1]!.at).toBeGreaterThanOrEqual(100);
    expect(s.emitted[0]!.payload).toMatchObject({ done: 0, total: 60, phase: 'pages' });
    const done = s.emitted.map((e) => e.payload.done);
    expect(done).toEqual([...done].sort((a, b) => a - b));
    expect(Math.max(...done)).toBeLessThanOrEqual(60);
    expect(new Set(s.emitted.map((e) => e.payload.runId)).size).toBe(1);
  });

  it('cancelling stops the run with CANCELLED between pages; the worker stays usable', async () => {
    const s = await setup(many(120), { options: { progressIntervalMs: 0 } });
    const controller = new AbortController();
    s.worker.on('checks-progress', (p) => {
      if (p.done >= 3) controller.abort();
    });
    await expect(s.run({ kind: 'all' }, {}, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    const last = Math.max(...s.events.map((e) => e.done));
    expect(last).toBeLessThan(120);

    const r = await s.run(pages('docs/p000.md'));
    expect(words(of(r, 'docs/p000.md', 'spelling/misspelled'))).toEqual(['mistaek']);
  });

  it('other calls are answered while a run is going on', async () => {
    const s = await setup(many(150), { options: { progressIntervalMs: 0 } });
    let finished = false;
    const running = s.run({ kind: 'all' }).then((r) => ((finished = true), r));
    running.catch(() => {}); // awaited below; never an unhandled rejection when an assertion fails first
    await new Promise<void>((resolve) => {
      const off = s.worker.on('checks-progress', (p) => p.done > 0 && (off(), resolve()));
    });
    const text = await s.remote.checkText({ path: 'docs/p000.md', text: '# Page\n\nA mistaek.\n' });
    expect(text.map((p) => p.data?.word)).toEqual(['mistaek']);
    expect(finished).toBe(false);
    expect((await running).checked).toHaveLength(150);
  });

  it('checkText checks text in memory with the same rules (and the ignore list)', async () => {
    const s = await setup();
    const ps = await s.remote.checkText({ path: 'docs/guide.md', text: '# Guide\n\nThe the [x](nowhere.md) recieve.\n' });
    expect(ps.map((p) => p.rule).sort()).toEqual(['link/broken-internal', 'spelling/misspelled', 'spelling/repeated-word']);
    const ignored = await s.remote.checkText({
      path: 'docs/guide.md',
      text: '# Guide\n\nThe the [x](nowhere.md) recieve.\n',
      ignored: ps.filter((p) => p.rule === 'spelling/misspelled').map(ignoredKeyOf),
    });
    expect(ignored.map((p) => p.rule).sort()).toEqual(['link/broken-internal', 'spelling/repeated-word']);
  });

  it('finds a leftover conflict marker in the length .gitattributes sets for the page, in runs and in checkText (FR-CHECK-18, FR-GIT-07)', async () => {
    // Regression: lengths other than seven were only inferred from the page, so the closing marker a conflict left in a
    // repository with conflict-marker-size=32 went unreported once its opening line was deleted.
    const closing = `# Legacy\n\nFrom Priya.\n${'='.repeat(32)}\nFrom Maria.\n${'>'.repeat(32)} Stashed changes\n`;
    const files = { ...DOCS, '.gitattributes': '*.md text\ndocs/*.md conflict-marker-size=32\n', 'docs/legacy.md': closing, 'docs/old/legacy.md': closing };
    const s = await setup(files);
    const markers = (ps: readonly Problem[]) => ps.filter((p) => p.rule === 'safety/conflict-marker').map((p) => [p.page, p.line, p.message]);
    const r = await s.run(pages('docs/legacy.md', 'docs/old/legacy.md'));
    // `docs/*.md` is anchored: the page one folder down has git's default length, where a run of 32 is text.
    expect(markers(r.problems)).toEqual([['docs/legacy.md', 6, 'A merge conflict marker is still in the page.']]);
    expect(markers(await s.remote.checkText({ path: 'docs/legacy.md', text: closing }))).toEqual([
      ['docs/legacy.md', 6, 'A merge conflict marker is still in the page.'],
    ]);
    expect(markers(await s.remote.checkText({ path: 'docs/old/legacy.md', text: closing }))).toEqual([]);
    expect(s.errors).toEqual([]);
  });

  it('checks a page without the attribute when the host cannot tell (no git): the length is inferred from the page', async () => {
    const s = await setup({ ...DOCS, 'docs/legacy.md': `<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> main\n` });
    s.host.api.gitConflictMarkerSizes = async () => {
      throw new GitEditError('UNSUPPORTED', 'No git here.');
    };
    const r = await s.run(pages('docs/legacy.md'));
    expect(r.problems.filter((p) => p.rule === 'safety/conflict-marker').map((p) => p.line)).toEqual([1]);
    expect(s.errors).toEqual([]);
  });

  it('without a repository or host the calls reject with NO_REPOSITORY', async () => {
    const core = createChecksWorkerApi({ emit: () => {} });
    await expect(core.run({ runId: 'x', scope: { kind: 'all' }, buffers: [], ignored: [], external: false })).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await core.setRepository({ repoId: REPO_ID, docsRoot: 'docs', config: null });
    await expect(core.run({ runId: 'x', scope: { kind: 'all' }, buffers: [], ignored: [], external: false })).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    await expect(core.pingHost()).rejects.toMatchObject({ code: 'NO_REPOSITORY' });
    expect((await core.ping('t')).from).toBe('checks-worker');
  });

  it('refuses to check before the file list is known (every internal link would look broken)', async () => {
    const host = await createMemoryHost(DOCS, { commit: false });
    const core = createChecksWorkerApi({ emit: () => {}, host: host.connect(), loadBundledDictionary: bundledEnglish });
    await core.setRepository({ repoId: REPO_ID, docsRoot: 'docs', config: null });
    const req = { runId: 'x', scope: pages('docs/guide.md'), buffers: [], ignored: [], external: false };
    await expect(core.run(req)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(core.checkText({ path: 'docs/guide.md', text: '# Guide\n' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await core.setFiles(0, Object.keys(DOCS));
    expect((await core.run(req)).checked).toEqual(['docs/guide.md']);
    // A new repository forgets the old list; the same repository keeps it.
    await core.setRepository({ repoId: REPO_ID, docsRoot: '', config: null });
    expect((await core.run(req)).checked).toEqual(['docs/guide.md']);
    await core.setRepository({ repoId: 'other-repo', docsRoot: 'docs', config: null });
    await expect(core.run(req)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    core.dispose();
  });
});
