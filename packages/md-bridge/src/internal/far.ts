/**
 * Syntax whose meaning reaches past the neighbouring blocks: md-bridge's `<details>` grouping (an opening and a
 * closing HTML block anywhere among the siblings) and the pair-based raw-syntax detectors of `@gitedit/markdown`
 * (Docusaurus and DocFX `:::` fences, MkDocs `!!!`/`???` admonitions, Liquid `{% raw %}`/`{% comment %}`/
 * `{% highlight %}` blocks, MDX/JSX elements). A block window cannot see a partner outside of it, so a change that
 * adds, removes or edits such syntax is validated against the whole document (unchanged blocks keep their nodes).
 */
const FAR = /^[ \t>]*(?:<\/?details\b|:::|!!!|\?\?\?|<\/?[A-Z])|\{%-?\s*(?:end)?(?:raw|comment|highlight)\b/im;

export function farReaching(text: string): boolean {
  return FAR.test(text);
}

const CONFLICT_REACHING = new Map<number, RegExp>();

/**
 * Lines that decide what git's conflict regions are over the whole page (FR-GIT-03): a run of `<`, `=`, `|` or `>` at
 * least `markerSize` long at a line start (a marker), or a code fence (the finder takes marker lines inside fenced code
 * for an example). A change that prints or removes one is checked against the whole document.
 */
export function conflictReaching(text: string, markerSize: number): boolean {
  let re = CONFLICT_REACHING.get(markerSize);
  if (!re) {
    const n = Math.max(1, markerSize);
    CONFLICT_REACHING.set(markerSize, (re = new RegExp(`^(?:<{${n}}|={${n}}|\\|{${n}}|>{${n}}|[ \\t>]*(?:\`{3,}|~{3,}))`, 'm')));
  }
  return re.test(text);
}

const PAGE_MARKERS = new Map<string, RegExp>();

/**
 * Whether `text` has a line that makes every edit of the page re-project it in full (FR-GIT-03): one starting with an
 * opening or closing marker run at least `markerSize` long (it can pair with marker lines far away), and while git
 * reports the file as conflicted also a `=======` or `|||||||` one (left without its region it is git's, unless a fence
 * anywhere above it makes it code, which a block window cannot see).
 */
export function hasPageMarker(text: string, markerSize: number, conflicted: boolean): boolean {
  const key = `${conflicted ? 'any' : 'ends'}${markerSize}`;
  let re = PAGE_MARKERS.get(key);
  if (!re) {
    const n = Math.max(1, markerSize);
    PAGE_MARKERS.set(key, (re = new RegExp(conflicted ? `^(?:<{${n}}|>{${n}}|={${n}}|\\|{${n}})` : `^(?:<{${n}}|>{${n}})`, 'm')));
  }
  return re.test(text);
}
