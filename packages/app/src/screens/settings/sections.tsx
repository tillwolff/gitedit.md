import { Button, SegmentedControl, Select } from '@gitedit/ui';
import { CONTENT_WIDTH_DEFAULT, CONTENT_WIDTH_MAX, clampContentWidth, customContentWidth, isCustomContentWidth } from '../../services/contentWidth';
import type { DiagramImagePage, UserSettings } from '../../services/types';
import { FONT_SCALES } from './model';
import { SettingRow, SettingsSectionFrame, SwitchRow, useUserSettings } from './rows';

/**
 * The sections of the Settings screen that edit plain user settings (Settings board, REQUIREMENTS §12 user layer).
 * Every control writes `UserSettings` at once; the views that have their own switch for the same setting (Read | Edit
 * in the page header, Split in Source, the diff switches) change the same value.
 */

/**
 * Appearance: theme (FR-UX-03), text size (`fontScale`), page width (`contentWidth`, #180): Default | Full width | Custom.
 * Dragging a page's edge in Read or Edit makes it Custom; pressing Custom goes back to the last custom width
 * (`contentWidthCustom`). Under the page width: the width set now and "Reset to default", off while it is Default.
 */
type PageWidthChoice = 'default' | 'full' | 'custom';

export function AppearanceSection() {
  const { settings, update } = useUserSettings();
  const contentWidth = clampContentWidth(settings.contentWidth);
  const widthChoice: PageWidthChoice = contentWidth === CONTENT_WIDTH_DEFAULT ? 'default' : contentWidth === CONTENT_WIDTH_MAX ? 'full' : 'custom';
  const chooseWidth = (choice: PageWidthChoice) => {
    if (choice === 'default') update({ contentWidth: CONTENT_WIDTH_DEFAULT });
    else if (choice === 'full') update({ contentWidth: CONTENT_WIDTH_MAX });
    // Pressed again while Custom: the width stays.
    else if (!isCustomContentWidth(contentWidth)) update({ contentWidth: customContentWidth(settings.contentWidthCustom) });
  };
  return (
    <SettingsSectionFrame id="appearance" title="Appearance" lead="How GitEdit looks. On this computer, for every repository.">
      <SettingRow
        title="Theme"
        description="Follow the system switches between light and dark with your computer."
        control={
          <SegmentedControl<UserSettings['theme']>
            label="Theme"
            value={settings.theme}
            onChange={(theme) => update({ theme })}
            options={[
              { value: 'system', label: 'Follow the system' },
              { value: 'light', label: 'Light' },
              { value: 'dark', label: 'Dark' },
            ]}
          />
        }
      />
      <SettingRow
        title="Text size"
        description="Makes page text in Read and Edit larger or smaller. Menus and panels keep their size."
        control={
          <SegmentedControl<string>
            label="Text size"
            value={String(settings.fontScale)}
            onChange={(v) => update({ fontScale: Number(v) })}
            options={FONT_SCALES.map((f) => ({ value: String(f), label: `${f}%` }))}
          />
        }
      />
      <SettingRow
        title="Page width"
        description="How wide the text is in Read and Edit. Drag the edge of a page to choose a custom width; a double-click on the edge goes back to the default."
        control={
          <SegmentedControl<PageWidthChoice>
            label="Page width"
            value={widthChoice}
            onChange={chooseWidth}
            options={[
              { value: 'default', label: 'Default' },
              { value: 'full', label: 'Full width' },
              { value: 'custom', label: 'Custom' },
            ]}
          />
        }
      >
        <div className="ge-settings-row__below" data-testid="settings-page-width-now">
          <span>
            {contentWidth === CONTENT_WIDTH_MAX
              ? 'Now: as wide as the window allows'
              : `Now: ${contentWidth} px${contentWidth === CONTENT_WIDTH_DEFAULT ? ' (default)' : ''}`}
          </span>
          <Button
            variant="link"
            size={28}
            hint={`Press to go back to the default page width (${CONTENT_WIDTH_DEFAULT} px)`}
            isDisabled={contentWidth === CONTENT_WIDTH_DEFAULT}
            onPress={() => update({ contentWidth: CONTENT_WIDTH_DEFAULT })}
          >
            Reset to default
          </Button>
        </div>
      </SettingRow>
    </SettingsSectionFrame>
  );
}

type TreeLabelChoice = 'repo' | 'title' | 'filename';

/**
 * Pages and editing: Read or Edit (FR-EDIT-01), tree labels (FR-TREE-03), Source split, remote images. There is no save
 * setting (D-36): the lead says that every edit is written as it is made and that a commit keeps a version.
 */
export function EditingSection() {
  const { settings, update } = useUserSettings();
  const treeLabels: TreeLabelChoice = settings.treeLabels ?? 'repo';
  return (
    <SettingsSectionFrame
      id="editing"
      title="Pages and editing"
      lead="How pages open and look while you edit. GitEdit saves every edit to the files as you type; commit in Changes to keep a version. On this computer, for every repository."
    >
      <SettingRow
        title="Read or Edit"
        description="Every page you open uses this mode until you switch. It is the same switch as Read | Edit in the page header, and GitEdit keeps it when you restart."
        control={
          <SegmentedControl<UserSettings['pageMode']>
            label="Read or Edit"
            value={settings.pageMode}
            onChange={(pageMode) => update({ pageMode })}
            options={[
              { value: 'read', label: 'Read' },
              { value: 'edit', label: 'Edit' },
            ]}
          />
        }
      />
      <SettingRow
        title="Labels in the page tree"
        description="“As the repository sets” uses the repository’s choice, or page titles when it has none. The switch at the top of the page tree changes the labels for one repository only and wins over this setting."
        control={
          <SegmentedControl<TreeLabelChoice>
            label="Labels in the page tree"
            value={treeLabels}
            onChange={(v) => update({ treeLabels: v === 'repo' ? null : v })}
            options={[
              { value: 'repo', label: 'As the repository sets' },
              { value: 'title', label: 'Page titles' },
              { value: 'filename', label: 'File names' },
            ]}
          />
        }
      />
      <SwitchRow
        title="Preview next to Markdown source"
        description="Shows the rendered page beside the source while you edit Markdown. It is the same setting as the Split button in the source view, so your last choice is kept."
        isSelected={settings.sourceSplit}
        onChange={(sourceSplit) => update({ sourceSplit })}
      />
      <SettingRow
        title="Images from other websites"
        description="Some pages show images stored on other websites. Loading them contacts those websites. With Click to load, each image stays hidden until you click it."
        control={
          <SegmentedControl<UserSettings['remoteImages']>
            label="Images from other websites"
            value={settings.remoteImages}
            onChange={(remoteImages) => update({ remoteImages })}
            options={[
              { value: 'load', label: 'Load' },
              { value: 'click-to-load', label: 'Click to load' },
            ]}
          />
        }
      />
    </SettingsSectionFrame>
  );
}

/** Changes and compare: the diff view settings shared with Changes, Compare and History (FR-DIFF-*). */
export function ChangesSection() {
  const { settings, update } = useUserSettings();
  const diff = settings.diff;
  return (
    <SettingsSectionFrame
      id="changes"
      title="Changes and compare"
      lead="How differences are shown in Changes, Compare and page history. On this computer, for every repository. The switches in those views change these same settings, so your last choice is kept."
    >
      <SettingRow
        title="Show differences as"
        description="Rendered shows the page as readers see it. Source shows the Markdown."
        control={
          <SegmentedControl<UserSettings['diff']['view']>
            label="Show differences as"
            value={diff.view}
            onChange={(view) => update({ diff: { ...diff, view } })}
            options={[
              { value: 'rendered', label: 'Rendered' },
              { value: 'source', label: 'Source' },
            ]}
          />
        }
      />
      <SettingRow
        title="Layout"
        description="Inline puts old and new in one column."
        control={
          <SegmentedControl<UserSettings['diff']['layout']>
            label="Layout"
            value={diff.layout}
            onChange={(layout) => update({ diff: { ...diff, layout } })}
            options={[
              { value: 'inline', label: 'Inline' },
              { value: 'split', label: 'Side by side' },
            ]}
          />
        }
      />
      <SwitchRow
        title="Ignore whitespace changes"
        description="Hides changes that only add or remove spaces."
        isSelected={diff.ignoreWhitespace}
        onChange={(ignoreWhitespace) => update({ diff: { ...diff, ignoreWhitespace } })}
      />
      <SettingRow
        title="Files in Compare"
        description="How the changed files are listed beside the comparison."
        control={
          <SegmentedControl<UserSettings['diff']['compareFileView']>
            label="Files in Compare"
            value={diff.compareFileView}
            onChange={(compareFileView) => update({ diff: { ...diff, compareFileView } })}
            options={[
              { value: 'list', label: 'List' },
              { value: 'tree', label: 'Folders' },
            ]}
          />
        }
      />
    </SettingsSectionFrame>
  );
}

const DIAGRAM_PAGES: readonly { readonly id: DiagramImagePage; readonly label: string }[] = [
  { id: 'first', label: 'The repository’s choice (usually the first page)' },
  { id: 'current', label: 'The page open when saving' },
];

/** Diagrams: which page a multi-page diagram image shows (FR-DIO-07) and the editor preload (D-30). */
export function DiagramsSection() {
  const { settings, update } = useUserSettings();
  return (
    <SettingsSectionFrame id="diagrams" title="Diagrams" lead="draw.io diagrams saved as images in the repository. On this computer, for every repository.">
      <SettingRow
        title="Diagram images show"
        description="Which page of a diagram with several pages is saved as its image. The other choice is the page open when saving."
        control={
          <Select
            aria-label="Diagram images show"
            variant="field"
            className="ge-settings-select"
            placement="bottom end"
            options={DIAGRAM_PAGES}
            selectedKey={settings.diagramImagePage}
            onSelectionChange={(key) => {
              if (key === 'first' || key === 'current') update({ diagramImagePage: key });
            }}
          />
        }
      />
      <SwitchRow
        title="Prepare the diagram editor after start-up"
        description="Diagrams open faster. Uses a little memory in the background."
        isSelected={settings.diagramEditorPreload}
        onChange={(diagramEditorPreload) => update({ diagramEditorPreload })}
      />
    </SettingsSectionFrame>
  );
}
