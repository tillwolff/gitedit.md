import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconButton } from '@gitedit/ui';
import { isAllowedExternalUrl } from '@gitedit/platform';
import type { ViewerZoom } from '@gitedit/preview/viewer';
import { useServices } from '../../services/context';
import { plural } from '../../services/format';
import type { FilePreviewView } from '../../services/types';
import { officeViewerHost, type OfficeProgress, type OfficeSlot } from './host';
import { Loading, type LoadingProgress } from '../Loading';

const ZOOMS = [50, 75, 100, 125, 150, 200, 300] as const;
/** How long a frame may take before the loading state shows. */
export const LOADING_DELAY_MS = 150;

/** Two versions side by side scroll together: the other side's position, and where this side reports its own. */
export interface OfficeSync {
  readonly scrollTo: { readonly ratio: number; readonly n: number } | null;
  onScrolled(ratio: number): void;
}

type Office = Extract<FilePreviewView['content'], { kind: 'office' }>;

/** What the frame does, for the loading state: starting, reading the file, laying out or drawing (with the share drawn). */
function progressOf(p: OfficeProgress, name: string, format: Office['format']): LoadingProgress {
  if (p.stage === 'rendering' && p.done !== null && p.total) {
    return { caption: `Showing ${name}`, fraction: Math.min(1, p.done / p.total), detail: format === 'pptx' ? 'Drawing the slides' : 'Laying out the pages' };
  }
  const detail =
    p.stage === 'starting'
      ? 'Starting the viewer'
      : p.stage === 'reading'
        ? 'Reading the file'
        : format === 'docx'
          ? 'Laying out the pages'
          : 'Drawing the slides';
  return { caption: `Showing ${name}`, fraction: null, detail };
}

/**
 * A Word document or a presentation in the viewer frame (D-40): docx-preview or pptx-renderer in the sandbox page,
 * lent by the frame pool for as long as this view is mounted. While the frame renders, the loading state shows what
 * it does (slides counted for presentations); a document the frame kept is there at once. `page` (the File screen)
 * has a toolbar with the page count and the zoom; `pane` (a side of a diff or a merge) fits its width and scrolls with
 * the other side (`sync`). Links go through the app's allow-list. When the frame cannot show the file, `onFailed`
 * lets the caller show the simple view instead.
 */
export function OfficeView({
  view,
  content,
  url,
  variant,
  label,
  sync,
  onFailed,
}: {
  readonly view: FilePreviewView;
  readonly content: Office;
  readonly url: string;
  readonly variant: 'page' | 'pane';
  readonly label: string;
  readonly sync?: OfficeSync;
  readonly onFailed: (message: string) => void;
}) {
  const services = useServices();
  const box = useRef<HTMLDivElement>(null);
  const slot = useRef<OfficeSlot | null>(null);
  const [state, setState] = useState<{ readonly progress: OfficeProgress | null; readonly pages: number | null }>({
    progress: { stage: 'starting', done: null, total: null },
    pages: null,
  });
  const [zoom, setZoom] = useState<ViewerZoom>({ mode: 'fit' });
  // A document the frame kept shows within a few milliseconds: the loading state waits a moment so it does not flash.
  const [slow, setSlow] = useState(false);
  const latest = useRef({ onFailed, sync });
  useEffect(() => {
    latest.current = { onFailed, sync };
  });

  // A layout effect: its cleanup runs while the frame is still in the document, so the pool can move it away
  // (`moveBefore`) instead of losing it with this view's DOM (a reload would forget what the frame kept).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const s = officeViewerHost(url).acquire(el, content.key);
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), LOADING_DELAY_MS);
    slot.current = s;
    setState({ progress: { stage: 'starting', done: null, total: null }, pages: null });
    s.show(
      { format: content.format, key: content.key, name: label, data: content.data },
      {
        onProgress: (progress) => setState((x) => (x.pages === null ? { ...x, progress } : x)),
        onShown: ({ pages }) => setState({ progress: null, pages }),
        onFailed: (message) => latest.current.onFailed(message),
        onScrolled: (ratio) => latest.current.sync?.onScrolled(ratio),
        onLink: (href) => {
          if (isAllowedExternalUrl(href)) void services.system.openExternal(href).catch(() => {});
        },
      },
    );
    return () => {
      clearTimeout(timer);
      slot.current = null;
      s.release();
    };
  }, [url, content.key, content.format, content.data, label, services]);

  useEffect(() => {
    slot.current?.zoom(zoom);
  }, [zoom]);

  const target = sync?.scrollTo ?? null;
  useEffect(() => {
    if (target) slot.current?.scroll(target.ratio);
  }, [target]);

  const step = (dir: 1 | -1) => {
    const now = zoom.mode === 'fit' ? 100 : zoom.percent;
    const next = dir > 0 ? ZOOMS.find((z) => z > now) : [...ZOOMS].reverse().find((z) => z < now);
    if (next !== undefined) setZoom({ mode: 'percent', percent: next });
  };
  const unit = content.format === 'pptx' ? 'slide' : 'page';

  return (
    <div className={`ge-fp-office ge-fp-office--${variant}`} data-testid="file-office" data-format={content.format}>
      {variant === 'page' ? (
        <div className="ge-fp-toolbar" role="toolbar" aria-label={content.format === 'pptx' ? 'Slides' : 'Document'}>
          <span className="ge-fp-toolbar__info">{state.pages !== null ? plural(state.pages, unit) : view.type.label}</span>
          <span className="ge-grow" />
          <IconButton icon="minus" size={28} iconSize={14} appearance="bordered" label="Zoom out" hint="Press to zoom out" onPress={() => step(-1)} />
          <span className="ge-fp-toolbar__zoom" aria-live="polite">
            {zoom.mode === 'fit' ? 'Fit width' : `${zoom.percent}%`}
          </span>
          <IconButton icon="plus" size={28} iconSize={14} appearance="bordered" label="Zoom in" hint="Press to zoom in" onPress={() => step(1)} />
          <IconButton
            icon="fit-corners"
            size={28}
            iconSize={14}
            appearance="toggle"
            pressed={zoom.mode === 'fit'}
            label="Fit width"
            hint="Press to fit the pages to the width of the view"
            onPress={() => setZoom({ mode: 'fit' })}
          />
        </div>
      ) : null}
      <div className="ge-fp-office__stage">
        <div ref={box} className="ge-fp-office__frame" />
        {state.progress && slow ? (
          <div className="ge-fp-office__loading">
            <Loading label={`Showing ${label}`} progress={progressOf(state.progress, label, content.format)} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
