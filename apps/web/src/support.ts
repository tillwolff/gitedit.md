/**
 * Whether this browser can run the web app (WebUnsupportedBrowser and WebUnsupported boards), decided before the app
 * starts:
 * - Phones and tablets get "Open GitEdit.md on a computer" (decided 13 Dec 2026: computer browsers only), the demo too.
 * - The app itself needs Trusted Types (the CSP's protection of the sign-in, IMPLEMENTATION 3.11) and OPFS with
 *   `createWritable()` (repositories in the browser); without them it asks to update the browser. The demo runs
 *   anyway: on the mock services where the app could not.
 */
export type BrowserName = 'Safari' | 'Firefox' | 'Edge' | 'Chrome' | 'browser';

export type Support = { readonly kind: 'ok' } | { readonly kind: 'phone' } | { readonly kind: 'old-browser'; readonly browser: BrowserName };

/** What `checkSupport` looks at (a window in the app, a plain object in tests). */
export interface SupportEnv {
  readonly userAgent: string;
  /** `navigator.userAgentData.mobile` where the browser has it (Chromium). */
  readonly mobile?: boolean;
  /** `navigator.maxTouchPoints`: an iPad says it is a Mac, but has a touch screen. */
  readonly maxTouchPoints: number;
  readonly trustedTypes: boolean;
  readonly opfs: boolean;
  readonly createWritable: boolean;
}

export function browserName(userAgent: string): BrowserName {
  if (/\bEdge?\//.test(userAgent)) return 'Edge';
  if (/\bFirefox\//.test(userAgent)) return 'Firefox';
  if (/\b(Chrome|Chromium|CriOS)\//.test(userAgent)) return 'Chrome';
  if (/\bVersion\/[\d.]+.*\bSafari\//.test(userAgent)) return 'Safari';
  return 'browser';
}

export function isPhoneOrTablet(env: Pick<SupportEnv, 'userAgent' | 'mobile' | 'maxTouchPoints'>): boolean {
  if (env.mobile === true) return true;
  if (/\b(Android|iPhone|iPad|iPod|Mobile|Silk|Kindle)\b/.test(env.userAgent)) return true;
  // iPadOS asks for desktop sites with a Mac's user agent.
  return /\bMacintosh\b/.test(env.userAgent) && env.maxTouchPoints > 1;
}

export function checkSupport(env: SupportEnv, o: { readonly demo: boolean }): Support {
  if (isPhoneOrTablet(env)) return { kind: 'phone' };
  if (o.demo || appSupported(env)) return { kind: 'ok' };
  return { kind: 'old-browser', browser: browserName(env.userAgent) };
}

/** Whether the app itself runs here (Trusted Types, OPFS with `createWritable()`); the demo uses its real services then. */
export function appSupported(env: SupportEnv): boolean {
  return env.trustedTypes && env.opfs && env.createWritable;
}

/** The `SupportEnv` of this window. */
export function currentSupportEnv(): SupportEnv {
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  const handle = (globalThis as { FileSystemFileHandle?: { prototype: object } }).FileSystemFileHandle;
  return {
    userAgent: nav.userAgent,
    ...(nav.userAgentData?.mobile !== undefined ? { mobile: nav.userAgentData.mobile } : {}),
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    trustedTypes: 'trustedTypes' in globalThis,
    opfs: typeof nav.storage?.getDirectory === 'function',
    createWritable: handle !== undefined && 'createWritable' in handle.prototype,
  };
}

/**
 * Whether the browser gives this site file storage (OPFS) at all. Private windows of Safari and Firefox have the API but
 * refuse it (`getDirectory()` rejects with `SecurityError` or `UnknownError`); the app then shows NoFileStorage instead
 * of a start page whose repo worker cannot start. Never rejects.
 */
export async function hasFileStorage(storage: { getDirectory?: () => Promise<unknown> } | undefined = globalThis.navigator?.storage): Promise<boolean> {
  try {
    if (!storage?.getDirectory) return false;
    await storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}
