/// <reference types="node" />
/**
 * A page that takes the Markdown parser too long (R3-15, #186): micromark's time for some shapes of text grows with the
 * square of their length or faster (8,000 times `]`: 5 s; 10,000 nested list markers: minutes), and one page somebody
 * pushed held up the workspace worker (the page tree, quick open, search) for as long as the parser took, when the
 * repository opened and after every change of the page. The worker now has its indexes made by a parse worker of its
 * own, which is ended past the time limit: the page is left out of the indexes and named, the other pages are indexed,
 * and the worker answers meanwhile.
 *
 * The worker core runs in-process over the in-memory host; its parse worker is a stand-in that runs the parse worker's
 * own core a task later and never answers for a page with the marker, as micromark does not on such a page.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { RelPath } from '@gitedit/platform';
import { markdownRefusalOf } from '@gitedit/markdown';
import { createWorkspaceWorkerApi } from '../../src/workers/workspaceCore';
import { createParseCore, type ParseMessage } from '../../src/workers/parseCore';
import { createPageParser, type ParseWorkerLike } from '../../src/workers/parseGuard';
import { createMemoryHost, REPO_ID, ROOT } from './harness';

const SLOW = 'Slowmarker';
const LIMIT_MS = 400;
const FILES: Readonly<Record<RelPath, string>> = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/a-first.md': '# First\n\nQuillfeather.\n',
  'docs/b-slow.md': `# Slow\n\n${SLOW} Zorblaxine ${']'.repeat(64)}\n`,
  'docs/c-after.md': '# After\n\n## The part\n\nMarmotwhistle.\n',
  'docs/d-last.md': '# Last\n\nPebblecrest, see [the part](c-after.md#the-part).\n',
};

/** Parse workers that never answer for a page with the marker; `started` counts them, `slowAsked` such requests. */
function slowWorkers() {
  const state = { started: 0, slowAsked: 0 };
  const spawn = (): ParseWorkerLike => {
    state.started++;
    const core = createParseCore();
    const listeners: ((e: { data: unknown }) => void)[] = [];
    let ended = false;
    setTimeout(() => listeners.forEach((l) => l({ data: { ready: true } })), 0);
    return {
      postMessage(m: ParseMessage) {
        setTimeout(() => {
          if (ended) return;
          const text = m.op === 'check' ? m.text : m.op === 'index' ? m.request.text : '';
          if (text.includes(SLOW)) return void state.slowAsked++;
          const reply = core.handle(m);
          if (reply) listeners.forEach((l) => l({ data: reply }));
        }, 0);
      },
      addEventListener(type: string, l: (e: never) => void) {
        if (type === 'message') listeners.push(l as (e: { data: unknown }) => void);
      },
      terminate() {
        ended = true;
      },
    };
  };
  return { spawn, state };
}

let disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers) d();
  disposers = [];
});

describe('a page that takes the Markdown parser too long (R3-15, #186)', () => {
  it('is left out of the indexes and named; the other pages are indexed, and the worker answers meanwhile', async () => {
    const host = await createMemoryHost(FILES);
    const errors: unknown[] = [];
    const workers = slowWorkers();
    const pages = createPageParser({ spawn: workers.spawn, timeLimitMs: () => LIMIT_MS });
    const api = createWorkspaceWorkerApi({
      emit: () => {},
      host: host.connect(),
      watch: { debounceMs: 10, maxWaitMs: 40 },
      onError: (err) => void errors.push(err),
      pages,
    });
    disposers.push(
      () => api.dispose(),
      () => pages.dispose(),
    );
    await api.registerRepository({ repoId: REPO_ID, rootPath: ROOT, fsCaps: host.fs.caps, gitCaps: host.git.caps });
    await api.open(REPO_ID, { overrides: {} });
    // While the parse worker is stuck on the slow page, the page tree and quick open answer at once.
    const asked = Date.now();
    const tree = await api.tree();
    expect([...tree.nodes.values()].some((n) => n.pagePath === 'docs/b-slow.md')).toBe(true);
    await api.quickOpen('after', {});
    expect(Date.now() - asked).toBeLessThan(LIMIT_MS);
    await api.idle();
    const found = async (word: string) => (await api.fullTextSearch(word, {})).hits.map((h) => h.path);
    await expect.poll(() => found('Marmotwhistle'), { timeout: 10_000 }).toEqual(['docs/c-after.md']);
    await expect.poll(() => found('Pebblecrest'), { timeout: 10_000 }).toEqual(['docs/d-last.md']);
    expect(await found('Quillfeather')).toEqual(['docs/a-first.md']);
    expect(await found('Zorblaxine')).toEqual([]);
    // The link index has the pages after it.
    expect(await api.aiFileUsers('docs/c-after.md')).toEqual(['docs/d-last.md']);
    expect((await api.resolveLink('docs/d-last.md', 'c-after.md#the-part')).kind).not.toBe('broken');
    // Named, with the limit it took longer than; its worker was ended and others were started.
    await expect.poll(() => errors.some((e) => markdownRefusalOf(e)?.kind === 'time'), { timeout: 10_000 }).toBe(true);
    const timeErrors = errors.filter((e) => markdownRefusalOf(e)?.kind === 'time');
    expect(timeErrors.every((e) => (e as Error).message.includes('"docs/b-slow.md"'))).toBe(true);
    expect(errors.every((e) => markdownRefusalOf(e) !== null)).toBe(true);
    // Read once: the link index, the page tree's index and search each asked for it, and were refused by what the
    // first answer was.
    expect(workers.state.slowAsked).toBe(1);
    expect(workers.state.started).toBe(2);
    // The AI's read of the page's links is refused as well, not parsed in the worker.
    expect(markdownRefusalOf(await api.aiPageLinks('docs/b-slow.md', FILES['docs/b-slow.md']!).catch((e: unknown) => e))?.kind).toBe('time');
  }, 30_000);
});
