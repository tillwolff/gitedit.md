import { GitEditError, type Bytes, type DirEntry, type RelPath, type RepoId } from '@gitedit/platform';
import type { ConnectionTest, ModelInfo, ShapeInfo } from '@gitedit/ai';
import type { DiagramFormat } from '@gitedit/drawio';
import type { AiBackend, AiEnvironment } from '../ai/env';
import { createBrowserMedia } from '../ai/media';
import { decodeText } from '../ai/toolHost';
import type { WorkspaceService } from '../types';
import type { RealContext } from './context';

/**
 * The AI host calls of the real shell (FR-AI-10, FR-AI-11, FR-AI-20): reading files of the whole repository for the
 * AI, with the host's own checks (inside the repository after resolving symbolic links, never `.git`, never a file
 * git ignores). A structural copy of the desktop `HostApi` methods, like `AppHostApi`; the desktop renderer checks at
 * compile time that `HostApi` satisfies it (`apps/desktop/src/renderer/contract.ts`).
 */
export interface AppAiHostApi {
  /** Files below `folder` that git tracks or that are new and not ignored, with their sizes. */
  aiListFiles(repoId: RepoId, folder: RelPath): Promise<{ path: RelPath; size: number }[]>;
  /** A file's bytes for AI: `PERMISSION_DENIED` for ignored files and links leaving the repository, `NOT_FOUND`. */
  aiReadFile(repoId: RepoId, path: RelPath): Promise<Bytes>;
  /** `PERMISSION_DENIED` for a link or other name of another file, or an ignored file; a missing file passes. */
  aiCheckPath(repoId: RepoId, path: RelPath): Promise<void>;
  /** `git grep` over tracked and new, not ignored files (plain text, any case). */
  aiSearchFiles(repoId: RepoId, query: string, o: { folder: RelPath | null; limit: number }): Promise<{ path: RelPath; line: number; text: string }[]>;
}

/** draw.io for AI in the real shell: the hidden render instance (`diagramRendering.ts`). */
export interface RealDiagramAi {
  reference(topic: 'xml' | 'style' | 'mermaid' | 'csv'): Promise<string>;
  searchShapes(query: string, limit: number): Promise<readonly ShapeInfo[]>;
  convert(source: { readonly mermaid: string } | { readonly csv: string }): Promise<string>;
  prepare(modelXml: string, cells: readonly string[] | null): Promise<string>;
  layout(modelXml: string, specs: readonly string[]): Promise<string>;
  render(xml: string, format: DiagramFormat, imagePage: number): Promise<{ readonly xml: string; readonly image?: string | Uint8Array }>;
}

/** A backend for shells without one (web): nothing is sent anywhere; Settings shows AI as not available. */
export const UNAVAILABLE_AI_BACKEND: AiBackend = {
  key: async () => ({ status: 'none', hint: null }),
  setKey: async () => {
    throw new GitEditError('UNSUPPORTED', 'AI is not available in this version of GitEdit.md.');
  },
  removeKey: async () => ({ status: 'none', hint: null }),
  accounts: null,
  // eslint-disable-next-line require-yield
  async *stream() {
    throw new GitEditError('UNSUPPORTED', 'AI is not available in this version of GitEdit.md.');
  },
  models: async (): Promise<readonly ModelInfo[]> => [],
  test: async (): Promise<ConnectionTest> => ({ ok: false, tools: null, images: null, message: 'AI is not available in this version of GitEdit.md.' }),
  mcp: null,
};

export function createRealAiEnvironment(ctx: RealContext, o: { readonly workspace: WorkspaceService; readonly diagrams: RealDiagramAi }): AiEnvironment {
  const repoId = () => ctx.requireRepo().repoId;
  const host = () => ctx.host.remote as unknown as AppAiHostApi;
  const ws = ctx.workspaceWorker;
  const backend = ctx.deps.ai?.backend ?? UNAVAILABLE_AI_BACKEND;
  return {
    backend,
    store: {
      get: (k) => ctx.appData.get(k),
      set: (k, v) => ctx.appData.set(k, v),
      delete: (k) => ctx.appData.delete(k),
    },
    files: {
      async pageLinks(path, text) {
        await ctx.ready();
        return ws.aiPageLinks(path, text);
      },
      async assetUsers(path) {
        await ctx.ready();
        return ws.aiFileUsers(path);
      },
      async revisionText(path, rev) {
        await ctx.ready();
        const r = await ws.readRevisionText(rev, path).catch((err: unknown) => {
          if (err instanceof GitEditError && (err.code === 'NOT_FOUND' || err.code === 'INVALID_REF')) return null;
          throw err;
        });
        return r?.text ?? null;
      },
      listFiles: (folder) => host().aiListFiles(repoId(), folder),
      // The walk the workspace worker's delete makes (`hostPorts.ts`), so this is what a delete of the folder takes.
      async filesOnDisk(folder) {
        const out: RelPath[] = [];
        let cursor: string | null = null;
        try {
          do {
            const page: { paths: RelPath[]; cursor: string | null } = await ctx.host.remote.fsWalk(repoId(), folder, { cursor, limit: 1000 });
            out.push(...page.paths);
            cursor = page.cursor;
          } while (cursor !== null);
        } catch (err) {
          if (!(err instanceof GitEditError && err.code === 'NOT_FOUND')) throw err;
        }
        return out;
      },
      readFile: (path) => host().aiReadFile(repoId(), path),
      checkPath: (path) => host().aiCheckPath(repoId(), path),
      searchFiles: (query, so) => host().aiSearchFiles(repoId(), query, { folder: so.folder, limit: so.limit }),
      async checkText(path, text) {
        await ctx.ready();
        return ctx.checksWorker.checkText({ path, text });
      },
      async templates() {
        const dir = ctx.config.get()?.repo.pages.templatesDir ?? '.gitedit/templates';
        const entries = await ctx.host.remote.fsReadDir(repoId(), dir).catch((): DirEntry[] => []);
        return entries.filter((e) => e.kind === 'file' && /\.md$/i.test(e.name)).map((e) => ({ name: e.name.replace(/\.md$/i, ''), path: `${dir}/${e.name}` }));
      },
      async replaceFile(path, bytes) {
        const plan = await o.workspace.plan({ kind: 'replaceFile', path, bytes });
        try {
          await o.workspace.apply(plan.id);
        } catch (err) {
          await o.workspace.discardPlan(plan.id).catch(() => {});
          throw err;
        }
      },
    },
    media: createBrowserMedia(),
    drawio: o.diagrams,
    now: () => ctx.now(),
    onError: (err) => ctx.onError(err),
  };
}

/** UTF-8 text of bytes (re-exported for the host side of tests). */
export { decodeText };
