import { expect, type Page } from '@playwright/test';

/**
 * Collects CSP violations, uncaught errors and errors the app's services report (`[gitedit] services`, such as a host
 * call the web app does not implement); `check()` fails the test when there were any. `allow(fn)` lets problems that
 * `fn` accepts through from then on (a test that knows a browser reports something that is no error of the app's).
 */
export function watchProblems(page: Page): { check(): void; allow(fn: (problem: string) => boolean): void } {
  const problems: string[] = [];
  const allowed: ((problem: string) => boolean)[] = [];
  const add = (problem: string) => {
    if (!allowed.some((fn) => fn(problem))) problems.push(problem);
  };
  page.on('pageerror', (err) => add(`uncaught: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && (msg.text().startsWith('[csp]') || msg.text().startsWith('[gitedit] services'))) add(msg.text());
  });
  void page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`[csp] ${e.violatedDirective} blocked ${e.blockedURI || 'inline'}`));
  });
  return { check: () => expect(problems).toEqual([]), allow: (fn) => void allowed.push(fn) };
}
