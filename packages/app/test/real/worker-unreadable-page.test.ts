/// <reference types="node" />
/**
 * One page the Markdown parser cannot read must not keep the other pages out of the indexes (R3-14). The parser
 * throws on some pages (it runs out of stack on thousands of nested quotes, R3-15), and a repository is somebody
 * else's text. Before, the first such page ended the full-text pass, in this pass and in every later one, so search
 * never found a page after it; it ended the link index's pass as well, and the worker waited 30 s for the pages
 * that pass had not reached.
 *
 * The worker core runs in-process over the in-memory host. `@gitedit/markdown`'s `parse` is wrapped to throw on a
 * page that holds a marker, as the parser does on such a page, and to count how often it is asked to.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { markdownRefusalOf } from '@gitedit/markdown';
import type { WorkspaceWorkerEvents } from '../../src/workers/api';
import { createWorkspaceWorkerApi } from '../../src/workers/workspaceCore';
import { createMemoryHost, eventually, REPO_ID, ROOT } from './harness';

const UNREADABLE = 'Unreadablemarker';
const counts = vi.hoisted(() => ({ unreadable: 0 }));

vi.mock('@gitedit/markdown', async (importOriginal) => {
  const m = await importOriginal<typeof import('@gitedit/markdown')>();
  return {
    ...m,
    parse: (text: string, o?: Parameters<typeof m.parse>[1]) => {
      if (text.includes('Unreadablemarker')) {
        counts.unreadable++;
        throw new RangeError('Maximum call stack size exceeded');
      }
      return m.parse(text, o);
    },
    // The indexes parse through the parse guard's core (R3-15, #186), which turns the exception into a refusal.
    parseWithinLimits: (...args: Parameters<typeof m.parseWithinLimits>) => {
      if (args[0].includes('Unreadablemarker')) {
        counts.unreadable++;
        return { refusal: { kind: 'error', message: 'Maximum call stack size exceeded' } } as const;
      }
      return m.parseWithinLimits(...args);
    },
  };
});

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const FIRST = 'docs/a-first.md';
const BROKEN = 'docs/b-broken.md';
const AFTER = 'docs/c-after.md';
const LAST = 'docs/d-last.md';
const FILES: Readonly<Record<RelPath, string>> = {
  '.gitedit/config.yml': CONFIG,
  [FIRST]: '# First\n\nQuillfeather.\n',
  [BROKEN]: `# Broken\n\n${UNREADABLE} Zorblaxine.\n`,
  [AFTER]: '# After\n\n## The part\n\nMarmotwhistle.\n',
  [LAST]: '# Last\n\nPebblecrest, see [the part](c-after.md#the-part).\n',
};

let disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers) d();
  disposers = [];
  counts.unreadable = 0;
});

async function setup(files: Readonly<Record<RelPath, string>> = FILES, watch: { stormThreshold?: number } = {}) {
  const host = await createMemoryHost(files);
  const errors: unknown[] = [];
  const events: { event: keyof WorkspaceWorkerEvents; payload: unknown }[] = [];
  const api = createWorkspaceWorkerApi({
    emit: (event, payload) => void events.push({ event, payload }),
    host: host.connect(),
    watch: { debounceMs: 10, maxWaitMs: 40, ...watch },
    onError: (err) => void errors.push(err),
  });
  disposers.push(() => api.dispose());
  await api.registerRepository({ repoId: REPO_ID, rootPath: ROOT, fsCaps: host.fs.caps, gitCaps: host.git.caps });
  await api.open(REPO_ID, { overrides: {} });
  await api.idle();
  /** Resolves once the worker listed the repository again (a full-text pass follows every listing). */
  const relisted = () => {
    const seen = events.filter((e) => e.event === 'files-changed').length;
    return eventually(() => expect(events.filter((e) => e.event === 'files-changed').length).toBeGreaterThan(seen));
  };
  /** A new page by another program: the worker lists the repository again and runs a full-text pass. */
  const addPage = async (path: RelPath, text: string) => {
    const listed = relisted();
    host.fs.writeText(path, text);
    await listed;
    await api.idle();
  };
  const found = async (word: string) => (await api.fullTextSearch(word, {})).hits.map((h) => h.path);
  /**
   * Resolves once no full-text pass runs. `idle()` waits for the watcher and the pages written, not for the pass
   * that follows a listing: on a busy machine it can still be at work when `idle()` returns.
   */
  const passed = () => eventually(async () => expect((await api.fullTextSearch('', {})).indexing).toBe(false));
  return { host, api, errors, events, relisted, addPage, found, passed };
}

describe('a page the Markdown parser throws on (R3-14)', () => {
  it('does not keep the pages after it out of search and the link index, and the indexes are ready at once', async () => {
    const started = Date.now();
    const { api, errors, events, found } = await setup();
    // Before: 30 s, the time the worker gave the link index for the pages its pass had not reached.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(events.some((e) => e.event === 'search-ready')).toBe(true);
    expect(await found('Quillfeather')).toEqual([FIRST]);
    expect(await found('Marmotwhistle')).toEqual([AFTER]);
    expect(await found('Pebblecrest')).toEqual([LAST]);
    expect(await found('Zorblaxine')).toEqual([]);
    // The link index has the pages after it: the link to a heading of one of them is known, and is not broken.
    expect(await api.aiFileUsers(AFTER)).toEqual([LAST]);
    expect((await api.resolveLink(LAST, 'c-after.md#the-part')).kind).not.toBe('broken');
    // What the parser threw is reported, once by each index.
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((e) => markdownRefusalOf(e)?.kind === 'error')).toBe(true);
    expect(errors.length).toBeLessThanOrEqual(3);
  }, 20_000);

  it('is not parsed again by later passes while its bytes are the same', async () => {
    const { errors, addPage, found } = await setup();
    const parsed = counts.unreadable;
    const reported = errors.length;
    await addPage('docs/e-new.md', '# New\n\nLanternmoss.\n');
    await addPage('docs/f-new.md', '# Newer\n\nThimbleweed.\n');
    expect(await found('Thimbleweed')).toEqual(['docs/f-new.md']);
    expect(counts.unreadable).toBe(parsed);
    expect(errors.length).toBe(reported);
  }, 20_000);

  it('is indexed again once it can be read, and leaves search when it no longer can', async () => {
    const { api, found } = await setup();
    const broken = await api.readPage(BROKEN);
    const saved = await api.savePage(BROKEN, '# Broken\n\nZorblaxine, readable now.\n', { encoding: DEFAULT_ENCODING, expectOid: broken.oid });
    await api.idle();
    expect(await found('Zorblaxine')).toEqual([BROKEN]);
    // And the other way round: a page that was in search loses its words with the text the parser throws on.
    await api.savePage(BROKEN, `# Broken\n\n${UNREADABLE} Zorblaxine.\n`, { encoding: DEFAULT_ENCODING, expectOid: saved.oid });
    await api.idle();
    expect(await found('Zorblaxine')).toEqual([]);
    expect(await found('Marmotwhistle')).toEqual([AFTER]);
  }, 20_000);

  it('leaves search when a repair of it is discarded and only a rescan tells the worker (review of pull request 160)', async () => {
    // Two changed files are a storm for this watcher, as `git checkout -- .` over many files or a branch switch is
    // for the app's: the worker is told to look again, and no page is named.
    const { host, api, relisted, found } = await setup(FILES, { stormThreshold: 1 });
    expect(await found('Zorblaxine')).toEqual([]);
    const broken = await api.readPage(BROKEN);
    // The page is repaired and saved, not committed: it is in search.
    await api.savePage(BROKEN, '# Broken\n\nReadablenow Zorblaxine.\n', { encoding: DEFAULT_ENCODING, expectOid: broken.oid });
    await api.idle();
    expect(await found('Readablenow')).toEqual([BROKEN]);
    // The repair is discarded together with a change of another file: the page's bytes are the blob the parser
    // threw on again. Before, the pass skipped the page for that blob and the index kept the repaired text.
    const listed = relisted();
    host.fs.writeText(BROKEN, FILES[BROKEN]!);
    host.fs.writeText('docs/z-other.md', '# Other\n\nSomethingelse.\n');
    await listed;
    await api.idle();
    await eventually(async () => expect(await found('Somethingelse')).toEqual(['docs/z-other.md']));
    await api.idle();
    expect(await found('Readablenow')).toEqual([]);
    expect(await found('Zorblaxine')).toEqual([]);
    expect(await found('Marmotwhistle')).toEqual([AFTER]);
  }, 20_000);

  it('is parsed once more, not on every pass, after a repair of it was saved and undone in the editor', async () => {
    const { api, addPage, found, passed } = await setup();
    const broken = await api.readPage(BROKEN);
    const saved = await api.savePage(BROKEN, '# Broken\n\nReadablenow.\n', { encoding: DEFAULT_ENCODING, expectOid: broken.oid });
    await api.idle();
    // The repair made the worker forget the blob the parser threw on. Saved with the failing text again: out of
    // search; the next pass parses it once and remembers it, the passes after that do not parse it.
    await api.savePage(BROKEN, FILES[BROKEN]!, { encoding: DEFAULT_ENCODING, expectOid: saved.oid });
    await api.idle();
    expect(await found('Readablenow')).toEqual([]);
    await addPage('docs/e-new.md', '# New\n\nLanternmoss.\n');
    await passed();
    const parsed = counts.unreadable;
    await addPage('docs/f-new.md', '# Newer\n\nThimbleweed.\n');
    await addPage('docs/g-new.md', '# Newest\n\nFoxgloveden.\n');
    await passed();
    expect(await found('Foxgloveden')).toEqual(['docs/g-new.md']);
    expect(counts.unreadable).toBe(parsed);
    expect(await found('Readablenow')).toEqual([]);
  }, 20_000);

  it('is parsed once, not on every pass, when it is changed and not committed', async () => {
    // A changed page has no blob in the listing: every pass reads it. The bytes the parser threw on are remembered.
    const { host, api, addPage, found, passed } = await setup({ ...FILES, [BROKEN]: '# Broken\n\nZorblaxine.\n' });
    expect(await found('Zorblaxine')).toEqual([BROKEN]);
    host.fs.writeText(BROKEN, `# Broken\n\n${UNREADABLE} Zorblaxine.\n`);
    await eventually(async () => expect(await found('Zorblaxine')).toEqual([]));
    await api.idle();
    await addPage('docs/e-new.md', '# New\n\nLanternmoss.\n');
    // The pass after this listing parses the changed page once and remembers its bytes (seen on Zimtstern under the
    // load of the whole suite: the count was taken while that pass still ran, and it looked like a second parse).
    await passed();
    const parsed = counts.unreadable;
    await addPage('docs/f-new.md', '# Newer\n\nThimbleweed.\n');
    await addPage('docs/g-new.md', '# Newest\n\nFoxgloveden.\n');
    await passed();
    expect(counts.unreadable).toBe(parsed);
    expect(await found('Foxgloveden')).toEqual(['docs/g-new.md']);
    expect(await found('Marmotwhistle')).toEqual([AFTER]);
  }, 20_000);
});
