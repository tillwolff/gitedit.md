/**
 * @gitedit/md-bridge — mdast <-> ProseMirror projection and the format-preserving printer (D-05, D-07), plus the
 * headless canonical document. Model part is DOM-free (no prosemirror-view).
 *
 * Requirement IDs: FR-EDIT-02 (round-trip fidelity), FR-EDIT-03 (repo style), FR-EDIT-14 (raw blocks),
 * FR-EDIT-15 (one history), FR-EDIT-16, FR-LINT-02 (Format page), NFR-01.
 */
export * from './types';
export * from './schema';
export * from './projection';
export * from './canonical';
export * from './codemirror';
export * from './pm';
export { inferRepoStyle } from './style';
