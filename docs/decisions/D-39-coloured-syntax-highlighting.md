# D-39: Code blocks are highlighted in colour

Status: Accepted · Date: 2026-10-19 · Refines: FR-MD-06, FR-EDIT-09, D-09 (rendering), the black-and-white UI rule

## Context

FR-MD-06 asks for syntax highlighting of fenced code blocks and FR-EDIT-09 for highlighting while editing. The Main and
Edit boards (Main.md §2.4 item 10, Edit.md §2.3 c) drew it in black and white, following the UI rule "colour only for
diffs, git status, warnings and errors": keywords in a heavier weight, strings and comments in grey. IMPLEMENTATION 3.5
had planned `github-light` / `github-dark`. The product owner's request: "I want that code blocks in markdown files
have syntax highlighting when rendered". Weight and grey levels did not read as highlighting, and pages that people
also read on GitHub looked different there.

## Decision

- Code blocks are highlighted in colour, in Read mode (with the Source preview, rendered diffs and time travel) and in
  the editor's code blocks. Syntax highlighting inside code blocks joins the places where colour is allowed; the rest
  of the UI, Source mode included, stays black and white.
- The colours are GitHub's "prettylights" palette (as in `github-markdown-css`), defined once as `--ge-syntax-*` tokens
  in `@gitedit/ui/tokens.css` (`light-dark()` pairs). Shiki's default palette `color` is a single theme whose colours
  are these tokens, so the rendered HTML stays theme-independent; the editor's CodeMirror highlight style uses the same
  tokens.
- The monochrome palette stays available (`createShikiHighlighter({ palette: 'mono' })`), as does Shiki's literal
  `github` palette for output that has no tokens (export).

## Consequences

- Read and Edit show the same colours; dark mode follows the tokens without a re-render.
- Rendered HTML needs the tokens on the page; anything that shows it without `tokens.css` (export, FR-MD-13) must
  use the `github` palette or bring the tokens along.
- The block cache version moved (`render-3`), so cached blocks with the old colours are rendered again.
