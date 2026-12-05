import { GitEditError } from '@gitedit/platform';
import { buildFilePreview, compareTables, fileText, isMediaKind, isOfficeKind, type FileContent } from '@gitedit/preview';
import { gitBlobOid } from '@gitedit/text';
import { createShikiHighlighter, type ShikiHighlighter } from '@gitedit/render';
import type { FileCompareView, FilePreviewOptions, FilePreviewView, FileService, FileVersion, PageDiffView } from '../types';
import { previewTypeOf } from '../fileTypes';
import { generateSourceRows } from './diffgen';
import type { MockFileVersions } from './data/files';

/**
 * The mock's files that are not pages (D-40): every version of the sample files (`?files=1`) and the FileService over
 * them, run in-thread with the real `@gitedit/preview` readers (Shiki for code, as in the markdown worker). Images get
 * `data:` URLs of the version's bytes; PDFs, Word documents and presentations their bytes (Word and PowerPoint for the
 * viewer frame at `viewerUrl`, dev:web serves it at `/__office/`; their simple views without one). Files the mock knows
 * only by name and size (the boards' images) preview as their placeholder picture.
 */
export interface MockFiles {
  has(path: string): boolean;
  /** The bytes of `path` at `rev` (`null` = working tree; `HEAD`, `:` and commits = the last commit; `MERGE_HEAD` = main). */
  bytesAt(path: string, rev: string | null): Uint8Array | null;
  /** A `data:` URL of a media version, `null` when the mock has no bytes for it (the caller's placeholder). */
  assetUrl(path: string, rev: string | null): string | null;
  /** Another program wrote (`bytes`) or deleted (`null`) the working-tree version. */
  write(path: string, bytes: Uint8Array | null): void;
  service(o: {
    readonly assetUrl: (path: string, rev: string | null) => string;
    readonly isAsset: (path: string) => boolean;
    readonly viewerUrl: string | null;
  }): FileService;
  /** The diff of a sample file between the last commit and the working tree (Changes, Compare). */
  diff(path: string, base: Omit<PageDiffView, 'additions' | 'deletions' | 'changes' | 'rendered' | 'source' | 'frontMatter' | 'binary'>): Promise<PageDiffView>;
}

const MIME: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

function dataUrl(path: string, bytes: Uint8Array): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${MIME[ext] ?? 'application/octet-stream'};base64,${btoa(bin)}`;
}

export function createMockFiles(seed: readonly MockFileVersions[]): MockFiles {
  const files = new Map<string, MockFileVersions>(seed.map((f) => [f.path, f]));
  let shiki: ShikiHighlighter | undefined;
  const highlight = (code: string, language: string) => (shiki ??= createShikiHighlighter()).highlight(code, language);

  const bytesAt = (path: string, rev: string | null): Uint8Array | null => {
    const f = files.get(path);
    if (!f) return null;
    if (rev === null) return f.worktree;
    if (rev === 'MERGE_HEAD') return f.theirs ?? f.head;
    return f.head;
  };

  const notFound = (v: FileVersion) => new GitEditError('NOT_FOUND', `${v.path.slice(v.path.lastIndexOf('/') + 1)} is not in this version.`);

  const contentOf = async (path: string, bytes: Uint8Array): Promise<FileContent> => buildFilePreview(path, bytes, { highlight });

  const textOf = async (path: string, bytes: Uint8Array | null): Promise<string | null> => {
    if (!bytes) return null;
    try {
      return await fileText(path, bytes);
    } catch {
      return null;
    }
  };

  return {
    has: (path) => files.has(path),
    bytesAt,
    assetUrl(path, rev) {
      const bytes = bytesAt(path, rev);
      return bytes && isMediaKind(previewTypeOf(path).kind) ? dataUrl(path, bytes) : null;
    },
    write(path, bytes) {
      const f = files.get(path);
      if (f) files.set(path, { ...f, worktree: bytes });
    },
    service({ assetUrl, isAsset, viewerUrl }) {
      const preview = async (v: FileVersion, o?: FilePreviewOptions): Promise<FilePreviewView> => {
        const type = previewTypeOf(v.path);
        const bytes = bytesAt(v.path, v.rev);
        if (!bytes) {
          // The boards' images: known by name and size only, shown as their placeholder.
          if (!files.has(v.path) && isAsset(v.path) && isMediaKind(type.kind))
            return { path: v.path, rev: v.rev, type, size: null, url: assetUrl(v.path, v.rev), content: { kind: 'media' } };
          throw notFound(v);
        }
        const format = viewerUrl && !o?.simple ? (type.kind === 'document' ? 'docx' : type.kind === 'slides' ? 'pptx' : null) : null;
        const content: FilePreviewView['content'] =
          type.kind === 'pdf'
            ? { kind: 'pdf', data: bytes.slice() }
            : isMediaKind(type.kind)
              ? { kind: 'media' }
              : format
                ? { kind: 'office', format, data: bytes.slice(), key: await gitBlobOid(bytes) }
                : await contentOf(v.path, bytes);
        return { path: v.path, rev: v.rev, type, size: bytes.byteLength, url: assetUrl(v.path, v.rev), content };
      };
      const orNull = (v: FileVersion | null, o?: FilePreviewOptions) =>
        v ? preview(v, o).catch((err: unknown) => (err instanceof GitEditError && err.code === 'NOT_FOUND' ? null : Promise.reject(err))) : null;
      return {
        viewerUrl,
        preview,
        async compare(old, next, o): Promise<FileCompareView> {
          const [a, b] = await Promise.all([orNull(old, o), orNull(next, o)]);
          const table = (p: FilePreviewView | null) => (p?.content.kind === 'table' ? p.content.sheets : null);
          const tables =
            (a === null || a.content.kind === 'table') && (b === null || b.content.kind === 'table') && (a ?? b) !== null
              ? compareTables(table(a), table(b))
              : null;
          return { old: a, new: b, tables };
        },
      };
    },
    async diff(path, base) {
      const f = files.get(path);
      if (!f) throw new GitEditError('NOT_FOUND', 'No such file.');
      const type = previewTypeOf(path);
      const decoder = new TextDecoder();
      const asText = async (bytes: Uint8Array | null) =>
        bytes === null
          ? null
          : isOfficeKind(type.kind)
            ? textOf(path, bytes)
            : type.kind === 'table' || type.kind === 'code' || type.kind === 'text' || /\.svg$/i.test(path)
              ? decoder.decode(bytes)
              : null;
      const [oldText, newText] = await Promise.all([asText(f.head), asText(f.worktree)]);
      const text = oldText !== null || newText !== null ? generateSourceRows(oldText ?? '', newText ?? '') : null;
      const binary = !(type.kind === 'table' || type.kind === 'code' || type.kind === 'text');
      return {
        ...base,
        additions: text?.additions ?? 0,
        deletions: text?.deletions ?? 0,
        // The Text view navigates by its rows' changes.
        changes: [],
        rendered: [],
        source: text?.rows ?? [],
        frontMatter: null,
        binary: binary
          ? {
              oldUrl: f.head ? dataUrl(path, f.head) : null,
              newUrl: f.worktree ? dataUrl(path, f.worktree) : null,
              oldSize: f.head?.byteLength ?? null,
              newSize: f.worktree?.byteLength ?? null,
            }
          : null,
        ...(type.kind !== 'code' && type.kind !== 'text'
          ? { file: { kind: type.kind, old: f.head ? { path, rev: 'HEAD' } : null, new: f.worktree ? { path, rev: null } : null } }
          : {}),
      };
    },
  };
}
