import type { TreeNodeId } from '../tree';

/** Id of the docs-root node (folder ids end with `/`, the root is `/`). */
export const ROOT_NODE_ID: TreeNodeId = '/';

/**
 * The one shared label collator (IMPLEMENTATION 3.8: `localeCompare` with an options object was 30-50x slower).
 * Numeric (`2` before `10`), base sensitivity (case and accents ignored), so folders and pages mix (FR-TREE-04).
 */
export const labelCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
