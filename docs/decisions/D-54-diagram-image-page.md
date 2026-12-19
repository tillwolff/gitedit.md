# D-54: The page a diagram's image shows is chosen per file and stored in the file

Status: Accepted · Date: 2026-12-07

## Context

FR-DIO-07: a `.drawio.svg` / `.drawio.png` stores one image, of one page, while the file can hold several pages. Until
now the page came from the repository (`diagrams.exportPage`, an index for every diagram) or the user setting "Diagram
images show: the page open when saving" (D-27), and there was no way to choose it in the app (F22). A repository-wide
index rarely fits every multi-page diagram, and "the page open when saving" makes the image depend on who saved last.

## Decision

- The diagram editor's header has an **"Image shows"** menu for a `.drawio.svg` / `.drawio.png` with more than one
  page: the diagram's pages, and "Like other diagrams" (the settings' export page as before). Choosing writes the file
  at once with the image of that page.
- The choice is stored **in the diagram file**, as the attribute `gitedit-image-page="<page id>"` on its `mxfile`
  element (`IMAGE_PAGE_ATTR`). It names the page by id, so renaming or reordering pages keeps it; it travels with the
  file through renames, branches and merges, and every writer of GitEdit.md (the editor, the agent's edits) renders
  that page.
- draw.io does not know the attribute and leaves it out of what it saves. The `DrawioNormalizer` keeps it from the
  file on disk (rule 7), sets or removes it when asked (`imagePageId`), and drops it once its page is deleted. It is
  not part of the canonical form; a different choice alone is still a change and is written.
- Precedence: the file's choice, else the user setting `current`, else `diagrams.exportPage`.

## Consequences

- Editing such a file in draw.io desktop or another editor drops the attribute; the image then shows the settings'
  export page again, the same as before this decision.
- The image-page choice is reviewed and merged in git like any other change to the diagram.
- Alternatives not taken: a map of paths in `.gitedit/config.yml` (every rename or move would also have to change the
  config), and a per-user setting (two people saving the same diagram would write images of different pages).
