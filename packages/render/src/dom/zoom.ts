import { ValueStore, type Disposable, type Observable } from '@gitedit/platform';
import type PanzoomFn from '@panzoom/panzoom';
import type { PanzoomObject } from '@panzoom/panzoom';
// `@panzoom/panzoom` 4.6 ships `"type": "module"` with a UMD `main`, so Node (Vitest, SSR) cannot import its default
// export; the ES build is imported by path (bundlers pick it through `module` anyway). That path has no declaration
// file of its own, and an ambient one would not reach consumer programs (app, desktop), so it is typed by a cast.
// @ts-ignore TS7016: untyped path, typed below.
import PanzoomEs from '@panzoom/panzoom/dist/panzoom.es.js';

const Panzoom = PanzoomEs as typeof PanzoomFn;

/**
 * Diagram zoom and pan (FR-MD-04, IMPLEMENTATION 3.5 "Zoom and pan"): `@panzoom/panzoom` 4.6 on the content element
 * inside a clipping viewport. Ctrl/Cmd + wheel zooms at the pointer (also trackpad pinch, which arrives as a wheel
 * event with `ctrlKey`), a plain wheel scrolls the page, two-finger touch pinches, dragging pans, and the keyboard
 * works when the viewport has focus (`+` / `-` zoom, `0` resets, arrows pan). Transform origin is the top left
 * corner, so `fitToWidth` is exact: scale = viewport width / natural width, centred.
 */
export interface DiagramZoom extends Disposable {
  /** 1 = 100%. */
  readonly level: Observable<number>;
  zoomIn(): void;
  zoomOut(): void;
  fitToWidth(): void;
  reset(): void;
  /** Sets an absolute zoom level (1 = 100%), keeping the viewport centre in place. */
  zoomTo(level: number): void;
  /** Fits the whole diagram (width and height) with a margin, centred, never above `maxLevel` (full screen). */
  fitToView(o?: { margin?: number; maxLevel?: number }): void;
}

export interface DiagramZoomOptions {
  readonly minScale?: number;
  readonly maxScale?: number;
  /** Exponential step of the zoom buttons. Default 0.25 (about ×1.28 per press). */
  readonly step?: number;
  /** Natural content size; default `content.offsetWidth/offsetHeight` (untransformed layout size). */
  readonly naturalSize?: () => { width: number; height: number };
}

/** Readout text for a zoom level: `1` → `"100%"`. */
export function formatZoom(level: number): string {
  return `${Math.round(level * 100)}%`;
}

export function attachDiagramZoom(viewport: HTMLElement, content: HTMLElement, o: DiagramZoomOptions = {}): DiagramZoom {
  const minScale = o.minScale ?? 0.1;
  const maxScale = o.maxScale ?? 8;
  const step = o.step ?? 0.25;
  const level = new ValueStore(1);
  const pz: PanzoomObject = Panzoom(content, {
    canvas: true,
    origin: '0 0',
    minScale,
    maxScale,
    step,
    cursor: 'grab',
    animate: false,
    touchAction: 'none',
  });
  const sync = () => level.set(Math.round(pz.getScale() * 1000) / 1000);
  // Panzoom resets the pan to (startX, startY) in a setTimeout after construction; a view set before that (the
  // initial fit) is re-applied right after it.
  let settling = true;
  let initialView: (() => void) | null = null;
  const settle = setTimeout(() => {
    settling = false;
    initialView?.();
    initialView = null;
  });
  const view = (apply: () => void) => {
    apply();
    if (settling) initialView = apply;
  };
  const onChange = () => sync();
  content.addEventListener('panzoomchange', onChange);
  content.addEventListener('panzoomzoom', onChange);

  const natural = () => o.naturalSize?.() ?? { width: content.offsetWidth, height: content.offsetHeight };
  const centre = () => {
    const r = viewport.getBoundingClientRect();
    return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  };
  const clamp = (s: number) => Math.min(maxScale, Math.max(minScale, s));
  const zoomTo = (s: number) => {
    pz.zoomToPoint(clamp(s), centre(), { animate: false });
    sync();
  };

  const onWheel = (e: WheelEvent) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    pz.zoomWithWheel(e, { animate: false });
    sync();
  };
  viewport.addEventListener('wheel', onWheel, { passive: false });

  const onKey = (e: KeyboardEvent) => {
    if (e.target !== viewport || e.altKey || e.ctrlKey || e.metaKey) return;
    const panStep = 40 / pz.getScale();
    const { x, y } = pz.getPan();
    let handled = true;
    if (e.key === '+' || e.key === '=') zoomTo(pz.getScale() * Math.exp(step));
    else if (e.key === '-' || e.key === '_') zoomTo(pz.getScale() * Math.exp(-step));
    else if (e.key === '0') api.reset();
    else if (e.key === 'ArrowLeft') pz.pan(x + panStep, y, { animate: false });
    else if (e.key === 'ArrowRight') pz.pan(x - panStep, y, { animate: false });
    else if (e.key === 'ArrowUp') pz.pan(x, y + panStep, { animate: false });
    else if (e.key === 'ArrowDown') pz.pan(x, y - panStep, { animate: false });
    else handled = false;
    if (handled) e.preventDefault();
  };
  viewport.addEventListener('keydown', onKey);

  const api: DiagramZoom = {
    level,
    zoomIn: () => zoomTo(pz.getScale() * Math.exp(step)),
    zoomOut: () => zoomTo(pz.getScale() * Math.exp(-step)),
    zoomTo,
    fitToWidth() {
      const { width } = natural();
      const vw = viewport.clientWidth;
      if (width <= 0 || vw <= 0) return;
      const s = clamp(vw / width);
      view(() => {
        pz.zoom(s, { animate: false, force: true });
        pz.pan((vw - s * width) / (2 * s), 0, { animate: false, force: true });
      });
      sync();
    },
    fitToView(fo = {}) {
      const { width, height } = natural();
      const margin = fo.margin ?? 48;
      const vw = viewport.clientWidth;
      const vh = viewport.clientHeight;
      if (width <= 0 || height <= 0 || vw <= 0 || vh <= 0) return;
      const s = clamp(Math.min((vw - 2 * margin) / width, (vh - 2 * margin) / height, fo.maxLevel ?? 2));
      view(() => {
        pz.zoom(s, { animate: false, force: true });
        pz.pan((vw - s * width) / (2 * s), (vh - s * height) / (2 * s), { animate: false, force: true });
      });
      sync();
    },
    reset() {
      const { width } = natural();
      const vw = viewport.clientWidth;
      view(() => {
        pz.zoom(1, { animate: false, force: true });
        pz.pan(width > 0 && vw > width ? (vw - width) / 2 : 0, 0, { animate: false, force: true });
      });
      sync();
    },
    dispose() {
      clearTimeout(settle);
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('keydown', onKey);
      content.removeEventListener('panzoomchange', onChange);
      content.removeEventListener('panzoomzoom', onChange);
      pz.destroy();
    },
  };
  return api;
}
