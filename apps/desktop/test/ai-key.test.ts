import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createJsonAppDataStore } from '@gitedit/platform-node';
import { createAiKeyStore, legacyProvider, settingsFileIn, type SafeStorageLike } from '../src/main/ai-key';

/** The AI providers' keys in main (FR-AI-29, D-42): one per key provider, the earlier single key moved to its provider. */
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A keychain that "encrypts" by reversing (enough to see that nothing is stored in clear). */
function keychain(backend = 'gnome_libsecret'): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from([...plain].toReversed().join(''), 'utf8'),
    decryptString: (enc) => [...enc.toString('utf8')].toReversed().join(''),
    getSelectedStorageBackend: () => backend,
  };
}

/** A key store in a fresh `<userData>`; `settings` are stored the way the renderer stores them (app data key `settings`). */
async function store(o: { readonly safeStorage?: SafeStorageLike; readonly legacy?: string; readonly settings?: unknown } = {}) {
  const userData = await mkdtemp(join(tmpdir(), 'gitedit-ai-key-'));
  dirs.push(userData);
  const dir = join(userData, 'ai');
  await mkdir(dir, { recursive: true });
  const safeStorage = o.safeStorage ?? keychain();
  if (o.legacy !== undefined) await writeFile(join(dir, 'key.bin'), safeStorage.encryptString(o.legacy));
  if (o.settings !== undefined) await createJsonAppDataStore(join(userData, 'app-data')).set('settings', o.settings);
  const toHost: (string | null)[][] = [];
  const keys = createAiKeyStore({
    dir,
    settingsFile: settingsFileIn(userData),
    safeStorage,
    toHost: async (p, k, s, origin) => void toHost.push(origin === undefined ? [p, k, s] : [p, k, s, origin]),
  });
  return { dir, userData, keys, toHost };
}

describe('AI key store', () => {
  it('keeps one key per provider, encrypted, and hands each to the host', async () => {
    const { dir, keys, toHost } = await store();
    expect(await keys.state('anthropic')).toEqual({ status: 'none', hint: null });
    await keys.set('anthropic', 'sk-ant-api03-abcdef-4f2a');
    await keys.set('openai', 'sk-proj-0123456789-9z9z');
    expect((await keys.state('anthropic')).status).toBe('stored');
    expect((await keys.state('openai')).status).toBe('stored');
    const file = await readFile(join(dir, 'keys', 'anthropic.bin'), 'utf8');
    expect(file).not.toContain('sk-ant');
    // The OpenAI-compatible key goes with the server it is for (`null`: none named yet), the others without one.
    expect(toHost.at(-2)).toEqual(['anthropic', 'sk-ant-api03-abcdef-4f2a', 'stored']);
    expect(toHost.at(-1)).toEqual(['openai', 'sk-proj-0123456789-9z9z', 'stored', null]);
    await keys.set('openai', 'sk-proj-0123456789-9z9z', 'https://api.openai.com');
    expect(toHost.at(-1)).toEqual(['openai', 'sk-proj-0123456789-9z9z', 'stored', 'https://api.openai.com']);
    await keys.remove('anthropic');
    expect((await keys.state('anthropic')).status).toBe('none');
    expect((await keys.state('openai')).status).toBe('stored');
    expect(toHost.at(-1)).toEqual(['anthropic', null, 'stored']);
  });

  it("keeps GitHub Copilot's token like a key, hands it to the host at start, and never moves the old key to it (D-42)", async () => {
    const first = await store();
    await first.keys.set('copilot', 'github_pat_11ABCDEFG0123456789_tokenvalue9z9z');
    expect(await first.keys.state('copilot')).toEqual({ status: 'stored', hint: 'github_pat_…9z9z' });
    expect(await readFile(join(first.dir, 'keys', 'copilot.bin'), 'utf8')).not.toContain('github_pat_');
    // The next start reads it again and hands it over with the API keys.
    const again = createAiKeyStore({ dir: first.dir, safeStorage: keychain(), toHost: async (p, k, s) => void first.toHost.push([p, k, s]) });
    first.toHost.length = 0;
    await again.load();
    expect(first.toHost).toContainEqual(['copilot', 'github_pat_11ABCDEFG0123456789_tokenvalue9z9z', 'stored']);
    // GitHub Copilot turned on next to one key provider: the old key still goes to that provider.
    const old = await store({ legacy: 'my-proxy-key-7777', settings: { ai: { providers: { openai: true, copilot: true } } } });
    await old.keys.load();
    expect((await old.keys.state('openai')).status).toBe('stored');
    expect((await old.keys.state('copilot')).status).toBe('none');
  });

  it('moves the key of the one-provider versions to its provider', async () => {
    const anthropic = await store({ legacy: 'sk-ant-api03-old-key-1111' });
    await anthropic.keys.load();
    expect((await anthropic.keys.state('anthropic')).status).toBe('stored');
    expect((await anthropic.keys.state('openai')).status).toBe('none');
    await expect(stat(join(anthropic.dir, 'key.bin'))).rejects.toThrow(/ENOENT/);
    expect(anthropic.toHost).toContainEqual(['anthropic', 'sk-ant-api03-old-key-1111', 'stored']);

    const openai = await store({ legacy: 'sk-proj-old-2222' });
    await openai.keys.load();
    expect((await openai.keys.state('openai')).status).toBe('stored');
    expect((await openai.keys.state('anthropic')).status).toBe('none');
  });

  it('moves the old key to the provider the old settings name, and goes by the key only without one', async () => {
    // An Anthropic key used with Anthropic's OpenAI-compatible endpoint: the settings turn the OpenAI-compatible
    // provider on (normalizeAiSettings), so the key goes there, not to Anthropic, which stays off.
    const compatible = await store({
      legacy: 'sk-ant-api03-compatible-3333',
      settings: { theme: 'system', ai: { enabled: true, provider: 'openai', endpoint: 'https://api.anthropic.com/v1/', model: 'claude-x' } },
    });
    await compatible.keys.load();
    expect(await compatible.keys.state('openai')).toMatchObject({ status: 'stored' });
    expect(await compatible.keys.state('anthropic')).toEqual({ status: 'none', hint: null });
    expect(compatible.toHost).toContainEqual(['openai', 'sk-ant-api03-compatible-3333', 'stored']);
    await expect(stat(join(compatible.dir, 'key.bin'))).rejects.toThrow(/ENOENT/);

    const anthropic = await store({ legacy: 'my-proxy-key-4444', settings: { ai: { provider: 'anthropic', model: 'claude-x' } } });
    await anthropic.keys.load();
    expect((await anthropic.keys.state('anthropic')).status).toBe('stored');
    expect((await anthropic.keys.state('openai')).status).toBe('none');

    // Damaged settings name no provider: the key decides.
    const damaged = await store({ legacy: 'sk-proj-damaged-6666' });
    await mkdir(join(damaged.userData, 'app-data', 'kv'), { recursive: true });
    await writeFile(settingsFileIn(damaged.userData), '{"ai": {"provider": "openai"');
    await damaged.keys.load();
    expect((await damaged.keys.state('openai')).status).toBe('stored');
  });

  it('moves an old key that outlived settings this version saved to the one key provider they turn on', async () => {
    // The keychain was not usable at the first start, so `key.bin` stayed; this version then saved its settings, which
    // carry the old `provider` as `providers` (normalizeAiSettings) and no `provider`. The key goes to the provider that
    // is on, not by its `sk-ant-` prefix to Anthropic, which is off.
    const saved = (providers: Record<string, boolean>) => ({
      theme: 'system',
      ai: { enabled: true, providers, endpoint: 'https://api.anthropic.com/v1/', model: { provider: 'openai', id: 'claude-x' } },
    });
    const current = await store({ legacy: 'sk-ant-api03-current-5555', settings: saved({ anthropic: false, openai: true, copilot: false, codex: false }) });
    await current.keys.load();
    expect(await current.keys.state('openai')).toMatchObject({ status: 'stored' });
    expect(await current.keys.state('anthropic')).toEqual({ status: 'none', hint: null });
    await expect(stat(join(current.dir, 'key.bin'))).rejects.toThrow(/ENOENT/);

    const anthropicOn = await store({ legacy: 'my-proxy-key-7777', settings: saved({ anthropic: true, openai: false, copilot: true, codex: false }) });
    await anthropicOn.keys.load();
    expect((await anthropicOn.keys.state('anthropic')).status).toBe('stored');
    expect((await anthropicOn.keys.state('openai')).status).toBe('none');

    // Both key providers on, or neither (an account provider only): the settings do not say, so the key decides.
    const both = await store({ legacy: 'sk-ant-api03-both-8888', settings: saved({ anthropic: true, openai: true, copilot: false, codex: false }) });
    await both.keys.load();
    expect((await both.keys.state('anthropic')).status).toBe('stored');
    expect((await both.keys.state('openai')).status).toBe('none');
    const neither = await store({ legacy: 'sk-proj-neither-9999', settings: saved({ anthropic: false, openai: false, copilot: true, codex: false }) });
    await neither.keys.load();
    expect((await neither.keys.state('openai')).status).toBe('stored');
    expect((await neither.keys.state('anthropic')).status).toBe('none');
  });

  it("reads the old provider from the file the host's app data store keeps the settings in", async () => {
    const userData = await mkdtemp(join(tmpdir(), 'gitedit-ai-settings-'));
    dirs.push(userData);
    expect(await legacyProvider(settingsFileIn(userData))).toBeNull();
    await createJsonAppDataStore(join(userData, 'app-data')).set('settings', { ai: { provider: 'openai' } });
    expect(await legacyProvider(settingsFileIn(userData))).toBe('openai');
    // The old `provider` wins over `providers`; without it, the one key provider turned on.
    await createJsonAppDataStore(join(userData, 'app-data')).set('settings', { ai: { provider: 'anthropic', providers: { anthropic: false, openai: true } } });
    expect(await legacyProvider(settingsFileIn(userData))).toBe('anthropic');
    await createJsonAppDataStore(join(userData, 'app-data')).set('settings', { ai: { providers: { anthropic: false, openai: true, codex: true } } });
    expect(await legacyProvider(settingsFileIn(userData))).toBe('openai');
    for (const other of [
      { ai: { provider: 'copilot' } },
      { ai: null },
      { ai: { provider: 7 } },
      { ai: { providers: { anthropic: true, openai: true } } },
      { ai: { providers: { anthropic: false, openai: false, copilot: true } } },
      { ai: { providers: { anthropic: 'yes', openai: 1 } } },
      { ai: { providers: null } },
      { ai: { providers: ['anthropic'] } },
      { ai: 'openai' },
      null,
      'openai',
      [],
    ]) {
      await createJsonAppDataStore(join(userData, 'app-data')).set('settings', other);
      expect(await legacyProvider(settingsFileIn(userData))).toBeNull();
    }
    expect(await legacyProvider(undefined)).toBeNull();
  });

  it('does not overwrite a provider key with the old one, and keeps keys for the run only without a keychain', async () => {
    const both = await store({ legacy: 'sk-ant-api03-old' });
    await mkdir(join(both.dir, 'keys'), { recursive: true });
    await writeFile(join(both.dir, 'keys', 'anthropic.bin'), keychain().encryptString('sk-ant-api03-new'));
    await both.keys.load();
    expect(both.toHost).toContainEqual(['anthropic', 'sk-ant-api03-new', 'stored']);

    const plain = await store({ safeStorage: keychain('basic_text') });
    expect((await plain.keys.set('anthropic', 'sk-ant-api03-run-only')).status).toBe('session');
    await expect(stat(join(plain.dir, 'keys', 'anthropic.bin'))).rejects.toThrow(/ENOENT/);
  });

  it('keeps a key removed without a keychain removed: the old key does not come back once the keychain works', async () => {
    // Regression: the first start of this version had no usable keychain, so the old `key.bin` stayed; the user entered
    // a key for that run only and removed it again. The next start with a keychain moved the old key in and sent it.
    let backend = 'basic_text';
    const safeStorage: SafeStorageLike = { ...keychain(), getSelectedStorageBackend: () => backend };
    const first = await store({ safeStorage, legacy: 'sk-ant-api03-old-1111', settings: { ai: { provider: 'anthropic' } } });
    await first.keys.load();
    expect(await first.keys.state('anthropic')).toEqual({ status: 'none', hint: null });
    expect((await first.keys.set('anthropic', 'sk-ant-api03-run-only-2222')).status).toBe('session');
    expect((await first.keys.remove('anthropic')).status).toBe('none');
    // An OpenAI-compatible key entered meanwhile says nothing about the old Anthropic key.
    await first.keys.set('openai', 'sk-proj-run-only-3333');
    backend = 'gnome_libsecret';
    const toHost: [string, string | null, string][] = [];
    const next = createAiKeyStore({
      dir: first.dir,
      settingsFile: settingsFileIn(first.userData),
      safeStorage,
      toHost: async (p, k, s) => void toHost.push([p, k, s]),
    });
    await next.load();
    expect(await next.state('anthropic')).toEqual({ status: 'none', hint: null });
    expect(toHost).toContainEqual(['anthropic', null, 'stored']);
    expect(toHost.some(([, k]) => k === 'sk-ant-api03-old-1111')).toBe(false);
    await expect(stat(join(first.dir, 'key.bin'))).rejects.toThrow(/ENOENT/);
    await expect(stat(join(first.dir, 'keys', 'anthropic.removed'))).rejects.toThrow(/ENOENT/);

    // Removing another provider's key leaves the old key to its own provider.
    backend = 'basic_text';
    const other = await store({ safeStorage, legacy: 'sk-ant-api03-old-4444', settings: { ai: { provider: 'anthropic' } } });
    await other.keys.remove('openai');
    backend = 'gnome_libsecret';
    const later = createAiKeyStore({ dir: other.dir, settingsFile: settingsFileIn(other.userData), safeStorage, toHost: async () => {} });
    expect(await later.state('anthropic')).toMatchObject({ status: 'stored', hint: 'sk-ant-…4444' });
  });

  it('refuses a key with spaces', async () => {
    const { keys } = await store();
    await expect(keys.set('anthropic', 'sk ant')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
