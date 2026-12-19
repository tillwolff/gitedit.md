/**
 * Offline support of the sandbox origin (D-60; apps/web-sandbox `src/sw.ts`): Mermaid, the Word and PowerPoint viewer
 * and draw.io run in frames of another origin, which the app's own service worker cannot answer for. That origin has a
 * worker of its own, registered by its page `offline/index.html`; this frames that page, hidden, once per tab when a
 * repository or the demo opens (not on the start page: the first visit's budget, F58), so the frames work offline after
 * one online visit as the app does. The page answers with one message, `ready`, `failed` or `unsupported`
 * (browsers that give another site's frame no service worker), and the frame is removed.
 *
 * The result lands in `document.documentElement.dataset.sandboxOffline` for the Playwright suite (`pending`, then the
 * answer, or `timeout`).
 */

/** The page on the sandbox origin that registers its worker (apps/web-sandbox `OFFLINE_PAGE`; a test compares them). */
export const SANDBOX_OFFLINE_PAGE = 'offline/index.html';

/** How long the page may take (the worker's install downloads Mermaid and the viewer, a few MB) before the frame goes. */
export const SANDBOX_OFFLINE_TIMEOUT_MS = 120_000;

export type SandboxOfflineState = 'ready' | 'failed' | 'unsupported';

/** The page's answer in `data`, or `null` for any other message. */
export function sandboxOfflineAnswer(data: unknown): SandboxOfflineState | null {
  if (typeof data !== 'object' || data === null) return null;
  const { type, state } = data as { type?: unknown; state?: unknown };
  if (type !== 'gitedit-sandbox-offline') return null;
  return state === 'ready' || state === 'failed' || state === 'unsupported' ? state : null;
}

/** What {@link prepareSandboxOffline} needs of the page (a test passes its own). */
export interface SandboxOfflineEnv {
  readonly doc: Pick<Document, 'createElement' | 'body' | 'documentElement'>;
  readonly win: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>;
  readonly online: boolean;
}

let prepared = false;

/**
 * Frames the sandbox's offline page once per tab (later calls do nothing), when the app has a sandbox origin and the
 * browser is online. Resolves with the page's answer, `timeout`, or `null` when nothing was framed.
 */
export function prepareSandboxOffline(origin: string | null, env: SandboxOfflineEnv): Promise<SandboxOfflineState | 'timeout' | null> {
  if (prepared || origin === null || !env.online) return Promise.resolve(null);
  prepared = true;
  const diag = env.doc.documentElement.dataset;
  diag['sandboxOffline'] = 'pending';
  const frame = env.doc.createElement('iframe');
  frame.hidden = true;
  frame.title = 'Offline support for diagrams and previews';
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  return new Promise((resolve) => {
    const done = (state: SandboxOfflineState | 'timeout') => {
      env.win.removeEventListener('message', onMessage);
      env.win.clearTimeout(timer);
      frame.remove();
      diag['sandboxOffline'] = state;
      resolve(state);
    };
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== origin || e.source !== frame.contentWindow) return;
      const state = sandboxOfflineAnswer(e.data);
      if (state) done(state);
    };
    const timer = env.win.setTimeout(() => done('timeout'), SANDBOX_OFFLINE_TIMEOUT_MS);
    env.win.addEventListener('message', onMessage);
    frame.src = `${origin}/${SANDBOX_OFFLINE_PAGE}`;
    env.doc.body.append(frame);
  });
}

/** How long after a repository opens the page is framed at the earliest: the screen's own loading goes first. */
export const SANDBOX_OFFLINE_DELAY_MS = 5_000;

/**
 * Runs `start` once the tab is idle, at least {@link SANDBOX_OFFLINE_DELAY_MS} after the call (at most 10 s more where
 * the browser has `requestIdleCallback`), so the worker's install does not compete with what the user opened first.
 */
export function whenSandboxIdle(
  start: () => void,
  win: Pick<Window, 'setTimeout'> & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number },
): void {
  win.setTimeout(() => {
    if (typeof win.requestIdleCallback === 'function') win.requestIdleCallback(start, { timeout: 10_000 });
    else start();
  }, SANDBOX_OFFLINE_DELAY_MS);
}

/** Forgets that this tab framed the page (tests only). */
export function resetSandboxOfflineForTests(): void {
  prepared = false;
}
