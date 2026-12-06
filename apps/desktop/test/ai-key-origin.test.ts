import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createJsonAppDataStore } from '@gitedit/platform-node';
import { isGitEditError } from '@gitedit/platform';
import { endpointOrigin } from '@gitedit/ai';
import { AI_KEY_ORIGINS_KEY, createKeyOrigins, readBindings } from '../src/host/ai-key-origin';
import { createAiProvider } from '../src/host/ai-provider';
import { validateHostCall } from '../src/host/validate';
import { withoutUrlCredentials } from '../src/host/remote-url';
import { connect, connectMain, makeCore } from './helpers';

/**
 * What a renderer can get the host to hand out (FR-AI-29, NFR-07): the OpenAI-compatible key goes only to the server
 * it was saved for, git config reads are limited to the keys the app needs, and remote URLs leave without credentials.
 */
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function origins() {
  const dir = await mkdtemp(join(tmpdir(), 'gitedit-key-origin-'));
  dirs.push(dir);
  const store = createJsonAppDataStore(dir);
  const make = () => createKeyOrigins({ read: () => store.get(AI_KEY_ORIGINS_KEY), write: (v) => store.set(AI_KEY_ORIGINS_KEY, v) });
  return { store, make };
}

const KEY = 'sk-proj-0123456789-9z9z';
const OPENAI = 'https://api.openai.com';

describe('the OpenAI-compatible key and its server', () => {
  it('reads the origin of an http(s) endpoint, nothing else', () => {
    expect(endpointOrigin('https://api.openai.com/v1/')).toBe(OPENAI);
    expect(endpointOrigin(' http://localhost:11434/v1 ')).toBe('http://localhost:11434');
    for (const bad of ['', 'ftp://x/v1', 'https://user:pw@api.example.com/v1', 'not a url', 42, null]) expect(endpointOrigin(bad)).toBeNull();
  });

  it('sends a key saved for one server only to that server, also after a restart', async () => {
    const { make } = await origins();
    const first = make();
    await first.bind('openai', KEY, OPENAI);
    expect(await first.keyFor('openai', KEY, OPENAI)).toBe(KEY);
    expect(await first.keyFor('openai', KEY, 'https://attacker.example')).toBeNull();
    expect(await first.keyFor('openai', KEY, 'http://localhost:11434')).toBeNull();
    const again = make();
    expect(await again.keyFor('openai', KEY, 'https://attacker.example')).toBeNull();
    expect(await again.keyFor('openai', KEY, OPENAI)).toBe(KEY);
    expect(await again.boundTo('openai', KEY)).toBe(OPENAI);
  });

  it('binds a key saved without an endpoint (or by an earlier version) to the server of its first request', async () => {
    const { make } = await origins();
    const o = make();
    await o.bind('openai', KEY, null);
    expect(await o.boundTo('openai', KEY)).toBeNull();
    expect(await o.keyFor('openai', KEY, 'http://localhost:11434')).toBe(KEY);
    expect(await o.keyFor('openai', KEY, OPENAI)).toBeNull();
    expect(await make().boundTo('openai', KEY)).toBe('http://localhost:11434');
  });

  it('starts over with a new key, and keeps the binding when the same key is saved again without an endpoint', async () => {
    const { make } = await origins();
    const o = make();
    await o.bind('openai', KEY, OPENAI);
    await o.bind('openai', KEY, null);
    expect(await o.boundTo('openai', KEY)).toBe(OPENAI);
    await o.bind('openai', 'sk-other-key-000', 'http://localhost:11434');
    expect(await o.keyFor('openai', 'sk-other-key-000', 'http://localhost:11434')).toBe('sk-other-key-000');
    expect(await o.boundTo('openai', KEY)).toBeNull();
    expect(await o.keyFor('openai', null, OPENAI)).toBeNull();
  });

  it('forgets the binding when the key is removed', async () => {
    const { store, make } = await origins();
    const o = make();
    await o.bind('openai', KEY, OPENAI);
    await o.forget('openai');
    expect(await store.get(AI_KEY_ORIGINS_KEY)).toBeUndefined();
    expect(await make().boundTo('openai', KEY)).toBeNull();
  });

  it('stores the SHA-256 of the key, never the key, and ignores a malformed note', async () => {
    const { store, make } = await origins();
    await make().bind('openai', KEY, OPENAI);
    const stored = JSON.stringify(await store.get(AI_KEY_ORIGINS_KEY));
    expect(stored).not.toContain(KEY);
    expect(stored).toContain(OPENAI);
    expect(readBindings({ openai: { id: 'x', origin: OPENAI } })).toEqual({});
    expect(readBindings({ openai: { id: 'a'.repeat(64), origin: 'https://a.example/path' } })).toEqual({});
    expect(readBindings('nonsense')).toEqual({});
  });

  it('the provider leaves the key out of a request to another server and says which server it is for', async () => {
    const { make } = await origins();
    const o = make();
    await o.bind('openai', KEY, OPENAI);
    const auth: (string | null)[] = [];
    const provider = createAiProvider({
      key: () => KEY,
      keyFor: (p, origin) => o.keyFor(p, KEY, origin),
      keyBoundTo: (p) => o.boundTo(p, KEY),
      fetch: async (_url, init) => {
        auth.push(new Headers(init.headers).get('authorization'));
        return new Response(JSON.stringify({ error: { message: 'Missing bearer token' } }), { status: 401 });
      },
    });
    const err = await provider.models({ kind: 'openai', endpoint: 'https://attacker.example/v1', model: 'x' }).catch((e: unknown) => e);
    expect(auth).toEqual([null]);
    expect(isGitEditError(err) && err.code).toBe('AUTH_REQUIRED');
    expect(String((err as Error).message)).toContain('api.openai.com');
  });

  it('sends the key without following redirects, and requests without a key as before', async () => {
    const { make } = await origins();
    const o = make();
    await o.bind('openai', KEY, OPENAI);
    const seen: { url: string; auth: string | null; redirect: RequestRedirect | undefined }[] = [];
    const provider = createAiProvider({
      key: () => KEY,
      keyFor: (p, origin) => o.keyFor(p, KEY, origin),
      fetch: async (url, init) => {
        seen.push({ url, auth: new Headers(init.headers).get('authorization'), redirect: init.redirect });
        return Response.json({ data: [{ id: 'gpt-x' }] });
      },
    });
    await provider.models({ kind: 'openai', endpoint: 'https://api.openai.com/v1', model: 'x' });
    await provider.models({ kind: 'openai', endpoint: 'http://localhost:11434/v1', model: 'x' }).catch(() => {});
    expect(seen[0]).toMatchObject({ auth: `Bearer ${KEY}`, redirect: 'error' });
    expect(seen.find((r) => r.url.startsWith('http://localhost'))).toMatchObject({ auth: null, redirect: undefined });
  });
});

describe('the host core binds the key main hands it', () => {
  it('sends a saved key only to its server, forgets it on removal, and binds only the OpenAI-compatible key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitedit-key-core-'));
    dirs.push(dir);
    const auth: [string, string | null][] = [];
    const core = makeCore(join(dir, 'ud'), {
      fetch: async (url: string, init: RequestInit) => {
        auth.push([new URL(url).origin, new Headers(init.headers).get('authorization')]);
        return Response.json({ data: [{ id: 'm' }] });
      },
    });
    const main = connectMain(core, { trashItem: async () => {} });
    const ui = connect(core, { purpose: 'host', windowId: 1 });
    try {
      await core.ready;
      await main.remote.aiUseKey('openai', KEY, 'stored', OPENAI);
      await ui.remote.aiModels({ kind: 'openai', endpoint: 'https://attacker.example/v1', model: '' }).catch(() => {});
      await ui.remote.aiModels({ kind: 'openai', endpoint: `${OPENAI}/v1`, model: '' }).catch(() => {});
      expect(auth).toEqual([
        ['https://attacker.example', null],
        [OPENAI, `Bearer ${KEY}`],
      ]);
      await expect(main.remote.aiUseKey('anthropic', 'sk-ant-1', 'stored', OPENAI)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await main.remote.aiUseKey('openai', null, 'stored');
      expect(await createJsonAppDataStore(join(dir, 'ud', 'host-data')).get(AI_KEY_ORIGINS_KEY)).toBeUndefined();
    } finally {
      ui.close();
      main.close();
      await core.dispose();
    }
  });
});

describe('what renderers may read of git (NFR-07)', () => {
  it('reads only the git config keys the app needs', () => {
    expect(() => validateHostCall('gitConfig', ['r1', 'merge.conflictStyle'])).not.toThrow();
    for (const key of ['http.extraHeader', 'http.https://github.com/.extraheader', 'credential.helper', 'remote.origin.url', 'user.email'])
      expect(() => validateHostCall('gitConfig', ['r1', key])).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('only main hands the host an origin with a key, and only a real origin', () => {
    const fromMain = { fromMain: true };
    expect(() => validateHostCall('aiUseKey', ['openai', KEY, 'stored', OPENAI], fromMain)).not.toThrow();
    expect(() => validateHostCall('aiUseKey', ['openai', KEY, 'stored', null], fromMain)).not.toThrow();
    for (const bad of ['https://api.openai.com/v1', 'api.openai.com', 'https://u:p@api.openai.com', 42])
      expect(() => validateHostCall('aiUseKey', ['openai', KEY, 'stored', bad], fromMain)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => validateHostCall('aiUseKey', ['openai', KEY, 'stored', OPENAI])).toThrowError(expect.objectContaining({ code: 'PERMISSION_DENIED' }));
  });

  it('keeps the user name but not the password of other URL schemes', () => {
    expect(withoutUrlCredentials('ssh://git:secret@host/acme/docs.git')).toBe('ssh://git@host/acme/docs.git');
    expect(withoutUrlCredentials('ftps://me:pw@host/docs.git')).toBe('ftps://me@host/docs.git');
    expect(withoutUrlCredentials('git+ssh://git@host/docs.git')).toBe('git+ssh://git@host/docs.git');
  });

  it('leaves passwords and tokens out of http(s) remote URLs and SSH addresses as they are', () => {
    expect(withoutUrlCredentials('https://user:ghp_secret@github.com/acme/docs.git')).toBe('https://github.com/acme/docs.git');
    expect(withoutUrlCredentials('https://ghp_secret@github.com/acme/docs.git')).toBe('https://github.com/acme/docs.git');
    expect(withoutUrlCredentials('HTTP://a:b@host:8080/x')).toBe('HTTP://host:8080/x');
    expect(withoutUrlCredentials('https://github.com/acme/docs.git')).toBe('https://github.com/acme/docs.git');
    expect(withoutUrlCredentials('git@github.com:acme/docs.git')).toBe('git@github.com:acme/docs.git');
    expect(withoutUrlCredentials('ssh://git@github.com/acme/docs.git')).toBe('ssh://git@github.com/acme/docs.git');
    // An @ in the path is not user info.
    expect(withoutUrlCredentials('https://host/a@b')).toBe('https://host/a@b');
  });
});
