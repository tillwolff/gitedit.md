/**
 * Which server the API key of the OpenAI-compatible provider is for (FR-AI-29, NFR-07).
 * The renderer names the endpoint with every request, so without this the host would send the stored key to any
 * address a renderer names, and to a new server the user switches to without entering a key for it.
 *
 * - A key is bound to the origin (`scheme://host[:port]`) of the endpoint the user saved it with (`setAiKey` with the
 *   endpoint, handed over by main as `aiUseKey(…, origin)`).
 * - A key saved without one (by an earlier version, or before an endpoint was entered) is bound to the origin of the
 *   first request it goes to, and keeps that binding.
 * - A request to another origin goes without the key; when that server then refuses it, the error says which server the
 *   key is for ({@link KeyOrigins.boundTo}).
 *
 * The binding is kept in the host's private store (`<userData>/host-data`, which no renderer call reaches) under the
 * key's SHA-256, never the key itself, so a new key always starts a new binding.
 */
import { endpointOrigin } from '@gitedit/ai';
import { tokenId } from './github-handed';

/** Key under which the bindings are kept in the host's private store. */
export const AI_KEY_ORIGINS_KEY = 'ai-key-origins';

/** The providers whose key goes to a server the user names (Anthropic's goes only to Anthropic's own API). */
export type BoundKeyProvider = 'openai';

export interface KeyOrigin {
  /** SHA-256 (hex) of the key. */
  readonly id: string;
  /** `scheme://host[:port]` of the endpoint the key is for. */
  readonly origin: string;
}

type Bindings = Readonly<Partial<Record<BoundKeyProvider, KeyOrigin>>>;

/** A stored value read back: unusable entries are left out. */
export function readBindings(value: unknown): Bindings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entry = (value as Record<string, unknown>)['openai'];
  if (!entry || typeof entry !== 'object') return {};
  const { id, origin } = entry as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || endpointOrigin(origin) !== origin) return {};
  return { openai: { id, origin: origin as string } };
}

export interface KeyOrigins {
  /** Reads the stored bindings (host start); calls before it resolve once it did. */
  load(): Promise<void>;
  /** The user saved `key` for the endpoint at `origin` (`null`: no usable endpoint yet, bound on first use). */
  bind(provider: BoundKeyProvider, key: string, origin: string | null): Promise<void>;
  /** `key` when it may go to `origin` (binding it there if it is not bound yet), else `null`. */
  keyFor(provider: BoundKeyProvider, key: string | null, origin: string): Promise<string | null>;
  /** The origin `key` is bound to, `null` when it is not bound. */
  boundTo(provider: BoundKeyProvider, key: string | null): Promise<string | null>;
  /** The user removed the provider's key: its binding goes too. */
  forget(provider: BoundKeyProvider): Promise<void>;
}

/**
 * The bindings of the host (one per {@link BoundKeyProvider}), read from and written to its private store through
 * `read` / `write` (`undefined` removes the entry). Writes are queued in order; the in-memory bindings change before a
 * write settles, so a request right after {@link KeyOrigins.bind} already sees the new binding.
 */
export function createKeyOrigins(o: {
  readonly read: () => Promise<unknown>;
  readonly write: (value: Bindings | undefined) => Promise<void>;
  readonly log?: (message: string, err?: unknown) => void;
}): KeyOrigins {
  let bindings: Bindings = {};
  let loaded: Promise<void> | null = null;
  /** Writes in order, each with the bindings as they are then. */
  let writing: Promise<void> = Promise.resolve();
  const load = () =>
    (loaded ??= o.read().then(
      (v) => void (bindings = readBindings(v)),
      (err: unknown) => o.log?.('the servers the AI keys are for could not be read', err),
    ));
  const save = (next: Bindings) => {
    bindings = next;
    writing = writing.then(() =>
      o.write(Object.keys(next).length > 0 ? next : undefined).catch((err: unknown) => o.log?.('the servers the AI keys are for could not be written', err)),
    );
    return writing;
  };
  const current = (provider: BoundKeyProvider, key: string) => {
    const b = bindings[provider];
    return b && b.id === tokenId(key) ? b : null;
  };
  return {
    load,
    async bind(provider, key, origin) {
      await load();
      const id = tokenId(key);
      if (origin === null) {
        // The same key saved again without an endpoint keeps its binding; another key starts unbound.
        if (bindings[provider]?.id === id) return;
        await save(Object.fromEntries(Object.entries(bindings).filter(([p]) => p !== provider)));
        return;
      }
      await save({ ...bindings, [provider]: { id, origin } });
    },
    async keyFor(provider, key, origin) {
      if (key === null) return null;
      await load();
      const b = current(provider, key);
      if (b) return b.origin === origin ? key : null;
      await save({ ...bindings, [provider]: { id: tokenId(key), origin } });
      return key;
    },
    async boundTo(provider, key) {
      if (key === null) return null;
      await load();
      return current(provider, key)?.origin ?? null;
    },
    async forget(provider) {
      await load();
      if (bindings[provider]) await save(Object.fromEntries(Object.entries(bindings).filter(([p]) => p !== provider)));
    },
  };
}
