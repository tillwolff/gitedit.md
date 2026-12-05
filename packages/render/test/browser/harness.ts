/**
 * Browser harness for @gitedit/render (not part of the app): renders the Main board page with the real pipeline,
 * commits it with `commitBlocks`, renders Mermaid through `createMermaidHost` + the built sandbox on another origin.
 * Served by check.mjs with the production CSP shape (Trusted Types enforced).
 */
import '../../../ui/src/fonts.css';
import '../../../ui/src/tokens.css';
import '../../src/styles.css';
import './harness.css';
import { createPageRenderer, defaultClassifyLink } from '../../src/index';
import { commitBlocks, createMermaidHost } from '../../src/dom/index';

declare global {
  interface Window {
    harnessViolations: string[];
    harnessNavigations: string[];
    harnessCopied: string[];
    harnessResult: unknown;
  }
}

window.harnessViolations = [];
window.harnessNavigations = [];
window.harnessCopied = [];
document.addEventListener('securitypolicyviolation', (e) => window.harnessViolations.push(`${e.violatedDirective}: ${e.blockedURI}`));

const params = new URLSearchParams(location.search);
const sandboxUrl = params.get('sandbox') ?? 'http://127.0.0.1:5332/index.html';
const text = await (await fetch('./page.md')).text();
const renderer = createPageRenderer({
  hooks: { classifyLink: defaultClassifyLink, assetUrl: (path) => `./assets/${path.split('/').pop()}` },
});
const started = performance.now();
const result = await renderer.render({ path: 'docs/guides/deploy.md', text, rev: null, theme: 'light' });
const renderMs = performance.now() - started;
const mermaid = createMermaidHost({ url: sandboxUrl, timeoutMs: 15000 });
const container = document.getElementById('page')!;
const t0 = performance.now();
const handle = commitBlocks(container, result, {
  mermaid,
  onNavigate: (href, kind) => window.harnessNavigations.push(`${kind} ${href}`),
  copyText: (s) => {
    window.harnessCopied.push(s);
  },
});
await handle.settled;
const commitMs = performance.now() - t0;
const figures = [...container.querySelectorAll('figure.ge-mermaid')];
await Promise.all(
  figures.map(
    (f) =>
      new Promise<void>((resolve) => {
        const check = () => (f.classList.contains('ge-mermaid--ready') || f.classList.contains('ge-mermaid--error') ? resolve() : setTimeout(check, 50));
        check();
      }),
  ),
);
window.harnessResult = { renderMs, commitMs, blocks: result.blocks.length, diagnostics: result.diagnostics };
document.documentElement.dataset['ready'] = 'true';
