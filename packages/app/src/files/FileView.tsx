import { lazy, Suspense, useState } from 'react';
import { Icon, type IconName } from '@gitedit/ui';
import type { RenderResult } from '@gitedit/render';
import { PREVIEW_LIMITS, type FileKind, type PreviewCharset, type SlideText, type TableSheet } from '@gitedit/preview';
import { Rendered } from '../components/Rendered';
import { useQuery, useServices } from '../services/context';
import { describeError } from '../services/errors';
import { plural, sizeLabel } from '../services/format';
import type { FilePreviewView } from '../services/types';
import { Loading } from './Loading';
import { OfficeView, type OfficeSync } from './office/OfficeView';
import { TableGrid, type GridRow } from './TableGrid';
import './files.css';

/** pdf.js and its view are their own chunk: only loaded when a PDF is shown. */
const PdfView = lazy(() => import('./PdfView').then((m) => ({ default: m.PdfView })));

export type FileViewVariant = 'page' | 'pane';

/** The icon of a kind of file (lists, the File screen's kind line). */
export function fileIcon(kind: FileKind): IconName {
  switch (kind) {
    case 'image':
      return 'image';
    case 'table':
    case 'spreadsheet':
      return 'table';
    case 'code':
      return 'code';
    case 'diagram':
      return 'shapes';
    case 'document':
    case 'markdown':
      return 'book';
    case 'slides':
      return 'list-bullets';
    default:
      return 'file';
  }
}

/** "PDF document · 3.2 MB", "Excel workbook · 2 sheets". */
export function fileSummary(view: FilePreviewView): string {
  const parts: string[] = [view.type.label];
  const c = view.content;
  if (c.kind === 'table' && c.sheets.length > 1) parts.push(plural(c.sheets.length, 'sheet'));
  if (c.kind === 'slides') parts.push(plural(c.slides.length, 'slide'));
  if (c.kind === 'code') parts.push(plural(c.lineCount, 'line'));
  if (view.size !== null) parts.push(sizeLabel(view.size));
  return parts.join(' · ');
}

/**
 * The read-only view of one version of a file (FR-ASSET-12, D-40): images, video and audio from the file's URL, PDFs
 * with pdf.js, Word documents and presentations in the viewer frame (docx-preview, pptx-renderer; their simple views
 * when the frame cannot show them), tables, code and text from their converted preview; otherwise why there is no
 * preview. `page` is the File screen; `pane` a side of a diff or a merge pane (compact). `label` names the picture,
 * player or table for assistive technology (default: the file name; merge panes add the branch). `sync` scrolls two
 * viewer frames together (a diff).
 */
export function FileView({
  view,
  variant,
  label,
  sync,
}: {
  readonly view: FilePreviewView;
  readonly variant: FileViewVariant;
  readonly label?: string;
  readonly sync?: OfficeSync;
}) {
  const name = label ?? view.path.slice(view.path.lastIndexOf('/') + 1);
  const c = view.content;
  switch (c.kind) {
    case 'pdf':
      return (
        <Suspense fallback={<Spinning label="Loading the PDF" />}>
          <PdfView data={c.data} variant={variant} label={name} />
        </Suspense>
      );
    case 'media':
      switch (view.type.kind) {
        case 'video':
          return (
            <div className="ge-fp-media">
              {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- a repository video comes without a captions file to load */}
              <video className="ge-fp-media__video" src={view.url} controls preload="metadata" aria-label={name} data-testid="file-video" />
            </div>
          );
        case 'audio':
          return (
            <div className="ge-fp-media">
              {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- a repository recording comes without a captions file to load */}
              <audio src={view.url} controls preload="metadata" aria-label={name} data-testid="file-audio" />
            </div>
          );
        default:
          return <ImageView url={view.url} name={name} variant={variant} />;
      }
    case 'office':
      return <OfficeFile view={view} content={c} variant={variant} label={name} {...(sync ? { sync } : {})} />;
    case 'table':
      return <TableView sheets={c.sheets} spreadsheet={view.type.kind === 'spreadsheet'} variant={variant} name={name} note={charsetNote(c.charset)} />;
    case 'document':
      return <HtmlView view={view} html={c.html} className="ge-fp-doc" />;
    case 'code': {
      const truncated = c.truncated
        ? `Showing the first ${PREVIEW_LIMITS.codeLines.toLocaleString('en-US')} of ${c.lineCount.toLocaleString('en-US')} lines.`
        : null;
      const note = [truncated, charsetNote(c.charset)].filter((n) => n !== null).join(' ');
      return <HtmlView view={view} html={codeHtml(c.html, view.type.label, c.lineCount)} className="ge-fp-code" note={note || null} />;
    }
    case 'slides':
      return <SlidesView slides={c.slides} />;
    case 'none':
      return <NoPreview icon={fileIcon(view.type.kind)} message={c.message} />;
  }
}

export { Loading } from './Loading';

/** What a table or text preview says when the file is not UTF-8 and was read in the Windows code page (FR-ASSET-12). */
export function charsetNote(charset: PreviewCharset | undefined): string | null {
  return charset === 'windows-1252' ? 'This file is not saved as UTF-8, so it is shown as Windows-1252 (Western European).' : null;
}

function Spinning({ label }: { readonly label: string }) {
  return <Loading label={label} />;
}

type Office = Extract<FilePreviewView['content'], { kind: 'office' }>;

/**
 * A Word document or a presentation: the viewer frame while the shell has one and it can show the file; otherwise the
 * simple view (`files.preview` with `simple`: the document as HTML, the slides as text) with the reason.
 */
function OfficeFile({
  view,
  content,
  variant,
  label,
  sync,
}: {
  readonly view: FilePreviewView;
  readonly content: Office;
  readonly variant: FileViewVariant;
  readonly label: string;
  readonly sync?: OfficeSync;
}) {
  const services = useServices();
  const url = services.files.viewerUrl;
  const [failed, setFailed] = useState<string | null>(url ? null : 'This app has no document viewer.');
  if (url && failed === null)
    return <OfficeView view={view} content={content} url={url} variant={variant} label={label} {...(sync ? { sync } : {})} onFailed={setFailed} />;
  return <SimpleOffice view={view} variant={variant} label={label} reason={failed} />;
}

function SimpleOffice({
  view,
  variant,
  label,
  reason,
}: {
  readonly view: FilePreviewView;
  readonly variant: FileViewVariant;
  readonly label: string;
  readonly reason: string | null;
}) {
  const services = useServices();
  const q = useQuery((signal) => services.files.preview({ path: view.path, rev: view.rev }, { signal, simple: true }), [view.path, view.rev]);
  if (q.status === 'loading') return <Loading label={`Loading ${label}`} />;
  if (q.status === 'error') return <NoPreview icon={fileIcon(view.type.kind)} message={describeError(q.error).message} />;
  return (
    <div className="ge-fp-simple" data-testid="file-simple">
      {reason ? <p className="ge-fp-note ge-fp-simple__note">{`${reason} A simple view of the file:`}</p> : null}
      <FileView view={q.value} variant={variant} label={label} />
    </div>
  );
}

export function NoPreview({ icon, message }: { readonly icon: IconName; readonly message: string }) {
  return (
    <div className="ge-fp-none" data-testid="file-no-preview">
      <Icon name={icon} size={22} strokeWidth={1.5} />
      <p>{message}</p>
    </div>
  );
}

/** Images on a checkerboard (transparent parts stay visible); a press shows the actual size and back. */
function ImageView({ url, name, variant }: { readonly url: string; readonly name: string; readonly variant: FileViewVariant }) {
  const [actual, setActual] = useState(false);
  const [failed, setFailed] = useState(false);
  if (failed) return <NoPreview icon="image" message="This image could not be shown." />;
  return (
    <div className={`ge-fp-image ge-fp-image--${variant}${actual ? ' is-actual' : ''}`}>
      <button
        type="button"
        className="ge-fp-image__button"
        aria-pressed={actual}
        aria-label={actual ? `${name}, actual size` : name}
        title={actual ? 'Press to fit the image to the view' : 'Press to show the image at its actual size'}
        onClick={() => setActual(!actual)}
      >
        <img src={url} alt={name} onError={() => setFailed(true)} data-testid="file-image" />
      </button>
    </div>
  );
}

/**
 * Trusted HTML through the one sink of the app (`Rendered`: `commitBlocks`, the `gitedit-html` policy). Word
 * documents arrive sanitized (GitHub schema) from the markdown worker, code as Shiki output or escaped text; links
 * inside go through the same handling as in pages (external ones to the browser, anchors in place).
 */
function HtmlView({
  view,
  html,
  className,
  note,
}: {
  readonly view: FilePreviewView;
  readonly html: string;
  readonly className: string;
  readonly note?: string | null;
}) {
  const result: RenderResult = {
    path: view.path,
    title: '',
    blocks: [{ key: blockKey(html), kind: 'html', from: 0, to: 0, html }],
    outline: [],
    frontMatter: null,
    links: [],
    diagnostics: [],
    durationMs: 0,
  };
  return (
    <div className={`${className}-wrap`}>
      <Rendered result={result} path={view.path} rev={view.rev} className={className} />
      {note ? <p className="ge-fp-note">{note}</p> : null}
    </div>
  );
}

/** A key that changes with the HTML (the DOM commit reuses blocks by key). */
function blockKey(html: string): string {
  let h = 5381;
  for (let i = 0; i < html.length; i++) h = ((h << 5) + h + html.charCodeAt(i)) | 0;
  return `file:${html.length}:${(h >>> 0).toString(36)}`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;'));
}

/** The code block chrome of pages (`.ge-code`: language and Copy) around highlighted code with line numbers. */
function codeHtml(inner: string, label: string, lines: number): string {
  return (
    `<div class="ge-code"><div class="ge-code__header"><span class="ge-code__lang">${escapeHtml(label)} · ${escapeHtml(plural(lines, 'line'))}</span>` +
    `<button type="button" class="ge-code__copy" aria-label="Copy code" data-hint="Press to copy the code"><span class="ge-code__copy-label">Copy</span></button></div>${inner}</div>`
  );
}

/** Slides as cards: number, title, the text with its outline levels, and the speaker notes. */
function SlidesView({ slides }: { readonly slides: readonly SlideText[] }) {
  if (slides.length === 0) return <NoPreview icon="list-bullets" message="This presentation has no slides." />;
  return (
    <ol className="ge-fp-slides" data-testid="file-slides">
      {slides.map((s) => (
        <li key={s.number} className="ge-fp-slide" aria-label={`Slide ${s.number}${s.title ? `: ${s.title}` : ''}`}>
          <span className="ge-fp-slide__number">{s.number}</span>
          <div className="ge-fp-slide__card">
            {s.title ? <h3 className="ge-fp-slide__title">{s.title}</h3> : <p className="ge-fp-slide__untitled">Untitled slide</p>}
            {s.paragraphs.length ? (
              <ul className="ge-fp-slide__text">
                {s.paragraphs.map((p, i) => (
                  <li key={i} style={{ marginInlineStart: p.level * 20 }}>
                    {p.text}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          {s.notes.length ? (
            <div className="ge-fp-slide__notes">
              <span>Notes</span>
              {s.notes.map((n, i) => (
                <p key={i}>{n}</p>
              ))}
            </div>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

/** Rows of one sheet for a {@link TableGrid}; CSV and TSV files use their first row as the header. */
export function sheetRows(sheet: TableSheet, csvHeader: boolean): { readonly header: readonly string[] | 'letters'; readonly rows: GridRow[] } {
  const start = csvHeader && sheet.rows.length > 1 ? 1 : 0;
  const rows: GridRow[] = sheet.rows.slice(start).map((cells, i) => ({ key: String(i + start), cells, number: i + start + 1 }));
  return { header: start === 1 ? sheet.rows[0]! : 'letters', rows };
}

/** Sheet tabs over one {@link TableGrid}; a note when rows or columns were left out, and `note` (the character set). */
function TableView({
  sheets,
  spreadsheet,
  variant,
  name,
  note,
}: {
  readonly sheets: readonly TableSheet[];
  readonly spreadsheet: boolean;
  readonly variant: FileViewVariant;
  readonly name: string;
  readonly note: string | null;
}) {
  const [index, setIndex] = useState(0);
  const sheet = sheets[Math.min(index, sheets.length - 1)];
  if (!sheet) return <NoPreview icon="table" message="This workbook has no sheets." />;
  const { header, rows } = sheetRows(sheet, !spreadsheet);
  return (
    <div className={`ge-fp-table ge-fp-table--${variant}`}>
      {sheets.length > 1 ? <SheetTabs names={sheets.map((s) => s.name)} index={index} onSelect={setIndex} /> : null}
      {rows.length === 0 && header === 'letters' ? (
        <p className="ge-fp-message">This sheet is empty.</p>
      ) : (
        <TableGrid
          key={`${index}:${sheet.name}`}
          rows={rows}
          header={header}
          columnCount={Math.min(sheet.columnCount, Math.max(header === 'letters' ? 0 : header.length, ...rows.map((r) => r.cells?.length ?? 0)))}
          label={sheets.length > 1 ? `${name}, sheet ${sheet.name}` : name}
          merges={sheet.merges}
        />
      )}
      {sheet.truncated ? (
        <p className="ge-fp-note">{`Showing ${plural(sheet.rows.length, 'row')} of ${sheet.rowCount.toLocaleString('en-US')} and ${Math.min(sheet.columnCount, 200)} of ${plural(sheet.columnCount, 'column')}.`}</p>
      ) : null}
      {note ? <p className="ge-fp-note">{note}</p> : null}
    </div>
  );
}

/** Tabs for the sheets of a workbook (arrow keys move between them). */
export function SheetTabs({
  names,
  index,
  onSelect,
  marks,
}: {
  readonly names: readonly string[];
  readonly index: number;
  onSelect(i: number): void;
  /** A diff mark per sheet (`added`, `removed`, `changed`), shown as a status letter. */
  readonly marks?: readonly ('same' | 'changed' | 'added' | 'removed')[];
}) {
  const letter = { added: 'A', removed: 'D', changed: 'M', same: '' } as const;
  return (
    <div
      className="ge-fp-tabs"
      role="tablist"
      aria-label="Sheets"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const next = (index + (e.key === 'ArrowRight' ? 1 : names.length - 1)) % names.length;
        onSelect(next);
        (e.currentTarget.children[next] as HTMLElement | undefined)?.focus();
      }}
    >
      {names.map((n, i) => {
        const mark = marks?.[i] ?? 'same';
        return (
          <button
            key={`${i}:${n}`}
            type="button"
            role="tab"
            aria-selected={i === index}
            tabIndex={i === index ? 0 : -1}
            className="ge-fp-tabs__tab"
            onClick={() => onSelect(i)}
          >
            {n}
            {mark !== 'same' ? (
              <span className={`ge-fp-tabs__mark is-${mark}`} aria-label={mark === 'added' ? 'added' : mark === 'removed' ? 'removed' : 'changed'}>
                {letter[mark]}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
