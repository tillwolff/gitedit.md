import { ValueStore } from '@gitedit/platform';
import { nodeIdForPath } from '@gitedit/workspace';
import type { FullTextResult, QuickOpenResult, SearchService } from '../types';
import type { RealContext } from './context';

/**
 * Quick open (FR-LINK-01, FR-EDIT-10 link picker): `@gitedit/search` in the workspace worker over the tree titles and
 * the link index's headings, with the per-repository visit history (`repo/<RepoId>/recent-pages`). Full-text search
 * (FR-SRCH-01, D-32): the worker's full-text index over the docs root.
 */
export function createSearchService(ctx: RealContext): SearchService {
  const ws = ctx.workspaceWorker;
  const recentPaths = new ValueStore<readonly string[]>([]);
  const recentPages = new ValueStore<readonly { title: string; path: string }[]>([]);
  const refresh = () => {
    const tree = ctx.tree.get();
    if (!tree) return recentPages.set([]);
    const out: { title: string; path: string }[] = [];
    for (const p of recentPaths.get()) {
      const id = nodeIdForPath(tree, p);
      const n = id ? tree.nodes.get(id) : undefined;
      if (n?.pagePath === p) out.push({ title: n.title, path: p });
    }
    const prev = recentPages.get();
    if (prev.length !== out.length || prev.some((x, i) => x.path !== out[i]!.path || x.title !== out[i]!.title)) recentPages.set(out);
  };
  ctx.repo.subscribe((r) => {
    recentPaths.set([]);
    refresh();
    if (r) void ws.recentPaths().then((p) => (recentPaths.set(p), refresh()), ctx.onError);
  });
  ctx.tree.subscribe(refresh);

  return {
    async quickOpen(query, o): Promise<QuickOpenResult> {
      await ctx.ready();
      ctx.requireRepo();
      const r = await ws.quickOpen(query, { currentPage: o?.currentPage ?? null });
      return {
        query: r.query,
        mode: r.mode,
        pages: r.pages.map((m) => ({ title: m.item.title, path: m.item.path, highlight: m.highlight })),
        headings: r.headings.map((m) => ({
          text: m.item.title,
          anchor: m.item.anchor ?? '',
          level: m.item.level ?? 2,
          pageTitle: m.item.pageTitle ?? '',
          pagePath: m.item.path,
          highlight: m.highlight,
        })),
        total: r.total,
        createTarget: r.createTarget,
        indexing: r.indexing,
      };
    },
    async fullText(query, o): Promise<FullTextResult> {
      await ctx.ready();
      ctx.requireRepo();
      const f = o?.filters;
      const r = await ws.fullTextSearch(query, {
        filters: {
          ...(f?.folder ? { pathPrefix: f.folder } : {}),
          ...(f?.tags?.length ? { tags: f.tags } : {}),
          ...(f?.statuses?.length ? { status: f.statuses } : {}),
        },
        languages: ctx.settings.get().spellcheck.languages,
        ...(o?.limit !== undefined ? { limit: o.limit } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
      });
      return {
        query: r.query,
        hits: r.hits.map((h) => ({
          path: h.path,
          title: h.title,
          titleMarks: h.titleMarks,
          snippet: h.snippet,
          marks: h.marks,
          heading: h.heading,
          matches: h.matches,
          tags: h.tags,
          status: h.status,
        })),
        total: r.total,
        searched: r.searched,
        indexing: r.indexing,
        facets: r.facets,
      };
    },
    recentPages,
    async recordVisit(path) {
      if (!ctx.repo.get()) return;
      await ctx.ready();
      recentPaths.set(await ws.recordVisit(path));
      refresh();
    },
  };
}
