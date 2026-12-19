import { GitEditError } from '@gitedit/platform';
import { drawioEditorUrl } from '../protocol';
import { DrawioClient, type DrawioClientState } from './client';

/**
 * The **warm editor instance** (IMPLEMENTATION 3.9 "Lifecycle" and "Start-up"): draw.io boots once (2–3 s) and is
 * kept between opens, so opening a diagram again only loads it (tens of ms).
 *
 * - {@link DrawioEditorPool.acquire} hands out the warm instance, with its frame moved into the editor's container.
 *   If there is none, or it shows the other theme (`dark` is a URL parameter, Q-36), or it crashed, it boots a
 *   new one there instead. An open editor follows a theme change at once ({@link DrawioEditorPool.setDark}).
 * - {@link DrawioEditorPool.release} parks the frame in an offscreen host (`visibility:hidden`, `inert`,
 *   `aria-hidden`, laid out at about the overlay's size so draw.io never measures 0×0). The diagram stays loaded
 *   until the next open's `load`, which also clears draw.io's undo history and closes its dialogs. Nothing is sent
 *   to a parked frame: draw.io focuses itself after a `load`, and `inert` does not stop a frame from taking focus. If a
 *   parked frame takes focus anyway, the host hands it back. An instance is replaced after `maxUses` opens, so
 *   draw.io's memory does not keep growing.
 * - {@link DrawioEditorPool.warmUp} boots the instance in the background before the first open (the start-up
 *   preload, a user setting in the app).
 *
 * The frame moves with `Element.moveBefore()` (Chromium 133+), which keeps an iframe's document alive. Moving it with
 * plain DOM insertion would reload it. Without `moveBefore` (other browsers, test DOMs) nothing is kept: every
 * `acquire` boots a new instance in the container and `release` disposes it, as before.
 */
export interface DrawioEditorPoolOptions<C extends DrawioEditorPoolClient = DrawioClient> {
  /** Base URL of the bundled webapp (`gitedit-drawio://app/<version>/`, dev:web `/__drawio/<version>/`). */
  readonly base: string;
  /** Document that hosts the parked frame (default: the global `document`). */
  readonly document?: Document;
  /** Opens per instance before it is replaced (default 50). */
  readonly maxUses?: number;
  /** Boot timeout of a new instance (default 30 s). */
  readonly bootTimeoutMs?: number;
  /** Creates an instance in `container` (default: a {@link DrawioClient}). Tests pass a fake. */
  readonly createClient?: (o: { readonly url: string; readonly container: HTMLElement; readonly title: string }) => C;
}

/** What the pool needs from a draw.io instance (the subset of {@link DrawioClient} it uses). */
export interface DrawioEditorPoolClient {
  readonly iframe: HTMLIFrameElement;
  readonly state: DrawioClientState;
  /** Switches light and dark at once ({@link DrawioClient.setDark}); without it a theme change waits for the next open. */
  setDark?(dark: boolean): Promise<void>;
  dispose(): void;
}

interface Kept<C> {
  readonly client: C;
  /** The theme the instance shows now (booted with, or switched to by {@link DrawioEditorPool.setDark}). */
  dark: boolean;
  uses: number;
  /** The theme switches asked for, one after the other. */
  switching: Promise<void>;
}

type MovableParent = ParentNode & { moveBefore?: (node: Node, child: Node | null) => void };

const TITLE = 'Diagram editor';

export class DrawioEditorPool<C extends DrawioEditorPoolClient = DrawioClient> {
  readonly #o: DrawioEditorPoolOptions<C>;
  #warm: Kept<C> | null = null;
  readonly #leased = new Map<C, Kept<C>>();
  #parking: HTMLElement | null = null;
  #used = false;
  #disposed = false;

  constructor(o: DrawioEditorPoolOptions<C>) {
    this.#o = o;
  }

  /** Whether instances can be kept between opens here (`Element.moveBefore`). */
  get canKeepWarm(): boolean {
    const doc = this.#document();
    return !!doc && typeof (doc.documentElement as MovableParent | null)?.moveBefore === 'function';
  }

  /** Whether an instance is kept now (booting, or idle between opens). */
  get warm(): boolean {
    return this.#warm !== null;
  }

  /** Whether an editor was opened through the pool (closing it kept the instance warm). */
  get used(): boolean {
    return this.#used;
  }

  /**
   * Boots an instance in the background unless one is kept or open. A kept idle instance with the other theme is
   * replaced. Does nothing where instances cannot be kept ({@link DrawioEditorPool.canKeepWarm}).
   */
  warmUp(o: { readonly dark: boolean }): void {
    if (this.#disposed || !this.canKeepWarm || this.#leased.size > 0) return;
    const w = this.#warm;
    if (w && w.dark === o.dark && isUsable(w.client.state)) return;
    if (w) w.client.dispose();
    const parking = this.#park();
    if (!parking) return;
    try {
      this.#warm = { client: this.#create(parking, o.dark), dark: o.dark, uses: 0, switching: Promise.resolve() };
    } catch {
      this.#warm = null;
    }
  }

  /**
   * An instance for the editor, with its frame in `container`: the warm one (it may still be booting; `load` waits)
   * or a new one. Give it back with {@link DrawioEditorPool.release}, never `dispose()` it.
   */
  acquire(container: HTMLElement, o: { readonly dark: boolean }): C {
    if (this.#disposed) throw new GitEditError('CANCELLED', 'The diagram editor was closed.');
    this.#used = true;
    const w = this.#warm;
    this.#warm = null;
    if (w) {
      if (w.dark === o.dark && isUsable(w.client.state) && move(container, w.client.iframe)) {
        w.uses++;
        this.#leased.set(w.client, w);
        return w.client;
      }
      w.client.dispose();
    }
    const kept: Kept<C> = { client: this.#create(container, o.dark), dark: o.dark, uses: 1, switching: Promise.resolve() };
    this.#leased.set(kept.client, kept);
    return kept.client;
  }

  /**
   * Takes an instance back from the editor. Call it **before** the editor's container leaves the document (a layout
   * effect's cleanup), because a frame that is detached even for a moment reloads. Keeps it warm (parked) when it can,
   * otherwise disposes it.
   */
  release(client: C): void {
    const kept = this.#leased.get(client);
    this.#leased.delete(client);
    if (!kept) {
      client.dispose();
      return;
    }
    const keep = !this.#disposed && this.#warm === null && kept.uses < (this.#o.maxUses ?? 50) && isUsable(client.state) && this.canKeepWarm;
    const parking = keep ? this.#park() : null;
    if (!parking || !move(parking, client.iframe)) {
      kept.client.dispose();
      return;
    }
    this.#warm = kept;
  }

  /**
   * Switches an open editor's instance between light and dark at once (Q-36, F24): the app's theme changed while the
   * editor is open. The pool remembers the theme it shows, so a later open with that theme takes it as it is. Rejects
   * (`UNSUPPORTED`, `TIMEOUT`, …) when the instance cannot switch: it keeps its theme, and the next open with the other
   * theme boots a new instance as before.
   */
  setDark(client: C, dark: boolean): Promise<void> {
    const kept = this.#leased.get(client);
    const run = async () => {
      if (kept && kept.dark === dark) return;
      if (!client.setDark) throw new GitEditError('UNSUPPORTED', 'The diagram editor cannot switch between light and dark.');
      await client.setDark(dark);
      if (kept) kept.dark = dark;
    };
    if (!kept) return run();
    // One switch at a time, in order: quick changes back and forth end with the last theme asked for.
    const next = kept.switching.then(run, run);
    kept.switching = next.catch(() => {});
    return next;
  }

  /** Disposes the kept instance if no editor was ever opened through the pool (the preload was turned off). */
  coolDown(): void {
    if (this.#used || !this.#warm) return;
    const w = this.#warm;
    this.#warm = null;
    w.client.dispose();
  }

  /** Disposes the kept instance and the parking host; leased instances are disposed when they are released. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const w = this.#warm;
    this.#warm = null;
    if (w) w.client.dispose();
    this.#parking?.remove();
    this.#parking = null;
  }

  #document(): Document | undefined {
    return this.#o.document ?? globalThis.document;
  }

  #create(container: HTMLElement, dark: boolean): C {
    const url = drawioEditorUrl({ base: this.#o.base, dark });
    const client = this.#o.createClient
      ? this.#o.createClient({ url, container, title: TITLE })
      : (new DrawioClient({
          url,
          container,
          title: TITLE,
          ...(this.#o.bootTimeoutMs !== undefined ? { bootTimeoutMs: this.#o.bootTimeoutMs } : {}),
        }) as unknown as C);
    // Sized by its container wherever it is (the editor's slot or the parking host).
    Object.assign(client.iframe.style, { display: 'block', width: '100%', height: '100%', border: '0' });
    return client;
  }

  /** The offscreen host of the parked frame (created on first use). */
  #park(): HTMLElement | null {
    if (this.#parking?.isConnected) return this.#parking;
    const doc = this.#document();
    if (!doc) return null;
    const host = doc.createElement('div');
    host.className = 'ge-drawio-parking';
    host.setAttribute('aria-hidden', 'true');
    host.inert = true;
    // Laid out at about the overlay's size (never display:none / 0×0), offscreen and invisible: a parked frame is
    // neither seen, focused nor read out.
    Object.assign(host.style, {
      position: 'fixed',
      left: '-20000px',
      top: '0',
      width: 'calc(100vw - 48px)',
      height: 'calc(100vh - 100px)',
      visibility: 'hidden',
      pointerEvents: 'none',
      contain: 'strict',
    });
    // A parked frame never keeps focus: give it back to where it came from.
    host.addEventListener('focusin', (e) => {
      const from = e.relatedTarget as HTMLElement | null;
      if (from && from.isConnected && !host.contains(from)) from.focus({ preventScroll: true });
      else (e.target as HTMLElement).blur();
    });
    (doc.body ?? doc.documentElement).appendChild(host);
    this.#parking = host;
    return host;
  }
}

function isUsable(state: DrawioClientState): boolean {
  return state !== 'crashed' && state !== 'disposed';
}

/** Moves `frame` into `parent` without reloading it; `false` when that is not possible here. */
function move(parent: HTMLElement, frame: HTMLIFrameElement): boolean {
  if (frame.parentNode === parent) return true;
  const p = parent as MovableParent;
  if (typeof p.moveBefore !== 'function' || !parent.isConnected || !frame.isConnected) return false;
  try {
    p.moveBefore(frame, null);
    return true;
  } catch {
    return false;
  }
}
