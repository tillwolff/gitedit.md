import { ValueStore, type AppDataStore, type Observable } from '@gitedit/platform';
import { diagramFormatOf } from '@gitedit/drawio';
import type { DiagramDraft, DiagramDraftTarget, DiagramDraftView, RepoPath } from './types';

/**
 * Recovery drafts of diagrams kept by earlier versions (NFR-05, D-28), shared by the real and the mock
 * `DiagramService`. Since D-36 the diagram editor writes every change to the file and nothing writes drafts any more:
 * this module lists what is left, reads one for "Recover unsaved changes" (compare, Restore) and deletes it (Discard,
 * or after Restore wrote it). A draft records what it belongs to ({@link DiagramDraftTarget}: a file, a tree "New
 * diagram" path, or a slash-menu diagram of a page), the format, the blob the edits started from and when it was
 * written.
 *
 * Storage is pluggable ({@link DiagramDraftBackend}): the desktop keeps one JSON value per draft in the app data store
 * (`diagram-drafts/<repoId>/<hash of id>`, under Electron `userData`, never in the repository), the mock keeps them in
 * memory (or `sessionStorage` in dev:web). Page drafts stay in the `DraftStore`; the two never share keys.
 */
export interface DiagramDraftBackend {
  list(repoId: string): Promise<readonly DiagramDraft[]>;
  get(repoId: string, id: string): Promise<DiagramDraft | undefined>;
  delete(repoId: string, id: string): Promise<void>;
}

/** The draft id of a target: the file path, or `<page>#new-diagram-<token>` for a slash-menu diagram. */
export function diagramDraftId(target: DiagramDraftTarget): string {
  return target.kind === 'new' ? `${target.page}#new-diagram-${target.token}` : target.path;
}

/** The path a draft is shown under: the diagram file, or the page a slash-menu diagram belongs to. */
export function diagramDraftPath(target: DiagramDraftTarget): RepoPath {
  return target.kind === 'new' ? target.page : target.path;
}

export interface DiagramDrafts {
  readonly drafts: Observable<readonly DiagramDraftView[]>;
  list(): Promise<readonly DiagramDraftView[]>;
  get(id: string): Promise<DiagramDraft | null>;
  discard(id: string): Promise<void>;
  /** The repository changed: forget the list and read it again. */
  refresh(): Promise<void>;
}

export interface DiagramDraftsOptions {
  readonly backend: DiagramDraftBackend;
  /** The open repository (`null`: none). */
  readonly repoId: () => string | null;
  readonly onError?: (err: unknown) => void;
}

export function createDiagramDrafts(o: DiagramDraftsOptions): DiagramDrafts {
  const onError = o.onError ?? (() => {});
  const views = new ValueStore<readonly DiagramDraftView[]>([], sameViews);
  let listing = 0;

  const refresh = async (): Promise<void> => {
    const seq = ++listing;
    const repoId = o.repoId();
    let list: readonly DiagramDraft[] = [];
    if (repoId !== null) {
      try {
        list = await o.backend.list(repoId);
      } catch (err) {
        onError(err);
        return;
      }
    }
    if (seq !== listing) return;
    views.set(list.map(viewOf).sort((a, b) => b.savedAt.localeCompare(a.savedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  };

  return {
    drafts: views,
    async list() {
      await refresh();
      return views.get();
    },
    async get(id) {
      const repoId = o.repoId();
      if (repoId === null) return null;
      return (await o.backend.get(repoId, id)) ?? null;
    },
    async discard(id) {
      const repoId = o.repoId();
      if (repoId === null) return;
      await o.backend.delete(repoId, id);
      await refresh();
    },
    refresh,
  };
}

function viewOf(d: DiagramDraft): DiagramDraftView {
  return { id: d.id, target: d.target, format: d.format, baseOid: d.baseOid, savedAt: d.savedAt };
}

function sameViews(a: readonly DiagramDraftView[], b: readonly DiagramDraftView[]): boolean {
  return a.length === b.length && a.every((d, i) => d.id === b[i]!.id && d.savedAt === b[i]!.savedAt && d.baseOid === b[i]!.baseOid);
}

// --- backends ------------------------------------------------------------------------------------------------------

/** Accepts only well-formed drafts (a damaged or foreign value is skipped, never thrown). */
export function isDiagramDraft(v: unknown): v is DiagramDraft {
  if (typeof v !== 'object' || v === null) return false;
  const d = v as Record<string, unknown>;
  const t = d['target'] as Record<string, unknown> | null | undefined;
  if (typeof d['id'] !== 'string' || typeof d['xml'] !== 'string' || typeof d['savedAt'] !== 'string') return false;
  if (d['baseOid'] !== null && typeof d['baseOid'] !== 'string') return false;
  if (typeof d['format'] !== 'string' || diagramFormatOf(`x.${d['format']}`) !== d['format']) return false;
  if (typeof t !== 'object' || t === null) return false;
  if (t['kind'] === 'new') return typeof t['page'] === 'string' && typeof t['token'] === 'string';
  return (t['kind'] === 'file' || t['kind'] === 'new-file') && typeof t['path'] === 'string';
}

/** Key prefix of a repository's diagram drafts in the app data store. */
export const DIAGRAM_DRAFT_PREFIX = 'diagram-drafts/';

/**
 * Diagram drafts in the app data store (desktop: one JSON file per key under `userData/kv`, as earlier versions wrote
 * them). The key is `diagram-drafts/<repoId>/<64-bit hash of the id>` so long paths stay short; the value carries the id.
 */
export function appDataDiagramDraftBackend(store: Pick<AppDataStore, 'get' | 'delete' | 'keys'>): DiagramDraftBackend {
  const prefix = (repoId: string) => `${DIAGRAM_DRAFT_PREFIX}${repoId}/`;
  const key = (repoId: string, id: string) => `${prefix(repoId)}${hashId(id)}`;
  const unwrap = (v: unknown): DiagramDraft | undefined => {
    const draft = typeof v === 'object' && v !== null && (v as { v?: unknown }).v === 1 ? (v as { draft?: unknown }).draft : undefined;
    return isDiagramDraft(draft) ? draft : undefined;
  };
  return {
    async list(repoId) {
      const keys = await store.keys(prefix(repoId));
      const all = await Promise.all(keys.map((k) => store.get<unknown>(k).catch(() => undefined)));
      return all.map(unwrap).filter((d): d is DiagramDraft => d !== undefined);
    },
    async get(repoId, id) {
      const d = unwrap(await store.get<unknown>(key(repoId, id)));
      return d && d.id === id ? d : undefined;
    },
    delete: (repoId, id) => store.delete(key(repoId, id)),
  };
}

/** In-memory drafts (mock, tests); `storage` (dev:web `sessionStorage`) keeps them across reloads. */
export function memoryDiagramDraftBackend(
  o: { readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null; readonly key?: string } = {},
): DiagramDraftBackend & {
  /** Puts a draft as an earlier version would have left it (seeding, tests). */
  seed(repoId: string, draft: DiagramDraft): void;
} {
  const storageKey = o.key ?? 'gitedit.mock.diagramDrafts';
  const all = new Map<string, DiagramDraft>();
  try {
    const raw = o.storage?.getItem(storageKey);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    for (const [k, v] of Object.entries(parsed)) if (isDiagramDraft(v)) all.set(k, v);
  } catch {
    // A damaged value: start empty.
  }
  const k = (repoId: string, id: string) => `${repoId}\n${id}`;
  const persist = () => {
    try {
      o.storage?.setItem(storageKey, JSON.stringify(Object.fromEntries(all)));
    } catch {
      // Storage full or blocked: memory only.
    }
  };
  return {
    async list(repoId) {
      return [...all].filter(([key]) => key.startsWith(`${repoId}\n`)).map(([, d]) => d);
    },
    async get(repoId, id) {
      return all.get(k(repoId, id));
    },
    async delete(repoId, id) {
      if (all.delete(k(repoId, id))) persist();
    },
    seed(repoId, draft) {
      if (!all.has(k(repoId, draft.id))) all.set(k(repoId, draft.id), draft);
    },
  };
}

/** 64-bit FNV-1a of the UTF-16 code units, as 16 hex digits (two 32-bit lanes with different offsets). */
export function hashId(id: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193) ^ (a >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}
