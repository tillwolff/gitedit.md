import { useEffect } from 'react';
import type { EditorController } from '@gitedit/editor';
import { isGitEditError } from '@gitedit/platform';
import { useServices } from '../../../services/context';
import type { RepoPath } from '../../../services/types';
import { useRevealStore, type RevealRequest } from '../../../checks/reveal';
import { useProblemsPanelStore } from '../../../checks/panel/store';
import { showError, structureToasts } from '../../../dialogs/structure/flow';
import { useCommand } from '../../../shell/CommandLayer';
import { MORE_SUGGESTIONS, anchoredTo, checkedPages, runProblemAction, toEditorProblems } from '../problems';
import { applyHeldFix, openFixRoute, takeHeldFix, type SharedEditor } from './sharedEditor';

/**
 * The page's checks problems in its editor (FR-CHECK-03, 06, 07, 08; D-33), for the Edit and Source views:
 *
 * - **Underlines.** `checks.forPage(path)` goes to `editor.problems.set` (open problems with a range; page-level ones
 *   stay in the panel) whenever it changes and for every new controller (a controller keeps its problems across Edit
 *   and Source, so a mode switch needs nothing). A list is given to the editor only while its problems quote the
 *   editor's text exactly (`anchoredTo`): between a change and the service's re-anchoring the editor maps its problems
 *   itself, and an out-of-step list waits for the next change. The page's ids go along as `known`: an undo shows a
 *   problem an edit removed at once only while the service still lists it (outdated); a fixed one comes back with the
 *   service's next list (B8). Updates run after the change was delivered (a
 *   microtask), so unchanged ranges keep their decorations (NFR-03).
 * - **Fixes** (one undo step, exactly once): the card's fix is held back (`sharedEditor.ts`) and applied by
 *   `checks.applyFix`, which removes the problem from the list and comes back as an `incoming` fix. When the service
 *   refuses it while the text is unchanged, the held fix is applied as the editor asked; otherwise the error shows.
 * - **Actions** ("Ignore once", "Add to project dictionary", "Change all N on this page", "More suggestions…", …) call
 *   the service (`runProblemAction`); errors show as a toast. `problems-changed` needs nothing: the service re-anchors
 *   (or outdates) edited problems itself and the next list follows.
 * - **Reveal** (`checks/reveal.ts`): a request for this page selects the problem's range, scrolls it into view and
 *   opens its card (`problems.reveal`), else selects the request's range. Outdated problems are left to the page
 *   screen (page top and a note).
 * - **Panel selection**: when the editor's active problem changes (F8 / Shift+F8, its card opening, a reveal), the
 *   Problems panel selects it and scrolls its row into view (`follow`; FR-CHECK-06).
 * - **Native spellcheck** (CONTRACTS 4.3): the browser's spellchecker is on only while "Check spelling" is on and the
 *   checks have not checked this page yet ({@link checkedPages}), so words are never underlined twice.
 * - **F8 / Shift+F8** also work while the focus is outside the editor (the Problems panel, the page tree): commands
 *   `checks.nextProblem` / `checks.previousProblem` give the editor the focus and step to the problem with its card.
 */
export function useEditorProblems(editor: EditorController | null, shared: SharedEditor, path: RepoPath, spellcheck: boolean): void {
  const services = useServices();

  useEffect(() => {
    if (!editor) return;
    const page$ = services.checks.forPage(path);
    /** Problems whose full spelling suggestions were asked for ("More suggestions…"). */
    const expanded = new Set<string>();
    let live = true;
    let scheduled = false;
    /** The last list did not match the editor's text: try again after the next change. */
    let waiting = false;

    const sync = (): boolean => {
      scheduled = false;
      if (!live) return false;
      const page = page$.get();
      if (!anchoredTo(page, editor.document.text)) {
        waiting = true;
        return false;
      }
      waiting = false;
      // `known`: the editor brings back on undo only problems the service still has (outdated ones too; B8).
      editor.problems.set(toEditorProblems(page, expanded), { known: page.map((p) => p.id) });
      return true;
    };
    const schedule = () => {
      if (scheduled || !live) return;
      scheduled = true;
      queueMicrotask(sync);
    };

    const fix = (id: string, fixIndex: number) => {
      const held = takeHeldFix(shared);
      // Without a held fix the editor applied it itself (no route was open): the service must not apply it again.
      if (!held) return;
      // A fix clicked on a hover card while nothing had the focus: the editor takes it, so Mod+Z undoes the fix.
      const focused = document.activeElement;
      if (!focused || focused === document.body) editor.focus();
      // After the editor's event handling is done: the service's change comes back into the editor as `incoming`.
      void Promise.resolve()
        .then(() => services.checks.applyFix(id, fixIndex))
        .then(
          () => {},
          (err: unknown) => {
            if (applyHeldFix(shared, held)) return;
            if (!live) return;
            if (isGitEditError(err) && err.code === 'CONFLICT')
              structureToasts.show({ title: 'This fix no longer applies', description: err.message, tone: 'error' });
            else showError(err);
            schedule();
          },
        );
    };
    const action = (id: string, name: string) => {
      const p = page$.get().find((q) => q.id === id);
      if (!p) return;
      const more = name === MORE_SUGGESTIONS;
      if (more) expanded.add(id);
      void runProblemAction(services, p, name).then(
        () => {
          if (more) schedule();
        },
        (err: unknown) => {
          if (more) expanded.delete(id);
          if (!live) return;
          showError(err);
          schedule();
        },
      );
    };
    // Outdated problems are the page screen's (page top and a note, in every mode).
    const reveal = (r: RevealRequest | null) => {
      if (!r || r.page !== path || r.outdated || !live) return;
      useRevealStore.getState().consume(r.nonce);
      sync();
      if (editor.problems.reveal(r.problemId, { openCard: r.openCard })) return;
      const len = editor.document.text.length;
      const from = Math.max(0, Math.min(r.from, len));
      const to = Math.max(from, Math.min(r.to, len));
      editor.setPosition({ selection: { anchor: from, head: to } });
      editor.scrollToOffset(from, { align: 'center' });
    };

    sync();
    const offPage = page$.subscribe(schedule);
    const offDoc = shared.doc.changes.subscribe(() => {
      if (waiting) schedule();
    });
    const closeRoute = openFixRoute(shared);
    const offEvents = editor.events.subscribe((e) => {
      if (e.type === 'problem-fix') fix(e.id, e.fixIndex);
      else if (e.type === 'problem-action') action(e.id, e.action);
    });
    reveal(useRevealStore.getState().request);
    const offReveal = useRevealStore.subscribe((s) => reveal(s.request));
    let activeId = editor.problems.state.get().activeId;
    const offActive = editor.problems.state.subscribe((s) => {
      if (s.activeId === activeId) return;
      activeId = s.activeId;
      // A closed card keeps the panel's selection (the problem stays the last active one).
      if (activeId !== null && live) useProblemsPanelStore.getState().follow({ id: activeId, page: path });
    });
    return () => {
      live = false;
      offPage();
      offDoc();
      closeRoute();
      offEvents();
      offReveal();
      offActive();
    };
  }, [editor, shared, services, path]);

  // Native spellcheck: off once our checks have checked this page (their spelling results win) or when "Check
  // spelling" is off (one switch for both); the caller passes `false` while "Check while typing" is on (F31, D-57).
  useEffect(() => {
    if (!editor) return;
    const checked = checkedPages(services.checks);
    let last: boolean | null = null;
    const update = () => {
      const on = spellcheck && !checked.has(path);
      if (on === last) return;
      last = on;
      editor.setNativeSpellcheck(on);
    };
    update();
    return services.checks.state.subscribe(update);
  }, [editor, services, spellcheck, path]);

  // F8 / Shift+F8 while the focus is outside the editor (the Problems panel, the page tree): the editor takes the focus
  // and goes to the next / previous problem with its card. Inside the editor its own keymap handles them.
  const step = (dir: 1 | -1) => {
    if (!editor) return;
    editor.focus();
    if (dir > 0) editor.problems.next();
    else editor.problems.previous();
  };
  const hasProblems = () => editor !== null && editor.problems.state.get().count > 0;
  useCommand({ id: 'checks.nextProblem', title: 'Next problem', keys: ['F8'], enabled: hasProblems, run: () => step(1) });
  useCommand({ id: 'checks.previousProblem', title: 'Previous problem', keys: ['Shift+F8'], enabled: hasProblems, run: () => step(-1) });
}
