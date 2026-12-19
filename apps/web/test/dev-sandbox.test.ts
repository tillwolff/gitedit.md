import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error -- a Node script without types (scripts/dev.mjs)
import { builtFor, devSandboxPlan } from '../scripts/dev.mjs';

describe('pnpm dev:webapp with a sandbox origin (D-60)', () => {
  it('builds a sandbox for the dev server on localhost, another site than the app on 127.0.0.1', () => {
    expect(devSandboxPlan({})).toEqual({ kind: 'build', appOrigin: 'http://127.0.0.1:5320', sandboxPort: 5321, sandboxOrigin: 'http://localhost:5321' });
    expect(devSandboxPlan({ GITEDIT_WEBAPP_PORT: '5330', GITEDIT_DEV_SANDBOX_PORT: '5331', GITEDIT_DEV_SANDBOX: 'reuse' })).toEqual({
      kind: 'reuse',
      appOrigin: 'http://127.0.0.1:5330',
      sandboxPort: 5331,
      sandboxOrigin: 'http://localhost:5331',
    });
  });

  it('frames a sandbox the developer serves, or none', () => {
    expect(devSandboxPlan({ VITE_SANDBOX_ORIGIN: 'http://localhost:9000' })).toMatchObject({ kind: 'external', sandboxOrigin: 'http://localhost:9000' });
    expect(devSandboxPlan({ GITEDIT_DEV_SANDBOX: 'off', VITE_SANDBOX_ORIGIN: 'http://localhost:9000' })).toEqual({
      kind: 'none',
      appOrigin: 'http://127.0.0.1:5320',
    });
  });

  it('refuses an unknown mode, a port that is none and a sandbox port that is the app port', () => {
    expect(() => devSandboxPlan({ GITEDIT_DEV_SANDBOX: 'yes' })).toThrow(/off, reuse or build/);
    expect(() => devSandboxPlan({ GITEDIT_DEV_SANDBOX_PORT: '5320' })).toThrow(/GITEDIT_DEV_SANDBOX_PORT/);
    expect(() => devSandboxPlan({ GITEDIT_DEV_SANDBOX_PORT: 'x' })).toThrow(/GITEDIT_DEV_SANDBOX_PORT/);
    expect(() => devSandboxPlan({ GITEDIT_DEV_SANDBOX_PORT: '70000' })).toThrow(/GITEDIT_DEV_SANDBOX_PORT/);
    expect(() => devSandboxPlan({ GITEDIT_WEBAPP_PORT: 'x' })).toThrow(/GITEDIT_WEBAPP_PORT/);
  });

  describe('reusing the last build', () => {
    let dir = '';
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('only when its sandbox.json names exactly the app origins', () => {
      dir = mkdtempSync(join(tmpdir(), 'ge-dev-sandbox-'));
      expect(builtFor(dir, ['http://127.0.0.1:5320'])).toBe(false);
      writeFileSync(join(dir, 'sandbox.json'), JSON.stringify({ appOrigins: ['http://127.0.0.1:5320'], drawioVersion: '1' }));
      expect(builtFor(dir, ['http://127.0.0.1:5320'])).toBe(true);
      expect(builtFor(dir, ['http://127.0.0.1:5330'])).toBe(false);
      expect(builtFor(dir, ['http://127.0.0.1:5320', 'https://web.example'])).toBe(false);
      writeFileSync(join(dir, 'sandbox.json'), '{');
      expect(builtFor(dir, ['http://127.0.0.1:5320'])).toBe(false);
    });
  });
});
