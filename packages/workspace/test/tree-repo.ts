import { afterAll, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCliGitPort, createNodeFileSystem } from './core-node-ports';

export const hasGit = spawnSync('git', ['--version']).status === 0;

export interface ManifestNode {
  name: string;
  path: string;
  kind: 'home' | 'page' | 'folder' | 'folderPage' | 'assetFolder' | 'asset';
  title: string;
  status: string | null;
  draft?: boolean;
  pageFile?: string | null;
  warnings?: { code: string }[];
  containsChanges?: boolean;
  children?: ManifestNode[];
}

interface Manifest {
  layout: { repo: string };
  tree: ManifestNode[];
  markdownCounts: Record<string, number>;
  workingTree: { summary: { changes: number; pages: number }; staged: { path: string }[]; unstaged: { path: string }[]; untracked: { path: string }[] };
  pageHistory: Record<string, { date: string }[]>;
}

/** Create the repository once per suite and give each test fresh ports over it. */
export function setupTreeFixture(pages = 0) {
  let dir: string | undefined;
  let manifest: Manifest;

  beforeAll(
    async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'gew-'));
      const url = pathToFileURL(path.resolve(import.meta.dirname, '../../../tools/fixture-repo/create.mjs'));
      const { createFixture } = await import(/* @vite-ignore */ url.href);
      manifest = await createFixture(dir, { pages, force: true, quiet: true });
    },
    pages ? 300_000 : 120_000,
  );

  afterAll(() => cleanup(dir), 30_000);

  return () => ({ manifest, fs: createNodeFileSystem(manifest.layout.repo), git: createCliGitPort(manifest.layout.repo) });
}

/**
 * Removes a temp fixture. On Windows a git child that is still exiting (the engine's `cat-file` after dispose) keeps
 * the folder busy for a moment, so this retries asynchronously (a synchronous retry would block its exit handling).
 */
async function cleanup(dir: string | undefined) {
  if (!dir) return;
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (err) {
    console.warn(`[workspace tests] could not remove ${dir}: ${String(err)}`);
  }
}
