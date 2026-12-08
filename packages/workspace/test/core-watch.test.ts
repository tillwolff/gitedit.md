import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitEditError } from '@gitedit/platform';
import {
  createEchoRegistry,
  createMemoryWatcher,
  createWatchPipeline,
  decideOpenFileReaction,
  ECHO_DELETED,
  type EchoRegistry,
  type WatchPipeline,
  type WorkspaceChange,
} from '../src/index';

describe('watch pipeline (FR-REPO-09, IMPLEMENTATION 3.8)', () => {
  let watcher: ReturnType<typeof createMemoryWatcher>;
  let echoes: EchoRegistry;
  let hashes: Map<string, string | null>;
  let known: Set<string>;
  let out: (readonly WorkspaceChange[])[];
  let pipeline: WatchPipeline;
  let hashCalls: string[];
  let hashErrors: Map<string, Error>;

  beforeEach(async () => {
    vi.useFakeTimers();
    watcher = createMemoryWatcher();
    echoes = createEchoRegistry(() => Date.now());
    hashes = new Map();
    hashErrors = new Map();
    hashCalls = [];
    known = new Set(['docs/a.md', 'docs/b.md']);
    out = [];
    pipeline = createWatchPipeline(
      { watcher },
      {
        ignore: ['**/node_modules/**'],
        echoes,
        hashOf: async (p) => {
          hashCalls.push(p);
          const err = hashErrors.get(p);
          if (err) throw err;
          return hashes.has(p) ? hashes.get(p)! : `h:${p}`;
        },
        known: (p) => known.has(p),
      },
    );
    pipeline.changes.subscribe((c) => out.push(c));
    await pipeline.start();
  });

  afterEach(() => {
    pipeline.dispose();
    vi.useRealTimers();
  });

  /** Advances fake time and lets the async processing settle. */
  const tick = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
  };

  it('debounces 120 ms trailing and coalesces per path', async () => {
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(100);
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(100);
    expect(out).toEqual([]);
    await tick(30);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
  });

  it('flushes after at most 1 s of continuous events', async () => {
    for (let i = 0; i < 14; i++) {
      watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
      await tick(90);
    }
    // Events every 90 ms (t = 0 … 1170), each inside the debounce window: the max wait fired once at t = 1000;
    // the events at 1080 and 1170 open a second window that flushes 120 ms after the last one.
    expect(out.length).toBe(1);
    await tick(200);
    expect(out.length).toBe(2);
  });

  it('normalizes to NFC and classifies content, structure and git changes', async () => {
    watcher.emit([
      { type: 'update', path: 'docs/a.md' },
      { type: 'create', path: 'docs/café.md' },
      { type: 'delete', path: 'docs/b.md' },
      { type: 'update', path: '.git/index' },
      { type: 'update', path: '.git/objects/ab/cdef' },
      { type: 'create', path: 'docs/node_modules/x/README.md' },
    ]);
    await tick(150);
    expect(out).toEqual([
      [
        { kind: 'content', paths: ['docs/a.md'] },
        { kind: 'structure', added: ['docs/café.md'], removed: ['docs/b.md'] },
        { kind: 'git', paths: ['.git/index'] },
      ],
    ]);
  });

  it('nets out create+delete and treats delete+create (atomic replace) as an update', async () => {
    watcher.emit([
      { type: 'create', path: 'docs/tmp.md' },
      { type: 'delete', path: 'docs/tmp.md' },
      { type: 'delete', path: 'docs/a.md' },
      { type: 'create', path: 'docs/a.md' },
    ]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
  });

  it('a create of a known file is a content change', async () => {
    watcher.emit([{ type: 'create', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
  });

  it('drops own echoes by hash (and only those), including deletes', async () => {
    echoes.expect('docs/a.md', 'h:docs/a.md');
    echoes.expect('docs/b.md', ECHO_DELETED);
    watcher.emit([
      { type: 'update', path: 'docs/a.md' },
      { type: 'delete', path: 'docs/b.md' },
    ]);
    await tick(150);
    expect(out).toEqual([]);
    // the same write reported once more (a second event for it) is still the echo
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([]);
    // a write by another tool (other bytes) is not an echo
    hashes.set('docs/a.md', 'theirs');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
    // a different hash (someone else wrote after us) is not swallowed
    echoes.expect('docs/a.md', 'mine');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out.length).toBe(2);
    // paths nobody expects are not hashed at all
    watcher.emit([{ type: 'update', path: 'docs/notes.md' }]);
    await tick(150);
    expect(hashCalls).toEqual(['docs/a.md', 'docs/a.md', 'docs/a.md', 'docs/a.md']);
  });

  it("a slow write's echo does not expire while the write runs, and lives 5 s after it ended (slow-disk audit, D-36)", async () => {
    echoes.expect('docs/a.md', 'h:docs/a.md', Infinity);
    await tick(30_000); // the fsync of a disk busy with another program's writes
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([]);
    echoes.settle('docs/a.md', 'h:docs/a.md');
    await tick(4000);
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([]);
    await tick(1000);
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
  });

  it("an event processed after the next own write landed does not turn that write's own event into an outside change", async () => {
    echoes.expect('docs/a.md', 'first');
    echoes.expect('docs/a.md', 'second');
    // The first write's event is hashed after the second write's rename: the disk already has the second's bytes.
    hashes.set('docs/a.md', 'second');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    // The second write's own event, in the next batch.
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([]);
    // The disk moved past the first write: its bytes coming back are someone else's.
    hashes.set('docs/a.md', 'first');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
  });

  it('echoes registered during a change live until its last hold is released, then 5 s (slow-disk audit, D-36)', async () => {
    const apply = echoes.hold();
    const undo = echoes.hold();
    echoes.expect('docs/a.md', 'h:docs/a.md');
    echoes.expect('docs/b.md', 'h:docs/b.md', Infinity); // a page write during the change settles itself
    await tick(30_000);
    undo();
    await tick(30_000);
    expect(echoes.has?.('docs/a.md')).toBe(true);
    apply();
    apply(); // a second release changes nothing
    await tick(4000);
    expect(echoes.has?.('docs/a.md')).toBe(true);
    expect(echoes.has?.('docs/b.md')).toBe(true);
    await tick(1500);
    expect(echoes.has?.('docs/a.md')).toBe(false);
    expect(echoes.has?.('docs/b.md')).toBe(true);
    // Registered after the holds ended: the usual 5 s.
    echoes.expect('docs/a.md', 'h:docs/a.md');
    await tick(5500);
    expect(echoes.has?.('docs/a.md')).toBe(false);
  });

  it('bytes of an own write that come back after another program changed the file are a change (a stash put back)', async () => {
    echoes.expect('docs/a.md', 'mine');
    hashes.set('docs/a.md', 'mine');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    hashes.set('docs/a.md', 'stashed');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    hashes.set('docs/a.md', 'mine');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }], [{ kind: 'content', paths: ['docs/a.md'] }]]);
  });

  it('a file that cannot be read when it is hashed is changed, not removed, and its echo stays (slow-disk audit)', async () => {
    echoes.expect('docs/a.md', 'h:docs/a.md');
    hashErrors.set('docs/a.md', new GitEditError('LOCKED', 'Another program has the file open.'));
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
    hashErrors.clear();
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out.length).toBe(1);
  });

  it('echo entries expire (default 5 s)', async () => {
    echoes.expect('docs/a.md', 'h:docs/a.md');
    await tick(6000);
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'content', paths: ['docs/a.md'] }]]);
  });

  it('storm mode: more than 200 events → one rescan', async () => {
    watcher.emit(Array.from({ length: 250 }, (_, i) => ({ type: 'create' as const, path: `docs/gen/p${i}.md` })));
    await tick(150);
    expect(out).toEqual([[{ kind: 'rescan', reason: 'storm' }]]);
  });

  it('a HEAD change (checkout) → git + one rescan', async () => {
    watcher.emit([
      { type: 'update', path: '.git/HEAD' },
      { type: 'update', path: 'docs/a.md' },
    ]);
    await tick(150);
    expect(out).toEqual([
      [
        { kind: 'git', paths: ['.git/HEAD'] },
        { kind: 'rescan', reason: 'head-change' },
      ],
    ]);
  });

  it('a rescan still drops own writes the disk has moved past: their bytes coming back later are a change', async () => {
    // Regression (Windows, the merge test "puts the set-aside work back"): a page wrote its edit, then a stash push took
    // it out again; both landed in one window that became a rescan (a HEAD change, or a storm: Windows reports several
    // events per write). The rescan skipped echo matching, so the write's entry stayed, and when the stash was put back
    // within its 5 s, the same bytes were taken for the write's echo: the open page never reloaded.
    for (const trigger of ['head', 'storm'] as const) {
      out = [];
      echoes.expect('docs/a.md', 'edited');
      hashes.set('docs/a.md', 'original');
      watcher.emit([
        { type: 'update', path: 'docs/a.md' },
        ...(trigger === 'head'
          ? [{ type: 'update' as const, path: '.git/HEAD' }]
          : Array.from({ length: 250 }, (_, i) => ({ type: 'create' as const, path: `build/out-${i}.txt` }))),
      ]);
      await tick(150);
      expect(out.at(-1)?.at(-1)).toMatchObject({ kind: 'rescan' });
      hashes.set('docs/a.md', 'edited');
      watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
      await tick(150);
      expect([trigger, out.at(-1)]).toEqual([trigger, [{ kind: 'content', paths: ['docs/a.md'] }]]);
    }
    // An own write the rescan's file still holds stays an echo.
    out = [];
    echoes.expect('docs/b.md', 'mine');
    hashes.set('docs/b.md', 'mine');
    watcher.emit([
      { type: 'update', path: 'docs/b.md' },
      { type: 'update', path: '.git/HEAD' },
    ]);
    await tick(150);
    watcher.emit([{ type: 'update', path: 'docs/b.md' }]);
    await tick(150);
    expect(out).toEqual([
      [
        { kind: 'git', paths: ['.git/HEAD'] },
        { kind: 'rescan', reason: 'head-change' },
      ],
    ]);
  });

  it('a rescan keeps the entry of an own write still in flight: its event later is still an echo', async () => {
    echoes.expect('docs/a.md', 'landing', Infinity);
    hashes.set('docs/a.md', 'before');
    watcher.emit([
      { type: 'update', path: 'docs/a.md' },
      { type: 'update', path: '.git/HEAD' },
    ]);
    await tick(150);
    echoes.settle('docs/a.md', 'landing');
    hashes.set('docs/a.md', 'landing');
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([
      [
        { kind: 'git', paths: ['.git/HEAD'] },
        { kind: 'rescan', reason: 'head-change' },
      ],
    ]);
  });

  it('overflow → rescan', async () => {
    watcher.emit([{ type: 'overflow' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'rescan', reason: 'overflow' }]]);
  });

  it('pause buffers events while an own operation runs; resume flushes once', async () => {
    pipeline.pause();
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(2000);
    watcher.emit([{ type: 'delete', path: 'docs/b.md' }]);
    await tick(2000);
    expect(out).toEqual([]);
    pipeline.resume();
    await tick(0);
    expect(out).toEqual([
      [
        { kind: 'content', paths: ['docs/a.md'] },
        { kind: 'structure', added: [], removed: ['docs/b.md'] },
      ],
    ]);
  });

  it('a file gone by the time it is hashed is reported as removed', async () => {
    echoes.expect('docs/a.md', 'x'); // forces hashing
    hashes.set('docs/a.md', null);
    watcher.emit([{ type: 'update', path: 'docs/a.md' }]);
    await tick(150);
    expect(out).toEqual([[{ kind: 'structure', added: [], removed: ['docs/a.md'] }]]);
  });
});

describe('open file policy (FR-REPO-09)', () => {
  it('another blob → changed, deleted → deleted, unchanged → nothing (D-36)', () => {
    expect(decideOpenFileReaction('a.md', { oid: 'o1' }, 'o1')).toBeNull();
    expect(decideOpenFileReaction('a.md', { oid: 'o1' }, 'o2')).toEqual({ kind: 'changed', path: 'a.md', diskOid: 'o2' });
    expect(decideOpenFileReaction('a.md', { oid: 'o1' }, null)).toEqual({ kind: 'deleted', path: 'a.md' });
    expect(decideOpenFileReaction('new.md', { oid: null }, null)).toBeNull();
    expect(decideOpenFileReaction('new.md', { oid: null }, 'o3')).toEqual({ kind: 'changed', path: 'new.md', diskOid: 'o3' });
  });
});
