import { useState } from 'react';
import { Button, DialogBody, DialogFooter, DialogHeader, EmptyState, Icon, ListBox, ListBoxItem, Modal, SearchField } from '@gitedit/ui';
import { labelCollator, type TreeNode, type TreeSnapshot } from '@gitedit/workspace';
import { useObservable, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { docsRelative, folderLabel, moveSourcePath } from '../../tree/model';
import { continueWithPlan, leafCandidatesFor } from './flow';
import type { StructureTarget } from './store';

interface FolderChoice {
  readonly id: string;
  readonly folder: string;
  readonly title: string;
  readonly label: string;
  readonly kind: 'home' | 'folderpage' | 'folder';
  readonly current: boolean;
}

/** Folders a node can move into: the docs root, folder pages and plain folders outside its own subtree. */
export function moveChoices(tree: TreeSnapshot, target: StructureTarget): FolderChoice[] {
  const node = tree.nodes.get(target.nodeId);
  const own = node ? (node.kind === 'page' ? null : node.path) : null;
  const parent = node?.parentId ? tree.nodes.get(node.parentId) : undefined;
  const out: FolderChoice[] = [];
  const add = (n: TreeNode) => {
    const isRoot = n.id === tree.rootId;
    if (own && (n.path === own || n.path.startsWith(`${own}/`))) return;
    out.push({
      id: n.id,
      folder: n.path,
      title: n.title,
      label: folderLabel(n.path, tree.docsRoot),
      kind: isRoot ? 'home' : n.kind === 'folderPage' ? 'folderpage' : 'folder',
      current: parent?.id === n.id,
    });
  };
  for (const n of tree.nodes.values()) if (n.id === tree.rootId || n.kind === 'folderPage' || n.kind === 'plainFolder') add(n);
  return out.sort((a, b) => (a.kind === 'home' ? -1 : b.kind === 'home' ? 1 : labelCollator.compare(a.folder, b.folder)));
}

/**
 * Move to… (FR-TREE-05, FR-TREE-09): pick the destination folder; the plan (git mv, links and image paths rewritten,
 * page-local assets moved) is previewed before it is applied.
 */
export function MoveDialog({ target, onClose }: { readonly target: StructureTarget; readonly onClose: () => void }) {
  const services = useServices();
  const tree = useObservable(services.workspace.tree);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!tree) return null;
  const q = query.trim().toLowerCase();
  const choices = moveChoices(tree, target).filter((c) => !q || `${c.title} ${c.label}`.toLowerCase().includes(q));
  const choice = choices.find((c) => c.id === picked) ?? null;
  const node = tree.nodes.get(target.nodeId);
  // The page or folder left the tree while the dialog was open (moved, renamed or deleted, also in another program, or an
  // undo just taken in): say so rather than leave Move here doing nothing.
  const gone = node ? null : `“${target.title}” was moved, renamed or deleted in the meantime. Press Cancel and pick it again in the page tree.`;

  const submit = async () => {
    if (!choice || choice.current || !node || busy) return;
    setBusy(true);
    setError(null);
    try {
      // No position: the target folder keeps its order (an alphabetical folder gets no order file, FR-TREE-04).
      const plan = await services.workspace.plan({ kind: 'move', source: moveSourcePath(node), targetFolder: choice.folder });
      onClose();
      await continueWithPlan(services, plan, {
        affects: [target.path, ...(target.pagePath ? [target.pagePath] : [])],
        leafCandidates: leafCandidatesFor(tree, target),
      });
    } catch (e) {
      setBusy(false);
      setError(describeError(e).message);
    }
  };

  return (
    <Modal isOpen onOpenChange={(open) => (open ? undefined : onClose())} width={520}>
      <DialogHeader title={`Move “${target.title}”`} />
      <DialogBody>
        <SearchField label="Find a folder" placeholder="Find a folder" variant="large" value={query} onChange={setQuery} autoFocus />
        {choices.length === 0 ? (
          <EmptyState>No folder matches “{query}”.</EmptyState>
        ) : (
          <ListBox
            aria-label="Destination folder"
            className="ge-structure__folders"
            selectionMode="single"
            selectedKeys={picked ? [picked] : []}
            disabledKeys={choices.filter((c) => c.current).map((c) => c.id)}
            onSelectionChange={(keys) => {
              const k = keys === 'all' ? null : ([...keys][0] ?? null);
              setPicked(k === null ? null : String(k));
            }}
            onAction={(key) => {
              setPicked(String(key));
            }}
          >
            {choices.map((c) => (
              <ListBoxItem
                key={c.id}
                id={c.id}
                textValue={c.title}
                density="compact"
                icon={<Icon name={c.kind === 'home' ? 'home' : c.kind === 'folderpage' ? 'folder-page' : 'folder'} size={15} />}
                meta={c.current ? 'Current location' : <span className="ge-mono">{c.label}</span>}
              >
                {c.title}
              </ListBoxItem>
            ))}
          </ListBox>
        )}
        {(gone ?? error) ? <p className="ge-structure__error">{gone ?? error}</p> : null}
      </DialogBody>
      <DialogFooter
        start={
          choice ? (
            <span className="ge-structure__footer-note">
              To <span className="ge-mono">{docsRelative(choice.folder, tree.docsRoot) || choice.label}</span>
            </span>
          ) : undefined
        }
      >
        <Button size={36} onPress={onClose}>
          Cancel
        </Button>
        <Button size={36} variant="primary" isDisabled={!choice || choice.current || !node || busy} onPress={() => void submit()}>
          Move here
        </Button>
      </DialogFooter>
    </Modal>
  );
}
