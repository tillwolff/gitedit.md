/**
 * Keeping the browser from evicting the repositories (web plan: "Unpushed work lives only in the browser"): browsers may
 * delete an origin's storage under pressure unless it is persistent. Chromium grants it silently to sites in use,
 * Firefox asks the user, Safari deletes storage after 7 days without use unless the app is installed.
 */

/** The part of `navigator.storage` this uses. */
export interface StorageManagerLike {
  persisted?(): Promise<boolean>;
  persist?(): Promise<boolean>;
  estimate?(): Promise<{ usage?: number; quota?: number }>;
}

export interface StorageState {
  /** Whether the browser promised not to evict this origin's storage. */
  readonly persisted: boolean;
  /** Bytes in use and available, when the browser tells. */
  readonly usage: number | null;
  readonly quota: number | null;
}

/** Asks for persistent storage once (no-op when granted already) and reports the state. Never rejects. */
export async function ensurePersistentStorage(storage: StorageManagerLike | undefined = globalThis.navigator?.storage): Promise<StorageState> {
  let persisted = false;
  try {
    persisted = (await storage?.persisted?.()) ?? false;
    if (!persisted) persisted = (await storage?.persist?.()) ?? false;
  } catch {
    persisted = false;
  }
  let usage: number | null = null;
  let quota: number | null = null;
  try {
    const e = await storage?.estimate?.();
    usage = e?.usage ?? null;
    quota = e?.quota ?? null;
  } catch {
    // Unknown is fine.
  }
  return { persisted, usage, quota };
}
