import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { createEditor, type EditorController, type EditorMode, type EditorPosition } from '@gitedit/editor';
import { useObservable, useServices } from '../../../services/context';
import { takeFocusOnOpen, type PageModeViewProps, type PagePosition } from '../../../shell/pageModes';
import { followRenderedLink } from '../../../components/Rendered';
import { createPageEditorHost, onMathFallback, whenMathLoaded } from './editorHost';
import { openDiagramEditor, takeDiagramInserts, useDiagramStore } from '../../../overlays/diagramStore';
import { warmDiagramEditorOnIntent } from '../../../diagrams/useWarmDiagramEditor';
import {
  adoptController,
  attachEditor,
  detachEditor,
  rememberReported,
  repoStyleOf,
  samePosition,
  sharedEditorFor,
  takeFocus,
  type SharedEditor,
} from './sharedEditor';
import { useEditorProblems } from './useEditorProblems';
import { onRemoteImagesChange, remoteImageGate } from '../../../components/remoteImages';
import { assetChanged } from '../../../services/assetVersions';
import { useEditorAi } from '../../../ai/AgentSelection';

/**
 * Mounts the page's shared editor (see `sharedEditor.ts`) into `slot` and wires it to the page screen contract
 * (`PageModeViewProps`, FR-EDIT-01, FR-EDIT-15, FR-REPO-09):
 *
 * - creates the `EditorController` on the session's canonical document the first time (repo style FR-EDIT-03,
 *   spellcheck settings, read-only state, the page's {@link createPageEditorHost}), or re-uses it and switches its
 *   mode, keeping caret and scroll;
 * - goes to `target` when it changes (quick-open heading, Read → Edit), ignoring the echo of its own last report;
 * - reports the caret (`Ln 47, Col 2`) and the position (selection + top visible offset, throttled per frame while
 *   scrolling) for the next mode;
 * - Mod-click on a link follows it (FR-MD-07);
 * - a click on an embedded diagram opens the diagram editor, and images reload after a diagram save (FR-DIO-05);
 * - images from other websites follow the setting and the images loaded in other views of the page at once (Q-28);
 * - a slash-menu diagram restored from a draft of an earlier version (NFR-05, D-28) is inserted at the caret once its
 *   first write stored it;
 * - checks problems: underlines, the problem card's fixes and actions, "go to problem" requests and the browser's
 *   own spellchecker ({@link useEditorProblems}, FR-CHECK-06..08).
 *
 * Mod+S, Mod+P and Mod+/ are left to the global command layer (the editor does not bind them).
 */
export function usePageEditor(props: PageModeViewProps, slot: RefObject<HTMLDivElement | null>): { editor: EditorController | null; shared: SharedEditor } {
  const { mode, page, session, target } = props;
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const config = useObservable(services.workspace.config);
  // Only what is shown: the write bookkeeping of every write must not re-render the editor views (D-36).
  const sessionReadOnly = useSyncExternalStore(session.state.subscribe, () => session.state.get().readOnlyReason);
  const [shared] = useState(() => sharedEditorFor(session));
  const [editor, setEditor] = useState<EditorController | null>(null);
  const editorMode: EditorMode = mode === 'source' ? 'source' : 'wysiwyg';
  const readOnly = sessionReadOnly !== null || page.readOnlyReason !== null;
  // What the mount effect reads, through a ref: the editor is created once per mounted view, later changes go
  // through the effects below.
  const env = { props, services, config, settings, readOnly, editorMode };
  const latest = useRef(env);
  const applied = useRef<PagePosition | null>(null);
  useEffect(() => {
    latest.current = env;
  });

  useLayoutEffect(() => {
    const el = slot.current;
    if (!el) return;
    const { props: p, services: svc, config: cfg, settings: prefs, readOnly: ro, editorMode: em } = latest.current;
    attachEditor(shared, el, p.currentText());
    const t = p.target;
    let ctl = shared.controller;
    if (!ctl) {
      const position = startPosition(shared, t);
      ctl = createEditor({
        parent: shared.element,
        document: shared.doc,
        mode: em,
        path: p.page.path,
        style: repoStyleOf(cfg),
        host: createPageEditorHost(svc, p.page.path),
        readOnly: ro,
        spellcheck: { enabled: prefs.spellcheck.enabled, languages: prefs.spellcheck.languages },
        ...(position ? { position } : {}),
      });
      adoptController(shared, ctl);
      if (t?.anchor) scrollToHeading(ctl, p.session, t.anchor);
      if (takeFocusOnOpen(p.page.path)) {
        const end = shared.doc.text.length;
        ctl.setPosition({ selection: { anchor: end, head: end } });
        ctl.focus();
      }
    } else {
      ctl.setMode(em);
      if (t?.anchor) scrollToHeading(ctl, p.session, t.anchor);
      else if (t && !samePosition(t, shared.lastReported)) ctl.setPosition(t);
      else if (shared.stash) ctl.setPosition(shared.stash);
      if (takeFocus(shared)) ctl.focus();
    }
    applied.current = t;
    setEditor(ctl);
    return () => {
      detachEditor(shared);
      setEditor(null);
    };
  }, [shared, slot]);

  useEffect(() => {
    editor?.setMode(editorMode);
  }, [editor, editorMode]);
  useEffect(() => {
    editor?.setReadOnly(readOnly);
  }, [editor, readOnly]);
  useEffect(() => {
    editor?.setStyle(repoStyleOf(config));
  }, [editor, config]);

  // FR-EDIT-01: go to a new target (quick-open heading, Read → Edit).
  useEffect(() => {
    if (!editor || target === applied.current) return;
    applied.current = target;
    if (!target) return;
    if (target.anchor) scrollToHeading(editor, latest.current.props.session, target.anchor);
    else if (!samePosition(target, shared.lastReported)) editor.setPosition(target);
  }, [editor, target, shared]);

  // Caret for the status bar, position for the next mode.
  useEffect(() => {
    if (!editor) return;
    let top = editor.topVisibleOffset();
    let line = 0;
    let column = 0;
    let raf = 0;
    const report = () => {
      const s = editor.state.get();
      const position: PagePosition = { selection: { anchor: s.offsets.anchor, head: s.offsets.head }, topOffset: top };
      rememberReported(shared, position);
      latest.current.props.onPositionChange(position);
    };
    const onState = () => {
      const s = editor.state.get();
      if (s.cursor.line !== line || s.cursor.column !== column) {
        line = s.cursor.line;
        column = s.cursor.column;
        latest.current.props.onCursorChange({ line, column });
      }
      report();
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        top = editor.topVisibleOffset();
        report();
      });
    };
    onState();
    const off = editor.state.subscribe(onState);
    const el = shared.element;
    el.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      off();
      el.removeEventListener('scroll', onScroll, { capture: true });
      if (raf) cancelAnimationFrame(raf);
    };
  }, [editor, shared]);

  // Mod-click on a link in the editor (FR-MD-07, FR-EDIT-10).
  useEffect(() => {
    if (!editor) return;
    return editor.events.subscribe((e) => {
      if (e.type !== 'navigate') return;
      void followRenderedLink(services, {
        fromPage: latest.current.props.page.path,
        href: e.href,
        kind: 'link',
        scrollToAnchor: (id) => scrollToHeading(editor, latest.current.props.session, id.replace(/^#/, '')),
      });
    });
  }, [editor, services]);

  // Diagrams (FR-DIO-05): open the editor on click, start it when the pointer reaches a diagram (T26: where the editor
  // shares this page's process, as on the web, it boots on that intent instead of on idle). Images reload once their
  // file changed: a diagram saved here, an image changed on disk or by git (FR-REPO-09).
  useEffect(() => {
    if (!editor) return;
    const off = editor.events.subscribe((e) => {
      if (e.type === 'diagram-edit-request' && services.diagrams.editorBase !== null) openDiagramEditor(e.assetPath);
      else if (e.type === 'diagram-edit-intent') warmDiagramEditorOnIntent(services);
    });
    // Plain .drawio files show their rendered picture once it is ready (FR-DIO-06); a write renders them again.
    let seenPreviews = services.diagrams.previews.get();
    const offPreviews = services.diagrams.previews.subscribe((next) => {
      const changed = [...next].filter(([p, v]) => seenPreviews.get(p) !== v).map(([p]) => p);
      seenPreviews = next;
      if (changed.length) editor.refreshImages(changed);
    });
    let seen = services.pages.assetVersions.get();
    const offVersions = services.pages.assetVersions.subscribe((next) => {
      const prev = seen;
      seen = next;
      // Every image asks `host.assetUrl` again and loads only when its URL changed (D-36: the open diagram editor writes
      // about once a second). The picture of a plain .drawio file it holds open is rendered again once it closes
      // (`diagrams.preview` waits for it).
      editor.refreshImages();
      for (const p of seenPreviews.keys()) if (assetChanged(prev, next, p)) void services.diagrams.preview(p);
    });
    return () => {
      off();
      offVersions();
      offPreviews();
    };
  }, [editor, services]);

  // KaTeX loads lazily (FR-EDIT-08): formulas of an editor made before it was there show as errors until it is.
  useEffect(() => {
    const loading = editor ? whenMathLoaded() : null;
    if (!editor || !loading) return;
    let live = true;
    loading.then(
      () => {
        if (live) editor.refreshMath();
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [editor]);

  // A formula KaTeX rejects renders with MathJax in the background (F26): show its picture once it is there.
  useEffect(() => {
    if (!editor) return;
    let frame = 0;
    const off = onMathFallback(() => {
      // Several formulas often finish together (a page opened): render once per frame.
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          editor.refreshMath();
        });
      }
    });
    return () => {
      off();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [editor]);

  // Images from other websites (Q-28): the setting changed, or an image of this page was loaded in Read mode or the
  // preview. Only a new gate (a real change for this page) re-renders the images.
  useEffect(() => {
    if (!editor) return;
    const pagePath = page.path;
    let gate = remoteImageGate(services, pagePath);
    return onRemoteImagesChange(services, () => {
      const next = remoteImageGate(services, pagePath);
      if (next === gate) return;
      gate = next;
      editor.refreshImages();
    });
  }, [editor, services, page.path]);

  // Slash-menu diagrams restored from a draft (D-28): their first write queues the Markdown for this page's editor.
  useEffect(() => {
    if (!editor || readOnly) return;
    const pagePath = page.path;
    const insert = () => {
      for (const markdown of takeDiagramInserts(pagePath)) editor.exec({ type: 'insertMarkdown', markdown });
    };
    insert();
    return useDiagramStore.subscribe((s, prev) => {
      if (s.inserts !== prev.inserts && s.inserts.some((i) => i.page === pagePath)) insert();
    });
  }, [editor, readOnly, page.path]);

  // Change marks (FR-AI-27, D-36): blocks an AI edit changed, and blocks changed outside GitEdit.md while the page was
  // open; the session maps them through every change and sends them again.
  useEffect(() => {
    const marks = session.changeMarks;
    if (!editor || !marks) return;
    editor.setChangeMarks(marks.get());
    return marks.subscribe((m) => editor.setChangeMarks(m));
  }, [editor, session]);

  // With "Check while typing" (F31, D-57) our checks check the page as it is edited: the browser's spellchecker stays off.
  useEditorProblems(editor, shared, page.path, settings.spellcheck.enabled && !settings.checksWhileTyping);
  // "Agent" on a selection (FR-AI-32).
  useEditorAi(editor, page.path);

  return { editor, shared };
}

/** Where a new controller starts: the target, else where the last view of this session was, else the draft's caret. */
function startPosition(shared: SharedEditor, target: PagePosition | null): EditorPosition | null {
  if (target && !target.anchor && (target.selection || target.topOffset !== undefined)) {
    return { ...(target.selection ? { selection: target.selection } : {}), ...(target.topOffset !== undefined ? { topOffset: target.topOffset } : {}) };
  }
  if (shared.stash) return shared.stash;
  const sel = shared.session.initial.selection;
  if (!shared.initialApplied && sel) return { selection: sel };
  return null;
}

/**
 * Goes to a heading of the page, which the editor finds by parsing the page: not for a page the Markdown parser must
 * not be given (R3-15, #186), which stays where it is.
 */
function scrollToHeading(editor: EditorController, session: PageModeViewProps['session'], anchor: string): void {
  if (!session.state.get().tooComplex) editor.scrollToHeading(anchor);
}
