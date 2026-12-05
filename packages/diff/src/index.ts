/**
 * @gitedit/diff — rendered (mdast) diff engine, source diff model, UI view models and split pairing, and the
 * merge-conflict model with resolutions and undo (D-10). Root entry is DOM-free; `@gitedit/diff/codemirror` is the
 * DOM-side source diff view.
 *
 * Requirement IDs: FR-DIFF-03..11, FR-GIT-07 (conflict resolution), NFR-04, NFR-11.
 */
export * from './types';
export * from './engine';
export * from './view';
export * from './merge';
