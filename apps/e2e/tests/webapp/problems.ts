import { expect, type Page } from '@playwright/test';

/**
 * Collects CSP violations, uncaught errors and errors the app's services report (`[gitedit] services`, such as a host
 * call the web app does not implement); `check()` fails the test when there were any.
 */
export function watchProblems(page: Page): { check(): void } {
  const problems: string[] = [];
  page.on('pageerror', (err) => problems.push(`uncaught: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && (msg.text().startsWith('[csp]') || msg.text().startsWith('[gitedit] services'))) problems.push(msg.text());
  });
  void page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`[csp] ${e.violatedDirective} blocked ${e.blockedURI || 'inline'}`));
  });
  return { check: () => expect(problems).toEqual([]) };
}
