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
export function trustedHtml(s: string): string {
  return htmlPolicy().createHTML(s);
}

/** Worker script URLs: same-origin only (`trustedWorker.ts`, which workers use as well). */
export { trustedWorkerUrl } from './trustedWorker';
