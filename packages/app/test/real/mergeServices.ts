/// <reference types="node" />
/**
 * Shared by the merge-services*.test.ts files (one file was split so Vitest runs the parts side by side): the design
 * fixture's paths and expectations, and helpers that wait for the merge session.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppServices, MergeSessionView } from '../../src/services/types';
import { git, until, type FixtureManifest, type GitHarness } from './gitHarness';

export const T = 90_000;

export const DEPLOY = 'docs/guides/deploy.md';

export const GLOSSARY = 'docs/glossary.md';

export const BACKEND = 'docs/architecture/backend.md';

export const DATA_MODEL = 'docs/architecture/data-model.md';

export const PIPELINE = 'docs/guides/deploy.assets/pipeline.png';

export const ESCALATION = 'docs/runbooks/incident-response.assets/escalation.png';

export interface DesignMerge {
  readonly deployConflict2: { readonly mine: readonly string[]; readonly theirs: readonly string[] };
  readonly glossaryConflict: { readonly mine: readonly string[]; readonly theirs: readonly string[] };
}

export const design = (m: FixtureManifest) => m.merge['designExpectation'] as DesignMerge;

export const sessionOf = (services: AppServices, pred: (s: MergeSessionView) => boolean = () => true) =>
  until(() => {
    const s = services.merge.session.get();
    if (!s || !pred(s)) throw new Error(`merge session not as expected: ${JSON.stringify(s && { t: s.conflictsTotal, r: s.conflictsResolved })}`);
    return s;
  });

export const noSession = (services: AppServices) =>
  until(() => {
    if (services.merge.session.get() !== null) throw new Error('merge session still open');
  });

/** `git status --porcelain` lines (sorted; leading spaces kept). */
export const porcelain = (h: GitHarness) =>
  git(h.repo, ['status', '--porcelain'])
    .split(/\r?\n/)
    .filter((l) => l !== '')
    .sort();

export const mergeHead = (h: GitHarness) => existsSync(join(h.repo, '.git', 'MERGE_HEAD'));

/** Types the manifest's edit into an editor; the editor writes it to the file shortly after (D-36). */
export async function typeEdit(h: GitHarness) {
  const u = h.manifest.workingTree.editsToType[0]!;
  const s = await h.services.pages.openEditor(u.path);
  const from = s.initial.text.indexOf(u.find);
  s.update({
    edits: [{ from, to: from + u.find.length, insert: u.replace }],
    text: s.initial.text.slice(0, from) + u.replace + s.initial.text.slice(from + u.find.length),
  });
  return u;
}

/**
 * A teammate's commit of `path` on the remote's `branch` (another clone, pushed), and the user's own commit of the same
 * page with other text, so that pulling stops at a conflict.
 */
export function divergeOn(h: GitHarness, branch: string, path: string, theirs: string, mine: string) {
  const other = join(h.dir, `teammate-${Date.now()}`);
  git(h.dir, ['clone', '--quiet', '--branch', branch, h.manifest.layout.remote, other]);
  writeFileSync(join(other, path), theirs);
  git(other, ['add', '--', path]);
  git(other, ['-c', 'user.name=Priya Shah', '-c', 'user.email=priya@example.com', 'commit', '--quiet', '--no-verify', '-m', 'docs: teammate change']);
  git(other, ['push', '--quiet', 'origin', branch]);
  writeFileSync(join(h.repo, path), mine);
  git(h.repo, ['add', '--', path]);
  git(h.repo, ['commit', '--quiet', '--no-verify', '-m', 'docs: my change']);
}
