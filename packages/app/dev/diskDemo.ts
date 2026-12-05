import type { MockAppServices } from '../src/services/mock/index';
import { activePageEditor } from '../src/screens/page/edit/sharedEditor';

/**
 * dev:web `?disk-demo=<state>`: plays one state of the Two versions window (D-37) on the deploy page in Edit, so
 * `#/gallery` can link to it. The user replaces "smoke" in step 3 while another program replaces the same word (and
 * changes step 2, which is combined on its own):
 * - `overlap`: the window, first round;
 * - `again`: the file changed once more while the window is open (the footer says so);
 * - `follow-up`: the user kept their version, and the newer change touched it again (round 2).
 * Not part of the app.
 */
export type DiskDemo = 'overlap' | 'again' | 'follow-up';

const PATH = 'docs/guides/deploy.md';
const STEP = 'Run the smoke tests against staging.';
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function playDiskDemo(services: MockAppServices, demo: DiskDemo): Promise<void> {
  let ctl = activePageEditor();
  for (let i = 0; !ctl && i < 50; i++) {
    await later(100);
    ctl = activePageEditor();
  }
  if (!ctl) return;
  const at = ctl.document.text.indexOf(STEP) + 'Run the '.length;
  ctl.setPosition({ selection: { anchor: at, head: at + 'smoke'.length } });
  ctl.exec({ type: 'insertText', text: 'end-to-end' });
  // Within the write delay: the edit is not on disk yet.
  const disk = services.mock.pageText(PATH)!;
  services.mock.simulateExternalChange(
    PATH,
    disk
      .replace(STEP, 'Run the load tests against staging.')
      .replace('in CI. It takes about 8 minutes.', 'in the release dashboard. It takes about 12 minutes.'),
  );
  if (demo === 'overlap') return;
  await later(400);
  const newer = services.mock.pageText(PATH)!.replace('load tests', 'performance tests');
  services.mock.simulateExternalChange(PATH, newer);
  if (demo === 'again') return;
  const session = await services.pages.openEditor(PATH);
  const doc = session.state.get().conflict?.doc;
  if (doc) session.resolveConflict(Object.fromEntries(doc.regions.map((r) => [r.id, { kind: 'mine' as const }])));
  await session.close();
}
