/**
 * The shared release notes format (D-29, #183, #187). Used in Settings, the website and the release jobs
 * that run with only Node, before installing dependencies.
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

const RELEASE_GROUPS = ['New', 'Improved', 'Fixed', 'Security'] as const;
type ReleaseGroupTitle = (typeof RELEASE_GROUPS)[number];

interface ReleaseGroup {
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

const VERSION_HEADING = /^## (\d+\.\d+\.\d+) \((\d{4}-\d{2}-\d{2})\)$/;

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
  let commentLine = 0;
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

    // A standalone comment can span lines, even ones that look like version headings.
    if (commentLine || line.startsWith('<!--')) {
      const end = line.indexOf('-->', commentLine ? 0 : 4);
      if (!commentLine) {
        closeItem();
        inSummary = false;
        commentLine = index + 1;
      }
      if (end !== -1) {
        if (end + 3 !== line.length) fail('a comment must end on its own line');
        commentLine = 0;
      }
      return;
    }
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
    if (line === '') {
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
  if (commentLine) throw new Error(`Release notes, line ${commentLine}: unclosed comment.`);
  closeItem();
  finish();
  return releases;
}

export type ReleaseInline =
  | { kind: 'text' | 'code'; text: string }
  | { kind: 'bold'; children: ReleaseInline[] }
  | { kind: 'link'; href: string; children: ReleaseInline[] };

/** The inline subset shared by the website renderer and the app's React elements (#183). */
export function releaseInline(text: string): ReleaseInline[] {
  const parts: ReleaseInline[] = [];
  const token = /`([^`]+)`|\*\*(.+?)\*\*|\[/g;
  const urlStop = /[)\s]/g;
  let labelEnd = -1;
  let urlEnd = -1;
  let last = 0;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const [, code, bold] = match;
    let part: ReleaseInline;
    if (code !== undefined) part = { kind: 'code', text: code };
    else if (bold !== undefined) part = { kind: 'bold', children: releaseInline(bold) };
    else {
      // Reuse each closing delimiter until we pass it. Repeated unmatched openers must
      // never rescan the rest of the paragraph for a closing bracket or parenthesis.
      const start = token.lastIndex;
      if (labelEnd < start) {
        labelEnd = text.indexOf(']', start);
        if (labelEnd < 0) labelEnd = text.length;
      }
      if (labelEnd === start || text[labelEnd + 1] !== '(') continue;
      const urlStart = labelEnd + 2;
      if (urlEnd < urlStart) {
        urlStop.lastIndex = urlStart;
        urlEnd = urlStop.exec(text)?.index ?? text.length;
      }
      if (urlEnd === urlStart || text[urlEnd] !== ')') continue;
      const href = text.slice(urlStart, urlEnd);
      if (!/^https?:\/\//.test(href)) throw new Error(`Release notes: links must be absolute http(s) URLs, got "${href}".`);
      part = { kind: 'link', href, children: releaseInline(text.slice(start, labelEnd)) };
      token.lastIndex = urlEnd + 1;
    }
    if (match.index > last) parts.push({ kind: 'text', text: text.slice(last, match.index) });
    parts.push(part);
    last = token.lastIndex;
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) });
  return parts;
}

/** One paragraph per change. Stable group and filename order across GitHub runners and local builds (#187). */
export function fragmentGroups(files: Readonly<Record<string, string>>): ReleaseGroup[] {
  const groups = RELEASE_GROUPS.map((title) => ({ title, items: [] as string[] }));
  for (const name of Object.keys(files).sort()) {
    const kind = /^[a-z0-9]+(?:-[a-z0-9]+)*\.([a-z]+)\.md$/.exec(name)?.[1];
    const group = groups.find((g) => g.title.toLowerCase() === kind);
    if (!group) throw new Error(`Invalid docs/changes/${name}. Use <topic>.<new|improved|fixed|security>.md.`);
    const lines = files[name]!.trim()
      .split(/\r?\n/)
      .map((line) => line.trim());
    if (lines.some((line) => !line || /^(?:#|>|[-*+] |\d+\. |\x60{3}|\||<!--)/.test(line)))
      throw new Error(`docs/changes/${name} needs one paragraph without headings or bullet markers.`);
    const item = lines.join(' ');
    releaseInline(item);
    group.items.push(item);
  }
  return groups.filter((group) => group.items.length);
}

/** `2026-10-08` as "8 October 2026", independent of the build machine's locale. */
export function formatReleaseDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return `${day} ${MONTHS[(month ?? 1) - 1]} ${year}`;
}
