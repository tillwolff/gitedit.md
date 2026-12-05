import { describe, expect, it } from 'vitest';
import { GitEditError, type FileStat, type FileSystem, type RelPath } from '@gitedit/platform';
import { createMemoryAppData, createMemoryFileSystem, createMemoryGitRepo, createMemoryWatcher, openWorkspace, type MemoryFileSystem } from '../src/index';
import { BOARD_FILES } from './core-board';

/**
 * Checked writes and the stat of the last own write (D-36 "Slow disks never hold up the editors"): an open page is
 * written after every pause in typing, so a write whose file still holds the previous own write, by its stat, skips
 * reading and hashing the whole file; anything else (another program's write, coarse timestamps, a change applied by
 * the workspace, a failed write) still reads it. Reads are counted through the file system port.
 */

const CONFIG = 'version: 1\nspaces:\n  - name: Platform docs\n    root: docs\n';
const PATH = 'docs/glossary.md';
/** A whole second on the file system clock (divisible by 2000, so FAT's 2 s steps start here). */
const SECOND = 1_760_000_000_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The memory file system with the timestamps and inode numbers of a real one (the memory file system stamps whole
 * seconds and has no inodes). Every write is stamped with the file system clock `clock.now` rounded down to
 * `granularityMs` (1: ext4, APFS, NTFS; 2000: FAT). Atomic writes (ours, and `outside` by default) give the file a new
 * inode, `outside(…, { inPlace: true })` keeps it, renames keep both. `inodes: false` reports none (as some network
 * file systems). `failWrites` makes the next writes fail before they change anything; `duringNextWrite` runs another
 * program's change inside the next write, after its bytes are on disk.
 */
function realisticFs(inner: MemoryFileSystem, o: { granularityMs: number; inodes?: boolean }) {
  const clock = { now: SECOND + 345 };
  const meta = new Map<RelPath, { mtimeMs: number; ino: number }>();
  let nextIno = 100;
  const reads = new Map<RelPath, number>();
  let failWrites = 0;
  let during: { fn: () => Promise<void> | void; stat: 'ours' | 'fresh' } | null = null;
  const stamp = () => Math.floor(clock.now / o.granularityMs) * o.granularityMs;
  const metaOf = (p: RelPath) => {
    let m = meta.get(p);
    if (!m) meta.set(p, (m = { mtimeMs: stamp() - 60_000, ino: nextIno++ }));
    return m;
  };
  const view = (st: FileStat): FileStat => {
    if (st.kind !== 'file') return st;
    const m = metaOf(st.path);
    return { path: st.path, kind: st.kind, size: st.size, mtimeMs: m.mtimeMs, ...(o.inodes === false ? {} : { ino: m.ino }) };
  };
  const moveMeta = (from: RelPath, to: RelPath | null) => {
    const moving = [...meta.keys()].filter((p) => p === from || p.startsWith(`${from}/`));
    for (const p of moving) {
      const m = meta.get(p)!;
      meta.delete(p);
      if (to !== null) meta.set(`${to}${p.slice(from.length)}`, m);
    }
  };
  const fs: FileSystem = {
    caps: inner.caps,
    stat: async (p) => {
      const st = await inner.stat(p);
      return st && view(st);
    },
    statMany: (ps) => Promise.all(ps.map((p) => fs.stat(p))),
    readFile: (p, ro) => {
      reads.set(p, (reads.get(p) ?? 0) + 1);
      return inner.readFile(p, ro);
    },
    readMany: (ps, ro) => inner.readMany(ps, ro),
    writeFile: async (p, d, wo = {}) => {
      if (failWrites > 0) {
        failWrites--;
        throw new GitEditError('LOCKED', `"${p}" is open in another program.`, { details: { path: p } });
      }
      const cur = await fs.stat(p);
      if (wo.ifMtime === null && cur) throw new GitEditError('CONFLICT', `"${p}" already exists.`, { details: { path: p } });
      if (typeof wo.ifMtime === 'number' && cur?.mtimeMs !== wo.ifMtime)
        throw new GitEditError('CONFLICT', `"${p}" changed on disk.`, { details: { path: p } });
      const st = await inner.writeFile(p, d, wo.mkdirp ? { mkdirp: true } : {});
      meta.set(st.path, { mtimeMs: stamp(), ino: nextIno++ });
      const ours = view(st);
      const hook = during;
      during = null;
      if (!hook) return ours;
      await hook.fn();
      return hook.stat === 'ours' ? ours : ((await fs.stat(p)) ?? ours);
    },
    readDir: (p) => inner.readDir(p),
    walk: (p, wo) => inner.walk(p, wo),
    mkdir: (p, mo) => inner.mkdir(p, mo),
    rename: async (from, to, ro) => {
      await inner.rename(from, to, ro);
      moveMeta(from, to);
    },
    remove: async (p, ro) => {
      await inner.remove(p, ro);
      moveMeta(p, null);
    },
    trueCase: (p) => inner.trueCase(p),
  };
  return {
    fs,
    clock,
    /** `readFile` calls of `path` so far. */
    reads: (path: RelPath = PATH) => reads.get(path) ?? 0,
    failNextWrites(n: number) {
      failWrites = n;
    },
    /**
     * Runs `fn` inside the next write once its bytes are on disk. The write returns the stat of its own bytes
     * (`'ours'`: `fn` ran after the host's `lstat`, while the answer was on its way) or the stat after `fn` (`'fresh'`:
     * `fn` ran between the rename and the `lstat`).
     */
    duringNextWrite(fn: () => Promise<void> | void, stat: 'ours' | 'fresh') {
      during = { fn, stat };
    },
    /**
     * Another program's write: atomic (a new inode) unless `inPlace`. `cachedStat`: `stat` keeps showing the file as
     * it was (a network client's attribute cache).
     */
    outside(path: RelPath, text: string, w: { inPlace?: boolean; cachedStat?: boolean } = {}) {
      const prev = metaOf(path);
      inner.writeText(path, text);
      if (!w.cachedStat) meta.set(path, { mtimeMs: stamp(), ino: w.inPlace ? prev.ino : nextIno++ });
    },
    /** Another program deletes the file. */
    async outsideRemove(path: RelPath) {
      await inner.remove(path);
      meta.delete(path);
    },
  };
}

async function open(o: { granularityMs: number; inodes?: boolean; watch?: boolean | { stormThreshold: number }; localVolume?: boolean }) {
  const inner = createMemoryFileSystem({ ...BOARD_FILES, '.gitedit/config.yml': CONFIG }, 'localVolume' in o ? { localVolume: o.localVolume } : {});
  const git = createMemoryGitRepo(inner);
  await git.commitAll('docs: initial');
  const disk = realisticFs(inner, o);
  const watcher = createMemoryWatcher(inner);
  const ws = await openWorkspace(
    { repoId: 'r1', fs: disk.fs, git, watcher, appData: createMemoryAppData() },
    { overrides: {}, watch: o.watch ? { debounceMs: 10, ...(o.watch === true ? {} : o.watch) } : false },
  );
  await ws.idle();
  /** Writes of `path` as its edit session does them: half a second after the last one, expecting the last blob. */
  const writer = async (path: RelPath) => {
    const f = await ws.readFile(path);
    let oid = f.oid;
    let n = 0;
    return async (text = `${f.text}\nEdit ${++n}.\n`) => {
      disk.clock.now += 500;
      oid = (await ws.saveFile(path, text, { encoding: f.encoding, expectOid: oid })).oid;
      return oid;
    };
  };
  /** One write of the page. */
  const write = await writer(PATH);
  /** The page's text with one character replaced: the same size as `text`. */
  const sameSize = (text: string) => `${text.slice(0, -2)}${text.at(-2) === 'X' ? 'Y' : 'X'}\n`;
  const settle = async () => {
    await sleep(40); // watcher microtasks + pipeline debounce (10 ms here)
    await ws.idle();
  };
  return { inner, git, watcher, disk, ws, writer, write, sameSize, settle };
}

describe('checked writes and the stat of the last own write (D-36 "Slow disks never hold up the editors")', () => {
  it('consecutive own writes stat the file and skip reading and hashing it', async () => {
    const { inner, disk, ws, write } = await open({ granularityMs: 1 });
    const before = disk.reads();
    await write(); // nothing remembered yet: read once
    for (let i = 0; i < 5; i++) await write();
    expect(disk.reads() - before).toBe(1);
    expect(inner.readText(PATH)).toContain('Edit 6.');
    await ws.idle();
    expect(ws.tree.get().nodes.get(PATH)?.status).toBe('M');
    ws.dispose();
  });

  it.each([
    ['not local (NFS, SMB/CIFS, FUSE)', false],
    ['not known to be local', undefined],
  ] as const)('a volume %s is read before every write: its client may cache attributes', async (_, localVolume) => {
    const { inner, disk, ws, write, sameSize } = await open({ granularityMs: 1, localVolume });
    const before = disk.reads();
    for (let i = 0; i < 4; i++) await write();
    expect(disk.reads() - before).toBe(4);
    // Another machine's write of the same size, while the stat still shows ours: a CONFLICT.
    disk.clock.now += 300;
    const theirs = sameSize(inner.readText(PATH));
    disk.outside(PATH, theirs, { inPlace: true, cachedStat: true });
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(inner.readText(PATH)).toBe(theirs);
    ws.dispose();
  });

  it.each([
    ['in place, with a newer time', true],
    ['as a new file (a new inode) within the same millisecond', false],
  ] as const)("another program's write of the same size is still a CONFLICT: %s", async (_, inPlace) => {
    const { inner, disk, ws, write, sameSize } = await open({ granularityMs: 1 });
    await write();
    if (inPlace) disk.clock.now += 300;
    const theirs = sameSize(inner.readText(PATH));
    disk.outside(PATH, theirs, { inPlace });
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(inner.readText(PATH)).toBe(theirs);
    ws.dispose();
  });

  it('coarse timestamps (FAT: 2 s) are always read: a write within the same 2 s keeps the time, however late the next write comes', async () => {
    const { inner, disk, ws, write, sameSize } = await open({ granularityMs: 2000 });
    disk.clock.now = SECOND - 500; // `write` adds 500 ms: our write lands at the start of a 2 s step
    const before = disk.reads();
    await write();
    await write(); // same 2 s step: read
    expect(disk.reads() - before).toBe(2);
    // Another program writes in place within the same 2 s: same time, size and inode.
    disk.clock.now += 700;
    disk.outside(PATH, sameSize(inner.readText(PATH)), { inPlace: true });
    // Ten seconds later: a rule like "trust the stat once its time is 2 s old" would overwrite their change here.
    disk.clock.now += 10_000;
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    ws.dispose();
  });

  it('a file system with sub-second times whose write lands on a whole second is read once', async () => {
    const { disk, ws, write } = await open({ granularityMs: 1 });
    disk.clock.now = SECOND - 500;
    const before = disk.reads();
    await write(); // lands on a whole second
    await write(); // read: the whole second is not trusted
    await write(); // skipped
    expect(disk.reads() - before).toBe(2);
    ws.dispose();
  });

  it('a change reported by the watcher forgets the write: an in-place write of the same size in the same millisecond is a CONFLICT', async () => {
    const { inner, disk, ws, write, sameSize, settle } = await open({ granularityMs: 1, watch: true });
    await write();
    await settle();
    // The same time, size and inode as our write: only the watcher can tell.
    const theirs = sameSize(inner.readText(PATH));
    disk.outside(PATH, theirs, { inPlace: true });
    await settle();
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(inner.readText(PATH)).toBe(theirs);
    ws.dispose();
  });

  it('a file another program deletes and puts back forgets the write: the structure changes alone tell (no inodes, same time and size)', async () => {
    // A page git ignores is not in the tree: its delete and its re-creation reach the workspace as structure changes
    // only, never as a content change.
    const path = 'docs/notes.local.md';
    const { inner, disk, ws, writer, sameSize, settle } = await open({ granularityMs: 1, inodes: false, watch: true });
    const write = await writer(path);
    await write();
    await write();
    await settle();
    const theirs = sameSize(inner.readText(path));
    await disk.outsideRemove(path);
    await settle();
    disk.outside(path, theirs); // the clock has not moved: the time of our write
    await settle();
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(inner.readText(path)).toBe(theirs);
    ws.dispose();
  });

  it.each([
    ['a storm of changes', 'storm'],
    ['the watcher dropping events', 'overflow'],
  ] as const)('a rescan after %s forgets every write: an in-place write of the same size in the same millisecond is a CONFLICT', async (_, cause) => {
    const { inner, watcher, disk, ws, write, sameSize, settle } = await open({ granularityMs: 1, watch: { stormThreshold: 3 } });
    await write();
    await write();
    await settle();
    // In one window: the page changes in place (same time, size and inode as our write), with other files or with a
    // watcher overflow. The rescan that follows carries no paths.
    const theirs = sameSize(inner.readText(PATH));
    disk.outside(PATH, theirs, { inPlace: true });
    if (cause === 'storm') for (let i = 0; i < 4; i++) inner.writeText(`build/out-${i}.txt`, `${i}`);
    else watcher.emit([{ type: 'overflow' }]);
    await settle();
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(inner.readText(PATH)).toBe(theirs);
    ws.dispose();
  });

  it('a change reported while the write runs forgets it: its stat is not remembered when it ends', async () => {
    const { inner, disk, ws, write, sameSize, settle } = await open({ granularityMs: 1, watch: true });
    await write();
    await settle();
    let theirs = '';
    // Another program writes in place right after our bytes landed (same time, size and inode); the watcher reports it
    // before our write's answer arrives.
    disk.duringNextWrite(async () => {
      theirs = sameSize(inner.readText(PATH));
      disk.outside(PATH, theirs, { inPlace: true });
      await settle();
    }, 'ours');
    await write();
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(inner.readText(PATH)).toBe(theirs);
    ws.dispose();
  });

  it('a write whose stat shows other bytes (another program wrote between the rename and the stat) is not remembered', async () => {
    const { inner, disk, ws, write, settle } = await open({ granularityMs: 1 });
    await write();
    const theirs = `${inner.readText(PATH)}\nTheir line.\n`;
    disk.duringNextWrite(() => disk.outside(PATH, theirs), 'fresh');
    await write();
    await settle();
    await expect(write()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(inner.readText(PATH)).toBe(theirs);
    ws.dispose();
  });

  it.each([
    ['renamed and renamed back', true],
    ['deleted and put back', false],
  ] as const)('a change the workspace applies forgets the write: a page %s is read on its next write', async (_, rename) => {
    // No inodes: the page put back by undo has the time, size and blob of our write.
    const { disk, ws, write } = await open({ granularityMs: 1, inodes: false });
    await write();
    const edit = rename
      ? await ws.plan({ kind: 'rename', target: PATH, newFileName: 'terms.md', renameFile: true })
      : await ws.plan({ kind: 'delete', targets: [PATH] });
    const applied = await ws.apply(edit);
    await ws.undo(applied.id);
    const before = disk.reads();
    await write();
    expect(disk.reads() - before).toBe(1);
    ws.dispose();
  });

  it('a branch switch or merge forgets every write (staging does not): the next write reads the file', async () => {
    const { git, disk, ws, write } = await open({ granularityMs: 1 });
    await write();
    let before = disk.reads();
    git.emitChange(['index']);
    await write();
    expect(disk.reads() - before).toBe(0);
    before = disk.reads();
    git.emitChange(['head']);
    await write();
    expect(disk.reads() - before).toBe(1);
    ws.dispose();
  });

  it('a failed write forgets the write before it: the next write reads the file', async () => {
    const { disk, ws, write } = await open({ granularityMs: 1 });
    await write();
    await write();
    const before = disk.reads();
    disk.failNextWrites(1);
    await expect(write()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(disk.reads() - before).toBe(0); // the failed write itself trusted the stat
    await write();
    expect(disk.reads() - before).toBe(1);
    ws.dispose();
  });
});
