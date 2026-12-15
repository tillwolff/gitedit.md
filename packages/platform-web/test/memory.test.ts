/**
 * `MemDir` (`src/memory.ts`): the in-memory folder tree behind the OPFS interfaces, which the web demo runs on
 * (apps/web/src/repo/demo.ts) as well as the tests.
 */
import { describe, expect, it } from 'vitest';
import { MemDir } from '../src/memory';

const write = async (dir: MemDir, name: string, bytes: Uint8Array) => {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(bytes);
  await w.close();
};

describe('MemDir', () => {
  it('gives every write a later time, not before the time it was written', async () => {
    const dir = new MemDir();
    const before = Date.now();
    await write(dir, 'a', new Uint8Array([1]));
    const first = (await (await dir.getFileHandle('a')).getFile()).lastModified;
    await write(dir, 'a', new Uint8Array([2]));
    await write(dir, 'b', new Uint8Array([3]));
    const second = (await (await dir.getFileHandle('a')).getFile()).lastModified;
    const third = (await (await dir.getFileHandle('b')).getFile()).lastModified;
    expect(first).toBeGreaterThanOrEqual(before);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });

  it('reads a file as it was when getFile() was called, and slices as Blob#slice does', async () => {
    const dir = new MemDir();
    await write(dir, 'f', new Uint8Array([1, 2, 3, 4, 5]));
    const file = await (await dir.getFileHandle('f')).getFile();
    await write(dir, 'f', new Uint8Array([9]));
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
    expect([...new Uint8Array(await file.slice(1, 3).arrayBuffer())]).toEqual([2, 3]);
    expect([...new Uint8Array(await file.slice(-2).arrayBuffer())]).toEqual([4, 5]);
    // A read hands out a buffer of its own: changing it changes nothing stored.
    new Uint8Array(await file.arrayBuffer()).fill(0);
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
    expect([...new Uint8Array(await (await (await dir.getFileHandle('f')).getFile()).arrayBuffer())]).toEqual([9]);
  });
});
