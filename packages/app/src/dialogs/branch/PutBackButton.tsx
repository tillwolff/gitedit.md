import { useState } from 'react';
import { Button } from '@gitedit/ui';
import { useServices } from '../../services/context';
import { keptStashOf } from '../../services/errors';
import { PUT_BACK_LABEL, putBackSetAside } from './putBack';

/**
 * "Put my changes back" next to an error whose set-aside changes are kept in a stash entry (the guided action
 * `restore-stash`, FR-GIT-04); renders nothing for any other error. The outcome is a toast ({@link putBackSetAside});
 * `onBack` runs once they are back, so the dialog can drop the error that named the entry.
 *
 * The button leaves with that error: when it had the focus, the focus stays in the dialog (NFR-11), where `onBack` put
 * it, else on the dialog itself, so the next Tab starts at its first control instead of the top of the window. While it
 * works it stays focusable (pending, not disabled), so a refusal leaves the focus on it too.
 */
export function PutBackButton({ error, onBack }: { readonly error: unknown; readonly onBack?: () => void }) {
  const services = useServices();
  const [busy, setBusy] = useState(false);
  const stash = keptStashOf(error);
  if (!stash) return null;
  const run = async (button: Element) => {
    if (busy) return;
    const focused = button === document.activeElement;
    const dialog = button.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
    setBusy(true);
    const back = await putBackSetAside(services, stash);
    setBusy(false);
    if (!back) return;
    onBack?.();
    const now = document.activeElement;
    if (focused && dialog && (now === button || !dialog.contains(now))) dialog.focus();
  };
  return (
    <Button
      size={28}
      className="ge-put-back"
      isPending={busy}
      hint="Press to put the changes that were set aside back into your files"
      data-testid="put-back"
      onPress={(e) => void run(e.target)}
    >
      {busy ? 'Putting back…' : PUT_BACK_LABEL}
    </Button>
  );
}
