import { formatShortcut, type OsId } from '@gitedit/platform';
import { IconButton } from '@gitedit/ui';

/** The Result bar's divider and its Undo / Redo buttons (the page and the file conflict views). */
export function UndoRedo(props: {
  readonly os: OsId;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
}) {
  return (
    <>
      <span className="ge-mg-divider" aria-hidden="true" />
      <IconButton
        size={28}
        appearance="bordered"
        icon="undo"
        iconSize={14}
        label="Undo"
        hint={`Press to undo your last choice or edit (${formatShortcut(props.os, ['Mod', 'Z'])})`}
        isDisabled={!props.canUndo}
        onPress={props.onUndo}
      />
      <IconButton
        size={28}
        appearance="bordered"
        icon="redo"
        iconSize={14}
        label="Redo"
        hint={`Press to redo what you undid (${formatShortcut(props.os, ['Mod', 'Shift', 'Z'])})`}
        isDisabled={!props.canRedo}
        onPress={props.onRedo}
      />
    </>
  );
}
