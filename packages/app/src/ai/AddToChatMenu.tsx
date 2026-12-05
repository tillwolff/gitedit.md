import { useEffect, useRef, useState } from 'react';
import { formatShortcut, isGitEditError } from '@gitedit/platform';
import { Menu, MenuItem } from '@gitedit/ui';
import { structureToasts } from '../dialogs/structure/flow';
import { describeError } from '../services/errors';
import { useObservable, useServices } from '../services/context';
import type { AppServices, RepoPath } from '../services/types';
import { readArticle, readSelectionIn, sourceRangeOf } from '../screens/page/read/readSelection';
import { openChat } from './store';

/**
 * What a right-click on a selection of the page found: a selection in the editor (Edit and Source; its range is the
 * editor's when an item is chosen, so a selection reported a moment later counts) or the Read selection.
 */
type Picked = { readonly mode: 'editor' } | { readonly mode: 'read'; readonly shown: string; readonly range: Range };

/**
 * The page's right-click menu on a selection (FR-AI-44), in Read, Edit and Source: "Add to chat" puts the selection
 * into the chat as a tag above the message box (several may be added; they go with the next message) and opens the
 * chat; "Copy" copies it. Without a selection the right-click is left alone. "Add to chat" shows only while the chat is
 * ready (FR-AI-09: no AI entry points while AI is off).
 *
 * `editorSelection` is the canonical selection of the open editor (Edit and Source); Read's is taken from the document.
 */
export function AddToChatMenu({
  path,
  editorSelection,
}: {
  readonly path: RepoPath;
  readonly editorSelection: () => { readonly anchor: number; readonly head: number } | null;
}) {
  const services = useServices();
  const availability = useObservable(services.ai.availability);
  const [menu, setMenu] = useState<{ readonly x: number; readonly y: number; readonly picked: Picked } | null>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const latest = useRef(editorSelection);
  useEffect(() => {
    latest.current = editorSelection;
  });

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const body = target?.closest('.ge-pagescreen__body');
      if (!body) return;
      const picked = pick(target);
      if (!picked) return;
      e.preventDefault();
      // The context-menu key: at the selection rather than the window's corner.
      const fromKeyboard = e.clientX === 0 && e.clientY === 0;
      const rect = fromKeyboard ? document.getSelection()?.getRangeAt(0)?.getBoundingClientRect() : null;
      setMenu({ x: rect ? rect.left : e.clientX, y: rect ? rect.bottom : e.clientY, picked });
    };
    document.addEventListener('contextmenu', onContextMenu);
    return () => document.removeEventListener('contextmenu', onContextMenu);
  }, []);

  if (!menu) return null;
  const close = () => setMenu(null);
  const chatReady = availability.chat === 'ready';
  const os = services.app.info.os;
  return (
    <>
      <span ref={anchor} aria-hidden="true" className="ge-context-anchor" style={{ left: menu.x, top: menu.y }} />
      <Menu
        aria-label="Selection"
        density="context"
        width={240}
        isOpen
        onOpenChange={(open) => (open ? undefined : close())}
        triggerRef={anchor}
        placement="bottom start"
        autoFocus="first"
        onAction={(key) => {
          close();
          if (key === 'add-to-chat') void addToChat(services, path, menu.picked, latest.current());
          else if (key === 'copy') copySelection(menu.picked);
        }}
      >
        {chatReady ? (
          <MenuItem id="add-to-chat" icon="chat" data-testid="add-to-chat">
            Add to chat
          </MenuItem>
        ) : null}
        <MenuItem id="copy" icon="copy" shortcut={formatShortcut(os, ['Mod', 'C'])}>
          Copy
        </MenuItem>
      </Menu>
    </>
  );
}

/** The selection a right-click on `target` is about, or `null` (nothing selected there). */
function pick(target: Element | null): Picked | null {
  if (!target) return null;
  if (target.closest('.ge-read__article')) {
    const article = readArticle();
    const read = article ? readSelectionIn(article) : null;
    return read ? { mode: 'read', shown: read.shown, range: read.range } : null;
  }
  const sel = document.getSelection();
  const editorRoot = target.closest('.ProseMirror, .cm-editor');
  if (editorRoot && sel && !sel.isCollapsed && sel.anchorNode && editorRoot.contains(sel.anchorNode)) return { mode: 'editor' };
  return null;
}

/**
 * Adds the selection to the chat and opens it (FR-AI-44). Read mode's selection is placed in the page's Markdown first;
 * when it can not be (the properties row), its words are looked up in the text. `editor`: the editor's selection now.
 */
export async function addToChat(
  services: AppServices,
  path: RepoPath,
  picked: Picked,
  editor: { readonly anchor: number; readonly head: number } | null,
): Promise<void> {
  try {
    let range: { readonly from: number; readonly to: number } | null;
    let shown: string | null = null;
    if (picked.mode === 'read') {
      const text = await services.pages.markdown(path);
      shown = picked.shown;
      range = sourceRangeOf(picked.range, text) ?? looseRange(text, picked.shown);
      if (!range) throw new Error('This part of the page is not in its Markdown text. Select text in the page itself.');
    } else {
      if (!editor || editor.anchor === editor.head) throw new Error('Select the text to add to the chat first.');
      range = { from: Math.min(editor.anchor, editor.head), to: Math.max(editor.anchor, editor.head) };
    }
    await services.ai.addContext({ path, from: range.from, to: range.to, ...(shown ? { shown } : {}) });
    openChat();
  } catch (err) {
    structureToasts.show({
      title: 'Could not add the selection to the chat',
      description: isGitEditError(err) ? describeError(err).message : err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Copy: the editor gets the keyboard back first, so its own copy runs (Edit copies Markdown, Source its text); Read
 * copies the selected text.
 */
function copySelection(picked: Picked): void {
  if (picked.mode === 'editor') document.querySelector<HTMLElement>('.ge-pagescreen__body .ProseMirror, .ge-pagescreen__body .cm-content')?.focus();
  document.execCommand('copy');
}

/** `shown` in `text` with any whitespace between its words (a selection Read could not place by its offsets). */
function looseRange(text: string, shown: string): { from: number; to: number } | null {
  const words = shown.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const m = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')).exec(text);
  return m ? { from: m.index, to: m.index + m[0].length } : null;
}
