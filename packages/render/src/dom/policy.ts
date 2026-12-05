/**
 * The one Trusted Types policy for rendered HTML (IMPLEMENTATION 3.11, NFR-07): `gitedit-html`. The production CSP
 * allows each policy name once (`trusted-types gitedit-html gitedit-worker`, no `'allow-duplicates'`), so this module
 * is the only place that creates it; `@gitedit/app`'s `trustedHtml()` delegates here. The policy is the identity: it
 * must only receive sanitized pipeline output (the HTML of `RenderedBlock`s, DOMPurify output) or static markup.
 *
 * In browsers without Trusted Types (tests, dev) `createHTML` returns the plain string. The instance is kept on
 * `globalThis` so a module reload (Vite HMR) does not try to create the policy twice.
 */
export interface TrustedTypePolicyLike {
  createHTML(input: string): unknown;
  createScriptURL(input: string): unknown;
}

export interface HtmlPolicy {
  /** Typed as `string` so it can be assigned to `innerHTML`; at runtime a `TrustedHTML` where supported. */
  createHTML(html: string): string;
  /** The native policy (for DOMPurify's `TRUSTED_TYPES_POLICY`), `null` without Trusted Types. */
  readonly trustedTypesPolicy: TrustedTypePolicyLike | null;
}

export const HTML_POLICY_NAME = 'gitedit-html';
const KEY = Symbol.for('gitedit.render.htmlPolicy');

interface TrustedTypesFactory {
  createPolicy(name: string, rules: { createHTML?: (s: string) => string }): TrustedTypePolicyLike;
}

export function htmlPolicy(): HtmlPolicy {
  const g = globalThis as unknown as Record<symbol, HtmlPolicy | undefined> & { trustedTypes?: TrustedTypesFactory };
  const existing = g[KEY];
  if (existing) return existing;
  const tt = g.trustedTypes;
  const native: TrustedTypePolicyLike | null = tt && typeof tt.createPolicy === 'function' ? tt.createPolicy(HTML_POLICY_NAME, { createHTML: (s) => s }) : null;
  const policy: HtmlPolicy = {
    createHTML: native ? (html) => native.createHTML(html) as string : (html) => html,
    trustedTypesPolicy: native,
  };
  g[KEY] = policy;
  return policy;
}
