import { afterEach, describe, expect, it } from 'vitest';
import type { AccountStatus } from '@gitedit/platform';
import type { RealAccountsApi } from '../../src/services/real/deps';
import { createHarness, eventually, type Harness } from './harness';

/**
 * The GitHub sign-in in two windows (FR-REPO-03). The account is one per app (main keeps it, the host pushes with it),
 * but each window read it once at start and changed its copy only on its own sign-in or sign-out. Regression: after a
 * sign-out in one window, the other still showed "Signed in as …, GitEdit.md uses this account to push", and a
 * sign-in in one window left the other offering "Sign in to GitHub". Every window now follows main's
 * `account-changed` event.
 */
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

/** Main's one GitHub account and its `account-changed` event; `window()` is one window's connection to it. */
function main() {
  let status: AccountStatus = { provider: 'github', state: 'signed-out' };
  const listeners = new Set<(s: AccountStatus) => void>();
  const change = (next: AccountStatus) => {
    status = next;
    for (const l of listeners) l(next);
  };
  const window = (): RealAccountsApi => ({
    status: async () => status,
    async signIn(_provider, o) {
      if (o?.token !== 'ghp_valid') throw new Error('GitHub did not accept this token.');
      change({ provider: 'github', state: 'signed-in', login: 'maria-keller', method: 'pat' });
      return status;
    },
    async signOut() {
      change({ provider: 'github', state: 'signed-out' });
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return { window };
}

async function windowOf(m: ReturnType<typeof main>): Promise<Harness> {
  const h = await createHarness({ 'docs/index.md': '# Docs\n' }, { deps: { accounts: m.window() } });
  harnesses.push(h);
  await eventually(() => expect(h.services.accounts.github.get().status).not.toBe('unavailable'));
  return h;
}

describe('the GitHub account in two windows (FR-REPO-03)', () => {
  it('shows a sign-in and a sign-out of one window in the other', async () => {
    const m = main();
    const w1 = await windowOf(m);
    const w2 = await windowOf(m);
    expect(w2.services.accounts.github.get()).toEqual({ status: 'signed-out' });

    await w1.services.accounts.signInWithToken('ghp_valid');
    await eventually(() => expect(w2.services.accounts.github.get()).toEqual({ status: 'signed-in', login: 'maria-keller', method: 'token' }));

    await w2.services.accounts.signOut();
    await eventually(() => expect(w1.services.accounts.github.get()).toEqual({ status: 'signed-out' }));
    expect(w2.services.accounts.github.get()).toEqual({ status: 'signed-out' });
  });
});
