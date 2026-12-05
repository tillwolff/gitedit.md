import { describe, expect, it, vi } from 'vitest';
import { createCommandRegistry, formatChord, installKeyboardShortcuts, isEditableTarget, matchesChord, parseChord, type KeyboardEventLike } from './commands';

const key = (k: string, o: Partial<KeyboardEventLike> = {}): KeyboardEventLike & { prevented: boolean } => {
  const e = {
    key: k,
    code: o.code ?? '',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    target: null,
    ...o,
    prevented: false,
    preventDefault() {
      e.prevented = true;
    },
  };
  return e;
};

describe('chords (FR-EDIT-18 keyboard layer)', () => {
  it('parses modifiers and keys', () => {
    expect(parseChord('Mod+Shift+P')).toEqual({ mod: true, ctrl: false, meta: false, shift: true, alt: false, key: 'p' });
    expect(parseChord('Escape').key).toBe('escape');
    expect(parseChord('Esc').key).toBe('escape');
    expect(parseChord('Mod++').key).toBe('+');
    expect(parseChord('Mod+/').key).toBe('/');
  });

  it('maps Mod to Ctrl on Windows/Linux and Cmd on macOS', () => {
    expect(matchesChord(key('s', { ctrlKey: true }), 'Mod+S', 'win')).toBe(true);
    expect(matchesChord(key('s', { metaKey: true }), 'Mod+S', 'win')).toBe(false);
    expect(matchesChord(key('s', { metaKey: true }), 'Mod+S', 'mac')).toBe(true);
    expect(matchesChord(key('s', { ctrlKey: true }), 'Mod+S', 'mac')).toBe(false);
    expect(matchesChord(key('S', { ctrlKey: true, shiftKey: true }), 'Mod+S', 'win')).toBe(false);
    expect(matchesChord(key('S', { ctrlKey: true, shiftKey: true }), 'Mod+Shift+S', 'win')).toBe(true);
    expect(matchesChord(key('s', { ctrlKey: true, altKey: true }), 'Mod+S', 'win')).toBe(false);
  });

  it('accepts punctuation typed with Shift (German "/" is Shift+7) and physical keys on non-Latin layouts', () => {
    expect(matchesChord(key('/', { ctrlKey: true, shiftKey: true, code: 'Digit7' }), 'Mod+/', 'win')).toBe(true);
    expect(matchesChord(key('/', { ctrlKey: true, code: 'Slash' }), 'Mod+/', 'linux')).toBe(true);
    // Russian layout: Ctrl + the physical S key produces "ы".
    expect(matchesChord(key('ы', { ctrlKey: true, code: 'KeyS' }), 'Mod+S', 'win')).toBe(true);
    expect(matchesChord(key('Escape'), 'Escape', 'win')).toBe(true);
    expect(matchesChord(key('Escape', { shiftKey: true }), 'Escape', 'win')).toBe(false);
  });

  it('matches a Latin letter by the letter typed, not by where US-QWERTY has its key (German, French)', () => {
    // German QWERTZ: Y sits where US has Z, so Ctrl+Y (redo on Windows) is not Mod+Z.
    expect(matchesChord(key('y', { ctrlKey: true, code: 'KeyZ' }), 'Mod+Z', 'win')).toBe(false);
    expect(matchesChord(key('y', { ctrlKey: true, code: 'KeyZ' }), 'Mod+Y', 'win')).toBe(true);
    expect(matchesChord(key('z', { ctrlKey: true, code: 'KeyY' }), 'Mod+Z', 'win')).toBe(true);
    expect(matchesChord(key('Z', { ctrlKey: true, shiftKey: true, code: 'KeyY' }), 'Mod+Shift+Z', 'win')).toBe(true);
    // French AZERTY: Z sits where US has W, and W where US has Z.
    expect(matchesChord(key('z', { ctrlKey: true, code: 'KeyW' }), 'Mod+W', 'win')).toBe(false);
    expect(matchesChord(key('z', { ctrlKey: true, code: 'KeyW' }), 'Mod+Z', 'win')).toBe(true);
    expect(matchesChord(key('w', { ctrlKey: true, code: 'KeyZ' }), 'Mod+Z', 'win')).toBe(false);
    expect(matchesChord(key('w', { metaKey: true, code: 'KeyZ' }), 'Mod+W', 'mac')).toBe(true);
    // Non-Latin layouts and AZERTY's digit row still fall back to the physical key.
    expect(matchesChord(key('я', { ctrlKey: true, code: 'KeyZ' }), 'Mod+Z', 'win')).toBe(true);
    expect(matchesChord(key('&', { ctrlKey: true, code: 'Digit1' }), 'Mod+1', 'win')).toBe(true);
  });

  it('German Ctrl+Y does not undo a merge choice, French Ctrl+Z does not close the diagram viewer', () => {
    const r = createCommandRegistry();
    const ran: string[] = [];
    r.register({ id: 'merge.undo', title: 'Undo merge choice', keys: ['Mod+Z'], inEditable: false, run: () => void ran.push('undo') });
    r.register({ id: 'diagramView.close', title: 'Close diagram viewer', keys: ['Mod+W'], priority: 300, run: () => void ran.push('close') });
    expect(r.handleKeyDown(key('y', { ctrlKey: true, code: 'KeyZ' }), 'win')).toBe(false);
    expect(r.handleKeyDown(key('z', { ctrlKey: true, code: 'KeyW' }), 'win')).toBe(true);
    expect(ran).toEqual(['undo']);
  });

  it('formats labels like the design (Ctrl S, ⌘ /, Esc)', () => {
    expect(formatChord('win', 'Mod+S')).toBe('Ctrl S');
    expect(formatChord('mac', 'Mod+/')).toBe('⌘ /');
    expect(formatChord('linux', 'Mod+Shift+P')).toBe('Ctrl Shift P');
    expect(formatChord('win', 'Escape')).toBe('Esc');
    expect(formatChord('win', 'F2')).toBe('F2');
  });
});

describe('command registry', () => {
  it('runs the enabled command with the highest priority, newest first on ties; disabled ones fall through', () => {
    const r = createCommandRegistry();
    const calls: string[] = [];
    r.register({ id: 'a', title: 'A', keys: ['Mod+S'], run: () => void calls.push('a') });
    const b = r.register({ id: 'b', title: 'B', keys: ['Mod+S'], run: () => void calls.push('b') });
    let cEnabled = false;
    r.register({ id: 'c', title: 'C', keys: ['Mod+S'], enabled: () => cEnabled, run: () => void calls.push('c') });
    r.register({ id: 'fallback', title: 'F', keys: ['Mod+S'], priority: -100, run: () => void calls.push('fallback') });

    const e1 = key('s', { ctrlKey: true });
    expect(r.handleKeyDown(e1, 'win')).toBe(true);
    expect(e1.prevented).toBe(true);
    cEnabled = true;
    r.handleKeyDown(key('s', { ctrlKey: true }), 'win');
    b.dispose();
    cEnabled = false;
    r.handleKeyDown(key('s', { ctrlKey: true }), 'win');
    expect(calls).toEqual(['b', 'c', 'a']);
    expect(r.commandForEvent(key('x', { ctrlKey: true }), 'win')).toBeNull();
  });

  it('ignores handled events and IME composition', () => {
    const r = createCommandRegistry();
    const run = vi.fn();
    r.register({ id: 'save', title: 'Save', keys: ['Mod+S'], run });
    expect(r.handleKeyDown(key('s', { ctrlKey: true, defaultPrevented: true }), 'win')).toBe(false);
    expect(r.handleKeyDown(key('s', { ctrlKey: true, isComposing: true }), 'win')).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('fires Mod chords and Escape inside text fields, plain keys only outside', () => {
    const r = createCommandRegistry();
    const plain = vi.fn();
    const save = vi.fn();
    const esc = vi.fn();
    r.register({ id: 'plain', title: 'Plain', keys: ['F2'], run: plain });
    r.register({ id: 'save', title: 'Save', keys: ['Mod+S'], run: save });
    r.register({ id: 'esc', title: 'Close', keys: ['Escape'], run: esc });
    const input = document.createElement('input');
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    document.body.append(input, editor);
    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(document.createElement('button'))).toBe(false);
    r.handleKeyDown(key('F2', { target: input }), 'win');
    r.handleKeyDown(key('s', { ctrlKey: true, target: input }), 'win');
    r.handleKeyDown(key('Escape', { target: input }), 'win');
    r.handleKeyDown(key('F2', { target: document.body }), 'win');
    expect(plain).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(esc).toHaveBeenCalledTimes(1);
    input.remove();
    editor.remove();
  });

  it('executes by id (native menus, palette) and lists visible commands once', () => {
    const r = createCommandRegistry();
    const run = vi.fn();
    r.register({ id: 'page.save', title: 'Save page', run });
    r.register({ id: 'page.save', title: 'Save page', enabled: () => false, run: () => {} });
    r.register({ id: 'hidden', title: 'Hidden', hidden: true, run: () => {} });
    r.register({ id: 'app.quickOpen', title: 'Quick open', run: () => {} });
    expect(r.execute('page.save')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.execute('nope')).toBe(false);
    expect(r.list().map((c) => c.id)).toEqual(['app.quickOpen', 'page.save']);
  });

  it('reports failures of a command without breaking dispatch', async () => {
    const r = createCommandRegistry();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    r.register({ id: 'boom', title: 'Boom', keys: ['Mod+B'], run: () => Promise.reject(new Error('nope')) });
    expect(r.handleKeyDown(key('b', { ctrlKey: true }), 'win')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('installs one window keydown listener', () => {
    const r = createCommandRegistry();
    const run = vi.fn();
    r.register({ id: 'qo', title: 'Quick open', keys: ['Mod+P'], run });
    const d = installKeyboardShortcuts(window, 'win', r);
    const ev = new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
    expect(run).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
    d.dispose();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true }));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
