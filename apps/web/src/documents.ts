import { trustedHtml } from '@gitedit/app';
import type { DocumentOutputService, ExportFileTarget } from '@gitedit/app/services';
import { GitEditError } from '@gitedit/platform';

/**
 * Print and export in the browser (FR-MD-13; the web plan's phase 4, F57): the web app's `system.documents`.
 *
 * - **Export as HTML** downloads the self-contained document (`<a download>` on a `blob:` URL) under the suggested
 *   name; the browser decides where it goes (its downloads folder, or its own Save dialog), so there is no dialog
 *   before the document is built.
 * - **Print** loads the document into a hidden frame and opens the browser's print dialog for it. The frame is
 *   sandboxed without scripts (`allow-same-origin` lets this page call its `print()`, `allow-modals` lets it open the
 *   dialog); the document is the render pipeline's sanitized output with nothing to run, and it inherits this page's
 *   CSP. Its `<title>` is the name the browser suggests for a PDF.
 * - **Export as PDF** (`pdf: 'print'`): browsers write PDFs only from their print dialog, so the app opens it there and
 *   says to choose Save as PDF (`packages/app/src/export/actions.ts`).
 */
export function createWebDocuments(): DocumentOutputService {
  const targets = new Map<string, ExportFileTarget>();
  let next = 0;

  return {
    pdf: 'print',
    async chooseExportFile({ format, suggestedName }) {
      const target: ExportFileTarget = { id: `export-${++next}`, name: suggestedName, format };
      targets.set(target.id, target);
      return target;
    },
    async writeExportFile(target, exported, opts) {
      const known = targets.get(target.id);
      // A target is written once, or dropped when the export was cancelled.
      if (!known || !targets.delete(target.id)) throw new GitEditError('NOT_FOUND', 'Choose where to save the file again.');
      if (opts?.signal?.aborted) throw new GitEditError('CANCELLED', 'The export was cancelled.');
      if (known.format !== 'html') throw new GitEditError('UNSUPPORTED', 'The browser saves PDFs from its print dialog.');
      const url = URL.createObjectURL(new Blob([exported.html], { type: 'text/html;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = known.name;
      a.rel = 'noopener';
      a.hidden = true;
      document.body.append(a);
      try {
        a.click();
      } finally {
        a.remove();
        // The download has started from the URL by now; keep it a moment for browsers that read it late.
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    },
    async print(exported, opts) {
      if (opts?.signal?.aborted) throw new GitEditError('CANCELLED', 'Printing was cancelled.');
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.title = exported.title;
      // Off screen with a page's width, so layout (and the images' sizes) are as on paper; never `display: none`,
      // which some browsers do not print.
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0;';
      try {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new GitEditError('CANCELLED', 'Printing was cancelled.'));
          opts?.signal?.addEventListener('abort', onAbort, { once: true });
          frame.addEventListener(
            'load',
            () => {
              opts?.signal?.removeEventListener('abort', onAbort);
              resolve();
            },
            { once: true },
          );
          frame.srcdoc = trustedHtml(exported.html);
          document.body.append(frame);
        });
        const win = frame.contentWindow;
        if (!win) throw new GitEditError('UNSUPPORTED', 'This browser cannot print from here.');
        // Images (data: URLs) and fonts decode before the dialog takes its snapshot.
        await frame.contentDocument?.fonts?.ready.catch(() => {});
        if (opts?.signal?.aborted) throw new GitEditError('CANCELLED', 'Printing was cancelled.');
        // The dialog closed (printed, saved or cancelled): `afterprint` on the frame or the page, which browsers send
        // also where `print()` returns before the dialog closes. Where no dialog came (a browser that refused it), the
        // user's next press or key on the page ends the wait, as does Cancel (`signal`): the dialog is modal, so
        // anything the page receives after `print()` returned comes after it.
        await new Promise<void>((resolve) => {
          const top = window;
          const events = ['pointerdown', 'keydown'] as const;
          const done = () => {
            win.removeEventListener('afterprint', done);
            top.removeEventListener('afterprint', done);
            for (const e of events) top.removeEventListener(e, done, true);
            opts?.signal?.removeEventListener('abort', done);
            resolve();
          };
          win.addEventListener('afterprint', done, { once: true });
          top.addEventListener('afterprint', done, { once: true });
          opts?.signal?.addEventListener('abort', done, { once: true });
          // Older WebKit prints the page instead of the frame unless the frame has the focus.
          win.focus();
          try {
            win.print();
          } catch {
            done();
            return;
          }
          for (const e of events) top.addEventListener(e, done, { capture: true, once: true });
        });
      } finally {
        frame.remove();
      }
    },
  };
}
