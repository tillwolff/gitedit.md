import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitEditError } from '@gitedit/platform';
import type { AiKeyProviderWire, AiKeyStateWire } from '@gitedit/platform-electron';
import { keyHint } from '../shared/constants';

/**
 * The AI providers' API keys (FR-AI-29, D-42) in main, one per key provider: encrypted with the OS keychain (Electron
 * `safeStorage`: DPAPI on Windows, the Keychain on macOS, libsecret/kwallet on Linux) in
 * `<userData>/ai/keys/<provider>.bin`, decrypted only to hand them to the host, which alone sends requests with them.
 * GitHub Copilot's (`copilot.bin`) is the fine-grained GitHub token a user can enter instead of signing in (D-42).
 * Renderers get the state and a hint, never a key. Where the keychain is not usable (Linux without a secret service:
 * `basic_text`), a key is kept in memory for this run only and its state says `session`.
 *
 * The one key of versions with one provider (`<userData>/ai/key.bin`) moves to the provider those versions' settings
 * name (`ai.provider`), which is the provider this version turns on for them (`normalizeAiSettings`), the first time
 * the keys are read. Settings this version saved since (the key stays where it is while no keychain is usable) name
 * no provider but carry that choice in `ai.providers`: the key goes to the one key provider turned on there. Only
 * without either does the key itself decide: Anthropic for an Anthropic key (`sk-ant-…`), else the OpenAI-compatible
 * endpoint. A key the user removes, or replaces for one run only, while no keychain is usable stays removed: the old key
 * is not moved to that provider later (`keys/<provider>.removed`).
 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
}

export interface AiKeyStore {
  /** Reads the stored keys and hands each to the host (app start, host restart). */
  load(): Promise<void>;
  state(provider: AiKeyProviderWire): Promise<AiKeyStateWire>;
  /**
   * Saves `key`; `origin`: the OpenAI-compatible endpoint's origin it is for (`null`: none entered yet), handed to the
   * host with it so that the host sends the key to no other server (`host/ai-key-origin.ts`).
   */
  set(provider: AiKeyProviderWire, key: string, origin?: string | null): Promise<AiKeyStateWire>;
  remove(provider: AiKeyProviderWire): Promise<AiKeyStateWire>;
}

const MAX_KEY = 512;
const PROVIDERS: readonly AiKeyProviderWire[] = ['anthropic', 'openai', 'copilot'];
/** The providers with an API key: where the one key of versions with one provider can go (GitHub Copilot's is a token). */
const API_KEY_PROVIDERS: readonly AiKeyProviderWire[] = ['anthropic', 'openai'];

export function createAiKeyStore(o: {
  /** `<userData>/ai`. */
  readonly dir: string;
  /**
   * The user settings the renderer stores, `<userData>/app-data/kv/settings.json` (app data key `settings`): their
   * provider ({@link legacyProvider}) decides where the one key of versions with one provider goes. Read only for that
   * move.
   */
  readonly settingsFile?: string;
  readonly safeStorage: SafeStorageLike;
  readonly toHost: (provider: AiKeyProviderWire, key: string | null, status: 'stored' | 'session', origin?: string | null) => Promise<void>;
  readonly log?: (message: string, err?: unknown) => void;
}): AiKeyStore {
  const keys = new Map<AiKeyProviderWire, { value: string; status: 'stored' | 'session' }>();
  let loaded: Promise<void> | null = null;
  const fileOf = (provider: AiKeyProviderWire) => join(o.dir, 'keys', `${provider}.bin`);

  const secure = () => {
    if (!o.safeStorage.isEncryptionAvailable()) return false;
    // Linux without a secret service falls back to a hard-coded password: not a keychain.
    return o.safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
  };
  const view = (provider: AiKeyProviderWire): AiKeyStateWire => {
    const k = keys.get(provider);
    return { status: k ? k.status : 'none', hint: keyHint(k?.value ?? null) };
  };
  const toHost = (provider: AiKeyProviderWire, origin?: string | null) => {
    const k = keys.get(provider);
    return origin === undefined
      ? o.toHost(provider, k?.value ?? null, k?.status ?? 'stored')
      : o.toHost(provider, k?.value ?? null, k?.status ?? 'stored', origin);
  };
  const write = async (provider: AiKeyProviderWire, key: string) => {
    await mkdir(join(o.dir, 'keys'), { recursive: true, mode: 0o700 });
    await writeFile(fileOf(provider), o.safeStorage.encryptString(key), { mode: 0o600 });
  };

  const legacyFile = join(o.dir, 'key.bin');
  const exists = (path: string) =>
    readFile(path).then(
      () => true,
      () => false,
    );
  /** The user removed the provider's key, or entered one for this run only, while the old key could not be moved yet. */
  const removedOf = (provider: AiKeyProviderWire) => join(o.dir, 'keys', `${provider}.removed`);
  /**
   * Keeps the key of versions with one provider from coming back for `provider` once a keychain is usable: it stays in
   * `key.bin` while none is (the provider it goes to is known only once it can be read), so the user's choice for the
   * provider is written down next to the keys, where {@link migrate} finds it.
   */
  const supersedeLegacy = async (provider: AiKeyProviderWire) => {
    if (!API_KEY_PROVIDERS.includes(provider) || !(await exists(legacyFile))) return;
    await mkdir(join(o.dir, 'keys'), { recursive: true, mode: 0o700 });
    await writeFile(removedOf(provider), '', { mode: 0o600 });
  };

  /**
   * The key of versions with one provider, moved to its provider (kept where it is when it can not be read); dropped
   * when the provider has a key of its own, or the user removed or replaced its key since.
   */
  const migrate = async () => {
    let bytes: Buffer;
    try {
      bytes = await readFile(legacyFile);
    } catch {
      return;
    }
    if (!secure()) return;
    const key = o.safeStorage.decryptString(bytes);
    const provider: AiKeyProviderWire = (await legacyProvider(o.settingsFile)) ?? (key.startsWith('sk-ant-') ? 'anthropic' : 'openai');
    if (!(await exists(fileOf(provider))) && !(await exists(removedOf(provider)))) await write(provider, key);
    await rm(legacyFile, { force: true });
    for (const p of API_KEY_PROVIDERS) await rm(removedOf(p), { force: true });
  };

  const load = (): Promise<void> => {
    loaded ??= (async () => {
      await migrate().catch((err: unknown) => o.log?.('the AI key of the earlier version could not be moved', err));
      for (const provider of PROVIDERS) {
        try {
          const bytes = await readFile(fileOf(provider));
          if (secure()) keys.set(provider, { value: o.safeStorage.decryptString(bytes), status: 'stored' });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') o.log?.(`the stored ${provider} AI key could not be read`, err);
        }
        await toHost(provider).catch((err: unknown) => o.log?.('an AI key could not be handed to the host', err));
      }
    })();
    return loaded;
  };

  return {
    load: () => {
      loaded = null;
      return load();
    },
    async state(provider) {
      await load();
      return view(provider);
    },
    async set(provider, next, origin) {
      await load();
      const k = next.trim();
      if (!k || k.length > MAX_KEY || /\s/.test(k)) throw new GitEditError('INVALID_ARGUMENT', 'Enter the API key as one word, without spaces.');
      if (secure()) {
        await write(provider, k);
        keys.set(provider, { value: k, status: 'stored' });
      } else {
        await rm(fileOf(provider), { force: true });
        await supersedeLegacy(provider);
        keys.set(provider, { value: k, status: 'session' });
      }
      await toHost(provider, provider === 'openai' ? (origin ?? null) : undefined);
      return view(provider);
    },
    async remove(provider) {
      await load();
      await rm(fileOf(provider), { force: true });
      await supersedeLegacy(provider);
      keys.delete(provider);
      await toHost(provider);
      return view(provider);
    },
  };
}

/**
 * The file of the user settings the renderer stores: app data key `settings` (`SETTINGS_KEY` in
 * packages/app/src/services/real/context.ts) in the host's app data store under `<userData>/app-data`
 * (`createJsonAppDataStore`, one `kv/<key>.json` per key).
 */
export function settingsFileIn(userDataDir: string): string {
  return join(userDataDir, 'app-data', 'kv', 'settings.json');
}

/**
 * The key provider the one key of versions with one provider goes to by the stored settings: the provider settings of
 * those versions name (`ai.provider`: `anthropic` or `openai`), else, in settings this version saved (no `provider`),
 * the one key provider turned on in `ai.providers` (which `normalizeAiSettings` sets from the old `provider`). `null`
 * when neither says: no settings, both or neither key provider on, or a file that can not be read.
 */
export async function legacyProvider(settingsFile: string | undefined): Promise<AiKeyProviderWire | null> {
  if (!settingsFile) return null;
  try {
    const settings = JSON.parse(await readFile(settingsFile, 'utf8')) as {
      ai?: { provider?: unknown; providers?: Record<string, unknown> | null } | null;
    } | null;
    const ai = settings?.ai;
    const provider = ai?.provider;
    if (provider === 'anthropic' || provider === 'openai') return provider;
    const on = API_KEY_PROVIDERS.filter((p) => ai?.providers?.[p] === true);
    return on.length === 1 ? (on[0] ?? null) : null;
  } catch {
    return null;
  }
}
