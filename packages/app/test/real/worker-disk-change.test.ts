/**
 * D-36 "Slow disks never hold up the editors", FR-REPO-09: a change another program makes to an open page is read,
 * merged with the edits not written yet and diffed in the workspace worker (`diskChange`), not on the renderer main
 * thread. The main thread's share is checked by attributing every `merge3` / `diffTextEdits` call to the code that made
 * it: the worker cores run in-process here, so a call made through `src/workers/*Core.ts` is the worker's, any other
 * the main thread's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rpc } from '@gitedit/rpc';
import { applyEdits, diffToEdit, mapOffset } from '@gitedit/text';
import type { PageEditSession } from '../../src/services/types';
import { takeDiskText, type DiskTake, type WorkspaceWorkerApi, type WorkspaceWorkerEvents } from '../../src/workers/api';
import { DISK_CHANGE_RETRIES, rebaseDiskTake } from '../../src/services/real/session';
import { ROOT, bytes, createHarness, eventually, type Harness } from './harness';

const calls = vi.hoisted(() => ({ main: [] as string[], worker: [] as string[] }));
const tracked = vi.hoisted(() => <A extends unknown[], R>(name: string, fn: (...args: A) => R) => (...args: A): R => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  // `takeDiskText` (workers/api.ts) runs on both sides: the worker's calls come through its core.
  (/[\\/]src[\\/]workers[\\/]\w+Core\.ts/.test(stack) ? calls.worker : calls.main).push(name);
  return fn(...args);
});

vi.mock('@gitedit/workspace', async (importOriginal) => {
  const real = await importOriginal<typeof import('@gitedit/workspace')>();
  return { ...real, merge3: tracked('merge3', real.merge3), diffTextEdits: tracked('diffTextEdits', real.diffTextEdits) };
});
vi.mock('@gitedit/diff', async (importOriginal) => {
  const real = await importOriginal<typeof import('@gitedit/diff')>();
  return { ...real, mergeTexts: tracked('mergeTexts', real.mergeTexts), buildMergeDocument: tracked('buildMergeDocument', real.buildMergeDocument) };
});

const CONFIG = 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n';
const API = '# API reference\n\n## Endpoints\n\nSee [deploy](../guides/deploy.md).\n';
const PAGE = 'docs/reference/api.md';
/** A long page: the session's edits at the top and the other program's at the bottom are far apart. */
const LONG = ['# Long page', '', ...Array.from({ length: 60 }, (_, i) => `Paragraph ${i} of the long page.\n`)].join('\n');
const LONG_PAGE = 'docs/long.md';
/** BOM + CRLF: the encoding comes back with the file (FR-EDIT-02, FR-EDIT-16). */
const CRLF_BYTES = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('# Windows page\r\n\r\nFirst line.\r\n')]);
const FILES = {
  '.gitedit/config.yml': CONFIG,
  'docs/README.md': '# Acme docs\n',
  [PAGE]: API,
  [LONG_PAGE]: LONG,
  'docs/windows.md': CRLF_BYTES,
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});
beforeEach(() => {
  calls.main.length = 0;
  calls.worker.length = 0;
});

type WorkspaceClient = Rpc<WorkspaceWorkerApi, WorkspaceWorkerEvents>;

/** No timed writes: what is typed stays "not written yet" until a flush. */
async function open(o: { writeDelayMs?: number; workspaceClient?: (rpc: WorkspaceClient) => WorkspaceClient } = {}): Promise<Harness> {
  const ms = o.writeDelayMs ?? 60_000;
  current = await createHarness(FILES, {
    deps: { writeDelayMs: ms, writeMaxWaitMs: ms },
    ...(o.workspaceClient ? { workspaceClient: o.workspaceClient } : {}),
  });
  await current.services.repositories.open(ROOT);
  await current.workspace.remote.idle();
  return current;
}

const textOf = (h: Harness, path: string) => h.pages.sessions.get(path)!.text;

/** Types into a session as the editor would (one edit on the session's current text). */
function type(h: Harness, s: PageEditSession, from: number, to: number, insert: string): void {
  const before = textOf(h, s.path);
  s.update({ edits: [{ from, to, insert }], text: before.slice(0, from) + insert + before.slice(to) });
}

/**
 * The editor's side of a session: its text follows typing and every incoming change, whose edits must fit the text the
 * editor has when it arrives (a change computed for an older text would garble it: `misfits`).
 */
function editorOf(h: Harness, s: PageEditSession) {
  const editor = { text: s.initial.text, incoming: [] as { reason: string; addToHistory: boolean }[], misfits: [] as string[] };
  s.incoming.subscribe((e) => {
    if (applyEdits(editor.text, e.edits) !== e.text) editor.misfits.push(e.text);
    editor.text = e.text;
    editor.incoming.push({ reason: e.reason, addToHistory: e.addToHistory });
  });
  return {
    editor,
    type(from: number, to: number, insert: string) {
      type(h, s, from, to, insert);
      editor.text = textOf(h, s.path);
    },
  };
}

/**
 * Holds the worker's reads of `path` (its `ws.readFile` stats the file; the watcher's checks only read it) while
 * armed: `waiting` lists the held calls, each released on its own.
 */
function holdReads(h: Harness, path: string) {
  const waiting: (() => void)[] = [];
  let armed = false;
  const stat = h.host.api.fsStat;
  h.host.api.fsStat = async (r, p) => {
    if (armed && p === path) await new Promise<void>((resolve) => waiting.push(resolve));
    return stat(r, p);
  };
  return {
    waiting,
    arm: () => void (armed = true),
    releaseOne: () => waiting.shift()!(),
    off() {
      armed = false;
      for (const r of waiting.splice(0)) r();
      h.host.api.fsStat = stat;
    },
  };
}

/**
 * Holds the worker's `diskChange` answers on their way to the session while `hold` is set: the worker has read the file
 * and computed, and a write or another take can land before the answer arrives. `waiting` lists the held answers,
 * `kinds` every answer's kind.
 */
function holdAnswers() {
  const answers = { hold: false, waiting: [] as (() => void)[], kinds: [] as string[] };
  const wrap = (rpc: WorkspaceClient): WorkspaceClient => {
    const remote = new Proxy(rpc.remote, {
      get(target, key, receiver) {
        if (key !== 'diskChange') return Reflect.get(target, key, receiver) as unknown;
        return async (...args: Parameters<typeof target.diskChange>) => {
          const r = await target.diskChange(...args);
          answers.kinds.push(r.kind);
          if (answers.hold) await new Promise<void>((resolve) => answers.waiting.push(resolve));
          return r;
        };
      },
    });
    return {
      remote,
      notify: rpc.notify,
      emit: rpc.emit,
      on: rpc.on,
      get closed() {
        return rpc.closed;
      },
      onClose: rpc.onClose,
      close: rpc.close,
    };
  };
  return { answers, wrap };
}

describe('the workspace worker works out a change on disk (diskChange)', () => {
  it('missing, the same blob, or the change with the edits that lead the editor to it', async () => {
    const h = await open();
    const ws = h.workspace.remote;
    const oid = (await ws.readPage(PAGE)).oid;
    expect(await ws.diskChange('docs/nope.md', { ours: API })).toEqual({ kind: 'missing' });
    expect(await ws.diskChange(PAGE, { ours: API, knownOid: oid })).toEqual({ kind: 'same', oid });

    // Nothing waits to be written: the editor takes the file as it is (no `merged`, the text crosses once).
    const theirs = `${API}\nAdded elsewhere.\n`;
    await h.host.writeExternal(PAGE, theirs);
    const r = await ws.diskChange(PAGE, { ours: API, knownOid: oid });
    expect(r).toMatchObject({ kind: 'changed', file: { text: theirs, encoding: { eol: '\n', bom: false } }, conflict: null });
    if (r.kind !== 'changed') return;
    expect(r.merged).toBeUndefined();
    expect(r.file.oid).toBe((await ws.readPage(PAGE)).oid);
    expect(applyEdits(API, r.edits)).toBe(theirs);
    // A session that has no file (`knownOid: null`) gets the one that appeared.
    expect(await ws.diskChange(PAGE, { ours: API, knownOid: null })).toMatchObject({ kind: 'changed', file: { text: theirs } });
  });

  it('combines edits not written yet with the change, or has the places to decide when both changed the same words (D-37)', async () => {
    const h = await open();
    const ws = h.workspace.remote;
    await h.host.writeExternal(PAGE, `${API}\nTheirs.\n`);
    const ours = `Mine.\n\n${API}`;
    const merged = await ws.diskChange(PAGE, { ours, base: API });
    expect(merged).toMatchObject({ kind: 'changed', merged: `Mine.\n\n${API}\nTheirs.\n`, conflict: null });
    if (merged.kind !== 'changed') return;
    expect(applyEdits(ours, merged.edits)).toBe(merged.merged);
    // The same answer as the session's own fallback (one function, two places).
    const local = takeDiskText(PAGE, API, ours, merged.file.text);
    expect({ next: merged.merged, edits: merged.edits, conflict: merged.conflict }).toEqual(local);

    // Both added a line at the end: which one stays (or both, in which order) is the user's call.
    const overlapping = `${API}\nOurs.\n`;
    const asked = await ws.diskChange(PAGE, { ours: overlapping, base: API });
    expect(asked).toMatchObject({ kind: 'changed', file: { text: `${API}\nTheirs.\n` }, edits: [] });
    if (asked.kind !== 'changed') return;
    expect(asked.merged).toBeUndefined();
    expect(asked.conflict?.regions).toEqual([expect.objectContaining({ mine: 'Ours.', theirs: 'Theirs.' })]);
    // The merges and the diff ran in the worker.
    expect(calls.worker).toEqual(expect.arrayContaining(['mergeTexts', 'buildMergeDocument', 'diffTextEdits']));
    expect(calls.main).toEqual(['mergeTexts', 'diffTextEdits']); // the `takeDiskText` call above, made by the test itself
  });

  it('returns canonical text with the file encoding (BOM, CRLF)', async () => {
    const h = await open();
    const r = await h.workspace.remote.diskChange('docs/windows.md', { ours: '# Windows page\n' });
    expect(r).toMatchObject({
      kind: 'changed',
      file: { text: '# Windows page\n\nFirst line.\n', encoding: { charset: 'utf-8', bom: true, eol: '\r\n' } },
    });
  });
});

describe('a page session takes a change on disk without merging or diffing on the main thread', () => {
  it('a change on disk with nothing waiting to be written', async () => {
    const h = await open({ writeDelayMs: 30 });
    const s = await h.services.pages.openEditor(PAGE);
    const { editor } = editorOf(h, s);
    calls.main.length = 0;
    await h.host.writeExternal(PAGE, `${API}\nAdded elsewhere.\n`);
    await eventually(() => expect(editor.incoming).toHaveLength(1));
    expect(editor.text).toBe(`${API}\nAdded elsewhere.\n`);
    expect(s.changeMarks!.get()).toEqual([expect.objectContaining({ kind: 'external' })]);
    expect(calls.main).toEqual([]);
    expect(calls.worker).toContain('diffTextEdits');
    expect(editor.misfits).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('a change on disk merged with edits not written yet, and one at the same words that waits for the user (D-37)', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    typeIn(0, 0, 'Mine.\n\n');
    calls.main.length = 0;
    calls.worker.length = 0;
    await h.host.writeExternal(PAGE, `${API}\nTheirs.\n`);
    await eventually(() => expect(editor.incoming).toHaveLength(1));
    expect(editor.text).toBe(`Mine.\n\n${API}\nTheirs.\n`);
    expect(calls.main).toEqual([]);
    expect(calls.worker).toEqual(['mergeTexts', 'diffTextEdits']);

    await s.flush();
    const disk = `Mine.\n\n${API}\nTheirs.\n`;
    const at = disk.indexOf('Theirs.');
    typeIn(at, at + 'Theirs.'.length, 'Ours.');
    calls.main.length = 0;
    await h.host.writeExternal(PAGE, disk.replace('Theirs.', 'Theirs again.'));
    await eventually(() => expect(s.state.get().conflict).not.toBeNull());
    // The editor keeps the user's version; nothing reached it, nothing was merged on the main thread.
    expect(editor.incoming).toHaveLength(1);
    expect(editor.text).toBe(disk.replace('Theirs.', 'Ours.'));
    expect(s.state.get().conflict!.doc.regions).toEqual([expect.objectContaining({ mine: 'Ours.', theirs: 'Theirs again.' })]);
    expect(calls.main).toEqual([]);
    // Choosing the version on disk: one undoable change, written.
    s.resolveConflict({ c1: { kind: 'theirs' } });
    expect(editor.incoming[1]).toEqual({ reason: 'external-reload', addToHistory: true });
    expect(editor.text).toBe(disk.replace('Theirs.', 'Theirs again.'));
    await s.flush();
    expect(h.host.fs.readText(PAGE)).toBe(editor.text);
    expect(editor.misfits).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('a page deleted on disk that comes back while the user typed', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    calls.main.length = 0;
    await h.host.fs.remove(PAGE);
    await eventually(() => expect(s.state.get().deleted).toBe(true));
    typeIn(0, 0, 'Typed meanwhile.\n\n');
    await h.host.writeExternal(PAGE, `${API}\nBack.\n`);
    await eventually(() => expect(s.state.get().deleted).toBe(false));
    await eventually(() => expect(editor.text).toBe(`Typed meanwhile.\n\n${API}\nBack.\n`));
    expect(calls.main).toEqual([]);
    expect(editor.misfits).toEqual([]);
    expect(h.errors).toEqual([]);
  });
});

describe('typing while the worker works out a change on disk (D-36)', () => {
  it('typing away from the change is carried over: one round in the worker, both kept, nothing merged on the main thread', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(LONG_PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    const reads = holdReads(h, LONG_PAGE);
    try {
      typeIn(0, 0, 'Mine. ');
      h.workspace.on('open-file', (e) => e.path === LONG_PAGE && reads.arm());
      await h.host.writeExternal(LONG_PAGE, `${LONG}\nTheirs at the bottom.\n`);
      await eventually(() => expect(reads.waiting).toHaveLength(1));
      calls.main.length = 0;
      // The worker has the texts; the user types on at the top meanwhile.
      typeIn('Mine. '.length, 'Mine. '.length, 'And more. ');
      reads.releaseOne();
      await eventually(() => expect(editor.incoming).toHaveLength(1));
    } finally {
      reads.off();
    }
    expect(editor.text).toBe(`Mine. And more. ${LONG}\nTheirs at the bottom.\n`);
    expect(textOf(h, LONG_PAGE)).toBe(editor.text);
    expect(editor.misfits).toEqual([]);
    expect(editor.incoming).toEqual([{ reason: 'external-reload', addToHistory: false }]);
    expect(calls.main).toEqual([]);
    // Only the bottom is marked as changed outside GitEdit.md.
    const marks = s.changeMarks!.get();
    expect(marks).toHaveLength(1);
    expect(editor.text.slice(marks[0]!.from, marks[0]!.to)).toContain('Theirs at the bottom.');
    await s.flush();
    expect(h.host.fs.readText(LONG_PAGE)).toBe(editor.text);
    expect(h.errors).toEqual([]);
  });

  it('typing at the change makes the worker compute again with the new text: the edits fit, nothing lost or doubled', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(LONG_PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    const reads = holdReads(h, LONG_PAGE);
    const theirs = LONG.replace('Paragraph 30 of', 'Paragraph thirty of');
    try {
      typeIn(0, 0, 'Mine. ');
      h.workspace.on('open-file', (e) => e.path === LONG_PAGE && reads.arm());
      await h.host.writeExternal(LONG_PAGE, theirs);
      await eventually(() => expect(reads.waiting).toHaveLength(1));
      // The user types on the line after the one the other program changed.
      const at = textOf(h, LONG_PAGE).indexOf('Paragraph 31 of');
      typeIn(at, at, 'Edited ');
      reads.releaseOne();
      // Its answer does not fit the text any more: the worker reads and computes again.
      await eventually(() => expect(reads.waiting).toHaveLength(1));
      calls.main.length = 0;
      reads.releaseOne();
      await eventually(() => expect(editor.incoming).toHaveLength(1));
    } finally {
      reads.off();
    }
    // Not overlapping for the line merge: both kept, once each.
    const expected = `Mine. ${theirs}`.replace('Paragraph 31 of', 'Edited Paragraph 31 of');
    expect(editor.text).toBe(expected);
    expect(textOf(h, LONG_PAGE)).toBe(expected);
    expect(editor.misfits).toEqual([]);
    expect(calls.main).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('when the edits not written yet meet the change at the same words, the window shows what was typed meanwhile too', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(LONG_PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    const reads = holdReads(h, LONG_PAGE);
    const theirs = LONG.replace('Paragraph 30 of', 'Paragraph thirty of');
    try {
      const at = LONG.indexOf('Paragraph 30 of');
      typeIn(at, at + 'Paragraph 30'.length, 'Paragraph 30a');
      h.workspace.on('open-file', (e) => e.path === LONG_PAGE && reads.arm());
      await h.host.writeExternal(LONG_PAGE, theirs);
      await eventually(() => expect(reads.waiting).toHaveLength(1));
      calls.main.length = 0;
      // The user goes on typing where the change on disk is.
      typeIn(at + 'Paragraph 30a'.length, at + 'Paragraph 30a'.length, 'b');
      reads.releaseOne();
      // An answer that asks the user is not carried over: the worker computes again with what was typed.
      await eventually(() => expect(reads.waiting).toHaveLength(1));
      reads.releaseOne();
      await eventually(() => expect(s.state.get().conflict).not.toBeNull());
    } finally {
      reads.off();
    }
    expect(editor.text).toBe(LONG.replace('Paragraph 30 of', 'Paragraph 30ab of'));
    expect(editor.incoming).toEqual([]);
    const region = s.state.get().conflict!.doc.regions[0]!;
    expect([region.mine, region.theirs]).toEqual(['Paragraph 30ab of the long page.', 'Paragraph thirty of the long page.']);
    expect(editor.misfits).toEqual([]);
    expect(calls.main).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it(`typing that keeps the answers from fitting for ${DISK_CHANGE_RETRIES + 1} rounds: the session merges itself, once, and the edits fit`, async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(LONG_PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    const reads = holdReads(h, LONG_PAGE);
    const theirs = LONG.replace('Paragraph 30 of', 'Paragraph thirty of');
    let top = '';
    let bottom = '';
    try {
      h.workspace.on('open-file', (e) => e.path === LONG_PAGE && reads.arm());
      await h.host.writeExternal(LONG_PAGE, theirs);
      for (let round = 0; round <= DISK_CHANGE_RETRIES; round++) {
        await eventually(() => expect(reads.waiting).toHaveLength(1));
        if (round === DISK_CHANGE_RETRIES) calls.main.length = 0;
        // Before every answer, a key at the top and one at the bottom (far from the change for the merge, but one span
        // around it for the cheap carry-over).
        typeIn(0, 0, String(round));
        top = String(round) + top;
        const end = textOf(h, LONG_PAGE).length;
        typeIn(end, end, String(round));
        bottom += String(round);
        reads.releaseOne();
      }
      await eventually(() => expect(editor.incoming).toHaveLength(1));
    } finally {
      reads.off();
    }
    expect(editor.text).toBe(`${top}${theirs}${bottom}`);
    expect(editor.misfits).toEqual([]);
    // The fallback ran on the main thread, once (this also shows that the attribution sees the session's calls).
    expect(calls.main).toEqual(['mergeTexts', 'diffTextEdits']);
    expect(h.errors).toEqual([]);
  });
});

describe('an answer for a disk state that changed meanwhile is not taken (D-36)', () => {
  const theirs = LONG.replace('Paragraph 30 of', 'Paragraph thirty of');

  it('the round before the fallback: a write that lands meanwhile makes the session ask again, not merge the file it read over the write', async () => {
    const held = holdAnswers();
    const h = await open({ workspaceClient: held.wrap });
    const s = await h.services.pages.openEditor(LONG_PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    const session = h.pages.sessions.get(LONG_PAGE)!;
    typeIn(0, 0, 'Mine. ');
    held.answers.hold = true;
    await h.host.writeExternal(LONG_PAGE, theirs);
    for (let round = 0; round < DISK_CHANGE_RETRIES; round++) {
      await eventually(() => expect(held.answers.waiting).toHaveLength(1));
      // A key at the top and one at the bottom: the answer does not carry over, the worker computes again.
      typeIn(0, 0, `t${round}`);
      const end = textOf(h, LONG_PAGE).length;
      typeIn(end, end, `b${round}`);
      held.answers.waiting.shift()!();
    }
    // The last round's answer (for the file as it was read then) is on its way; a flush meanwhile meets the change as a
    // conflict, takes it and writes the merge.
    await eventually(() => expect(held.answers.waiting).toHaveLength(1));
    held.answers.hold = false;
    calls.main.length = 0;
    await s.flush();
    const written = `t2t1t0Mine. ${theirs}b0b1b2`;
    expect(h.host.fs.readText(LONG_PAGE)).toBe(written);
    expect(editor.text).toBe(written);
    held.answers.waiting.shift()!();
    // Queued after the held reaction: resolves once it is done (and takes nothing itself, the blob is the session's).
    await session.onDiskChanged('changed', session.disk.oid, false);
    // Regression: the session merged the file it had read (without the write) over the write on the main thread, and
    // the user's edits went from the editor as a change outside GitEdit.md.
    expect({ editor: editor.text, session: session.text, file: h.host.fs.readText(LONG_PAGE), pending: session.pending }).toEqual({
      editor: written,
      session: written,
      file: written,
      pending: false,
    });
    expect(editor.incoming).toEqual([{ reason: 'external-reload', addToHistory: false }]);
    expect(held.answers.kinds.at(-1)).toBe('same');
    expect(calls.main).toEqual([]);
    expect(editor.misfits).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('a "missing" answer that a write outdated meanwhile does not mark the page deleted', async () => {
    const held = holdAnswers();
    const h = await open({ workspaceClient: held.wrap });
    const s = await h.services.pages.openEditor(LONG_PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    const session = h.pages.sessions.get(LONG_PAGE)!;
    const deleted: boolean[] = [];
    s.state.subscribe((st) => void deleted.push(st.deleted));
    typeIn(0, 0, 'Mine. ');
    held.answers.hold = true;
    await h.host.fs.remove(LONG_PAGE);
    await eventually(() => expect(held.answers.waiting).toHaveLength(1));
    held.answers.hold = false;
    // Before that answer arrives the file comes back (another program), and a flush meets it: takes it, writes the merge.
    await h.host.writeExternal(LONG_PAGE, theirs);
    await s.flush();
    expect(h.host.fs.readText(LONG_PAGE)).toBe(`Mine. ${theirs}`);
    held.answers.waiting.shift()!();
    await session.onDiskChanged('changed', session.disk.oid, false);
    expect(deleted).not.toContain(true);
    expect(editor.text).toBe(`Mine. ${theirs}`);
    expect(editor.incoming).toEqual([{ reason: 'external-reload', addToHistory: false }]);
    expect(editor.misfits).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('typing back to the text on disk while the worker finds the edits overlapping: nothing to choose (no window, no undo step)', async () => {
    const h = await open();
    const s = await h.services.pages.openEditor(LONG_PAGE);
    const { editor, type: typeIn } = editorOf(h, s);
    const reads = holdReads(h, LONG_PAGE);
    const at = LONG.indexOf('Paragraph 30 of');
    try {
      typeIn(at, at + 'Paragraph 30'.length, 'Paragraph 30a');
      h.workspace.on('open-file', (e) => e.path === LONG_PAGE && reads.arm());
      await h.host.writeExternal(LONG_PAGE, theirs);
      await eventually(() => expect(reads.waiting).toHaveLength(1));
      calls.main.length = 0;
      // Undo while the worker works it out (it finds the edits overlapping the change): the text is the file's again.
      typeIn(at, at + 'Paragraph 30a'.length, 'Paragraph 30');
      expect(textOf(h, LONG_PAGE)).toBe(LONG);
      reads.releaseOne();
      reads.off();
      await eventually(() => expect(editor.incoming).toHaveLength(1));
    } finally {
      reads.off();
    }
    expect(editor.text).toBe(theirs);
    // Regression: the answer for the overlapping edits was carried over the Undo (an undo step, and a flush waiting
    // meanwhile rejected with CONFLICT).
    expect(editor.incoming).toEqual([{ reason: 'external-reload', addToHistory: false }]);
    expect(s.state.get().conflict).toBeNull();
    await expect(s.flush()).resolves.toBeUndefined();
    expect(calls.main).toEqual([]);
    expect(editor.misfits).toEqual([]);
    expect(h.errors).toEqual([]);
  });
});

describe('rebaseDiskTake', () => {
  const take = (base: string, ours: string, theirs: string): DiskTake => takeDiskText(PAGE, base, ours, theirs);

  it('carries typing away from the change over; typing near it is left to the worker', () => {
    const theirs = LONG.replace('Paragraph 30 of', 'Paragraph thirty of');
    const t = take(LONG, LONG, theirs);
    const typedAt = (text: string, at: number) => `${text.slice(0, at)}x${text.slice(at)}`;
    expect(rebaseDiskTake(LONG, `Top. ${LONG}`, t)).toEqual({ next: `Top. ${theirs}`, edits: expect.any(Array), conflict: null });
    // Two lines away (paragraphs are separated by an empty line): carried over.
    for (const line of ['Paragraph 29 of', 'Paragraph 32 of']) {
      const at = LONG.indexOf(line);
      const r = rebaseDiskTake(LONG, typedAt(LONG, at), t);
      expect(r?.next).toBe(typedAt(theirs, theirs.indexOf(line)));
      expect(applyEdits(typedAt(LONG, at), r!.edits)).toBe(r!.next);
    }
    // The changed line and the lines next to it: left to the worker.
    for (const at of [
      LONG.indexOf('Paragraph 30 of') - 1,
      LONG.indexOf('Paragraph 30 of'),
      LONG.indexOf(' of', LONG.indexOf('Paragraph 30')),
      LONG.indexOf('Paragraph 31 of'),
    ])
      expect(rebaseDiskTake(LONG, typedAt(LONG, at), t)).toBeNull();
    // No typing: the answer as it is.
    expect(rebaseDiskTake(LONG, LONG, t)).toBe(t);
  });

  it('an answer that asks the user is never carried over typing: their window must show what they typed (D-37)', () => {
    const t = take('a\nb\nc\n', 'a\nmine\nc\n', 'a\nTHEIRS\nc\n');
    expect(t.conflict?.regions).toHaveLength(1);
    expect(t).toMatchObject({ next: 'a\nmine\nc\n', edits: [] });
    expect(rebaseDiskTake('a\nmine\nc\n', 'a\nmine!\nc\nd\n', t)).toBeNull();
    expect(rebaseDiskTake('a\nmine\nc\n', 'a\nmine\nc\n', t)).toBe(t);
  });

  it('invariant (seeded random texts): the carried edits lead from the typed text to the next one, which keeps both changes', () => {
    // mulberry32
    let seed = 0x2f6e2b1;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const words = ['alpha', 'beta', '', 'gamma delta', '# Head', '- item', 'x'];
    const lines = (n: number) => Array.from({ length: n }, () => words[rand(words.length)]!).join('\n');
    const edit = (text: string): string => {
      const from = rand(text.length + 1);
      const to = Math.min(text.length, from + rand(4));
      const insert = ['', 'Z', 'new line\n', '\n'][rand(4)]!;
      return text.slice(0, from) + insert + text.slice(to);
    };
    let carried = 0;
    let asked = 0;
    const failed: { base: string; ours: string; theirs: string; now: string }[] = [];
    for (let i = 0; i < 400; i++) {
      const base = `${lines(3 + rand(30))}\n`;
      const ours = rand(2) ? base : edit(base);
      const theirs = edit(base);
      const t = take(base, ours, theirs);
      const now = edit(ours);
      const r = rebaseDiskTake(ours, now, t);
      const [typed] = diffToEdit(ours, now);
      if (t.conflict) {
        // The user chooses: never carried over typing.
        if (typed && r !== null) failed.push({ base, ours, theirs, now });
        asked++;
        continue;
      }
      if (!r) continue;
      let expected = t.next;
      if (typed) {
        // Both kept: the typing, moved through the change, applied to what the worker worked out.
        const from = mapOffset(t.edits, typed.from, 1);
        const to = Math.max(from, mapOffset(t.edits, typed.to, -1));
        expected = applyEdits(t.next, [{ from, to, insert: typed.insert }]);
        carried++;
      }
      if (r.next !== expected || applyEdits(now, r.edits) !== r.next) failed.push({ base, ours, theirs, now });
    }
    expect(failed).toEqual([]);
    expect(carried).toBeGreaterThan(20);
    expect(asked).toBeGreaterThan(5);
  });
});
