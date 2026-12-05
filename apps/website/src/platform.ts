/**
 * Visitor platform detection for the download section. Pure functions over what the browser reports, so they run in
 * Node tests; `main.ts` gathers the inputs.
 *
 * What browsers tell us:
 * - Chromium has User-Agent Client Hints (`navigator.userAgentData`): `platform` always, `architecture`/`bitness`
 *   on request. These are the only reliable source for the CPU architecture on Windows and macOS.
 * - Firefox and Safari only have the user agent string. macOS browsers report "Intel Mac OS X" on Apple silicon too,
 *   and Windows on Arm reports "Win64; x64", so the UA string is trusted for the architecture on Linux only.
 * - iPadOS Safari pretends to be a Mac; touch points give it away.
 */

export type Os = 'windows' | 'macos' | 'linux';
export type Arch = 'x64' | 'arm64';

/** What `main.ts` reads from `navigator`. Every field except `userAgent` is optional. */
export interface PlatformHints {
  readonly userAgent: string;
  /** `navigator.userAgentData.platform` ("Windows", "macOS", "Linux", "Android", "Chrome OS", ...). */
  readonly uaPlatform?: string | undefined;
  /** High-entropy client hint: "x86" or "arm". */
  readonly architecture?: string | undefined;
  /** High-entropy client hint: "64" or "32". */
  readonly bitness?: string | undefined;
  /** `navigator.maxTouchPoints`. */
  readonly maxTouchPoints?: number | undefined;
}

export interface DetectedPlatform {
  /** `null` for phones, tablets, ChromeOS and anything unknown: no desktop build to recommend. */
  readonly os: Os | null;
  /** `null` when the browser does not tell us reliably. */
  readonly arch: Arch | null;
}

/** Download ids in page order, matching the `data-download` attributes in index.html (artifacts of apps/desktop/electron-builder.yml). */
export const DOWNLOAD_IDS = ['windows', 'macos-arm64', 'macos-x64', 'linux-deb', 'linux-rpm'] as const;

export type DownloadId = (typeof DOWNLOAD_IDS)[number];

export function isDownloadId(value: string): value is DownloadId {
  return (DOWNLOAD_IDS as readonly string[]).includes(value);
}

function osFromClientHints(platform: string): Os | null | undefined {
  switch (platform) {
    case 'Windows':
      return 'windows';
    case 'macOS':
      return 'macos';
    case 'Linux':
      return 'linux';
    case '':
      return undefined; // unknown: fall back to the UA string
    default:
      return null; // Android, Chrome OS, iOS, ...
  }
}

function osFromUserAgent(ua: string, maxTouchPoints: number): Os | null {
  if (/iPhone|iPad|iPod|Android|CrOS/.test(ua)) return null;
  if (/Windows/.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/.test(ua)) return maxTouchPoints > 1 ? null : 'macos';
  if (/Linux|X11/.test(ua)) return 'linux';
  return null;
}

function archFromClientHints(architecture: string | undefined, bitness: string | undefined): Arch | null {
  if (architecture === 'arm') return bitness === '32' ? null : 'arm64';
  if (architecture === 'x86') return bitness === '64' ? 'x64' : null;
  return null;
}

/** Detects the visitor's desktop OS and, where the browser reports it reliably, the CPU architecture. */
export function detectPlatform(hints: PlatformHints): DetectedPlatform {
  const fromHints = hints.uaPlatform === undefined ? undefined : osFromClientHints(hints.uaPlatform);
  const os = fromHints === undefined ? osFromUserAgent(hints.userAgent, hints.maxTouchPoints ?? 0) : fromHints;
  if (os === null) return { os: null, arch: null };
  let arch = archFromClientHints(hints.architecture, hints.bitness);
  if (arch === null && os === 'linux') {
    if (/aarch64|arm64/i.test(hints.userAgent)) arch = 'arm64';
    else if (/x86_64|amd64/i.test(hints.userAgent)) arch = 'x64';
  }
  return { os, arch };
}

/**
 * The download to highlight, or `null` when there is no matching build (unknown OS, mobile, Linux on Arm).
 * - Windows: one NSIS installer carries x64 and arm64.
 * - macOS: Apple silicon unless the browser says x64 (Safari and Firefox cannot tell, and Apple silicon is the
 *   current hardware); the Intel build is listed right next to it.
 * - Linux: x64 only; .rpm when the UA names an RPM distribution, otherwise .deb.
 */
export function recommendDownload(platform: DetectedPlatform, userAgent = ''): DownloadId | null {
  switch (platform.os) {
    case 'windows':
      return 'windows';
    case 'macos':
      return platform.arch === 'x64' ? 'macos-x64' : 'macos-arm64';
    case 'linux':
      if (platform.arch === 'arm64') return null;
      return /Fedora|Red Hat|CentOS|openSUSE|SUSE/i.test(userAgent) ? 'linux-rpm' : 'linux-deb';
    default:
      return null;
  }
}
