/**
 * @gitedit/git — GitEngine / Repo interfaces and result types, the CLI driver (on a ProcessRunner port), status
 * helpers and GitHub remote parsing. DOM-free, Node-free (the CLI driver runs in the desktop host via the port).
 *
 * Requirement IDs: FR-REPO-01/02 (init, clone), FR-GIT-01..04, 07, 08, 11..15, FR-DIFF-01/03/12.
 */
export * from './types';
export * from './repo';
export * from './status';
export * from './provider';
export * from './cli';
