import type { AppServices, RepoPath } from '../services/types';
import { parseLocation } from '../router';
import { runEdit, showError, type FlowOutcome } from '../dialogs/structure/flow';

/**
 * FR-DIO-06 "Convert to .drawio.svg" (or `.drawio.png` when that is the configured default): renders the plain
 * `.drawio` file in the hidden render instance, then applies the `convertDiagram` WorkspaceEdit in one click: the file
 * is renamed and rewritten (it keeps the diagram, so nothing is lost and no second copy exists) and every link to it
 * is updated. The toast offers Undo, which brings the `.drawio` file and the old links back. The diagram viewer of
 * the file follows it to the new name; pages stay where they are.
 */
export async function convertPlainDiagram(services: AppServices, path: RepoPath): Promise<FlowOutcome | null> {
  let request;
  try {
    request = await services.diagrams.convertRequest(path);
  } catch (error) {
    showError(error, () => void convertPlainDiagram(services, path));
    return null;
  }
  const { route } = parseLocation(typeof location === 'undefined' ? '' : location.hash);
  const onViewer = route.screen === 'diagram' && route.path === path;
  return runEdit(services, request, { navigate: onViewer ? 'follow' : 'none', affects: [path] });
}
