// Types of third-party.mjs for the TypeScript files that use it (apps/web's build, apps/desktop's test).

export function packageDirOf(path: string): string | null;
export function moduleIdsOf(results: unknown): string[];
export function sourceMapSources(dir: string, skip?: readonly string[], base?: string): Promise<string[]>;
export function licenceFiles(dir: string): Promise<string[]>;
export function thirdPartyNotices(
  paths: readonly string[],
  options?: {
    readonly extra?: readonly string[];
    readonly own?: (name: string) => boolean;
    readonly fallback?: Readonly<Record<string, string>>;
    readonly only?: Readonly<Record<string, string>>;
  },
): Promise<{ text: string; packages: string[]; missing: string[] }>;
export function mitNotice(copyright: string): string;
