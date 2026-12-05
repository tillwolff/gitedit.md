import { htmlPolicy } from '@gitedit/render/dom';

/**
 * Trusted Types policies (IMPLEMENTATION 3.11: "HTML reaches the DOM only through one Trusted Types policy"). The
 * production CSP enforces `require-trusted-types-for 'script'` with the policy names `gitedit-html` and
 * `gitedit-worker`, each allowed once. `gitedit-html` is created by `@gitedit/render/dom` (`htmlPolicy()`, also used
 * by the DOM commit and DOMPurify); this module only delegates to it. In browsers without Trusted Types the
 * functions return plain strings.
 *
 * `trustedHtml` must only receive output of the render pipeline (sanitized) or static, trusted fixtures.
 */
interface PolicyLike {
  createScriptURL(s: string): unknown;
}

let worker: PolicyLike | null | undefined;

function factory(): { createPolicy(name: string, rules: Record<string, (s: string) => string>): PolicyLike } | null {
  const tt = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: Record<string, (s: string) => string>): PolicyLike } }).trustedTypes;
  return tt ?? null;
}

export function trustedHtml(s: string): string {
  return htmlPolicy().createHTML(s);
}

/** Worker script URLs: same-origin only. */
export function trustedWorkerUrl(url: string): string | URL {
  if (worker === undefined) {
    worker =
      factory()?.createPolicy('gitedit-worker', {
        createScriptURL: (x) => {
          const u = new URL(x, location.href);
          if (u.origin !== location.origin) throw new Error(`Refusing cross-origin worker ${u.href}`);
          return u.href;
        },
      }) ?? null;
  }
  return (worker ? worker.createScriptURL(url) : url) as string;
}
