import type { CompareService, GitService, MergeService, PageService } from '../types';
import { createCompareService } from './compare';
import type { RealContext } from './context';
import type { RealServicesOverrides } from './deps';
import { conflictMarkerCounts, createGitService } from './git';
import { createGitCore, type GitCore } from './gitState';
import { createMergeService } from './merge';
import { createOverlapStashes } from './overlapStashes';
import type { PagesModule } from './pages';

/**
 * The git, compare and merge services of one window, sharing one {@link GitCore} (snapshot, status, identity,
 * branches) and the stash entries of overlaps waiting to be sorted out ({@link createOverlapStashes}). Overrides
 * (tests, other shells) replace single services.
 */
export interface GitModule {
  readonly core: GitCore;
  readonly git: GitService;
  readonly compare: CompareService;
  readonly merge: MergeService;
}

export function createGitModule(ctx: RealContext, pages: PagesModule, pageService: PageService, overrides: RealServicesOverrides = {}): GitModule {
  const core = createGitCore(ctx, pages, pageService);
  const kept = createOverlapStashes(core, { countMarkers: conflictMarkerCounts });
  return {
    core,
    git: overrides.git ? overrides.git(ctx) : createGitService(core, kept),
    compare: overrides.compare ? overrides.compare(ctx) : createCompareService(core),
    merge: overrides.merge ? overrides.merge(ctx) : createMergeService(core, kept),
  };
}
