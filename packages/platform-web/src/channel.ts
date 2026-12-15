import { hasDotSegment, hasGitSegment, isRelPath, type RepoId, type WatchEvent } from '@gitedit/platform';

/**
 * What one tab tells the others of the same origin (web plan: "other tabs follow through BroadcastChannel"): files the
 * writer changed, so their open pages and trees reload them, and app data keys, so they read settings again instead of
 * writing their older copy over them (the desktop's `app-data-changed`, HostApi v9), and sign-ins, so every tab pushes
 * with the same account.
 */
export type TabMessage =
  /** The writer's changes as watch events (`overflow`: rescan, e.g. after a folder moved). */
  | { readonly type: 'fs-changed'; readonly repoId: RepoId; readonly events: readonly WatchEvent[] }
  /** The writer changed the repository's git state (commits, branches, the index): read it again. */
  | { readonly type: 'git-changed'; readonly repoId: RepoId; readonly kinds: readonly string[] }
  | { readonly type: 'app-data-changed'; readonly key: string }
  /** A sign-in or sign-out (D-60): the other tabs read the stored accounts again; the message carries no secret. */
  | { readonly type: 'accounts-changed' };

export const TAB_CHANNEL = 'gitedit-tabs';

/** The part of `BroadcastChannel` this uses. */
export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: { readonly data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (e: { readonly data: unknown }) => void): void;
  close(): void;
}

export interface TabChannel {
  post(message: TabMessage): void;
  /** Messages of the other tabs (never this tab's own); returns the unsubscribe. */
  subscribe(listener: (message: TabMessage) => void): () => void;
  close(): void;
}

/** Whether `data` is a {@link TabMessage} (another origin cannot post here, but an older version of the app can). */
export function isTabMessage(data: unknown): data is TabMessage {
  return isTabEnvelope(data) && (data.type !== 'fs-changed' || checkedEvents(data.events) === data.events);
}

/** A {@link TabMessage} whose `fs-changed` events are still to be checked (`checkedEvents`). */
type TabEnvelope = Exclude<TabMessage, { type: 'fs-changed' }> | { readonly type: 'fs-changed'; readonly repoId: RepoId; readonly events: readonly unknown[] };

function isTabEnvelope(data: unknown): data is TabEnvelope {
  if (typeof data !== 'object' || data === null) return false;
  const m = data as Record<string, unknown>;
  if (m['type'] === 'fs-changed') return typeof m['repoId'] === 'string' && Array.isArray(m['events']);
  if (m['type'] === 'app-data-changed') return typeof m['key'] === 'string';
  if (m['type'] === 'git-changed') return typeof m['repoId'] === 'string' && Array.isArray(m['kinds']) && m['kinds'].every((k) => typeof k === 'string');
  if (m['type'] === 'accounts-changed') return true;
  return false;
}

function isWatchEvent(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const v = e as Record<string, unknown>;
  if (v['type'] === 'overflow') return true;
  // A working-tree path, as the writer sends (F58 security review, S8): never one into the git folder.
  return (
    (v['type'] === 'create' || v['type'] === 'update' || v['type'] === 'delete') &&
    typeof v['path'] === 'string' &&
    isRelPath(v['path']) &&
    !hasGitSegment(v['path']) &&
    !hasDotSegment(v['path'])
  );
}

/**
 * Another tab's file events, as this tab may use them: working-tree paths only (F58 security review, S8). A batch
 * with any other event, or a huge one, becomes a rescan rather than being lost.
 */
function checkedEvents(events: readonly unknown[]): readonly WatchEvent[] {
  const rescan: readonly WatchEvent[] = [{ type: 'overflow' }];
  if (events.length > 100_000) return rescan;
  // An index loop, not `every`, which skips the holes of a sparse array (structured clone keeps them).
  for (let i = 0; i < events.length; i++) if (!isWatchEvent(events[i])) return rescan;
  return events as readonly WatchEvent[];
}

export function openTabChannel(create: (name: string) => BroadcastChannelLike = (name) => new BroadcastChannel(name)): TabChannel {
  const channel = create(TAB_CHANNEL);
  return {
    post: (message) => channel.postMessage(message),
    subscribe(listener) {
      const l = (e: { readonly data: unknown }) => {
        if (!isTabEnvelope(e.data)) return;
        listener(e.data.type === 'fs-changed' ? { ...e.data, events: checkedEvents(e.data.events) } : e.data);
      };
      channel.addEventListener('message', l);
      return () => channel.removeEventListener('message', l);
    },
    close: () => channel.close(),
  };
}
