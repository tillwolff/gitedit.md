import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { cx } from '@gitedit/ui';

/** Arrow keys move a divider by this much (Home / End go to the minimum / maximum). */
const KEY_STEP = 16;

export interface PanelResizerProps {
  /** The separator's accessible name ("Side panel width"). */
  readonly label: string;
  /** Which edge of the panel the divider sits on: dragging away from the panel widens it. */
  readonly edge: 'left' | 'right';
  /** The stored width (already clamped to {@link min}–{@link max}). */
  readonly width: number;
  readonly min: number;
  readonly max: number;
  /** What a double-click goes back to (the design width). */
  readonly reset: number;
  /**
   * The most the panel may take right now, as its CSS allows it (keeps room for the rest of the window); at least
   * {@link min}. The panel shows `min(width, room)`: that is the separator's value, and the keys step from it.
   */
  readonly room: (handle: HTMLElement) => number;
  /**
   * The panel the divider sizes: its rendered width starts a drag, and when it or the element it sits in changes size
   * the room is measured again (the separator's value and maximum follow).
   */
  readonly panel: (handle: HTMLElement) => Element | null;
  /** The custom property on `<html>` that sizes the panel while dragging (`--ge-tree-width`). */
  readonly cssVar: string;
  /**
   * Rendered px per stored px (default 1): the page column stores its width at 100 % text size and shows it that much
   * wider (`--ge-content-zoom`). Widths, the room and the keys' steps are in stored px.
   */
  readonly scale?: (handle: HTMLElement) => number;
  /** The panel is centred (the page column): both its edges move, so a drag changes its width by twice the pointer's move. */
  readonly centered?: boolean;
  /**
   * The second divider of a centred panel, on the edge across from the first: it can be dragged, but is out of the tab
   * order and hidden from assistive technology, which use the first one.
   */
  readonly mirror?: boolean;
  /** Stores a new width (when a drag ends, on a key, on a double-click). */
  readonly onChange: (px: number) => void;
  readonly className: string;
  readonly testId: string;
}

/**
 * A draggable divider on one edge of a panel (a `separator`): drag it, or focus it and press ←/→ (Home/End), to change
 * the width; a double-click goes back to the design width. While dragging only {@link PanelResizerProps.cssVar} on
 * `<html>` changes, so nothing re-renders; the width is stored when the drag ends (the pointer let go or its capture
 * lost, or the divider gone, as when the chat closes mid-drag) and `AppearanceSync` applies it from
 * there. A width stored in a wider window shows narrower when the room is less ({@link PanelResizerProps.room}): the
 * separator reports and steps from the width shown, and its maximum is the room. Used by the left panel (`AppShell`),
 * the chat (`ChatPanel`) and the page column in Read and Edit (`ContentWidthResizers`).
 */
export function PanelResizer(p: PanelResizerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  // The room when it was measured last (`null` before the first measure).
  const [room, setRoom] = useState<number | null>(null);
  const latest = useRef(p);
  useEffect(() => {
    latest.current = p;
  });
  // Ends the drag going on (its listeners go, the width is stored). Also when the pointer capture is lost, or the divider
  // goes away mid-drag (the chat closed by a shortcut): otherwise the width on `<html>` stays without being stored.
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);
  // Measured again when the window, the panel or the column it sits in changes size (the left panel dragged wider
  // narrows the page column: the room shrinks and the chat shows narrower, and back).
  useEffect(() => {
    const handle = ref.current;
    if (!handle) return;
    const measure = () => setRoom(latest.current.room(handle));
    measure();
    window.addEventListener('resize', measure);
    const panel = latest.current.panel(handle);
    const observer = panel && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (panel) observer?.observe(panel);
    if (panel?.parentElement) observer?.observe(panel.parentElement);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, []);
  const limitOf = (r: number) => Math.max(p.min, Math.min(p.max, r));
  const fit = (px: number, handle: HTMLElement) => Math.round(Math.max(p.min, Math.min(p.room(handle), p.max, px)));
  const save = (px: number) => {
    // The props as they are now: a drag can end after the divider is gone.
    const q = latest.current;
    if (px !== q.width) q.onChange(px);
  };
  const toward = p.edge === 'right' ? 1 : -1;
  const limit = limitOf(room ?? p.max);
  const shown = Math.min(p.width, limit);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const root = document.documentElement;
    const startX = e.clientX;
    const scale = p.scale?.(handle) || 1;
    const perPx = (p.centered ? 2 : 1) / scale;
    const startWidth = (p.panel(handle)?.getBoundingClientRect().width ?? 0) / scale || Math.min(p.width, limitOf(p.room(handle)));
    let next = p.width;
    handle.setPointerCapture?.(e.pointerId);
    setDragging(true);
    const onMove = (ev: PointerEvent) => {
      next = fit(startWidth + (ev.clientX - startX) * toward * perPx, handle);
      root.style.setProperty(p.cssVar, `${next}px`);
    };
    const onEnd = () => {
      endDrag.current = null;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      handle.removeEventListener('lostpointercapture', onEnd);
      setDragging(false);
      save(next);
    };
    endDrag.current?.();
    endDrag.current = onEnd;
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
    handle.addEventListener('lostpointercapture', onEnd);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const handle = e.currentTarget;
    const wider = p.edge === 'right' ? 'ArrowRight' : 'ArrowLeft';
    const narrower = p.edge === 'right' ? 'ArrowLeft' : 'ArrowRight';
    const most = limitOf(p.room(handle));
    // From the width shown, not the stored one (which may be wider than the window allows now).
    const now = Math.min(p.width, most);
    const target = e.key === wider ? now + KEY_STEP : e.key === narrower ? now - KEY_STEP : e.key === 'Home' ? p.min : e.key === 'End' ? most : null;
    if (target === null) return;
    e.preventDefault();
    setRoom(most);
    const next = fit(target, handle);
    // At a limit a key changes nothing (a width stored in a wider window stays for when the window is wide again).
    if (next !== now) save(next);
  };

  return (
    <div
      ref={ref}
      className={cx(p.className, dragging && 'is-dragging')}
      role="separator"
      aria-orientation="vertical"
      aria-label={p.label}
      aria-valuemin={p.min}
      aria-valuemax={limit}
      aria-valuenow={shown}
      aria-hidden={p.mirror || undefined}
      tabIndex={p.mirror ? -1 : 0}
      data-testid={p.testId}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={(e) => save(fit(p.reset, e.currentTarget))}
    />
  );
}
