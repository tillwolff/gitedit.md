import { formatReleaseDate, releaseInline, type Release, type ReleaseInline } from '../../../packages/markdown/src/release-notes';
export { compareVersions, formatReleaseDate, parseReleaseNotes } from '../../../packages/markdown/src/release-notes';

/** A build of a version in the installers bucket, as the page links it (vite.config.ts). */
export interface ReleaseDownload {
  /** "Windows", "macOS, Apple silicon", ... */
  readonly platform: string;
  readonly href: string;
  /** "275 MB" */
  readonly size: string;
}

const escapeHtml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function renderParts(parts: ReleaseInline[]): string {
  return parts
    .map((part) => {
      switch (part.kind) {
        case 'code':
          return `<code>${escapeHtml(part.text)}</code>`;
        case 'bold':
          return `<strong>${renderParts(part.children)}</strong>`;
        case 'link':
          return `<a href="${escapeHtml(part.href)}">${renderParts(part.children)}</a>`;
        case 'text':
          return escapeHtml(part.text);
      }
    })
    .join('');
}

/** Renders the shared release note subset with all text and URLs escaped (#183). */
export function renderInline(text: string): string {
  return renderParts(releaseInline(text));
}

/**
 * The released versions as `<article>`s, newest first and marked "Latest"; `## Next` is left out. `downloadsFor`
 * lists the builds of a version, which end its article under "Download".
 */
export function renderReleaseNotesHtml(
  releases: readonly Release[],
  indent = '        ',
  downloadsFor: (version: string) => readonly ReleaseDownload[] = () => [],
): string {
  const released = releases.filter((r): r is Release & { version: string; date: string } => r.version !== null && r.date !== null);
  if (released.length === 0) throw new Error('Release notes: no released version yet.');
  return released
    .map((release, index) => {
      const id = `v${release.version}`;
      const downloads = downloadsFor(release.version);
      const lines = [
        `<article class="release" id="${id}" aria-labelledby="${id}-title">`,
        `  <header class="release__header">`,
        `    <h2 id="${id}-title"><a class="release__anchor" href="#${id}">Version ${escapeHtml(release.version)}</a></h2>`,
        `    <p class="release__meta"><time datetime="${release.date}">${formatReleaseDate(release.date)}</time>${index === 0 ? ' <span class="badge">Latest</span>' : ''}</p>`,
        `  </header>`,
        ...(release.summary ? [`  <p class="release__summary">${renderInline(release.summary)}</p>`] : []),
        ...release.groups.flatMap((group) => [
          `  <h3 class="release__group">${group.title}</h3>`,
          `  <ul class="release__items">`,
          ...group.items.map((text) => `    <li>${renderInline(text)}</li>`),
          `  </ul>`,
        ]),
        ...(downloads.length > 0
          ? [
              `  <h3 class="release__group">Download</h3>`,
              `  <ul class="release__downloads">`,
              ...downloads.map(
                (download) =>
                  `    <li><a href="${escapeHtml(download.href)}">${escapeHtml(download.platform)}<span class="visually-hidden">, version ${escapeHtml(release.version)}</span></a> <span class="release__size">${escapeHtml(download.size)}</span></li>`,
              ),
              `  </ul>`,
            ]
          : []),
        `</article>`,
      ];
      return lines.map((line) => indent + line).join('\n');
    })
    .join('\n')
    .trimStart();
}
