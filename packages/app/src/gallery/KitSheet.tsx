import { useState, type ReactNode } from 'react';
import {
  AppIcon,
  Autocomplete,
  Badge,
  Banner,
  Breadcrumbs,
  Button,
  Callout,
  ChangeDot,
  Checkbox,
  Chip,
  ConfirmDialog,
  DialogBody,
  DialogFooter,
  DialogFrame,
  DialogHeader,
  DiffStat,
  Divider,
  DropZone,
  EmptyState,
  EmptyStateAction,
  FileRow,
  Mark,
  HighlightedText,
  Icon,
  ICON_NAMES,
  IconButton,
  IconTile,
  InfoNote,
  Kbd,
  KeyHint,
  KeyHintBar,
  LinkButton,
  ListBox,
  ListBoxSection,
  Logo,
  MarkdownAlert,
  Menu,
  MenuItem,
  MenuSection,
  MenuSeparator,
  MenuTrigger,
  Modal,
  ModePill,
  Option,
  ProgressBar,
  PropertyPill,
  Radio,
  RadioDot,
  RadioGroup,
  SearchField,
  SegmentedControl,
  Select,
  Spinner,
  SplitButton,
  StatusChip,
  StatusDot,
  StatusLetter,
  SubmenuTrigger,
  Swatch,
  Switch,
  TextArea,
  TextField,
  TextLink,
  ToastQueue,
  ToastRegion,
  ToastView,
  ToggleButton,
  Tooltip,
  TooltipBubble,
  TreeRow,
  useFilter,
  type ButtonHeight,
  type ButtonVariant,
  type IconButtonAppearance,
} from '@gitedit/ui';

/**
 * The component sheet of the gallery. Rendered once per theme; every interactive example is live (hover, focus,
 * keyboard). Forced states (hovered, focus-visible, pressed, selected) are shown with the components' preview
 * classes/props so they can be compared with the boards without interacting.
 */

export const GALLERY_SECTIONS = [
  { id: 'tokens', title: 'Tokens' },
  { id: 'type', title: 'Type' },
  { id: 'icons', title: 'Icons' },
  { id: 'buttons', title: 'Buttons' },
  { id: 'icon-buttons', title: 'Icon buttons' },
  { id: 'segmented', title: 'Segmented' },
  { id: 'tooltips', title: 'Tooltips' },
  { id: 'badges', title: 'Badges and chips' },
  { id: 'keys', title: 'Keys' },
  { id: 'menus', title: 'Menus' },
  { id: 'dialogs', title: 'Dialogs' },
  { id: 'fields', title: 'Fields' },
  { id: 'lists', title: 'Lists' },
  { id: 'feedback', title: 'Feedback' },
  { id: 'navigation', title: 'Navigation' },
  { id: 'tree', title: 'Tree and files' },
  { id: 'brand', title: 'Logo' },
] as const;

type SectionId = (typeof GALLERY_SECTIONS)[number]['id'];

function Section({ theme, id, children, note }: { readonly theme: string; readonly id: SectionId; readonly children: ReactNode; readonly note?: ReactNode }) {
  const title = GALLERY_SECTIONS.find((s) => s.id === id)?.title ?? id;
  return (
    <section id={`gallery-${theme}-${id}`} aria-labelledby={`gallery-${theme}-${id}-title`} className="gx-section">
      <h2 id={`gallery-${theme}-${id}-title`} className="gx-h2">
        {title}
      </h2>
      {note ? <p className="gx-note">{note}</p> : null}
      {children}
    </section>
  );
}

function Row({ label, children, wrap = true }: { readonly label: string; readonly children: ReactNode; readonly wrap?: boolean }) {
  return (
    <div className="gx-row">
      <div className="gx-row__label">{label}</div>
      <div className={`gx-row__items${wrap ? '' : ' is-nowrap'}`}>{children}</div>
    </div>
  );
}

function Cell({ caption, children }: { readonly caption: string; readonly children: ReactNode }) {
  return (
    <div className="gx-cell">
      <div className="gx-cell__body">{children}</div>
      <div className="gx-cell__caption">{caption}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- tokens

const COLOR_GROUPS: readonly { readonly title: string; readonly tokens: readonly string[] }[] = [
  {
    title: 'Ink and text',
    tokens: [
      'ink',
      'text-strong',
      'text-secondary',
      'text-tertiary',
      'text-gutter',
      'text-dim',
      'text-disabled',
      'text-faint',
      'paper',
      'on-ink',
      'on-ink-muted',
      'on-ink-soft',
    ],
  },
  {
    title: 'Surfaces',
    tokens: [
      'surface-panel',
      'surface-code',
      'surface-track',
      'surface-hover',
      'surface-active',
      'surface-selected',
      'surface-toggle-on',
      'surface-pressed',
      'surface-selection',
      'surface-active-line',
    ],
  },
  {
    title: 'Borders',
    tokens: ['border-subtle', 'border', 'border-strong', 'border-hairline', 'divider-statusbar', 'border-dashed', 'border-on-ink', 'border-on-ink-strong'],
  },
  { title: 'Git status', tokens: ['status-modified', 'status-added', 'status-deleted', 'status-renamed', 'status-conflicted', 'change-dot'] },
  {
    title: 'Warnings, errors, success',
    tokens: ['warning', 'warning-bg', 'warning-border', 'danger', 'danger-bg', 'danger-border', 'success', 'success-border'],
  },
  {
    title: 'Diff',
    tokens: [
      'diff-add-bg',
      'diff-add-gutter',
      'diff-add-word',
      'diff-add-fg',
      'diff-del-bg',
      'diff-del-gutter',
      'diff-del-word',
      'diff-del-fg',
      'diff-hunk-bg',
      'diff-hunk-border',
      'diff-hunk-fg',
      'diff-fold-bg',
    ],
  },
  {
    title: 'Merge: Mine and Theirs',
    tokens: [
      'mine',
      'mine-bg',
      'mine-bg-idle',
      'mine-ring',
      'mine-swatch-ring',
      'mine-tint',
      'theirs',
      'theirs-bg',
      'theirs-bg-idle',
      'theirs-bg-picked',
      'theirs-ring',
      'theirs-swatch-ring',
      'theirs-tint',
    ],
  },
];

function Tokens({ theme }: { readonly theme: string }) {
  return (
    <Section
      theme={theme}
      id="tokens"
      note="CSS custom properties in @gitedit/ui/tokens.css. Each is a light-dark() pair; data-theme forces one theme on any subtree."
    >
      {COLOR_GROUPS.map((g) => (
        <Row key={g.title} label={g.title}>
          {g.tokens.map((t) => (
            <div key={t} className="gx-swatch">
              <span className="gx-swatch__chip" style={{ background: `var(--ge-${t})` }} />
              <code className="gx-swatch__name">--ge-{t}</code>
            </div>
          ))}
        </Row>
      ))}
      <Row label="Hatch and filler">
        <div className="gx-swatch">
          <span className="gx-swatch__chip" style={{ background: 'var(--ge-diff-hatch)' }} />
          <code className="gx-swatch__name">--ge-diff-hatch</code>
        </div>
        <div className="gx-swatch">
          <span className="gx-swatch__chip" style={{ background: 'var(--ge-diff-filler)' }} />
          <code className="gx-swatch__name">--ge-diff-filler</code>
        </div>
      </Row>
      <Row label="Radii">
        {[4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 16].map((r) => (
          <Cell key={r} caption={`--ge-radius-${r}`}>
            <span className="gx-radius" style={{ borderRadius: `var(--ge-radius-${r})` }} />
          </Cell>
        ))}
      </Row>
      <Row label="Elevation">
        {(['menu', 'dialog', 'tooltip', 'toolbar', 'segment'] as const).map((s) => (
          <Cell key={s} caption={`--ge-shadow-${s}`}>
            <span className="gx-shadow" style={{ boxShadow: `var(--ge-shadow-${s})` }} />
          </Cell>
        ))}
        <Cell caption="--ge-scrim">
          <span className="gx-shadow" style={{ background: 'var(--ge-scrim)' }} />
        </Cell>
        <Cell caption="--ge-ring-target">
          <span className="gx-shadow" style={{ boxShadow: 'var(--ge-ring-target)' }} />
        </Cell>
      </Row>
    </Section>
  );
}

const TYPE_SCALE = [
  { token: '520', sample: 'Docs that live in git.', weight: 700, tracking: '-0.04em' },
  { token: '400', sample: 'Deploy to production', weight: 700, tracking: '-0.025em' },
  { token: '240', sample: 'Deploy steps', weight: 600, tracking: '-0.015em' },
  { token: '170', sample: 'Lead paragraph · 17/1.65', weight: 400 },
  { token: '160', sample: 'Article body · 16/1.7', weight: 400 },
  { token: '150', sample: 'Dialog title · 15/600', weight: 600 },
  { token: '135', sample: 'Tree title · 13.5', weight: 400 },
  { token: '130', sample: 'UI text, menus, buttons · 13', weight: 400 },
  { token: '125', sample: 'Segmented sm, banner buttons · 12.5', weight: 500 },
  { token: '120', sample: 'Status bar, captions · 12', weight: 400 },
  { token: '115', sample: 'Group heading · 11.5/600', weight: 600 },
  { token: '110', sample: 'Shortcut, status letter · 11', weight: 400 },
  { token: '105', sample: 'Kbd, small chip · 10.5', weight: 400 },
];

function Typography({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="type" note="Geist and Geist Mono, bundled (no network fonts).">
      <div className="gx-type">
        {TYPE_SCALE.map((t) => (
          <div key={t.token} className="gx-type__row">
            <code className="gx-type__token">--ge-fs-{t.token}</code>
            <span style={{ fontSize: `var(--ge-fs-${t.token})`, fontWeight: t.weight, letterSpacing: t.tracking, lineHeight: 1.2 }}>{t.sample}</span>
          </div>
        ))}
        <div className="gx-type__row">
          <code className="gx-type__token">--ge-font-mono</code>
          <span style={{ fontFamily: 'var(--ge-font-mono)', fontSize: 13 }}>docs/guides/deploy.md · 5b20d4e · ↑2 ↓0</span>
        </div>
      </div>
    </Section>
  );
}

function Icons({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="icons" note="One <Icon name> per glyph; paths verbatim from the specs; aria-hidden unless given a label.">
      <div className="gx-icons">
        {ICON_NAMES.map((n) => (
          <div key={n} className="gx-icon">
            <Icon name={n} size={18} />
            <code>{n}</code>
          </div>
        ))}
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- buttons

const HEIGHTS: readonly ButtonHeight[] = [24, 26, 28, 30, 32, 36, 40, 42, 48];

function Buttons({ theme }: { readonly theme: string }) {
  const variants = ['primary', 'secondary', 'quiet', 'danger'] as const satisfies readonly ButtonVariant[];
  const [split, setSplit] = useState(true);
  const [ws, setWs] = useState(false);
  return (
    <Section theme={theme} id="buttons" note="react-aria Button. Hover hints on ghost and link buttons are required by the types.">
      {variants.map((v) => (
        <Row key={v} label={v}>
          <Button variant={v}>Default</Button>
          <Button variant={v} className="is-hovered">
            Hovered
          </Button>
          <Button variant={v} className="is-focus-visible">
            Focus visible
          </Button>
          <Button variant={v} isDisabled>
            Disabled
          </Button>
          <Button variant={v} icon="plus">
            With icon
          </Button>
        </Row>
      ))}
      <Row label="ghost">
        <Button variant="ghost" hint="Press to open the settings">
          Settings
        </Button>
        <Button variant="ghost" hint="Press to open the settings" className="is-hovered">
          Hovered
        </Button>
        <Button variant="ghost" size={26} icon="copy" hint="Press to copy the code">
          Copy
        </Button>
        <Button variant="ghost" size={24} hint="Press to stage all files">
          Stage all
        </Button>
        <Button variant="ghost" size={28} trailingIcon="chevron-down" hint="Press to change the order">
          Alphabetical
        </Button>
        <Button variant="ghost" isDisabled hint="Press to open the settings">
          Disabled
        </Button>
      </Row>
      <Row label="link">
        <Button variant="link" hint="Press to show assets in the page tree">
          Show assets
        </Button>
        <LinkButton variant="link" size={30} href="#/gallery" hint="Press to compare both versions">
          Compare
        </LinkButton>
        <TextLink href="#/gallery">hotfix process</TextLink>
        <TextLink variant="arrow" href="#/gallery">
          View page history
        </TextLink>
      </Row>
      <Row label="heights">
        {HEIGHTS.map((h) => (
          <Button key={h} size={h} variant={h === 36 || h === 40 || h === 48 ? 'primary' : 'secondary'}>
            {`${h} px`}
          </Button>
        ))}
      </Row>
      <Row label="board buttons">
        <Button size={48} variant="primary" icon="folder" shortcut="Ctrl O" style={{ width: 380 }}>
          Open a folder
        </Button>
        <Button size={48} icon="download" trailing="HTTPS or SSH" style={{ width: 380 }}>
          Clone a repository
        </Button>
        <Button size={42} variant="primary" trailingIcon="arrow-right">
          Open docs/
        </Button>
        <Button size={42}>Cancel</Button>
        <Button shortcut="Ctrl B">Open branch</Button>
        <Button size={40} variant="primary" icon="plus">
          Create README
        </Button>
        <Button size={36} variant="primary" grow style={{ maxWidth: 240 }}>
          Finish merge
        </Button>
        <Button size={24} variant="quiet">
          Edit
        </Button>
        <Button size={24} variant="primary">
          Done
        </Button>
      </Row>
      <Row label="on dark">
        <div className="gx-dark-strip">
          <Button size={32} variant="on-dark" hint="Press to compare this version with the current page">
            Compare with current
          </Button>
          <Button size={32} variant="on-dark-solid" hint="Press to see what this commit changed">
            Compare with previous
          </Button>
        </div>
      </Row>
      <Row label="toggle">
        <ToggleButton icon="split" isSelected={split} onChange={setSplit}>
          Split
        </ToggleButton>
        <ToggleButton size="sm" isSelected={ws} onChange={setWs}>
          Ignore whitespace
        </ToggleButton>
        <ToggleButton icon="split" isDisabled>
          Disabled
        </ToggleButton>
      </Row>
      <Row label="split (Problems)">
        {[false, true].map((disabled) => (
          <SplitButton
            key={String(disabled)}
            label="Run checks"
            icon="list-checks"
            hint="Press to check all pages again"
            onPress={() => {}}
            isDisabled={disabled}
            menuLabel="All pages"
            menuAriaLabel="All pages. Choose pages to check: all pages, this page, pages changed on this branch"
            menuHint="Press to choose which pages to check"
            menu={
              <Menu aria-label="Pages to check" placement="bottom end" width={300}>
                <MenuItem id="all" icon="files">
                  All pages
                </MenuItem>
                <MenuItem id="page" icon="page">
                  This page
                </MenuItem>
                <MenuItem id="branch" icon="git-branch">
                  Pages changed on this branch
                </MenuItem>
              </Menu>
            }
          >
            Run checks
          </SplitButton>
        ))}
      </Row>
    </Section>
  );
}

function IconButtons({ theme }: { readonly theme: string }) {
  const [assets, setAssets] = useState(false);
  const appearances: readonly IconButtonAppearance[] = ['ghost', 'bordered', 'outlined', 'toggle', 'inverse'];
  return (
    <Section theme={theme} id="icon-buttons" note="Always labelled, always hinted (Press to …). Sizes 20 / 24 / 28 / 32.">
      {appearances.map((a) => (
        <Row key={a} label={a}>
          {([32, 28, 24, 20] as const).map((s) => (
            <Cell key={s} caption={`${s}`}>
              <IconButton
                size={s}
                appearance={a}
                icon={a === 'bordered' ? 'arrow-up' : a === 'outlined' ? 'minus' : a === 'toggle' ? 'image' : 'history'}
                label="Example"
                hint="Press to try it"
              />
            </Cell>
          ))}
          <Cell caption="hovered">
            <IconButton appearance={a} icon="more-horizontal" label="Example" hint="Press to try it" className="is-hovered" />
          </Cell>
          <Cell caption="pressed / open">
            <IconButton appearance={a} icon="more-horizontal" label="Example" hint="Press to try it" pressed />
          </Cell>
          <Cell caption="focus">
            <IconButton appearance={a} icon="more-horizontal" label="Example" hint="Press to try it" className="is-focus-visible" />
          </Cell>
          <Cell caption="disabled">
            <IconButton appearance={a} icon="arrow-down" label="Example" hint="Press to try it" isDisabled />
          </Cell>
        </Row>
      ))}
      <Row label="live">
        <IconButton icon="search" label="Search" hint="Press to search pages and headings (Ctrl P)" />
        <IconButton
          icon="image"
          size={28}
          iconSize={16}
          appearance="toggle"
          pressed={assets}
          onPress={() => setAssets(!assets)}
          label="Show images and diagrams"
          hint={assets ? 'Press to hide images and diagrams' : 'Press to show images and diagrams'}
        />
        <IconButton icon="refresh" size={28} iconSize={15} label="Refresh status" hint="Press to refresh status" />
        <IconButton icon="swap" size={24} iconSize={14} label="Swap base and compare commits" hint="Press to swap base and compare commits" />
        <IconButton icon="x" iconSize={16} label="Close" hint="Press to close" />
      </Row>
      <Row label="on dark (toolbar)">
        <div className="gx-dark-strip" role="toolbar" aria-label="Text formatting">
          <IconButton appearance="on-dark" size={28} icon="code" iconSize={15} label="Inline code" hint="Press to format as inline code" />
          <IconButton appearance="on-dark" size={28} icon="code" iconSize={15} pressed label="Inline code" hint="Press to format as inline code" />
          <Divider tone="on-dark" />
          <IconButton appearance="on-dark" size={28} icon="link" iconSize={15} label="Link" hint="Press to add a link" />
        </div>
      </Row>
    </Section>
  );
}

function Segmented({ theme }: { readonly theme: string }) {
  const [mode, setMode] = useState<'read' | 'edit'>('read');
  const [view, setView] = useState<'rendered' | 'source'>('rendered');
  const [layout, setLayout] = useState<'inline' | 'split'>('inline');
  const [files, setFiles] = useState<'list' | 'tree'>('list');
  const [pages, setPages] = useState<'all' | 'page'>('all');
  return (
    <Section theme={theme} id="segmented" note='role="group" with aria-pressed buttons, as on the boards.'>
      <Row label="md (view mode)">
        <SegmentedControl
          label="View mode"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'read', label: 'Read', icon: 'eye' },
            { value: 'edit', label: 'Edit', icon: 'pencil' },
          ]}
        />
        <SegmentedControl
          label="View mode (old revision)"
          value="read"
          onChange={() => {}}
          options={[
            { value: 'read', label: 'Read', icon: 'eye' },
            { value: 'edit', label: 'Edit', icon: 'pencil', disabled: true },
          ]}
        />
      </Row>
      <Row label="sm (diff)">
        <SegmentedControl
          label="Diff view"
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: 'rendered', label: 'Rendered' },
            { value: 'source', label: 'Source' },
          ]}
        />
        <SegmentedControl
          label="Diff layout"
          size="sm"
          value={layout}
          onChange={setLayout}
          options={[
            { value: 'inline', label: 'Inline' },
            { value: 'split', label: 'Side by side' },
          ]}
        />
      </Row>
      <Row label="xs (Problems)">
        <SegmentedControl
          label="Which pages"
          size="xs"
          value={pages}
          onChange={setPages}
          options={[
            { value: 'all', label: 'All pages' },
            { value: 'page', label: 'This page' },
          ]}
        />
      </Row>
      <Row label="icon">
        <SegmentedControl
          label="Show changed files as"
          variant="icon"
          value={files}
          onChange={setFiles}
          options={[
            { value: 'list', label: 'List', icon: 'list', hint: 'Press to show the changed files as a list' },
            { value: 'tree', label: 'Page tree', icon: 'list-tree', hint: 'Press to show the changed files in the page tree' },
          ]}
        />
      </Row>
    </Section>
  );
}

function Tooltips({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="tooltips" note="House tooltip on hover (500 ms) and keyboard focus (immediate). Escape closes it.">
      <Row label="static">
        <TooltipBubble content="Press to see more page actions" />
        <TooltipBubble
          title="Cancel the merge?"
          items={['Your choices for the resolved conflicts are discarded.', 'The branch goes back to where it was before the merge.', 'Nothing is committed.']}
        />
      </Row>
      <Row label="live">
        <IconButton icon="more-horizontal" label="More page actions" hint="Press to see more page actions" />
        <Tooltip title="Cancel the merge?" items={['Your choices are discarded.', 'Nothing is committed.']} placement="top start">
          <Button size={36}>Cancel</Button>
        </Tooltip>
        <Button variant="ghost" hint="Press to get help" tooltipPlacement="bottom">
          Help
        </Button>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- badges

function Badges({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="badges">
      <Row label="git status">
        {(['M', 'A', 'D', 'R', 'U', 'C'] as const).map((s) => (
          <Cell key={s} caption={s}>
            <StatusLetter status={s} />
          </Cell>
        ))}
        <Cell caption="change dot">
          <ChangeDot />
        </Cell>
        <Cell caption="AI changes dot">
          <StatusDot label="Changed by Claude Code, not committed yet" ai />
        </Cell>
      </Row>
      <Row label="diff counts">
        <DiffStat added={18} removed={3} variant="header" />
        <DiffStat added={10} removed={8} />
        <DiffStat size="84 KB" />
      </Row>
      <Row label="chips">
        <Chip>docs/</Chip>
        <Chip icon="git-branch">main</Chip>
        <Chip variant="label">Current</Chip>
        <Chip variant="label">Staged</Chip>
        <Chip variant="small">Current</Chip>
        <StatusChip tone="danger">1 of 2 conflicts left</StatusChip>
        <StatusChip tone="success">All conflicts resolved</StatusChip>
      </Row>
      <Row label="badges">
        <Badge>Suggested</Badge>
        <Badge variant="head">HEAD</Badge>
      </Row>
      <Row label="pills">
        <PropertyPill name="owner">Platform team</PropertyPill>
        <PropertyPill name="status">stable</PropertyPill>
        <ModePill
          icon="code"
          closeLabel="Close source, back to the visual editor"
          closeHint="Press to close the source and go back to the visual editor"
          onClose={() => {}}
        >
          Markdown source
        </ModePill>
      </Row>
      <Row label="tiles and marks">
        <IconTile icon="page" />
        <IconTile icon="hash" />
        <IconTile icon="plus" inverse />
        <IconTile size={24} glyph="H1" active />
        <IconTile size={24} glyph="1." mono />
        <IconTile size={24} icon="table" />
        <RadioDot selected />
        <RadioDot selected={false} />
        <Swatch side="mine" />
        <Swatch side="theirs" />
      </Row>
      <Row label="highlight">
        <span style={{ fontSize: 14 }}>
          <HighlightedText text="Deploy to production" ranges={[[0, 4]]} />
        </span>
        <span style={{ fontSize: 14 }}>
          <HighlightedText text="Roll back a deploy" ranges={[[12, 16]]} />
        </span>
      </Row>
    </Section>
  );
}

function Keys({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="keys">
      <Row label="Kbd">
        <Cell caption="light">
          <Kbd>↵</Kbd>
        </Cell>
        <Cell caption="inButton">
          <Kbd variant="inButton">Ctrl S</Kbd>
        </Cell>
        <Cell caption="field">
          <Kbd variant="field">Esc</Kbd>
        </Cell>
        <Cell caption="row">
          <Kbd variant="row">↵</Kbd>
        </Cell>
        <Cell caption="onDark">
          <span className="gx-dark-strip">
            <Kbd variant="onDark">Ctrl O</Kbd>
          </span>
        </Cell>
      </Row>
      <Row label="hint bars" wrap={false}>
        <div style={{ width: 640 }}>
          <KeyHintBar end="3 results">
            <KeyHint keys="↑↓">Navigate</KeyHint>
            <KeyHint keys="↵">Open</KeyHint>
            <KeyHint keys="#">Headings only</KeyHint>
          </KeyHintBar>
          <div style={{ height: 8 }} />
          <KeyHintBar size="sm" end="Type to filter">
            <KeyHint keys="↑↓">Choose</KeyHint>
            <KeyHint keys="↵">Insert</KeyHint>
            <KeyHint keys="Esc">Close</KeyHint>
          </KeyHintBar>
        </div>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- menus

function PageMenuItems() {
  return (
    <>
      <MenuItem id="source" icon="code" shortcut="Ctrl /">
        Edit Markdown source
      </MenuItem>
      <MenuItem id="history" icon="history">
        Page history
      </MenuItem>
      <MenuItem id="compare" icon="git-compare">
        Compare with previous version
      </MenuItem>
      <MenuSeparator />
      <MenuItem id="link" icon="link">
        Copy relative link
      </MenuItem>
      <MenuItem id="reveal" icon="folder">
        Reveal in file manager
      </MenuItem>
      <MenuSeparator />
      <MenuItem id="rename" icon="pencil" shortcut="F2">
        Rename…
      </MenuItem>
      <MenuItem id="move" icon="arrow-right">
        Move to…
      </MenuItem>
      <MenuItem id="delete" icon="trash" shortcut="Del" destructive>
        Delete page…
      </MenuItem>
    </>
  );
}

function Menus({ theme }: { readonly theme: string }) {
  const [last, setLast] = useState('none');
  return (
    <Section theme={theme} id="menus" note="react-aria Menu: arrows, Home/End, typeahead, Enter, Escape, ArrowRight for submenus. Destructive items are red.">
      <Row label="static" wrap={false}>
        <Cell caption="header density (PageMenu, 34)">
          <Menu inline aria-label="Page actions" disabledKeys={[]}>
            <PageMenuItems />
          </Menu>
        </Cell>
        <Cell caption="context density (tree menu, 32)">
          <Menu inline density="context" aria-label="Page actions for Testing">
            <MenuItem id="new" icon="file-plus">
              New page
            </MenuItem>
            <MenuItem
              id="child"
              icon="folder-page"
              description={
                <>
                  Turns <span className="gx-mono">testing.md</span> into <span className="gx-mono">testing/README.md</span>
                </>
              }
            >
              New child page
            </MenuItem>
            <MenuSeparator />
            <MenuItem id="rename" icon="pencil" shortcut="F2">
              Rename
            </MenuItem>
            <MenuItem id="dup" icon="copy">
              Duplicate
            </MenuItem>
            <MenuItem id="off" icon="arrow-right" isDisabled>
              Move to… (disabled)
            </MenuItem>
            <MenuSeparator />
            <MenuItem id="delete" icon="trash" destructive>
              Delete…
            </MenuItem>
          </Menu>
        </Cell>
        <Cell caption="branch menu (icons 14, meta)">
          <Menu inline aria-label="Branch actions for docs/deploy-guide" iconSize={14}>
            <MenuItem id="open" icon="git-branch" shortcut="Ctrl B">
              Open branch…
            </MenuItem>
            <MenuItem id="new" icon="plus">
              New branch…
            </MenuItem>
            <MenuSeparator />
            <MenuItem id="push" icon="arrow-up">
              Push 2 commits
            </MenuItem>
            <MenuItem id="pull" icon="arrow-down" meta="Up to date">
              Pull
            </MenuItem>
            <MenuItem id="fetch" icon="refresh" meta="4 min ago">
              Fetch
            </MenuItem>
          </Menu>
        </Cell>
      </Row>
      <Row label="live">
        <MenuTrigger>
          <IconButton icon="more-horizontal" label="More page actions" hint="Press to see more page actions" />
          <Menu aria-label="Page actions" placement="bottom end" onAction={(k) => setLast(String(k))}>
            <PageMenuItems />
          </Menu>
        </MenuTrigger>
        <MenuTrigger>
          <Button icon="plus" hint="Press to insert a block">
            Insert
          </Button>
          <Menu aria-label="Insert block" placement="bottom start" onAction={(k) => setLast(String(k))}>
            <MenuSection title="Text">
              <MenuItem id="h1" leading={<IconTile size={24} glyph="H1" />} meta={<span className="gx-mono">#</span>}>
                Heading 1
              </MenuItem>
              <MenuItem id="quote" leading={<IconTile size={24} icon="quote" />} meta={<span className="gx-mono">&gt;</span>}>
                Quote
              </MenuItem>
            </MenuSection>
            <MenuSeparator />
            <SubmenuTrigger>
              <MenuItem id="diagram" icon="flow">
                Diagram
              </MenuItem>
              <Menu aria-label="Diagram types" onAction={(k) => setLast(String(k))}>
                <MenuItem id="mermaid" icon="flow">
                  Mermaid
                </MenuItem>
                <MenuItem id="drawio" icon="shapes">
                  draw.io
                </MenuItem>
              </Menu>
            </SubmenuTrigger>
          </Menu>
        </MenuTrigger>
        <span className="gx-muted">Last action: {last}</span>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- dialogs

const BRANCHES = [
  { id: 'docs/deploy-guide', sync: '↑2 ↓0', when: '2 min ago', current: true },
  { id: 'main', sync: '↑0 ↓0', when: 'yesterday', protected: true },
  { id: 'docs/glossary', sync: '↑1 ↓3', when: '3 days ago' },
];

function BranchList({ filter }: { readonly filter?: boolean }) {
  const { contains } = useFilter({ sensitivity: 'base' });
  const list = (
    <ListBox
      aria-label="Branches"
      selectionMode="single"
      defaultSelectedKeys={['docs/deploy-guide']}
      style={{ padding: '0 8px 8px', borderTop: '1px solid var(--ge-border-hairline)' }}
    >
      <ListBoxSection title="Local branches" note="3 branches">
        {BRANCHES.map((b) => (
          <Option
            key={b.id}
            id={b.id}
            textValue={b.id}
            icon="git-branch"
            mono
            meta={
              <span className="gx-branch-meta">
                <span className="gx-mono">{b.sync}</span>
                <span className="gx-when">{b.when}</span>
              </span>
            }
          >
            <span className="gx-ellipsis">{b.id}</span>
            {b.current ? <Chip variant="label">Current</Chip> : null}
            {b.protected ? (
              <span className="gx-protected" title="Protected: changes start a new branch">
                <Icon name="lock" size={12} /> protected
              </span>
            ) : null}
          </Option>
        ))}
      </ListBoxSection>
    </ListBox>
  );
  if (!filter) return list;
  return (
    <Autocomplete filter={contains}>
      <div style={{ padding: '0 16px 10px' }}>
        <SearchField label="Find a branch" autoFocus={false} />
      </div>
      {list}
    </Autocomplete>
  );
}

function Dialogs({ theme }: { readonly theme: string }) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [deleted, setDeleted] = useState(0);
  return (
    <Section theme={theme} id="dialogs" note="Modal: scrim rgba(10,10,10,0.30), focus trap, Escape and scrim click close, focus returns to the trigger.">
      <Row label="frame" wrap={false}>
        <DialogFrame label="Open branch (preview)" width={580}>
          <DialogHeader title="Open branch" onClose={() => {}}>
            <span className="gx-now-on">
              Now on <span className="gx-mono gx-ink">docs/deploy-guide</span>
            </span>
          </DialogHeader>
          <BranchList filter />
          <DialogFooter
            start={
              <KeyHintBar size="inline">
                <KeyHint keys="↑↓">Choose</KeyHint>
                <KeyHint keys="↵">Open</KeyHint>
              </KeyHintBar>
            }
          >
            <Button size={36}>Cancel</Button>
            <Button size={36} variant="primary" isDisabled>
              Open branch
            </Button>
          </DialogFooter>
        </DialogFrame>
      </Row>
      <Row label="live">
        <Button size={36} onPress={() => setOpen(true)}>
          Open the merge dialog
        </Button>
        <Button size={36} variant="danger" onPress={() => setConfirm(true)}>
          Delete page…
        </Button>
        <span className="gx-muted">Deleted: {deleted}</span>
        <Modal isOpen={open} onOpenChange={setOpen} width={580} top={96}>
          {({ close }) => (
            <>
              <DialogHeader title="Merge branches" />
              <DialogBody>
                <Callout label="Protected branch" title="main is protected.">
                  Merging into it opens a pull request on GitHub instead of changing it here.
                </Callout>
                <InfoNote>Nothing changes until you press Merge. You can cancel a merge at any time.</InfoNote>
              </DialogBody>
              <DialogFooter>
                <Button size={36} onPress={close}>
                  Cancel
                </Button>
                <Button size={36} variant="primary" onPress={close}>
                  Merge
                </Button>
              </DialogFooter>
            </>
          )}
        </Modal>
        <ConfirmDialog
          isOpen={confirm}
          onOpenChange={setConfirm}
          title="Delete “Testing”?"
          confirmLabel="Delete page"
          destructive
          onConfirm={() => setDeleted((n) => n + 1)}
        >
          The file docs/guides/testing.md is deleted from the working tree. Links to it are reported, not changed. You can undo with Ctrl Z.
        </ConfirmDialog>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- fields

function Fields({ theme }: { readonly theme: string }) {
  const [msg, setMsg] = useState('Explain the Friday deploy freeze');
  const [signed, setSigned] = useState(false);
  const [carry, setCarry] = useState('carry');
  const [sort, setSort] = useState<string | number>('alpha');
  const [lang, setLang] = useState<string | number>('bash');
  return (
    <Section theme={theme} id="fields" note="Focus turns the border ink with a 0.5px ring (proposed in every spec). Placeholders #6B6B6B.">
      <Row label="search">
        <SearchField variant="filter" label="Filter pages" width={256} />
        <SearchField variant="compact" label="Filter repositories" placeholder="Filter" width={200} />
        <SearchField variant="large" label="Find a branch" width={548} />
      </Row>
      <Row label="palette" wrap={false}>
        <div className="gx-frame" style={{ width: 640 }}>
          <SearchField variant="palette" label="Search pages and headings" shortcut="Esc" defaultValue="depl" />
        </div>
      </Row>
      <Row label="text">
        <TextField label="Page title" placeholder="Untitled page" style={{ width: 260 }} />
        <TextField label="File name" defaultValue="deploy.md" mono style={{ width: 200 }} description="Lowercase, no spaces." />
        <TextField label="Invalid" defaultValue="deploy/.md" isInvalid errorMessage="A file name cannot end with a slash." style={{ width: 220 }} />
        <TextField label="Disabled" defaultValue="README.md" isDisabled style={{ width: 160 }} />
      </Row>
      <Row label="textarea">
        <TextArea label="Commit message" value={msg} onChange={setMsg} height={84} style={{ width: 251 }} />
        <TextArea label="Merge commit message" defaultValue="Merge branch main into docs/deploy-guide" rows={2} height={60} style={{ width: 251 }} />
      </Row>
      <Row label="checkbox">
        <Checkbox isSelected={signed} onChange={setSigned}>
          Add Signed-off-by
        </Checkbox>
        <Checkbox defaultSelected>Show unchanged pages</Checkbox>
        <Checkbox isIndeterminate>Some files</Checkbox>
        <Checkbox isDisabled>Disabled</Checkbox>
        <Checkbox tone="mine" size={15} defaultSelected>
          Use mine
        </Checkbox>
        <Checkbox tone="theirs" size={15}>
          Use theirs
        </Checkbox>
      </Row>
      <Row label="switch">
        <Switch aria-label="Load images from other websites (off)" />
        <Switch aria-label="Check spelling (on)" defaultSelected />
        <Switch defaultSelected>Prepare the diagram editor after start-up</Switch>
        <Switch aria-label="Disabled (off)" isDisabled />
        <Switch aria-label="Disabled (on)" isDisabled defaultSelected />
      </Row>
      <Row label="radio">
        <RadioGroup label="You have 4 uncommitted changes" value={carry} onChange={setCarry}>
          <Radio value="carry">Take them to the new branch</Radio>
          <Radio value="stash">Stash them here and open the branch clean</Radio>
        </RadioGroup>
        <RadioGroup label="Save this choice" defaultValue="shared" gap={10}>
          <Radio value="shared" size={16} description="Writes .gitedit.json so everyone gets the same docs root.">
            For everyone
          </Radio>
          <Radio value="local" size={16} description="Stored on this computer only.">
            Only for me
          </Radio>
        </RadioGroup>
      </Row>
      <Row label="select">
        <Select
          aria-label="Sort pages"
          selectedKey={sort}
          onSelectionChange={(k) => k !== null && setSort(k)}
          options={[
            { id: 'alpha', label: 'Alphabetical' },
            { id: 'recent', label: 'Recently edited' },
          ]}
        />
        <Select
          aria-label="Code language"
          variant="picker"
          selectedKey={lang}
          onSelectionChange={(k) => k !== null && setLang(k)}
          options={[
            { id: 'bash', label: 'bash' },
            { id: 'ts', label: 'typescript' },
            { id: 'yaml', label: 'yaml' },
          ]}
        />
        <Select
          aria-label="Theme"
          variant="field"
          defaultSelectedKey="system"
          options={[
            { id: 'system', label: 'Follow the system' },
            { id: 'light', label: 'Light' },
            { id: 'dark', label: 'Dark' },
          ]}
        />
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- lists

const RESULTS = [
  { id: 'deploy', kind: 'page' as const, title: 'Deploy to production', sub: 'docs/guides/deploy.md', ranges: [[0, 4]] as const },
  { id: 'steps', kind: 'heading' as const, title: 'Deploy steps', sub: 'in Deploy to production', ranges: [[0, 4]] as const },
  { id: 'rollback', kind: 'heading' as const, title: 'Roll back a deploy', sub: 'in Runbooks', ranges: [[12, 16]] as const },
];

function Lists({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="lists" note="react-aria ListBox. In pickers the caret stays in the search field and ↑/↓ move the active row (Autocomplete).">
      <Row label="results (52)" wrap={false}>
        <div className="gx-frame" style={{ width: 640 }}>
          <ListBox aria-label="Results" selectionMode="single" defaultSelectedKeys={['deploy']} style={{ padding: '6px 8px 8px' }}>
            <ListBoxSection title="Pages" variant="group">
              <Option
                id="deploy"
                density="result"
                textValue="Deploy to production"
                icon={<IconTile icon="page" />}
                description="docs/guides/deploy.md"
                descriptionMono
                enterHint
              >
                <HighlightedText text="Deploy to production" ranges={[[0, 4]]} />
              </Option>
            </ListBoxSection>
            <ListBoxSection title="Headings" variant="group">
              {RESULTS.filter((r) => r.kind === 'heading').map((r) => (
                <Option key={r.id} id={r.id} density="result" textValue={r.title} icon={<IconTile icon="hash" />} description={r.sub} enterHint>
                  <HighlightedText text={r.title} ranges={r.ranges} />
                </Option>
              ))}
            </ListBoxSection>
          </ListBox>
          <KeyHintBar end="3 results">
            <KeyHint keys="↑↓">Navigate</KeyHint>
            <KeyHint keys="↵">Open</KeyHint>
            <KeyHint keys="#">Headings only</KeyHint>
          </KeyHintBar>
        </div>
      </Row>
      <Row label="no results" wrap={false}>
        <div className="gx-frame" style={{ width: 640, padding: '6px 8px 8px' }}>
          <EmptyState
            variant="picker"
            action={
              <EmptyStateAction tile onPress={() => {}}>
                Create page “runbok” in guides/
              </EmptyStateAction>
            }
          >
            No page or heading matches “runbok”.
          </EmptyState>
        </div>
      </Row>
      <Row label="branches (44)" wrap={false}>
        <div className="gx-frame" style={{ width: 580 }}>
          <BranchList />
        </div>
      </Row>
      <Row label="commit picker" wrap={false}>
        <div className="gx-frame gx-two-pane">
          <ListBox
            aria-label="Branches"
            tone="panel"
            selectionMode="single"
            defaultSelectedKeys={['main']}
            style={{ width: 260, padding: '4px 8px 8px', borderRight: '1px solid var(--ge-border-subtle)' }}
          >
            <ListBoxSection title="Local branches">
              <Option id="docs/deploy-guide" textValue="docs/deploy-guide" density="compact" icon="git-branch" mono>
                <span className="gx-ellipsis">docs/deploy-guide</span>
                <Chip variant="small">Current</Chip>
              </Option>
              <Option id="main" density="compact" icon="git-branch" mono>
                main
              </Option>
            </ListBoxSection>
          </ListBox>
          <ListBox aria-label="Commits on main" selectionMode="single" defaultSelectedKeys={['2e9c0aa']} style={{ flexGrow: 1, padding: '4px 8px 8px' }}>
            <ListBoxSection title="Commits on main" note="Newest first">
              {[
                { sha: '2e9c0aa', msg: 'Document the release checklist', meta: 'Priya Shah · Aug 30', head: true },
                { sha: '9f1b3c2', msg: 'Add staging smoke tests', meta: 'Jonas Brandt · Aug 28' },
              ].map((c) => (
                <Option
                  key={c.sha}
                  id={c.sha}
                  density="commit"
                  textValue={c.msg}
                  icon={({ isSelected }) => <RadioDot selected={isSelected} />}
                  description={c.meta}
                  meta={<span className="gx-mono">{c.sha}</span>}
                >
                  <span className="gx-ellipsis">{c.msg}</span>
                  {c.head ? <Badge variant="head">HEAD</Badge> : null}
                </Option>
              ))}
            </ListBoxSection>
          </ListBox>
        </div>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- feedback

const toastQueue = new ToastQueue();

function Feedback({ theme }: { readonly theme: string }) {
  const [resolved, setResolved] = useState(1);
  return (
    <Section theme={theme} id="feedback">
      <Row label="progress">
        <div style={{ width: 240 }}>
          <ProgressBar label="Conflicts resolved" showLabel value={resolved} maxValue={3} valueLabel={`${resolved} of 3 conflicts resolved`} />
        </div>
        <Button size={28} onPress={() => setResolved((r) => (r % 3) + 1)}>
          Resolve one
        </Button>
        <div style={{ width: 160 }}>
          <ProgressBar label="Cloning" isIndeterminate />
        </div>
        <Spinner />
        <Spinner size={18} label="Loading history" />
      </Row>
      <Row label="banners" wrap={false}>
        <div className="gx-stack" style={{ width: 860 }}>
          <Banner
            variant="warning"
            title="This page was deleted on disk."
            actions={
              <Button size={30} variant="primary">
                Put it back
              </Button>
            }
          >
            It was deleted outside GitEdit.md or by a git command. Your text is still here; changes are not written until you put the page back.
          </Banner>
          <Banner
            variant="inverse"
            title="Old version"
            actions={
              <>
                <Button size={32} variant="on-dark" hint="Press to compare this version with the current page">
                  Compare with current
                </Button>
                <Button size={32} variant="on-dark-solid" hint="Press to see what this commit changed">
                  Compare with previous
                </Button>
              </>
            }
          >
            · Sep 12, 2026 · <span className="gx-mono">7d3a1f2</span> · read-only
          </Banner>
          <Banner variant="danger" title="Push failed.">
            The remote rejected the push because it has newer commits. Pull first, then push again.
          </Banner>
          <Banner
            variant="neutral"
            icon="flask"
            title="Demo repository."
            actions={
              <>
                <Button size={30} variant="ghost" hint="Press to put the demo back the way it started">
                  Start over
                </Button>
                <Button size={30} hint="Press to leave the demo and open a repository of your own">
                  Open your own repository
                </Button>
              </>
            }
          >
            Edit, commit, branch and merge as you like. It lives only in this browser and has nowhere to push.
          </Banner>
        </div>
      </Row>
      <Row label="callouts">
        <div style={{ width: 538 }}>
          <Callout label="Protected branch" title="main is protected.">
            Merging into it starts a pull request on GitHub instead.
          </Callout>
        </div>
        <div style={{ width: 538 }}>
          <InfoNote>Merging changes only your local copy. Push to share it.</InfoNote>
        </div>
      </Row>
      <Row label="Markdown alerts" wrap={false}>
        <div className="gx-stack" style={{ width: 680 }}>
          {(['warning', 'caution', 'note', 'tip', 'important'] as const).map((k) => (
            <MarkdownAlert key={k} kind={k}>
              Deploys are frozen on Fridays after 14:00 UTC. Use the <TextLink href="#/gallery">hotfix process</TextLink> instead.
            </MarkdownAlert>
          ))}
        </div>
      </Row>
      <Row label="toasts">
        <ToastView content={{ title: 'Committed 2 files', description: 'a1b2c3d on docs/deploy-guide' }} />
        <ToastView
          content={{ title: 'Push failed', description: 'The remote has newer commits.', tone: 'error', action: { label: 'Pull', onAction: () => {} } }}
        />
        <Button size={28} onPress={() => toastQueue.show({ title: 'Copied relative link', description: '../guides/deploy.md' })}>
          Show a toast
        </Button>
      </Row>
      <Row label="empty states">
        <div className="gx-frame" style={{ width: 263 }}>
          <EmptyState>No pages match this filter.</EmptyState>
        </div>
        <div className="gx-frame" style={{ width: 580, padding: '0 8px 8px' }}>
          <EmptyState variant="picker" action={<EmptyStateAction onPress={() => {}}>Create branch “docs/rollback” from docs/deploy-guide</EmptyStateAction>}>
            No branch matches “docs/rollback”.
          </EmptyState>
        </div>
      </Row>
      <Row label="drop zone" wrap={false}>
        <div style={{ width: 540 }}>
          <DropZone onDrop={() => {}}>Drop a repository folder here</DropZone>
        </div>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- navigation

function Navigation({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="navigation" note="No navigation rail: entry points are contextual (status bar, page header, tree context menu, page menu).">
      <Row label="breadcrumbs" wrap={false}>
        <div className="gx-header-strip">
          <Breadcrumbs
            items={[
              { id: 'root', label: 'Platform docs', href: '#/gallery' },
              { id: 'guides', label: 'guides', href: '#/gallery' },
              { id: 'deploy', label: 'Deploy to production' },
            ]}
          />
          <SegmentedControl
            label="View mode"
            value="edit"
            onChange={() => {}}
            options={[
              { value: 'read', label: 'Read', icon: 'eye' },
              { value: 'edit', label: 'Edit', icon: 'pencil' },
            ]}
          />
          <Divider />
          <IconButton icon="history" strokeWidth={1.75} label="Page history" hint="Press to see the page history" />
          <IconButton icon="more-horizontal" label="More page actions" hint="Press to see more page actions" pressed />
        </div>
      </Row>
      <Row label="dividers">
        <Cell caption="header 1×20">
          <Divider />
        </Cell>
        <Cell caption="status bar 1×12">
          <Divider tone="statusbar" />
        </Cell>
        <Cell caption="horizontal">
          <div style={{ width: 120 }}>
            <Divider orientation="horizontal" />
          </div>
        </Cell>
      </Row>
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- tree

function Tree({ theme }: { readonly theme: string }) {
  const [open, setOpen] = useState(true);
  return (
    <Section theme={theme} id="tree" note="Presentational rows; the tree container provides role=tree/treeitem and keyboard handling.">
      <Row label="page tree" wrap={false}>
        <div className="gx-panel" style={{ width: 279, padding: '4px 8px 12px' }}>
          <TreeRow depth={0} kind="home" label="Platform docs" tooltip="docs/README.md" />
          <TreeRow depth={0} kind="folder" label="adr" hasChildren tooltip="docs/adr/" />
          <TreeRow depth={0} kind="folder-page" label="Architecture" hasChildren expanded changeDot tooltip="docs/architecture/README.md" />
          <TreeRow depth={1} kind="page" label="Backend services" status="M" />
          <TreeRow depth={1} kind="page" label="Data model" status="A" />
          <TreeRow depth={1} kind="asset-folder" label="diagrams" hasChildren expanded />
          <TreeRow depth={2} kind="asset" label="overview.drawio.svg" />
          <TreeRow
            depth={0}
            kind="folder"
            label="guides"
            hasChildren
            expanded={open}
            onToggle={() => setOpen(!open)}
            changeDot
            addHint="Press to add a page to guides"
          />
          {open ? (
            <>
              <TreeRow
                depth={1}
                kind="page"
                label="Deploy to production"
                status="M"
                selected
                aria-current="page"
                addHint="Press to add a page inside Deploy to production"
              />
              <TreeRow depth={1} kind="page" label="Local development" hovered addHint="Press to add a page inside Local development" />
              <TreeRow depth={1} kind="page" label="Testing" contextTarget addHint="Press to add a page inside Testing" />
              <TreeRow
                depth={1}
                kind="page"
                label="Incident response"
                aiChanged="Claude Code"
                warning="Two files map to this page: incident.md and incident/README.md"
              />
            </>
          ) : null}
          <TreeRow depth={0} kind="folder-page" label="runbooks" labelMode="filename" hasChildren tooltip="Runbooks" />
          <TreeRow depth={0} kind="page" label="getting-started.md" labelMode="filename" guides={false} />
        </div>
        <div className="gx-panel" style={{ width: 279, padding: '8px 8px 0' }}>
          <TreeRow density="compact" depth={0} kind="home" label="Platform docs" dimmed />
          <TreeRow density="compact" depth={0} kind="folder-page" label="Architecture" hasChildren expanded />
          <TreeRow density="compact" depth={1} kind="page" label="Backend services" selected status="M" stats={<DiffStat added={10} removed={8} />} />
          <TreeRow density="compact" depth={1} kind="page" label="Web client" dimmed guides />
          <TreeRow density="compact" depth={1} kind="asset" label="overview.drawio.svg" status="A" stats={<DiffStat size="18 KB" />} />
        </div>
      </Row>
      <Row label="problems (Checks)" wrap={false}>
        <div className="gx-panel" style={{ width: 279, padding: '4px 8px 12px' }}>
          <TreeRow
            depth={0}
            kind="folder"
            label="reference"
            hasChildren
            problems={{ count: 2, errors: 1, warnings: 1, label: 'In this folder: 2 problems, 1 error' }}
            aria-description="2 problems"
          />
          <TreeRow depth={0} kind="folder" label="guides" hasChildren expanded changeDot />
          <TreeRow
            depth={1}
            kind="page"
            label="Deploy to production"
            status="M"
            selected
            problems={{ count: 7, errors: 1, warnings: 6, label: '7 problems, 1 error' }}
            aria-description="Modified, 7 problems"
          />
          <TreeRow depth={1} kind="page" label="Einrichtung" problems={{ count: 1, errors: 0, warnings: 0, label: '1 problem' }} aria-description="1 problem" />
          <TreeRow
            depth={1}
            kind="page"
            label="Roll back a release"
            problems={{ count: 128, errors: 3, warnings: 100, label: '128 problems, 3 errors' }}
            aria-description="128 problems"
          />
          <TreeRow
            depth={1}
            kind="page"
            label="Testing"
            status="A"
            problems={{ count: 2, errors: 0, warnings: 2, label: '2 problems, 2 warnings' }}
            aria-description="Added, 2 problems"
          />
        </div>
      </Row>
      <Row label="file rows" wrap={false}>
        <div className="gx-panel" style={{ width: 264, padding: 8 }}>
          <FileRow title="Glossary" path="glossary.md" mark={{ kind: 'status', status: 'M' }} aiChanged="Claude Code" href="#/gallery" />
          <FileRow
            title="Deploy to production"
            path="guides/deploy.md"
            mark={{ kind: 'status', status: 'M' }}
            trailing={<DiffStat added={18} removed={3} />}
            selected
            href="#/gallery"
            action={
              <IconButton
                icon="minus"
                size={24}
                iconSize={13}
                strokeWidth={2.2}
                appearance="outlined"
                label="Unstage guides/deploy.md"
                hint="Press to unstage guides/deploy.md"
              />
            }
          />
          <FileRow
            title="pipeline.png"
            path="guides/deploy.assets/"
            mark={{ kind: 'status', status: 'A' }}
            trailing={<DiffStat size="84 KB" />}
            href="#/gallery"
            hovered
          />
          <FileRow
            title="Deploy to production"
            path="guides/deploy.md"
            mark={{ kind: 'conflict' }}
            trailing={<span className="gx-left">1 left</span>}
            href="#/gallery"
          />
          <FileRow
            title="Glossary"
            path="glossary.md"
            mark={{ kind: 'conflict', resolved: true }}
            trailing={<span className="gx-done">Done</span>}
            href="#/gallery"
          />
        </div>
      </Row>
    </Section>
  );
}

function Brand({ theme }: { readonly theme: string }) {
  return (
    <Section theme={theme} id="brand">
      <Row label="logo">
        <Logo size={48} />
        <Logo size={30} />
        <Logo size={24} />
        <Mark size={22} />
        <AppIcon size={64} />
        <AppIcon size={32} />
        <AppIcon size={64} dark />
        <AppIcon size={64} beta />
      </Row>
    </Section>
  );
}

export function KitSheet({ theme }: { readonly theme: 'light' | 'dark' }) {
  return (
    <div className="gx-kit">
      <Tokens theme={theme} />
      <Typography theme={theme} />
      <Icons theme={theme} />
      <Buttons theme={theme} />
      <IconButtons theme={theme} />
      <Segmented theme={theme} />
      <Tooltips theme={theme} />
      <Badges theme={theme} />
      <Keys theme={theme} />
      <Menus theme={theme} />
      <Dialogs theme={theme} />
      <Fields theme={theme} />
      <Lists theme={theme} />
      <Feedback theme={theme} />
      <Navigation theme={theme} />
      <Tree theme={theme} />
      <Brand theme={theme} />
      {theme === 'light' ? <ToastRegion queue={toastQueue} /> : null}
    </div>
  );
}
