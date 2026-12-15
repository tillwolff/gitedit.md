/**
 * git's three-way line merge on its own (`@gitedit/diff/merge3`): the port of xdiff's `xdl_merge` and git's conflict
 * markers, without the Markdown model, so that the web engine's merges (`@gitedit/git/web`) write the same conflicts
 * into the files as `git merge` and the Merge screen reads them back as the same regions (FR-GIT-07, FR-GIT-11).
 */
export {
  merge3,
  renderWithMarkers,
  type Diff3Clean,
  type Diff3Conflict,
  type Diff3Options,
  type Diff3Part,
  type MergeLevel,
  type MergeStyle,
} from './internal/diff3';
export { splitRecords } from './internal/lines';
