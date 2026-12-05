import { GitEditError, isGitEditError, throwIfAborted } from '@gitedit/platform';
import { transfer } from '@gitedit/rpc';
import { isMediaKind, PREVIEW_LIMITS, type FileType, type OfficeFormat } from '@gitedit/preview';
import { gitBlobOid } from '@gitedit/text';
import type { FileCompareView, FilePreviewView, FileService, FileVersion, PageService } from '../types';
import type { RealContext } from './context';
import { previewTypeOf } from '../fileTypes';

/**
 * The FileService over the host and the markdown worker (FR-ASSET-12..14, D-40). Images, video and audio are not
 * read here: the renderer loads them from `pages.assetUrl` (`gitedit-asset://`); only the size of a working-tree file
 * is asked for. PDFs, Word documents and presentations are read and handed to their viewers as bytes (pdf.js; the
 * sandboxed viewer frame, with the git blob id as the key it keeps what it rendered under; the renderer cannot fetch
 * the asset scheme, another origin). Everything else is read once (the working tree through the host's file system, a
 * revision as a git blob), handed to the markdown worker (transferred, not copied) and converted there, Word and
 * PowerPoint files too when there is no viewer or it could not show them (`simple`).
 */

/** Files above this are not read for a converted preview (the readers show far less anyway). */
const MAX_READ_BYTES = Math.max(PREVIEW_LIMITS.officeBytes, 4 * PREVIEW_LIMITS.textBytes);
/** PDFs above this are not shown. */
const MAX_PDF_BYTES = 256 * 1024 * 1024;

interface Read {
  readonly size: number | null;
  /** `null` when the file is too large to read for a preview. */
  readonly bytes: Uint8Array | null;
  /** The git blob id of the bytes (revisions: from git; the working tree: computed when asked for). */
  readonly oid: string | null;
}

const OFFICE: Partial<Record<FileType['kind'], OfficeFormat>> = { document: 'docx', slides: 'pptx' };

export function createFileService(ctx: RealContext, pages: Pick<PageService, 'assetUrl'>): FileService {
  const viewerUrl = ctx.deps.officeViewerUrl === undefined ? 'gitedit-render://office/index.html' : ctx.deps.officeViewerUrl;
  const notFound = (v: FileVersion) =>
    new GitEditError('NOT_FOUND', `${v.path.slice(v.path.lastIndexOf('/') + 1)} is not in this version.`, { details: { path: v.path, rev: v.rev } });

  const stat = async (v: FileVersion): Promise<number> => {
    const st = await ctx.host.remote.fsStat(ctx.requireRepo().repoId, v.path);
    if (!st || st.kind !== 'file') throw notFound(v);
    return st.size;
  };

  const read = async (v: FileVersion, signal: AbortSignal | undefined, max = MAX_READ_BYTES): Promise<Read> => {
    const { repoId } = ctx.requireRepo();
    if (v.rev === null) {
      const size = await stat(v);
      if (size > max) return { size, bytes: null, oid: null };
      try {
        const bytes = await ctx.host.remote.fsReadFile(repoId, v.path, signal ? { signal } : undefined);
        return { size: bytes.byteLength, bytes, oid: null };
      } catch (err) {
        if (isGitEditError(err, 'NOT_FOUND')) throw notFound(v);
        throw err;
      }
    }
    try {
      const { bytes, oid } = await ctx.host.remote.gitReadBlob(repoId, v.rev, v.path);
      return { size: bytes.byteLength, bytes: bytes.byteLength > max ? null : bytes, oid };
    } catch (err) {
      if (isGitEditError(err, 'NOT_FOUND', 'INVALID_REF')) throw notFound(v);
      throw err;
    }
  };

  const view = (v: FileVersion, type: FileType, size: number | null, content: FilePreviewView['content']): FilePreviewView => ({
    path: v.path,
    rev: v.rev,
    type,
    size,
    url: pages.assetUrl(v.path, v.rev),
    content,
  });

  const tooLarge = { kind: 'none', reason: 'too-large', message: 'This file is too large to preview.' } as const;

  /**
   * An image, video or audio version: only the working tree's size is asked for (a revision is not read just for its
   * size). A PDF version: its bytes.
   */
  const media = async (v: FileVersion, type: FileType, signal?: AbortSignal): Promise<FilePreviewView> => {
    if (type.kind !== 'pdf') return view(v, type, v.rev === null ? await stat(v) : null, { kind: 'media' });
    const r = await read(v, signal, MAX_PDF_BYTES);
    return view(v, type, r.size, r.bytes ? { kind: 'pdf', data: r.bytes } : tooLarge);
  };

  /** A Word or PowerPoint version for the viewer frame: its bytes and its blob id. */
  const office = async (v: FileVersion, type: FileType, format: OfficeFormat, signal?: AbortSignal): Promise<FilePreviewView> => {
    const r = await read(v, signal);
    if (!r.bytes) return view(v, type, r.size, tooLarge);
    return view(v, type, r.size, { kind: 'office', format, data: r.bytes, key: r.oid ?? (await gitBlobOid(r.bytes)) });
  };

  const forViewer = (type: FileType, simple: boolean | undefined) => (viewerUrl && !simple ? OFFICE[type.kind] : undefined);

  const preview: FileService['preview'] = async (v, o) => {
    throwIfAborted(o?.signal);
    const type = previewTypeOf(v.path);
    if (isMediaKind(type.kind)) return media(v, type, o?.signal);
    const format = forViewer(type, o?.simple);
    if (format) return office(v, type, format, o?.signal);
    const r = await read(v, o?.signal);
    if (!r.bytes) return view(v, type, r.size, tooLarge);
    const content = await ctx.markdownWorker.previewFile(
      transfer({ path: v.path, bytes: r.bytes }, [r.bytes.buffer]),
      o?.signal ? { signal: o.signal } : undefined,
    );
    return view(v, type, r.size, content);
  };

  return {
    viewerUrl,
    preview,
    async compare(old, next, o) {
      throwIfAborted(o?.signal);
      const path = next?.path ?? old?.path;
      if (!path) throw new GitEditError('INVALID_ARGUMENT', 'Nothing to compare.');
      const type = previewTypeOf(path);
      // A side that is gone (deleted in the working tree since the list was read) shows as missing.
      const orNull = <T>(p: Promise<T>) => p.catch((err: unknown) => (isGitEditError(err, 'NOT_FOUND') ? null : Promise.reject(err)));
      const format = forViewer(type, o?.simple);
      if (isMediaKind(type.kind) || format) {
        const one = (v: FileVersion) => (format ? office(v, previewTypeOf(v.path), format, o?.signal) : media(v, previewTypeOf(v.path), o?.signal));
        const [a, b] = await Promise.all([old ? orNull(one(old)) : null, next ? orNull(one(next)) : null]);
        return { old: a, new: b, tables: null };
      }
      const [ra, rb] = await Promise.all([old ? orNull(read(old, o?.signal)) : null, next ? orNull(read(next, o?.signal)) : null]);
      const buffers = [ra?.bytes?.buffer, rb?.bytes?.buffer].filter((b): b is ArrayBuffer => b instanceof ArrayBuffer && b !== undefined);
      const data = await ctx.markdownWorker.compareFiles(
        transfer({ path, old: ra?.bytes ?? null, new: rb?.bytes ?? null }, [...new Set(buffers)]),
        o?.signal ? { signal: o.signal } : undefined,
      );
      const side = (v: FileVersion | null, r: Read | null, content: FilePreviewView['content'] | null): FilePreviewView | null =>
        v && r ? view(v, previewTypeOf(v.path), r.size, r.bytes ? (content ?? tooLarge) : tooLarge) : null;
      const result: FileCompareView = { old: side(old, ra, data.old), new: side(next, rb, data.new), tables: data.tables };
      return result;
    },
  };
}
