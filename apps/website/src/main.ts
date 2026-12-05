import { detectPlatform, isDownloadId, recommendDownload, type DownloadId, type PlatformHints } from './platform';

/**
 * Progressive enhancement for the download buttons on every page: the static markup points each
 * `[data-primary-download]` button at the download list (`#download` on the landing page). When the visitor's build is
 * published, this module points the buttons straight at its installer, so a click starts the download, and marks the
 * build in the list; otherwise the buttons keep leading to the list of platforms. It writes text and attributes only
 * (no HTML), so it runs under the production CSP with Trusted Types enforced.
 */

/** User-Agent Client Hints (Chromium); not in TypeScript's DOM lib yet. */
interface NavigatorUAData {
  readonly platform: string;
  getHighEntropyValues(hints: readonly string[]): Promise<{ readonly architecture?: string; readonly bitness?: string }>;
}

async function readHints(): Promise<PlatformHints> {
  const base = { userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints };
  const uaData = (navigator as Navigator & { readonly userAgentData?: NavigatorUAData }).userAgentData;
  if (!uaData) return base;
  try {
    const { architecture, bitness } = await uaData.getHighEntropyValues(['architecture', 'bitness']);
    return { ...base, uaPlatform: uaData.platform, architecture, bitness };
  } catch {
    return { ...base, uaPlatform: uaData.platform };
  }
}

/** The builds in the installers bucket and their link base, rendered into `<body>` at build time (vite.config.ts). */
function readPublished(): { readonly base: string; readonly ids: ReadonlySet<DownloadId> } {
  const { downloadBase = '', publishedDownloads = '' } = document.body.dataset;
  return { base: downloadBase, ids: new Set(publishedDownloads.split(/\s+/).filter(isDownloadId)) };
}

function highlight(id: DownloadId): void {
  const { base, ids } = readPublished();
  const item = document.querySelector<HTMLElement>(`[data-download="${id}"]`);
  const platform = item?.dataset['platform'];
  const hint = document.querySelector('[data-primary-hint]');
  if (!ids.has(id) || base === '') {
    // Not published yet ("Coming soon"): the buttons keep pointing at the list.
    if (hint) hint.textContent = `There is no build for ${platform ?? 'this device'} yet. The other platforms are listed below.`;
    return;
  }

  for (const primary of document.querySelectorAll<HTMLAnchorElement>('[data-primary-download]')) {
    primary.href = `${base}${id}`;
    const label = primary.querySelector('[data-primary-label]');
    if (label) label.textContent = `Download for ${platform ?? 'your computer'}`;
  }
  if (!item) return;
  item.classList.add('is-recommended');
  const badge = item.querySelector<HTMLElement>('[data-recommended]');
  if (badge) badge.hidden = false;
  if (hint) hint.textContent = `${item.dataset['detail'] ?? ''} Other platforms are listed below.`.trim();
}

async function main(): Promise<void> {
  const hints = await readHints();
  const id = recommendDownload(detectPlatform(hints), hints.userAgent);
  if (id) highlight(id);
}

void main();
