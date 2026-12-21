// Git and filesystem inputs for #187. Shared by the PR previews, both release workflows and the machine fallback.
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fragmentGroups } from '../../packages/markdown/src/release-notes.ts';
import { git, root } from './run.mjs';

export const changesDir = join(root, 'docs/changes');

export async function readChanges() {
  const dir = await lstat(changesDir).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!dir) return { names: [], groups: [] };
  if (!dir.isDirectory()) throw new Error('docs/changes must be a directory.');
  const entries = await readdir(changesDir, { withFileTypes: true });
  const files = Object.create(null);
  for (const entry of entries) {
    if (!entry.isFile()) throw new Error('Only regular note files belong in docs/changes/.');
    files[entry.name] = await readFile(join(changesDir, entry.name), 'utf8');
  }
  return { names: Object.keys(files), groups: fragmentGroups(files) };
}

/** Shipped code, assets, dependencies and build inputs. Exclude test fixtures but keep bundled Markdown (draw.io). */
export function isAppInput(path) {
  if (/^(?:package\.json|pnpm-workspace\.yaml|tsconfig\.base\.json|LICENSE)$/.test(path) || path.startsWith('patches/')) return true;
  if (/^scripts\/(?:build-installer|build-store|ensure-dictionaries|ensure-electron|lib\/installer)\.mjs$/.test(path)) return true;
  if (!/^(?:apps\/(?:desktop|web|web-sandbox|relay)|packages\/[^/]+)\//.test(path)) return false;
  return !/(?:\/(?:test|tests|__tests__|e2e)\/|\.(?:test|spec)\.[^/]+$|\/(?:README\.md|vitest\.config\.ts|playwright\.config\.ts)$)/.test(path);
}

// pnpm lockfile v9. A site or e2e-only importer change can also add/remove package and snapshot records.
// A shared override or lock-only refresh is conservatively an app change.
export function appLockChanged(before, after) {
  const inputs = (text) => text.split('\npackages:\n')[0].replace(/^  apps\/(?:website|e2e):\n(?:    .*\n|\n)*/gm, '');
  return (
    !before.includes('\nimporters:\n') ||
    !after.includes('\nimporters:\n') ||
    inputs(before) !== inputs(after) ||
    before.split('\npackages:\n')[0] === after.split('\npackages:\n')[0]
  );
}

async function changedPaths(base, head) {
  // Disable rename detection so moving code out of an app counts as a deletion.
  return (await git(['diff', '--name-only', '-z', '--no-renames', base, head, '--'])).split('\0');
}

export async function appChangedSince(base, head = 'HEAD', paths) {
  paths ??= await changedPaths(base, head);
  if (paths.some(isAppInput)) return true;
  if (!paths.includes('pnpm-lock.yaml')) return false;
  const [before, after] = await Promise.all([base, head].map((ref) => git(['show', `${ref}:pnpm-lock.yaml`])));
  return appLockChanged(before, after);
}

/** Review aid for owner PRs (#187). Only numbers from GitHub merge subjects reach the summary.
 * Missing fragments never decide the bump by commit message or block a valid maintenance patch.
 */
export async function appPrsWithoutNotes(base) {
  const merges = await git(['log', '--merges', '--format=%H%x09%s', `${base}..HEAD`, '--']);
  const numbers = [];
  for (const line of merges.split('\n')) {
    const match = /^([a-f0-9]{40})\tMerge pull request #(\d+) from [^/]+\/increment\//.exec(line);
    if (!match) continue;
    const [, head, number] = match;
    const parent = `${head}^1`;
    const paths = await changedPaths(parent, head);
    // Also recognise notes written before the migration to fragments.
    if (paths.some((path) => path.startsWith('docs/changes/') || path === 'docs/RELEASE_NOTES.md')) continue;
    if (await appChangedSince(parent, head, paths)) numbers.push(`#${number}`);
  }
  return numbers;
}
