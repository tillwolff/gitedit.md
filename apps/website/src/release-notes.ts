/**
 * The release notes page (D-29): parses `docs/RELEASE_NOTES.md` and renders its released versions as HTML at build
 * time (vite.config.ts), so the page needs no script and no Markdown library.
 *
 * The file uses a small, fixed subset of Markdown, and anything outside it fails the build instead of rendering
 * wrongly. Everything before the first `## ` heading (title and maintainer notes) is not part of the page.
 *
 * ```md
 * ## Next                        (unreleased; first if present, not shown on the page)
 * ## 1.2.0 (2026-10-08)          (newest first, one paragraph of summary allowed before the groups)
 * ### New | Improved | Fixed | Security
 * - An item, `code`, **bold** and [links](https://example.org).
 *   A continuation line, indented by two spaces.
 * ```
 */

export const RELEASE_GROUPS = ['New', 'Improved', 'Fixed', 'Security'] as const;
export type ReleaseGroupTitle = (typeof RELEASE_GROUPS)[number];

export interface ReleaseGroup {
  readonly title: ReleaseGroupTitle;
  /** Inline Markdown, continuation lines joined with a space. */
  readonly items: readonly string[];
}

export interface Release {
  /** `null` for the `## Next` section. */
  readonly version: string | null;
  /** `YYYY-MM-DD`; `null` for `## Next`. */
  readonly date: string | null;
  /** Inline Markdown; `''` when the version has no summary. */
  readonly summary: string;
  readonly groups: readonly ReleaseGroup[];
}

/** A build of a version in the installers bucket, as the page links it (vite.config.ts). */
export interface ReleaseDownload {
  /** "Windows", "macOS, Apple silicon", ... */
  readonly platform: string;
  readonly href: string;
  /** "275 MB" */
  readonly size: string;
}

const VERSION_HEADING = /^## (\d+\.\d+\.\d+) \((\d{4}-\d{2}-\d{2})\)$/;
const COMMENT = /^<!--.*-->$/;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function isValidDate(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

/**
 * Orders `x.y.z` versions oldest first (for `Array.prototype.sort`), and the beta's `x.y.z-beta.n` (D-41): by `n`
 * within `x.y.z`, each before the release `x.y.z` itself, as semver orders them.
 */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string) => {
    const [release = '', beta] = version.split('-beta.');
    const [major = 0, minor = 0, patch = 0] = release.split('.').map(Number);
    return [major, minor, patch, beta === undefined ? Number.POSITIVE_INFINITY : Number(beta)];
  };
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
  return 0;
}

/** Parses the release notes; throws with the line number on anything outside the format above. */
export function parseReleaseNotes(markdown: string): Release[] {
  const releases: Release[] = [];
  let release: { version: string | null; date: string | null; summary: string[]; groups: { title: ReleaseGroupTitle; items: string[] }[] } | null = null;
  let group: { title: ReleaseGroupTitle; items: string[] } | null = null;
  let item: string[] | null = null;
  // The summary paragraph is open until a blank line, a group or an item.
  let inSummary = false;

  const closeItem = () => {
    if (item && group) group.items.push(item.join(' '));
    item = null;
  };
  const finish = () => {
    if (!release) return;
    if (release.groups.some((g) => g.items.length === 0)) throw new Error(`Release notes: ${release.version ?? 'Next'} has an empty group.`);
    releases.push({
      version: release.version,
      date: release.date,
      summary: release.summary.join(' '),
      groups: release.groups.map((g) => ({ title: g.title, items: [...g.items] })),
    });
  };

  const lines = markdown.replace(/^﻿/, '').replaceAll('\r\n', '\n').split('\n');
  lines.forEach((raw, index) => {
    const line = raw.trimEnd();
    const fail = (message: string): never => {
      throw new Error(`Release notes, line ${index + 1}: ${message} ("${line}").`);
    };

    if (line.startsWith('## ')) {
      closeItem();
      finish();
      group = null;
      inSummary = false;
      if (line === '## Next') {
        if (releases.length > 0 || release) fail('"## Next" must be the first section');
        release = { version: null, date: null, summary: [], groups: [] };
        return;
      }
      const match = VERSION_HEADING.exec(line);
      if (!match) fail('expected "## Next" or "## x.y.z (YYYY-MM-DD)"');
      const [, version = '', date = ''] = match ?? [];
      if (!isValidDate(date)) fail(`${date} is not a date`);
      const previous = releases.findLast((r) => r.version !== null);
      if (previous?.version && compareVersions(version, previous.version) >= 0) fail(`${version} must be older than ${previous.version} above it`);
      if (previous?.date && date > previous.date) fail(`${version} is dated after ${previous.version} above it`);
      release = { version, date, summary: [], groups: [] };
      return;
    }
    // The title and the maintainer notes before the first section are not part of the page.
    if (!release) return;
    if (line === '' || COMMENT.test(line)) {
      closeItem();
      inSummary = false;
      return;
    }
    if (line.startsWith('### ')) {
      closeItem();
      inSummary = false;
      const title = line.slice(4) as ReleaseGroupTitle;
      if (!RELEASE_GROUPS.includes(title)) fail(`groups are ${RELEASE_GROUPS.join(', ')}`);
      if (release.groups.some((g) => g.title === title)) fail(`"${title}" appears twice in ${release.version ?? 'Next'}`);
      group = { title, items: [] };
      release.groups.push(group);
      return;
    }
    if (line.startsWith('- ')) {
      if (!group) fail('an item needs a "### " group above it');
      closeItem();
      item = [line.slice(2).trim()];
      return;
    }
    if (line.startsWith('  ') && item) {
      item.push(line.trim());
      return;
    }
    if (/^[ \t]/.test(line) || /^(#|>|\d+\.|[*+] |```|\|)/.test(line)) fail('only "## ", "### ", "- " items and one summary paragraph are supported');
    if (group || (release.summary.length > 0 && !inSummary)) fail('a summary paragraph goes right below the version heading');
    release.summary.push(line.trim());
    inSummary = true;
  });
  closeItem();
  finish();
  return releases;
}

const escapeHtml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

/** Renders inline Markdown (`code`, **bold**, [text](https://...)); every other character is escaped. */
export function renderInline(text: string): string {
  let html = '';
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    html += escapeHtml(text.slice(last, match.index));
    const [, code, bold, label, href] = match;
    if (code !== undefined) html += `<code>${escapeHtml(code)}</code>`;
    else if (bold !== undefined) html += `<strong>${renderInline(bold)}</strong>`;
    else if (label !== undefined && href !== undefined) {
      if (!/^https?:\/\//.test(href)) throw new Error(`Release notes: links must be absolute http(s) URLs, got "${href}".`);
      html += `<a href="${escapeHtml(href)}">${renderInline(label)}</a>`;
    }
    last = match.index + match[0].length;
  }
  return html + escapeHtml(text.slice(last));
}

/** `2026-10-08` as "8 October 2026", independent of the build machine's locale. */
export function formatReleaseDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return `${day} ${MONTHS[(month ?? 1) - 1]} ${year}`;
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
