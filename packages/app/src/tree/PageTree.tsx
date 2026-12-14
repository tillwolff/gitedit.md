import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import {
  AssistiveDndState,
  dragAndDropFeature,
  hotkeysCoreFeature,
  isOrderedDragTarget,
  keyboardDragAndDropFeature,
  renamingFeature,
  syncDataLoaderFeature,
  type DndState,
  type DragTarget,
  type ItemInstance,
  type TreeInstance,
} from '@headless-tree/core';
import { AssistiveTreeDescription, useTree } from '@headless-tree/react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { EmptyState, TreeRow, aiChangedLabel, cx, type TreeNodeKind as UiTreeKind } from '@gitedit/ui';
import type { TreeNode, TreeSnapshot } from '@gitedit/workspace';
import { useObservable, useServices } from '../services/context';
import type { TreeUiState } from '../services/types';
import { setOverlay, useLocation } from '../router';
import { useUiStore } from '../store';
import { deleteNode, duplicateNode, newChildPage, newPageFrom, openNode } from '../dialogs/structure/actions';
import { leafCandidatesFor, runEdit, targetFromNode } from '../dialogs/structure/flow';
import {
  TREE_ROOT_ID,
  TreeModel,
  addHintFor,
  canDragNode,
  canDropInto,
  dropToRequest,
  folderLabel,
  nodeIdForPath,
  renameRequest,
  typeaheadMatch,
  warningText,
  isDiagramNode,
  type DropSpec,
} from './model';
import { TreeContextMenu } from './TreeContextMenu';
import { problemCountsOf, problemsDescription, problemsLabel, rowProblems } from './problems';
import './tree.css';

/**
 * The page tree widget (design-specs/PageTree.md; FR-TREE-01..15, NFR-02, NFR-11), built on `@headless-tree/core`
 * (keyboard navigation, inline rename, drag and drop with keyboard drag and drop) and `@tanstack/react-virtual`
 * (only the visible rows are in the DOM, so 5,000+ nodes stay fast).
 *
 * - `role="tree"` with `treeitem`s carrying `aria-level`, `aria-setsize`, `aria-posinset`, `aria-expanded`,
 *   `aria-selected`/`aria-current` (current page) and an `aria-description` with status, warnings, draft, AI changes not
 *   committed yet (FR-AI-27, D-36) and checks problems ("3 problems"; the badges are `tree/problems.ts`, FR-CHECK-20).
 * - Keys: arrows, Home/End, Enter (open), F2 (inline rename), Del (delete…), Ctrl/⌘ N (new page), Ctrl/⌘ D
 *   (duplicate), Shift+F10 / context-menu key (row menu), Ctrl+Shift+D (keyboard move: arrows, Enter, Esc),
 *   typeahead on printable keys.
 * - Expand state is persisted per repository through `workspace.setCollapsed` (FR-TREE-13), applied optimistically.
 *   Navigating to a page hidden in a collapsed folder reveals it (`workspace.reveal`) and scrolls it into view.
 *   Clicking a row opens it and expands it; clicking the row of the page already on screen collapses it instead.
 * - Drops plan a `move` (into a folder) or a `reorder` (same folder); the WorkspaceEdit flow previews and applies.
 * - A read-only repository (the web app's, D-60) has no write actions: rows cannot be dragged or renamed, the rows'
 *   "+" and the keys for new page, child page, duplicate and delete do nothing.
 *
 * `'use no memo'`: headless-tree and TanStack Virtual are mutable instances whose methods read fresh state; the
 * React Compiler would cache their results by instance identity. Memoization here is explicit instead.
 */
export function PageTree({ filter }: { readonly filter: string }) {
  const services = useServices();
  const snapshot = useObservable(services.workspace.tree);
  const treeState = useObservable(services.workspace.treeState);
  const repo = useObservable(services.repositories.current);
  if (!snapshot) return <div className="ge-page-tree__scroll" aria-busy="true" />;
  return <PageTreeView snapshot={snapshot} treeState={treeState} filter={filter} repoKey={repo?.id ?? ''} readOnly={(repo?.readOnlyReason ?? null) !== null} />;
}

const ROW_HEIGHT = 30;
const UI_KIND: Record<ReturnType<TreeModel['rowKind']>, UiTreeKind> = {
  home: 'home',
  page: 'page',
  folderpage: 'folder-page',
  folder: 'folder',
  assetfolder: 'asset-folder',
  asset: 'asset',
};
const STATUS_NAME = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', U: 'Conflicted' } as const;

/** Per-repository memory across remounts (every screen renders its own shell). */
const scrollMemory = new Map<string, number>();
const revealMemory = new Map<string, string>();

/** Optimistic expand/collapse: wins until the service value changes from the value it was based on. */
type Optimistic = Readonly<Record<string, { readonly collapsed: boolean; readonly base: boolean }>>;

function PageTreeView({
  snapshot,
  treeState,
  filter,
  repoKey,
  readOnly,
}: {
  readonly snapshot: TreeSnapshot;
  readonly treeState: TreeUiState;
  readonly filter: string;
  readonly repoKey: string;
  /** The repository cannot be changed here (`CurrentRepository.readOnlyReason`). */
  readonly readOnly: boolean;
}) {
  'use no memo';
  const services = useServices();
  // FR-AI-27, D-36: pages an AI changed that are not committed yet (the purple dot).
  const marks = useObservable(services.pages.changeMarks);
  // FR-CHECK-20: problem counts per page; changes only when a count does (not on every re-anchoring keystroke).
  const [problemCounts$] = useState(() => problemCountsOf(services.checks.state));
  const problemCounts = useObservable(problemCounts$);
  const { route, overlay, overlayParams } = useLocation();
  const treeMenu = useUiStore((s) => s.treeMenu);
  const openTreeMenu = useUiStore((s) => s.openTreeMenu);
  const closeTreeMenu = useUiStore((s) => s.closeTreeMenu);
  const [optimistic, setOptimistic] = useState<Optimistic>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizerRef = useRef<{ scrollToIndex(i: number, o?: { align?: 'auto' | 'start' | 'center' | 'end' }): void } | null>(null);
  const typeahead = useRef<{ text: string; at: number }>({ text: '', at: 0 });

  // Explicit memoization (see the component doc): headless-tree compares `expandedItems` by identity.
  const collapsed = useMemo(() => {
    const out: Record<string, boolean> = { ...treeState.collapsed };
    for (const [id, o] of Object.entries(optimistic)) if (!!treeState.collapsed[id] === o.base) out[id] = o.collapsed;
    return out;
  }, [treeState.collapsed, optimistic]);
  const model = useMemo(
    () => new TreeModel(snapshot, { labels: treeState.labels, showAssets: treeState.showAssets, collapsed, filter }),
    [snapshot, treeState.labels, treeState.showAssets, collapsed, filter],
  );
  const expandedItems = model.expandedIds as string[];
  const routePath =
    route.screen === 'page' || route.screen === 'history' || route.screen === 'folder' || route.screen === 'diagram' || route.screen === 'file'
      ? route.path
      : null;
  const selectedId = nodeIdForPath(snapshot, routePath);

  const setCollapsed = (id: string, value: boolean) => {
    if (model.filtering) return;
    setOptimistic((o) => ({ ...o, [id]: { collapsed: value, base: !!treeState.collapsed[id] } }));
    void services.workspace.setCollapsed(id, value).catch(() => {});
  };
  const onExpandedChange = (next: readonly string[]) => {
    if (model.filtering) return;
    const nextSet = new Set(next);
    const prevSet = new Set(expandedItems);
    for (const id of expandedItems) if (!nextSet.has(id)) setCollapsed(id, true);
    for (const id of next) if (!prevSet.has(id)) setCollapsed(id, false);
  };

  const nodeOf = (id: string): TreeNode | undefined => model.node(id);
  const open = (id: string) => {
    const n = nodeOf(id);
    if (n && id !== TREE_ROOT_ID) openNode(n);
  };
  const specOf = (target: DragTarget<TreeNode>): DropSpec =>
    isOrderedDragTarget(target)
      ? { kind: 'between', parentId: target.item.getId(), childIndex: target.childIndex }
      : { kind: 'into', targetId: target.item.getId() };
  const onDrop = async (items: readonly ItemInstance<TreeNode>[], target: DragTarget<TreeNode>) => {
    const dragged = items[0];
    if (!dragged || items.length !== 1) return;
    const plan = dropToRequest(model, dragged.getId(), specOf(target));
    if (!plan) return;
    const n = nodeOf(dragged.getId())!;
    const folderNode = [...snapshot.nodes.values()].find((x) => x.path === plan.folder && x.kind !== 'page' && x.kind !== 'asset');
    const alphabetical = plan.reorder && folderNode?.order !== 'orderFile' && folderNode?.order !== 'frontmatter';
    const label = folderLabel(plan.folder, snapshot.docsRoot);
    await runEdit(services, plan.request, {
      affects: [n.path, ...(n.pagePath ? [n.pagePath] : [])],
      leafCandidates: plan.reorder ? [] : leafCandidatesFor(snapshot, targetFromNode(n, snapshot)),
      ...(alphabetical
        ? {
            forcePreview: true,
            note: `${label} is sorted alphabetically. Reordering switches it to a custom order and writes ${label}.order.`,
            confirmLabel: 'Change order',
          }
        : {}),
    });
  };
  const openMenuForRow = (id: string, el: HTMLElement | null | undefined) => {
    const r = el?.getBoundingClientRect();
    openTreeMenu({ nodeId: id, x: (r?.left ?? 0) + 24, y: r?.bottom ?? 0 });
  };
  const notBusy = (t: TreeInstance<TreeNode>) => !t.isRenamingItem() && !t.getState().dnd;
  // The keys that change the repository (new page, child page, duplicate, delete) do nothing in a read-only one.
  const mayWrite = (t: TreeInstance<TreeNode>) => !readOnly && notBusy(t);
  const focusedNode = (t: TreeInstance<TreeNode>) => {
    const id = t.getFocusedItem()?.getId();
    return id && id !== TREE_ROOT_ID ? nodeOf(id) : undefined;
  };

  const tree = useTree<TreeNode>({
    rootItemId: TREE_ROOT_ID,
    state: { expandedItems },
    setExpandedItems: (updater) => onExpandedChange(typeof updater === 'function' ? updater(expandedItems) : updater),
    getItemName: (item) => model.label(item.getId()),
    isItemFolder: (item) => model.isFolder(item.getId()),
    dataLoader: {
      getItem: (id) => nodeOf(id) ?? snapshot.nodes.get(snapshot.rootId)!,
      getChildren: (id) => [...model.childrenOf(id)],
    },
    indent: 16,
    canReorder: !model.filtering && !readOnly,
    reorderAreaPercentage: 0.3,
    canDrag: (items) => !readOnly && items.length === 1 && canDragNode(model, items[0]!.getId()),
    canDrop: (items, target) => {
      const dragged = items[0];
      if (!dragged) return false;
      const spec = specOf(target);
      return canDropInto(model, dragged.getId(), spec.kind === 'into' ? spec.targetId : spec.parentId);
    },
    onDrop: (items, target) => onDrop(items, target),
    createForeignDragObject: (items) => ({ format: 'text/plain', data: nodeOf(items[0]!.getId())?.pagePath ?? '', effectAllowed: 'move' }),
    canRename: (item) => {
      const id = item.getId();
      const n = nodeOf(id);
      if (readOnly || !n || n.kind === 'asset' || n.kind === 'assetFolder') return false;
      return !(model.isHome(id) && treeState.labels === 'filename');
    },
    onRename: (item, value) => {
      const n = nodeOf(item.getId());
      if (!n) return;
      const request = renameRequest(n, value, treeState.labels, model.isHome(item.getId()));
      if (request) void runEdit(services, request, { affects: [n.path, ...(n.pagePath ? [n.pagePath] : [])] });
    },
    onPrimaryAction: (item) => open(item.getId()),
    scrollToItem: (item) => virtualizerRef.current?.scrollToIndex(item.getItemMeta().index, { align: 'auto' }),
    hotkeys: {
      // Handled here, so the window command layer (page.rename F2) must not see it again.
      renameItem: { hotkey: 'F2', preventDefault: true },
      customOpen: { hotkey: 'Enter', preventDefault: true, isEnabled: notBusy, handler: (_e, t) => open(t.getFocusedItem().getId()) },
      customMenu: {
        hotkey: 'Shift+F10',
        preventDefault: true,
        isEnabled: notBusy,
        handler: (_e, t) => openMenuForRow(t.getFocusedItem().getId(), t.getFocusedItem().getElement()),
      },
      customMenuKey: {
        hotkey: 'ContextMenu',
        preventDefault: true,
        isEnabled: notBusy,
        handler: (_e, t) => openMenuForRow(t.getFocusedItem().getId(), t.getFocusedItem().getElement()),
      },
      customNewPage: {
        hotkey: 'MetaOrControl+KeyN',
        preventDefault: true,
        isEnabled: mayWrite,
        handler: (_e, t) => {
          const n = focusedNode(t);
          if (n && n.kind !== 'asset' && n.kind !== 'assetFolder') newPageFrom(snapshot, n);
        },
      },
      customChildPage: {
        hotkey: 'MetaOrControl+Shift+KeyN',
        preventDefault: true,
        isEnabled: mayWrite,
        handler: (_e, t) => {
          const n = focusedNode(t);
          if (n && n.kind !== 'asset' && n.kind !== 'assetFolder') newChildPage(snapshot, n);
        },
      },
      customDuplicate: {
        hotkey: 'MetaOrControl+KeyD',
        preventDefault: true,
        isEnabled: mayWrite,
        handler: (_e, t) => {
          const n = focusedNode(t);
          if (n && n.pagePath && n.id !== snapshot.rootId) void duplicateNode(services, n);
        },
      },
      customDelete: {
        hotkey: 'Delete',
        preventDefault: true,
        isEnabled: mayWrite,
        handler: (_e, t) => {
          const n = focusedNode(t);
          if (n && n.kind !== 'asset' && n.kind !== 'assetFolder') deleteNode(snapshot, n);
        },
      },
      customDeleteMac: {
        hotkey: 'Meta+Backspace',
        preventDefault: true,
        isEnabled: mayWrite,
        handler: (_e, t) => {
          const n = focusedNode(t);
          if (n && n.kind !== 'asset' && n.kind !== 'assetFolder') deleteNode(snapshot, n);
        },
      },
    },
    features: [syncDataLoaderFeature, hotkeysCoreFeature, dragAndDropFeature, keyboardDragAndDropFeature, renamingFeature],
  });

  const items = tree.getItems();
  const focused = tree.getState().focusedItem;
  const focusedIndex = focused ? items.findIndex((i) => i.getId() === focused) : -1;
  // oxlint-disable-next-line react/incompatible-library -- this component opts out of the compiler ('use no memo').
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    paddingStart: 4,
    paddingEnd: 12,
    initialRect: { width: 263, height: 780 },
    initialOffset: () => scrollMemory.get(repoKey) ?? 0,
    getItemKey: (i) => items[i]?.getId() ?? i,
    // Keep the focused row mounted so Tab and screen readers always find it (roving tabindex).
    rangeExtractor: (range) => {
      const r = defaultRangeExtractor(range);
      if (focusedIndex >= 0 && !r.includes(focusedIndex)) return [...r, focusedIndex].sort((a, b) => a - b);
      return r;
    },
  });
  virtualizerRef.current = virtualizer;

  // Reveal the current page (FR-TREE-13): expand its ancestors once per navigation, then scroll it into view.
  const selectedIndex = selectedId ? items.findIndex((i) => i.getId() === selectedId) : -1;
  const scrolledFor = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedId) return;
    if (selectedIndex < 0) {
      if (!model.filtering && revealMemory.get(repoKey) !== selectedId) {
        revealMemory.set(repoKey, selectedId);
        const n = snapshot.nodes.get(selectedId);
        if (n) void services.workspace.reveal(n.kind === 'page' ? (n.pagePath ?? n.path) : n.path).catch(() => {});
      }
      return;
    }
    revealMemory.set(repoKey, selectedId);
    if (scrolledFor.current !== selectedId) {
      scrolledFor.current = selectedId;
      virtualizer.scrollToIndex(selectedIndex, { align: 'auto' });
    }
    const el = scrollRef.current;
    if (el && !el.contains(document.activeElement) && tree.getState().focusedItem !== selectedId) tree.getItemInstance(selectedId).setFocused();
  }, [selectedId, selectedIndex, model, repoKey, services, snapshot, tree, virtualizer]);

  // A focused row that disappeared (deleted, filtered out) hands the roving tab stop to the selection or the first row.
  useEffect(() => {
    if (focused && focusedIndex < 0 && items.length) tree.getItemInstance(selectedIndex >= 0 ? selectedId! : items[0]!.getId()).setFocused();
  }, [focused, focusedIndex, items, selectedId, selectedIndex, tree]);

  // Scroll position survives the remount on every navigation.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => scrollMemory.set(repoKey, el.scrollTop);
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [repoKey]);

  // `#/folder?…&overlay=tree-menu&o.target=<node id or path>` opens the row menu (gallery, deep links).
  useEffect(() => {
    if (overlay !== 'tree-menu') return;
    const id = nodeIdForPath(snapshot, overlayParams['target'] ?? '') ?? overlayParams['target'];
    setOverlay(null);
    if (!id || !snapshot.nodes.has(id)) return;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
    const r = el?.getBoundingClientRect();
    openTreeMenu({ nodeId: id, x: (r?.left ?? 0) + 130, y: (r?.top ?? 0) + 22 });
  }, [overlay, overlayParams, snapshot, openTreeMenu]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // Typeahead (NFR-11): printable keys jump to the next row whose label starts with what was typed.
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey || e.key === ' ') return;
    if (e.target instanceof HTMLInputElement || tree.isRenamingItem() || tree.getState().dnd) return;
    const now = Date.now();
    const t = typeahead.current;
    t.text = now - t.at > 700 ? e.key : t.text + e.key;
    t.at = now;
    const labels = items.map((i) => model.label(i.getId()));
    const idx = typeaheadMatch(labels, focusedIndex, t.text);
    if (idx >= 0) {
      e.preventDefault();
      items[idx]!.setFocused();
      tree.updateDomFocus();
    }
  };

  const onRowClick = (e: ReactMouseEvent, item: ItemInstance<TreeNode>) => {
    const target = e.target as HTMLElement;
    if (item.isRenaming() || target.closest('.ge-tree-row__add, .ge-tree-row__chevron, input')) return;
    const id = item.getId();
    item.setFocused();
    // The row of the page already on screen toggles its children instead of reopening it.
    if (id === selectedId && model.isFolder(id) && item.isExpanded() && !model.filtering) {
      setCollapsed(id, true);
      return;
    }
    open(id);
    if (model.isFolder(id) && !item.isExpanded() && !model.filtering) setCollapsed(id, false);
  };
  const onRowContextMenu = (e: ReactMouseEvent, item: ItemInstance<TreeNode>) => {
    e.preventDefault();
    if (item.isRenaming()) return;
    item.setFocused();
    openTreeMenu({ nodeId: item.getId(), x: e.clientX, y: e.clientY });
  };

  const containerProps = tree.getContainerProps('Pages');
  const virtualRows = virtualizer.getVirtualItems();
  const menuNode = treeMenu ? snapshot.nodes.get(treeMenu.nodeId) : undefined;
  const dnd = tree.getState().dnd;

  return (
    <>
      <div ref={scrollRef} className="ge-page-tree__scroll">
        {items.length === 0 ? <EmptyState>{model.filtering ? 'No pages match this filter.' : 'No pages yet.'}</EmptyState> : null}
        <div
          {...containerProps}
          role="tree"
          aria-label="Pages"
          tabIndex={-1}
          className={cx('ge-page-tree', dnd?.draggedItems && 'is-dragging')}
          style={{ ...containerProps['style'], height: items.length ? virtualizer.getTotalSize() : 0 }}
          onKeyDown={onKeyDown}
          aria-describedby="ge-page-tree-dnd-help"
        >
          {virtualRows.map((v) => {
            const item = items[v.index];
            if (!item) return null;
            const id = item.getId();
            const n = nodeOf(id);
            if (!n) return null;
            const meta = item.getItemMeta();
            const isHome = model.isHome(id);
            const kind = model.rowKind(id);
            const hasChildren = model.isFolder(id);
            const expanded = hasChildren && item.isExpanded();
            const selected = id === selectedId;
            const renaming = item.isRenaming();
            const isAsset = kind === 'asset' || kind === 'assetfolder';
            const label = model.label(id);
            const warning = warningText(n);
            const status = n.status;
            const changeDot = model.changeDot(id);
            const aiChanged = (n.pagePath ? marks.get(n.pagePath)?.ai : null) ?? null;
            const collapsedFolder = hasChildren && !expanded && !isHome;
            const problems = rowProblems(model, id, problemCounts, collapsedFolder);
            const description = [
              status ? STATUS_NAME[status] : null,
              changeDot ? 'Contains changes' : null,
              n.draft ? 'Draft' : null,
              aiChanged ? aiChangedLabel(aiChanged) : null,
              warning ? `Warning: ${warning}` : null,
              problems ? problemsDescription(problems) : null,
            ]
              .filter(Boolean)
              .join(', ');
            const props = item.getProps();
            const dropInto = item.isUnorderedDragTarget() && !!dnd?.draggedItems;
            const dragging = dnd?.draggedItems?.some((d) => d.getId() === id) ?? false;
            return (
              <TreeRow
                {...props}
                key={id}
                data-node-id={id}
                data-index={v.index}
                aria-label={label}
                aria-selected={selected}
                aria-current={selected ? 'page' : undefined}
                {...(description ? { 'aria-description': description } : {})}
                onClick={(e) => onRowClick(e, item)}
                onContextMenu={(e) => onRowContextMenu(e, item)}
                // DOM focus that did not come from the tree's keys (Tab, focus restored after a dialog) moves the
                // tree's focused item along, so the next key acts on the row that has focus.
                onFocus={(e) => {
                  if (e.target === e.currentTarget && !item.isFocused()) item.setFocused();
                }}
                depth={meta.level}
                kind={isDiagramNode(n) ? 'diagram' : UI_KIND[kind]}
                label={
                  renaming ? (
                    <input
                      {...item.getRenameInputProps()}
                      onBlur={() => tree.completeRenaming()}
                      className="ge-page-tree__rename"
                      aria-label={treeState.labels === 'title' && n.kind !== 'plainFolder' ? `New title for ${n.title}` : `New name for ${n.name}`}
                      spellCheck={false}
                    />
                  ) : (
                    label
                  )
                }
                labelMode={treeState.labels}
                tooltip={model.tooltip(id)}
                hasChildren={hasChildren}
                expanded={expanded}
                onToggle={() => setCollapsed(id, expanded)}
                selected={selected}
                contextTarget={treeMenu?.nodeId === id || dropInto}
                {...(status ? { status } : {})}
                changeDot={changeDot}
                {...(warning ? { warning } : {})}
                {...(aiChanged ? { aiChanged } : {})}
                problems={problems ? { ...problems, label: problemsLabel(problems, collapsedFolder) } : null}
                {...(n.draft
                  ? {
                      stats: (
                        <span className="ge-page-tree__draft" title="Draft (front matter status: draft)">
                          Draft
                        </span>
                      ),
                    }
                  : {})}
                {...(!isAsset && !readOnly
                  ? { addHint: addHintFor(n, n.title, isHome), onAdd: () => (isHome ? newPageFrom(snapshot, n) : newChildPage(snapshot, n)) }
                  : {})}
                className={cx(dragging && 'is-dragged', renaming && 'is-renaming')}
                style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${v.start}px)` }}
              />
            );
          })}
          <div aria-hidden="true" className="ge-page-tree__dragline" style={tree.getDragLineStyle(0, 0)} />
        </div>
      </div>
      <AssistiveTreeDescription
        id="ge-page-tree-dnd-help"
        tree={tree}
        getLabel={(state, assistive) => dndLabel(model, state as unknown as DndState<TreeNode> | null | undefined, assistive)}
      />
      {treeMenu && menuNode ? (
        <TreeContextMenu
          key={`${treeMenu.nodeId}:${treeMenu.x}:${treeMenu.y}`}
          node={menuNode}
          tree={snapshot}
          anchor={treeMenu}
          onClose={closeTreeMenu}
          onRename={() => {
            const item = tree.getItemInstance(treeMenu.nodeId);
            // After the menu has closed and returned focus to the row; then the input takes focus.
            setTimeout(() => item.startRenaming(), 60);
          }}
        />
      ) : null}
    </>
  );
}

/** Live-region text for keyboard drag and drop (headless-tree's assistive description, phrased for pages). */
function dndLabel(model: TreeModel, dnd: DndState<TreeNode> | null | undefined, state: AssistiveDndState): string {
  const dragged = dnd?.draggedItems ?? [];
  const names = dragged.map((i) => model.label(i.getId())).join(', ');
  const target = dnd?.dragTarget;
  const where = (item: ItemInstance<TreeNode>) => (item.getId() === TREE_ROOT_ID ? 'the docs root' : model.label(item.getId()));
  // `childIndex` counts the dragged pages still in the folder (it starts right after them); `insertionIndex` is where
  // they land among the others, and the folder then holds the others plus them.
  const position = !target
    ? 'none'
    : isOrderedDragTarget(target)
      ? `position ${target.insertionIndex + 1} of ${target.item.getChildren().filter((c) => !dragged.some((d) => d.getId() === c.getId())).length + dragged.length} in ${where(target.item)}`
      : `inside ${where(target.item)}`;
  switch (state) {
    case AssistiveDndState.Started:
      return `Moving ${names}. Current position: ${position}. Press Up and Down to choose a place, Enter to drop, Escape to cancel.`;
    case AssistiveDndState.Dragging:
      return `${names}, ${position}`;
    case AssistiveDndState.Completed:
      return 'Dropped. Review the change to apply it.';
    case AssistiveDndState.Aborted:
      return 'Move cancelled.';
    default:
      return 'Press Control Shift D to move the focused page with the keyboard.';
  }
}
