import type { AppDataStore } from '@gitedit/platform';
import type { WorkspaceEdit } from '../edits';

/**
 * Write-ahead journal of the applier (IMPLEMENTATION 3.8 step 2), stored in app data (never in the repository,
 * FR-GIT-11). One record per repository: the edit, its inverse (with the bytes of deleted files), the hashes the
 * edit ops will write and a progress list, so `recover()` can finish an apply interrupted by a crash (NFR-05).
 */

export interface JournalRecord {
  readonly version: 1;
  readonly id: string;
  readonly startedAt: number;
  readonly edit: WorkspaceEdit;
  readonly inverse: WorkspaceEdit;
  /** Op index → git blob oid of the bytes the op writes (edit ops). */
  readonly postHashes: Readonly<Record<string, string>>;
  /** Post-move path → blob oid of every file the delete ops remove (absent in records of older versions). */
  readonly deleteHashes?: Readonly<Record<string, string>>;
  /** Op index → blob oid of the bytes a `write` op replaces (absent in records of older versions). */
  readonly preHashes?: Readonly<Record<string, string>>;
  /** Tag of temporary names used by this apply. */
  readonly tag: string;
  /** Message prefix when the apply was an undo. */
  readonly undo: boolean;
  /** Set when a failed apply could not be rolled back completely. */
  readonly failed?: string;
}

export interface JournalProgress {
  readonly done: readonly string[];
}

const B64 = '$b64';

function toBase64(bytes: Uint8Array): string {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** JSON text with `Uint8Array`s as `{ "$b64": "…" }`. */
export function serialize(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v instanceof Uint8Array ? { [B64]: toBase64(v) } : v));
}

export function deserialize<T>(text: string): T {
  return JSON.parse(text, (_k, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Record<string, unknown>)[B64] === 'string' && Object.keys(v).length === 1) {
      return fromBase64((v as Record<string, string>)[B64]!);
    }
    return v;
  }) as T;
}

export class Journal {
  constructor(
    private readonly store: AppDataStore,
    private readonly key: string,
  ) {}

  async read(): Promise<JournalRecord | null> {
    const raw = await this.store.get<{ data: string }>(this.key);
    if (!raw || typeof raw.data !== 'string') return null;
    try {
      return deserialize<JournalRecord>(raw.data);
    } catch {
      return null;
    }
  }

  async begin(rec: JournalRecord): Promise<void> {
    await this.store.set(`${this.key}:progress`, { done: [] });
    await this.store.set(this.key, { data: serialize(rec) });
  }

  async update(rec: JournalRecord): Promise<void> {
    await this.store.set(this.key, { data: serialize(rec) });
  }

  async progress(): Promise<Set<string>> {
    const p = await this.store.get<JournalProgress>(`${this.key}:progress`);
    return new Set(p?.done ?? []);
  }

  async mark(done: ReadonlySet<string>): Promise<void> {
    await this.store.set(`${this.key}:progress`, { done: [...done] });
  }

  async clear(): Promise<void> {
    await this.store.delete(this.key);
    await this.store.delete(`${this.key}:progress`);
  }
}
