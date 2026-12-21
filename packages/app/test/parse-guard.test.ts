import { describe, expect, it } from 'vitest';
import { MAX_MARKDOWN_CHARS, markdownRefusalOf } from '@gitedit/markdown';
import { createParseCore, type ParseMessage } from '../src/workers/parseCore';
import { createPageParser, type ParseWorkerLike } from '../src/workers/parseGuard';

/**
 * The parse guard (R3-15, #186): whole pages parsed in a worker that is ended when one takes the Markdown parser longer
 * than its time limit. The workers here are stand-ins that run the worker's own core (`parseCore.ts`) a task later, and
 * can hang on a page (as micromark does on 8,000 times `]`), never start, or end under a page.
 */
interface Fake extends ParseWorkerLike {
  readonly posted: ParseMessage[];
  terminated: boolean;
  fail(): void;
}

function fakeWorkers(o: { hangOn?: string; crashOn?: string; noReady?: boolean } = {}) {
  const spawned: Fake[] = [];
  const spawn = (): ParseWorkerLike => {
    const core = createParseCore();
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    const emit = (type: string, e: unknown) => {
      for (const l of listeners.get(type) ?? []) l(e);
    };
    const w: Fake = {
      posted: [],
      terminated: false,
      postMessage(m) {
        w.posted.push(m);
        setTimeout(() => {
          if (w.terminated) return;
          const text = m.op === 'check' ? m.text : m.op === 'index' ? m.request.text : '';
          if (o.hangOn && text.includes(o.hangOn)) return;
          if (o.crashOn && text.includes(o.crashOn)) return w.fail();
          const reply = core.handle(m);
          if (reply) emit('message', { data: reply });
        }, 0);
      },
      addEventListener(type: string, l: (e: never) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), l as (e: unknown) => void]);
      },
      terminate() {
        w.terminated = true;
      },
      fail() {
        emit('error', new Error('worker ended'));
      },
    };
    if (!o.noReady) setTimeout(() => emit('message', { data: { ready: true } }), 0);
    spawned.push(w);
    return w;
  };
  return { spawn, spawned };
}

const PAGE = '# Deploy\n\nSee [the guide](guide.md#setup).\n\n## Setup\n';

describe('parse guard (R3-15, #186)', () => {
  it('indexes and checks pages in the worker, and answers a text it checked before at once', async () => {
    const { spawn, spawned } = fakeWorkers();
    const parser = createPageParser({ spawn });
    const r = await parser.index({ text: PAGE, search: { path: 'docs/deploy.md' } });
    expect(r.map.links.map((l) => l.dest)).toEqual(['guide.md#setup']);
    expect(r.map.headings.map((h) => h.text)).toEqual(['Deploy', 'Setup']);
    expect(r.title && PAGE.slice(r.title.from, r.title.to)).toBe('Deploy');
    expect(r.search?.title).toBe('Deploy');
    expect(await parser.read(PAGE, 'docs/deploy.md')).toEqual({ map: r.map, title: r.title, name: 'Deploy' });
    // Parsed within the limits for its index: a check is answered without the worker.
    expect(await parser.check(PAGE)).toBeNull();
    expect(spawned[0]!.posted.filter((m) => m.op === 'check')).toHaveLength(0);
    const other = `${PAGE}\nMore.\n`;
    expect(await parser.check(other)).toBeNull();
    expect(await parser.check(other)).toBeNull();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.posted.filter((m) => m.op === 'check')).toHaveLength(1);
    parser.dispose();
    expect(spawned[0]!.terminated).toBe(true);
  });

  it('ends the worker when a page takes longer than its time limit; the next page gets a new worker', async () => {
    const { spawn, spawned } = fakeWorkers({ hangOn: ']]]]' });
    const parser = createPageParser({ spawn, timeLimitMs: () => 50 });
    const slow = ']'.repeat(8000);
    const waiting = parser.index({ text: PAGE });
    const err = await parser.index({ text: slow, search: { path: 'docs/slow.md' } }).catch((e: unknown) => e);
    // The page before it was answered; the slow page is refused and named.
    expect((await waiting).map.headings).toHaveLength(2);
    expect(markdownRefusalOf(err)).toEqual({ kind: 'time', limitMs: 50 });
    expect((err as Error).message).toContain('"docs/slow.md"');
    expect(spawned[0]!.terminated).toBe(true);
    // The refusal is remembered: asked again (by any kind of request), no worker reads the page.
    expect(await parser.check(slow)).toEqual({ kind: 'time', limitMs: 50 });
    expect(markdownRefusalOf(await parser.read(slow).catch((e: unknown) => e))?.kind).toBe('time');
    expect(spawned).toHaveLength(1);
    expect((await parser.index({ text: PAGE })).map.headings).toHaveLength(2);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.terminated).toBe(false);
    expect(spawned[1]!.posted).toHaveLength(1);
    parser.dispose();
  });

  it('runs a page that is asked for twice while it waits once', async () => {
    const { spawn, spawned } = fakeWorkers({ hangOn: ']]]]' });
    const parser = createPageParser({ spawn, timeLimitMs: () => 50 });
    const slow = ']'.repeat(8000);
    const all = await Promise.all([parser.read(slow), parser.index({ text: slow }), parser.check(slow)].map((p) => p.catch((e: unknown) => e)));
    expect(all.map((e) => markdownRefusalOf(e) ?? e)).toEqual([0, 1, 2].map(() => ({ kind: 'time', limitMs: 50 })));
    expect(spawned.flatMap((w) => w.posted)).toHaveLength(1);
    parser.dispose();
  });

  it('refuses a page the worker ends under, and starts another for the next page', async () => {
    const { spawn, spawned } = fakeWorkers({ crashOn: 'CRASH' });
    const parser = createPageParser({ spawn });
    const err = await parser.index({ text: 'CRASH', keep: 'docs/crash.md' }).catch((e: unknown) => e);
    expect(markdownRefusalOf(err)?.kind).toBe('error');
    expect((await parser.index({ text: PAGE })).map.links).toHaveLength(1);
    expect(spawned).toHaveLength(2);
    parser.dispose();
  });

  it('refuses a page past the length limit without a worker, and a page past the nesting limit in it', async () => {
    const { spawn, spawned } = fakeWorkers();
    const parser = createPageParser({ spawn });
    expect((await parser.check('a'.repeat(MAX_MARKDOWN_CHARS + 1)))?.kind).toBe('size');
    expect(spawned).toHaveLength(0);
    expect((await parser.check(`${'>'.repeat(200)} deep\n`))?.kind).toBe('depth');
    const err = await parser.read(`${'>'.repeat(200)} deep\n`, 'docs/deep.md').catch((e: unknown) => e);
    expect(markdownRefusalOf(err)?.kind).toBe('depth');
    parser.dispose();
  });

  it('parses in the calling thread when the worker does not start, and says so once', async () => {
    const { spawn, spawned } = fakeWorkers({ noReady: true });
    const errors: unknown[] = [];
    const parser = createPageParser({ spawn, startTimeoutMs: 30, onError: (e) => void errors.push(e) });
    expect((await parser.index({ text: PAGE })).map.links).toHaveLength(1);
    expect(await parser.check(`${'>'.repeat(200)} deep\n`)).toEqual({ kind: 'depth', limit: 128 });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.terminated).toBe(true);
    expect(errors).toHaveLength(1);
    parser.dispose();
  });

  it('refuses what waits when it is closed', async () => {
    const { spawn } = fakeWorkers({ hangOn: 'HANG' });
    const parser = createPageParser({ spawn, timeLimitMs: () => 60_000 });
    const hanging = parser.index({ text: 'HANG' }).catch((e: unknown) => e);
    const queued = parser.index({ text: PAGE }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 10));
    parser.dispose();
    expect(markdownRefusalOf(await hanging)?.kind).toBe('error');
    expect(markdownRefusalOf(await queued)?.kind).toBe('error');
  });
});
