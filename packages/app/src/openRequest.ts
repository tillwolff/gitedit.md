import { navigate } from './router';
import { useUiStore } from './store';

/**
 * Opens a folder the shell was asked to open (desktop: a folder on the command line, or one a second launch passes to a
 * window without a repository). Welcome's opener takes it, so a folder that is not a repository offers `git init`, one
 * open in another window says so, and a failure shows its notice (FR-REPO-01), as with Open folder…. Before, these
 * opens only reached the console: a failed one left the window on Welcome without a word.
 */
export function requestOpenRepository(absPath: string): void {
  useUiStore.getState().setPendingOpen(absPath);
  navigate({ screen: 'welcome' });
}
