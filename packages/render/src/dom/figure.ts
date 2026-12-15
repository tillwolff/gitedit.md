import type { Disposable } from '@gitedit/platform';
import { describeMermaid } from '../mermaid';
import type { MermaidRenderer, MermaidRenderResult, Theme } from '../types';
import { icon, type IconName } from './icons';
import { htmlPolicy } from './policy';
import { attachDiagramZoom, formatZoom, type DiagramZoom } from './zoom';

/**
 * The Mermaid figure (Main.md §2.4 item 7, PipelineDiagram.md): bordered figure, zoom toolbar top right
 * (Zoom out, readout "100%", Zoom in, divider, Fit to width, Open full screen; hover hints "Press to ..."), the
 * diagram in a shadow root (its `<style>` cannot leak into the page) inside a pan/zoom viewport, the caption
 * "mermaid · drag to pan · Ctrl + scroll to zoom" bottom left. Errors replace the diagram with the source and
 * "Line N: message" in the error colour (FR-MD-04; error state proposed in PipelineDiagram.md §4). Full screen is
 * an in-app overlay with the same toolbar plus Close (Escape closes).
 */
export interface MermaidFigure extends Disposable {
  /** Re-renders for a theme (cached per code + theme + version by the host). */
  setTheme(theme: Theme): void;
  readonly rendered: Promise<MermaidRenderResult | null>;
  openFullScreen(): void;
}

export interface MountOptions {
  readonly renderer?: MermaidRenderer;
  readonly theme: Theme;
  /** 1-based page line of the first diagram line (for error messages). */
  readonly startLine: number;
}

const isMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

interface ToolbarHandle {
  readonly element: HTMLElement;
  setLevel(level: number): void;
}

function button(doc: Document, name: IconName, label: string, hint: string, onClick: () => void): HTMLButtonElement {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = 'ge-mermaid__tool';
  b.setAttribute('aria-label', label);
  b.dataset['hint'] = hint;
  b.append(icon(doc, name));
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return b;
}

function toolbar(doc: Document, zoom: () => DiagramZoom | null, extra: { name: IconName; label: string; hint: string; onClick: () => void }): ToolbarHandle {
  const bar = doc.createElement('div');
  bar.className = 'ge-mermaid__toolbar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Diagram zoom');
  const readout = doc.createElement('span');
  readout.className = 'ge-mermaid__readout';
  readout.setAttribute('aria-live', 'polite');
  readout.textContent = '100%';
  const divider = doc.createElement('span');
  divider.className = 'ge-mermaid__divider';
  divider.setAttribute('aria-hidden', 'true');
  bar.append(
    button(doc, 'zoom-out', 'Zoom out', 'Press to zoom out', () => zoom()?.zoomOut()),
    readout,
    button(doc, 'zoom-in', 'Zoom in', 'Press to zoom in', () => zoom()?.zoomIn()),
    divider,
    button(doc, 'fit', 'Fit to width', 'Press to fit the diagram to the width', () => zoom()?.fitToWidth()),
    button(doc, extra.name, extra.label, extra.hint, extra.onClick),
  );
  // Double click on the readout resets to 100%.
  readout.addEventListener('dblclick', () => zoom()?.reset());
  return { element: bar, setLevel: (l) => (readout.textContent = formatZoom(l)) };
}

function svgSize(svg: SVGSVGElement | null): { width: number; height: number } {
  if (!svg) return { width: 0, height: 0 };
  const vb = svg
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (vb && vb.length === 4 && vb.every(Number.isFinite)) return { width: vb[2]!, height: vb[3]! };
  return { width: Number(svg.getAttribute('width')) || 0, height: Number(svg.getAttribute('height')) || 0 };
}

const SHADOW_CSS = ':host{display:block;width:max-content}svg{display:block;max-width:none!important;height:auto}a[data-ge-href]{cursor:pointer}';

/** Puts sanitized SVG markup into a shadow root on `host` and gives the SVG its natural pixel size. */
function fillCanvas(host: HTMLElement, svgMarkup: string): { width: number; height: number } {
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  root.innerHTML = htmlPolicy().createHTML(svgMarkup);
  const style = host.ownerDocument.createElement('style');
  style.textContent = SHADOW_CSS;
  root.prepend(style);
  const svg = root.querySelector('svg');
  const size = svgSize(svg);
  if (svg && size.width > 0) {
    svg.setAttribute('width', String(size.width));
    svg.setAttribute('height', String(size.height));
    svg.style.removeProperty('max-width');
  }
  host.style.width = `${size.width}px`;
  host.style.height = `${size.height}px`;
  return size;
}

export function mountMermaidFigure(figure: HTMLElement, o: MountOptions): MermaidFigure {
  const doc = figure.ownerDocument;
  const sourceEl = figure.querySelector<HTMLElement>('.ge-mermaid__source');
  const source = sourceEl?.textContent ?? '';
  const caption = figure.querySelector<HTMLElement>('.ge-mermaid__caption');
  if (caption && isMac()) caption.textContent = (caption.textContent ?? '').replace('Ctrl + scroll', '⌘ + scroll');
  let theme = o.theme;
  let zoom: DiagramZoom | null = null;
  let unsubscribe: (() => void) | null = null;
  let disposed = false;
  let last: MermaidRenderResult | null = null;
  let overlay: { close(): void } | null = null;
  let generation = 0;

  const viewport = doc.createElement('div');
  viewport.className = 'ge-mermaid__viewport';
  viewport.tabIndex = 0;
  const canvas = doc.createElement('div');
  canvas.className = 'ge-mermaid__canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', describeMermaid(source));
  viewport.append(canvas);
  const error = doc.createElement('p');
  error.className = 'ge-mermaid__error';
  error.hidden = true;
  const bar = toolbar(doc, () => zoom, {
    name: 'maximize',
    label: 'Open full screen',
    hint: 'Press to open the diagram full screen',
    onClick: () => api.openFullScreen(),
  });
  figure.prepend(bar.element, viewport);
  figure.insertBefore(error, caption ?? null);
  figure.classList.add('ge-mermaid--loading');

  const show = (r: MermaidRenderResult) => {
    last = r;
    figure.classList.remove('ge-mermaid--loading');
    if (r.svg && !r.error) {
      figure.classList.remove('ge-mermaid--error');
      figure.classList.add('ge-mermaid--ready');
      if (sourceEl) sourceEl.hidden = true;
      error.hidden = true;
      if (r.ariaLabel) canvas.setAttribute('aria-label', r.ariaLabel);
      const keep = zoom ? { level: zoom.level.get() } : null;
      const size = fillCanvas(canvas, r.svg);
      if (!zoom) {
        zoom = attachDiagramZoom(viewport, canvas, { naturalSize: () => size });
        unsubscribe = zoom.level.subscribe((l) => bar.setLevel(l));
      }
      const vw = viewport.clientWidth;
      const fits = vw === 0 || size.width <= vw;
      const scale = keep ? keep.level : fits ? 1 : vw / size.width;
      viewport.style.height = `${Math.max(48, Math.min(640, Math.ceil(size.height * scale)))}px`;
      if (keep) zoom.zoomTo(keep.level);
      else if (fits) zoom.reset();
      else zoom.fitToWidth();
      bar.setLevel(zoom.level.get());
    } else {
      figure.classList.remove('ge-mermaid--ready');
      figure.classList.add('ge-mermaid--error');
      if (sourceEl) sourceEl.hidden = false;
      const e = r.error;
      error.hidden = !e;
      error.textContent = e ? `Line ${e.line}: ${e.message}` : '';
      error.setAttribute('role', 'status');
    }
  };

  const render = async (): Promise<MermaidRenderResult | null> => {
    if (!o.renderer) {
      figure.classList.remove('ge-mermaid--loading');
      figure.classList.add('ge-mermaid--static');
      return null;
    }
    const mine = ++generation;
    try {
      const r = await o.renderer.render({ source, theme, startLine: o.startLine, cacheKey: '' });
      if (disposed || mine !== generation) return r;
      show(r);
      return r;
    } catch (err) {
      const r: MermaidRenderResult = {
        width: 0,
        height: 0,
        ariaLabel: describeMermaid(source),
        error: { message: err instanceof Error ? err.message : 'The diagram could not be rendered.', line: o.startLine },
      };
      if (!disposed && mine === generation) show(r);
      return r;
    }
  };

  const api: MermaidFigure = {
    rendered: render(),
    setTheme(next) {
      if (next === theme) return;
      theme = next;
      void render();
    },
    openFullScreen() {
      if (!last?.svg || overlay) return;
      overlay = openOverlay(doc, last.svg, canvas.getAttribute('aria-label') ?? 'Diagram', () => {
        overlay = null;
      });
    },
    dispose() {
      disposed = true;
      overlay?.close();
      unsubscribe?.();
      zoom?.dispose();
      bar.element.remove();
      viewport.remove();
      error.remove();
      if (sourceEl) sourceEl.hidden = false;
      figure.classList.remove('ge-mermaid--loading', 'ge-mermaid--ready', 'ge-mermaid--error', 'ge-mermaid--static');
    },
  };
  return api;
}

function openOverlay(doc: Document, svg: string, label: string, onClose: () => void): { close(): void } {
  const previous = doc.activeElement as HTMLElement | null;
  const overlay = doc.createElement('div');
  overlay.className = 'ge-mermaid-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Diagram, full screen');
  const viewport = doc.createElement('div');
  viewport.className = 'ge-mermaid__viewport ge-mermaid-overlay__viewport';
  viewport.tabIndex = 0;
  const canvas = doc.createElement('div');
  canvas.className = 'ge-mermaid__canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', label);
  viewport.append(canvas);
  let zoom: DiagramZoom | null = null;
  const close = () => {
    doc.removeEventListener('keydown', onKey, true);
    zoom?.dispose();
    overlay.remove();
    onClose();
    previous?.focus?.();
  };
  const bar = toolbar(doc, () => zoom, { name: 'close', label: 'Close full screen', hint: 'Press to close the full screen view', onClick: close });
  bar.element.classList.add('ge-mermaid-overlay__toolbar');
  overlay.append(bar.element, viewport);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      // Keep focus inside the dialog.
      const items = [...overlay.querySelectorAll<HTMLElement>('button, [tabindex="0"]')];
      const first = items[0];
      const lastItem = items[items.length - 1];
      if (!first || !lastItem) return;
      if (e.shiftKey && doc.activeElement === first) {
        e.preventDefault();
        lastItem.focus();
      } else if (!e.shiftKey && doc.activeElement === lastItem) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  doc.addEventListener('keydown', onKey, true);
  doc.body.append(overlay);
  const size = fillCanvas(canvas, svg);
  zoom = attachDiagramZoom(viewport, canvas, { naturalSize: () => size });
  zoom.level.subscribe((l) => bar.setLevel(l));
  zoom.fitToView({ margin: 56 });
  bar.setLevel(zoom.level.get());
  overlay.querySelector<HTMLButtonElement>('button[aria-label="Close full screen"]')?.focus();
  return { close };
}
