import { assertNever } from '@gitedit/platform';
import type { EditRequest, PlannerContext, WorkspaceEdit } from '../edits';
import { PlanState } from './plan';
import {
  planCreateChildPage,
  planCreateFolderReadme,
  planCreatePage,
  planDelete,
  planDuplicate,
  planMove,
  planRename,
  planToFolderPage,
  planToLeafPage,
} from './pages';
import {
  planConvertDiagram,
  planCreateFile,
  planInsertAsset,
  planReorder,
  planReplaceFile,
  planRestoreRevision,
  planSetOrderMode,
  planWriteSpaces,
} from './misc';
import { planTextEdits } from './text';

/** Dispatches a request to its planner (pure given the context; NFR-13). */
export function planEditImpl(request: EditRequest, ctx: PlannerContext): Promise<WorkspaceEdit> {
  const st = new PlanState(ctx);
  switch (request.kind) {
    case 'createPage':
      return planCreatePage(st, request);
    case 'createChildPage':
      return planCreateChildPage(st, request);
    case 'createFolderReadme':
      return planCreateFolderReadme(st, request);
    case 'rename':
      return planRename(st, request);
    case 'move':
      return planMove(st, request);
    case 'duplicate':
      return planDuplicate(st, request);
    case 'delete':
      return planDelete(st, request);
    case 'toFolderPage':
      return planToFolderPage(st, request);
    case 'toLeafPage':
      return planToLeafPage(st, request);
    case 'reorder':
      return planReorder(st, request);
    case 'setOrderMode':
      return planSetOrderMode(st, request);
    case 'insertAsset':
      return planInsertAsset(st, request);
    case 'createFile':
      return planCreateFile(st, request);
    case 'convertDiagram':
      return planConvertDiagram(st, request);
    case 'writeSpaces':
      return planWriteSpaces(st, request);
    case 'restoreRevision':
      return planRestoreRevision(st, request);
    case 'replaceFile':
      return planReplaceFile(st, request);
    case 'textEdits':
      return planTextEdits(st, request);
    default:
      return assertNever(request);
  }
}
