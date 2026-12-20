import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const appDir = resolve(import.meta.dirname, '../..');

// A checkout may have no build or only the bundles made by pnpm dev. After the release build,
// pnpm test:built requires every artifact, even if a build step accidentally stopped producing it (#188).
export function skipWithoutBuild(...files: string[]): boolean {
  const missing = files.find((file) => !existsSync(resolve(appDir, 'dist', file)));
  if (!missing) return false;
  if (process.env['npm_lifecycle_event'] === 'test:built') throw new Error(`Missing desktop build output: dist/${missing}`);
  return true;
}
