/**
 * The `gitedit-worker` Trusted Types policy (IMPLEMENTATION 3.11): worker script URLs, same-origin only. Kept apart
 * from `trusted.ts` (which loads the HTML policy of `@gitedit/render/dom`) because workers start workers too: the
 * workspace worker runs its parse worker (R3-15, #186). Each realm creates the policy once, on first use; in
 * browsers without Trusted Types the URL stays a plain string.
 */
interface PolicyLike {
  createScriptURL(s: string): unknown;
}

let policy: PolicyLike | null | undefined;

export function trustedWorkerUrl(url: string): string | URL {
  if (policy === undefined) {
    const tt = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: Record<string, (s: string) => string>): PolicyLike } }).trustedTypes;
    policy =
      tt?.createPolicy('gitedit-worker', {
        createScriptURL: (x) => {
          const u = new URL(x, location.href);
          if (u.origin !== location.origin) throw new Error(`Refusing cross-origin worker ${u.href}`);
          return u.href;
        },
      }) ?? null;
  }
  return (policy ? policy.createScriptURL(url) : url) as string;
}
