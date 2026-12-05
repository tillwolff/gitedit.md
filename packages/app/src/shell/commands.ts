import { Emitter, formatShortcut, type Disposable, type EventSource, type OsId } from '@gitedit/platform';

/**
 * The command registry (IMPLEMENTATION 3.3 "One command registry drives the palette, native menus and keybindings";
 * FR-UX-01 later, FR-EDIT-18 keyboard operation). Framework-free: React code registers through `useCommand`
 * (`CommandLayer.tsx`), the desktop shell can run commands from native menus with {@link CommandRegistry.execute},
 * and a command palette can list them with {@link CommandRegistry.list}.
 *
 * Key chords are written like `Mod+S`, `Mod+Shift+P`, `Mod+/`, `Escape`, `F2`. `Mod` is Ctrl on Windows and Linux and
 * Cmd on macOS. Dispatch rules (one window `keydown` listener, see {@link installKeyboardShortcuts}):
 * - Events somebody already handled (`defaultPrevented`, e.g. ProseMirror/CodeMirror keymaps or react-aria) and IME
 *   composition are ignored. Mode views must therefore leave `Mod+S`, `Mod+P` and `Mod+/` unhandled (CodeMirror's
 *   `defaultKeymap` binds `Mod-/` to toggleComment: drop that binding).
 * - Chords with Mod/Ctrl/Alt and `Escape` also fire while focus is in a text field or editor; plain keys do not
 *   (override with `inEditable`).
 * - Several commands may bind the same chord: the enabled one with the highest `priority` wins, ties go to the most
 *   recently registered (the innermost screen). Disabled commands do not swallow the key, so it falls through.
 */

/** A chord such as `Mod+S`, `Mod+Shift+P`, `Mod+/`, `Escape`. */
export type KeyChord = string;

export interface CommandSpec {
  /** Stable id, namespaced: `app.quickOpen`, `page.write`, `page.toggleSource`. */
  readonly id: string;
  /** Palette / menu label ("Page history"). */
  readonly title: string;
  /** Default key bindings. */
  readonly keys?: readonly KeyChord[];
  /** Checked at dispatch time; disabled commands neither run nor swallow their key. Default: enabled. */
  readonly enabled?: () => boolean;
  run(): void | Promise<unknown>;
  /** Also fire while focus is in an editable element. Default: `true` for Mod/Ctrl/Alt chords and Escape. */
  readonly inEditable?: boolean;
  /** Higher wins on chord conflicts. Default 0. The shell uses 100 for "close overlay" and -100 for fallbacks. */
  readonly priority?: number;
  /** Hidden from {@link CommandRegistry.list} (fallbacks that only swallow a browser default). */
  readonly hidden?: boolean;
}

export interface CommandRegistry {
  /** Adds a command; dispose to remove it (React: `useCommand`). */
  register(command: CommandSpec): Disposable;
  /** Runs the best enabled command with this id. `false` when there is none. */
  execute(id: string): boolean;
  /** Visible commands, newest registration per id (palette, menus). */
  list(): readonly CommandSpec[];
  /** The command a keydown would run (enabled, best priority), or `null`. */
  commandForEvent(e: KeyboardEventLike, os: OsId): CommandSpec | null;
  /** Handles a keydown: runs the matching command and prevents the default. `true` when a command ran. */
  handleKeyDown(e: KeyboardEventLike, os: OsId): boolean;
  /** Fires when commands are added or removed. */
  readonly changed: EventSource<void>;
}

/** The parts of a `KeyboardEvent` the matcher reads (tests pass plain objects). */
export interface KeyboardEventLike {
  readonly key: string;
  readonly code?: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly target?: EventTarget | null;
  preventDefault?(): void;
}

interface ParsedChord {
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  /** Lower-case key (`s`, `/`, `escape`, `f2`, `arrowup`). */
  readonly key: string;
}

const MODIFIERS = new Set(['mod', 'ctrl', 'control', 'cmd', 'meta', 'shift', 'alt', 'option']);
const chordCache = new Map<string, ParsedChord>();

/** Parses `Mod+Shift+P`. The last segment is the key; `+` itself is written `Mod++` or `Mod+Plus`. */
export function parseChord(chord: KeyChord): ParsedChord {
  const cached = chordCache.get(chord);
  if (cached) return cached;
  const raw = chord.endsWith('++') ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+');
  const parts = raw.map((p) => p.trim()).filter((p) => p !== '');
  let mod = false;
  let ctrl = false;
  let meta = false;
  let shift = false;
  let alt = false;
  let key = '';
  for (const [i, p] of parts.entries()) {
    const lower = p.toLowerCase();
    if (i < parts.length - 1 && MODIFIERS.has(lower)) {
      if (lower === 'mod') mod = true;
      else if (lower === 'ctrl' || lower === 'control') ctrl = true;
      else if (lower === 'cmd' || lower === 'meta') meta = true;
      else if (lower === 'shift') shift = true;
      else alt = true;
    } else key = lower === 'plus' ? '+' : lower === 'esc' ? 'escape' : lower === 'space' ? ' ' : lower;
  }
  const parsed = { mod, ctrl, meta, shift, alt, key };
  chordCache.set(chord, parsed);
  return parsed;
}

const CODE_KEYS: Readonly<Record<string, string>> = {
  Slash: '/',
  Backslash: '\\',
  Period: '.',
  Comma: ',',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
};

/**
 * Key names an event can stand for: `e.key`, plus the physical key (`e.code`, named by its US-QWERTY position) for
 * non-Latin layouts (Russian "я" on the Z key is Mod+Z) and AZERTY's digit row ("&" on the 1 key). A Latin letter only
 * stands for itself wherever the layout puts it (FR-EDIT-18): German Ctrl+Y (the key where US has Z) is not Mod+Z, and
 * French Ctrl+Z (where US has W) is not Mod+W.
 */
function eventKeys(e: KeyboardEventLike): string[] {
  const keys = [e.key.toLowerCase()];
  if (/^[a-z]$/.test(keys[0]!)) return keys;
  const code = e.code ?? '';
  if (/^Key[A-Z]$/.test(code)) keys.push(code.slice(3).toLowerCase());
  else if (/^Digit\d$/.test(code)) keys.push(code.slice(5));
  else if (CODE_KEYS[code]) keys.push(CODE_KEYS[code]);
  return keys;
}

/** `true` if the keydown matches the chord on this OS. */
export function matchesChord(e: KeyboardEventLike, chord: KeyChord, os: OsId): boolean {
  const c = parseChord(chord);
  const mac = os === 'mac';
  const wantCtrl = c.ctrl || (c.mod && !mac);
  const wantMeta = c.meta || (c.mod && mac);
  if (e.ctrlKey !== wantCtrl || e.metaKey !== wantMeta || e.altKey !== c.alt) return false;
  const keys = eventKeys(e);
  if (!keys.includes(c.key)) return false;
  // Letters and named keys need an exact Shift match (Mod+S vs Mod+Shift+S). Punctuation may need Shift on some
  // layouts (`/` is Shift+7 on German keyboards), so Shift is only checked when the chord asks for it.
  const letterOrNamed = /^[a-z0-9]$/.test(c.key) || c.key.length > 1;
  if (c.shift) return e.shiftKey;
  return letterOrNamed ? !e.shiftKey : true;
}

/** Display label in the design's style: `Ctrl S`, `⌘ /`, `Ctrl Shift P`, `Esc`. */
export function formatChord(os: OsId, chord: KeyChord): string {
  const c = parseChord(chord);
  const keys: string[] = [];
  if (c.mod) keys.push('Mod');
  if (c.ctrl) keys.push('Ctrl');
  if (c.meta) keys.push(os === 'mac' ? '⌘' : 'Meta');
  if (c.alt) keys.push('Alt');
  if (c.shift) keys.push('Shift');
  const named: Record<string, string> = { escape: 'Esc', ' ': 'Space', enter: 'Enter', delete: 'Del', backspace: 'Backspace', tab: 'Tab' };
  keys.push(named[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key.replace(/^f(\d+)$/, 'F$1').replace(/^\w/, (s) => s.toUpperCase())));
  return formatShortcut(os, keys);
}

/** Focus is in a text field, a contenteditable (ProseMirror) or a CodeMirror editor. */
export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  const el = target as (Element & { isContentEditable?: boolean }) | null | undefined;
  if (!el || typeof el !== 'object' || !('tagName' in el)) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName).toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = ((el as HTMLInputElement).type ?? 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(type);
  }
  return typeof el.closest === 'function' && el.closest('[contenteditable=""],[contenteditable="true"],.cm-editor') !== null;
}

interface Entry {
  readonly seq: number;
  readonly command: CommandSpec;
}

export function createCommandRegistry(): CommandRegistry {
  const entries = new Map<number, Entry>();
  const changed = new Emitter<void>();
  let seq = 0;

  const enabled = (c: CommandSpec) => {
    try {
      return c.enabled ? c.enabled() : true;
    } catch {
      return false;
    }
  };
  const ranked = (filter: (c: CommandSpec) => boolean): Entry[] =>
    [...entries.values()].filter((e) => filter(e.command)).sort((a, b) => (b.command.priority ?? 0) - (a.command.priority ?? 0) || b.seq - a.seq);
  const run = (c: CommandSpec) => {
    try {
      const r = c.run();
      if (r && typeof (r as Promise<unknown>).catch === 'function')
        (r as Promise<unknown>).catch((err: unknown) => console.error(`[gitedit] command ${c.id} failed`, err));
    } catch (err) {
      console.error(`[gitedit] command ${c.id} failed`, err);
    }
  };

  const registry: CommandRegistry = {
    register(command) {
      const id = ++seq;
      entries.set(id, { seq: id, command });
      changed.emit();
      return {
        dispose() {
          if (entries.delete(id)) changed.emit();
        },
      };
    },
    execute(id) {
      const best = ranked((c) => c.id === id && enabled(c))[0];
      if (!best) return false;
      run(best.command);
      return true;
    },
    list() {
      const seen = new Set<string>();
      const out: CommandSpec[] = [];
      for (const e of ranked((c) => !c.hidden)) {
        if (seen.has(e.command.id)) continue;
        seen.add(e.command.id);
        out.push(e.command);
      }
      return out.sort((a, b) => a.title.localeCompare(b.title));
    },
    commandForEvent(e, os) {
      if (e.defaultPrevented || e.isComposing || e.key === 'Process' || e.key === 'Dead') return null;
      const editable = isEditableTarget(e.target);
      const modified = e.ctrlKey || e.metaKey || e.altKey;
      for (const { command } of ranked(() => true)) {
        if (!command.keys?.some((k) => matchesChord(e, k, os))) continue;
        const inEditable = command.inEditable ?? (modified || e.key === 'Escape');
        if (editable && !inEditable) continue;
        if (!enabled(command)) continue;
        return command;
      }
      return null;
    },
    handleKeyDown(e, os) {
      const command = registry.commandForEvent(e, os);
      if (!command) return false;
      e.preventDefault?.();
      run(command);
      return true;
    },
    changed,
  };
  return registry;
}

/** The app-wide registry (one per window). Tests may create their own with {@link createCommandRegistry}. */
export const commands: CommandRegistry = createCommandRegistry();

/** Installs the one window-level `keydown` listener (bubble phase, after editors and react-aria had their turn). */
export function installKeyboardShortcuts(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  os: OsId,
  registry: CommandRegistry = commands,
): Disposable {
  const onKeyDown = (e: KeyboardEvent) => {
    registry.handleKeyDown(e, os);
  };
  target.addEventListener('keydown', onKeyDown);
  return { dispose: () => target.removeEventListener('keydown', onKeyDown) };
}
