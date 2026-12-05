import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { RecentWindowRepository } from '@gitedit/platform-electron';

/**
 * Recent repositories of the main process (FR-REPO-04 desktop part): every repository a window shows is recorded
 * with its title and time, persisted as JSON under `userData` (atomic replace), newest first, at most `max`.
 * The renderer keeps its richer list (docs root, last branch) in app data; this one feeds the OS recent-documents
 * list, and `MainApi.recentRepositories()` for shells that need it before a renderer runs.
 */
export interface RecentRepositoryStore {
  list(): Promise<readonly RecentWindowRepository[]>;
  touch(absPath: string, title: string): Promise<void>;
  remove(absPath: string): Promise<void>;
}

const sameKey = (a: string, b: string) => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);

export function createRecentRepositoryStore(file: string, o: { max?: number; now?: () => Date } = {}): RecentRepositoryStore {
  const max = o.max ?? 20;
  const now = o.now ?? (() => new Date());
  let cache: RecentWindowRepository[] | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  const load = async (): Promise<RecentWindowRepository[]> => {
    if (cache) return cache;
    try {
      const v = JSON.parse(await readFile(file, 'utf8')) as unknown;
      cache = Array.isArray(v)
        ? v.filter(
            (x): x is RecentWindowRepository =>
              !!x &&
              typeof x === 'object' &&
              typeof (x as RecentWindowRepository).absPath === 'string' &&
              typeof (x as RecentWindowRepository).lastOpenedAt === 'string',
          )
        : [];
    } catch {
      cache = [];
    }
    return cache;
  };
  const save = async (list: RecentWindowRepository[]) => {
    cache = list.slice(0, max);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(cache, null, 2));
    await rename(tmp, file);
  };
  /** Serializes read-modify-write cycles. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };

  return {
    list: () => serial(async () => [...(await load())]),
    touch: (absPath, title) =>
      serial(async () => {
        const list = await load();
        const entry: RecentWindowRepository = { absPath, title, lastOpenedAt: now().toISOString() };
        await save([entry, ...list.filter((r) => !sameKey(r.absPath, absPath))]);
      }),
    remove: (absPath) =>
      serial(async () => {
        const list = await load();
        await save(list.filter((r) => !sameKey(r.absPath, absPath)));
      }),
  };
}
