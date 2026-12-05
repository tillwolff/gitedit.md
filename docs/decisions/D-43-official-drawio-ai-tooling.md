# D-43: The chat's diagram tools follow draw.io's official AI tooling, run on the bundled draw.io

Status: Accepted · Date: 2026-10-28 · Refines: FR-AI-26, FR-AI-42, FR-AI-43, IMPLEMENTATION 3.9, 3.14 · Amends: D-34 (draw.io), D-27 (the draw.io pin)

## Context

The in-app chat should have what draw.io's official AI tools give an assistant. draw.io's official AI tooling is
[jgraph/drawio-mcp](https://github.com/jgraph/drawio-mcp) (Apache-2.0) in four forms: a hosted MCP App server
(`https://mcp.draw.io/mcp`: `create_diagram`, `search_shapes`, `get_drawio_reference`; diagrams show in an inline
viewer of hosts that support MCP Apps), the `@drawio/mcp` tool server (opens each diagram in a browser tab), assistant
plugins (a skill that writes `.drawio` files and exports them with the draw.io Desktop CLI) and project instructions.
All four share `shared/`: the XML, style and Mermaid references, a condensed set of XML rules (`xml-essentials.md`) and
the processing every XML diagram gets before it is shown.

D-34 bundled the references (drawio-mcp at 2026-10-13, the style reference at 2026-09-24) and ported the XML repair.
Checked on 2026-10-28 against drawio-mcp `1feb159`:

- The references were 81 (XML, Mermaid) and 135 (style) commits behind: looks and color themes, the connector and
  edge-label placement for each diagram type, the label gap, `labelPlacement`, new style keys, colour by role in
  Mermaid.
- The repair now keeps quoted attributes of an unescaped HTML label in the value (`value="A<br><font
  style="font-size:11px">B</font>"`), which our regex port cut into broken XML, and returns the text after the diagram,
  from which tool arguments the model wrote into the XML are recovered (`<parameter name="postLayout">elk`).
- Both servers normalize every XML diagram: edges at the nearest common ancestor of their ends (ELK lays out an edge in
  the frame of its parent, jgraph/drawio-mcp#64), a geometry for edges written without one (they do not render), and
  containers grown around children they would clip. They add `labelPerimeter=1` to vertices with their label outside
  on one side, and the label gap and placement keys to edges.
- `postLayout: "elk"` on Mermaid is a text transform (`config: layout: elk` in the frontmatter) that makes draw.io's own
  Mermaid import lay the flowchart out with ELK. In draw.io 32 the Mermaid converter (`mxMermaidToDrawio.parseText`,
  loaded with `extensions.min.js`) reads `config.layout` and runs ELK while it converts; draw.io 31.5.3 ran
  `applyMermaidElkPostPass` after the conversion for the same selector (`EditorUi.isMermaidElkFlowchart`). We ran the
  generic `verticalFlow` layout over the converted group instead.
- The references describe the newest draw.io: the label gap (`defaultLabelBackgroundColor=page`), `labelPlacement` and
  `labelPerimeter` need a draw.io after 32.5.5, and other keys name 31.7.1, 32.2.1, 32.4.5 and 32.6.0. GitEdit.md
  bundled 31.5.3.
- The tool server puts `xml-essentials.md` into its `open_drawio_xml` description ("in LLM tests did as well as the
  full one") and serves the full XML reference only for what those rules do not cover. Our chat was told to read the
  40,000-character XML reference before every diagram. The App server keeps every description within 2,048 characters
  (jgraph/drawio-mcp#76: VS Code embeds descriptions in batches for its tool search, and one longer description fails
  the batch); GitEdit's tools reach VS Code through its own MCP server too.

Connecting the chat to the official servers themselves was considered and rejected. The hosted App server receives
every diagram (FR-DIO-08: nothing reaches diagrams.net), and its result is an inline viewer the chat cannot show, not a
file in the repository; the tool server opens a browser tab; the plugins need the draw.io Desktop CLI and write files
outside GitEdit's edit path (marks, live edits in the open editor, one undo step). What they do to a diagram is what
matters, and that runs here, offline, on the bundled draw.io.

## Decision

**References, kept in step with drawio-mcp.** `pnpm --filter @gitedit/drawio run update-ai-references [<commit>]`
(`packages/drawio/scripts/ai-references.mjs`, default: drawio-mcp's main branch) fetches the commit into the
git-ignored vendor cache, applies our edits (links the model cannot follow; each must match exactly once, or the update
fails), writes the files with a provenance line into `packages/drawio/webapp/gitedit/ai/`, records the commit and the
SHA-256 of each upstream file in `drawio-mcp.json`, and writes `xml-essentials.md` also as
`packages/ai/src/tools/drawioEssentials.ts`. It refuses a reference longer than 58,000 characters (what
`get_drawio_reference` returns in one result). The references are now at `1feb159`. The shim puts one line naming the
bundled draw.io version in front of each reference (as D-34 intended), since the references describe the newest draw.io.

**Tool descriptions and prompt.** `create_diagram` carries the essentials and the official advice (XML or Mermaid,
`search_shapes` for industry icons, one layout pass or none, the XML reference for layers, tags, metadata, tables,
color themes and dark mode). `edit_diagram` says to start from the diagram as it is and keep the ids, positions and text
of what the request does not touch. `get_drawio_reference`, `search_shapes` and the layout options take the official
wording on when to use them. Every description stays within 2,048 characters (`MAX_DESCRIPTION_CHARS`, tested). The
chat prompt (version 4) says to read the Mermaid reference before the first Mermaid diagram and the XML reference for
what the rules do not cover, instead of "read get_drawio_reference first".

**The same preparation as the official servers** (`inputPages` and `preparedPage` in the app's tool host, for
`create_diagram` and `edit_diagram`, live and on file):

1. Mermaid passed as `xml` (no draw.io XML in it, and a Mermaid diagram type), or draw.io XML passed as `mermaid` (no
   Mermaid diagram type), is used as what it is, and the result tells the agent. A Mermaid label that mentions
   `<mxGraphModel>` stays Mermaid.
2. XML is repaired by a port of the current `repair-xml.js` (`repairDiagramXml`, `leakedArguments` in
   `@gitedit/drawio`; modified: only a whole HTML tag is skipped inside a value, so `a<b?` is escaped as text, and a
   layer is re-parented to its own page's root); layout arguments found after the diagram are used when the call did
   not pass them. An `mxfile` gives every page with its id and name: `create_diagram` keeps them all (a missing or
   repeated id gets a new one, and the image shows the page the repository's export setting names), `edit_diagram`
   uses the page with the id or name of the page it changes, or the input's only page, refuses a page of several that
   matches none, and tells the agent when it ignored pages. Then `checkModelXml`, which now also refuses what a browser's
   XML parser refuses (a repeated attribute, an undeclared prefix, a character XML does not allow; draw.io parses with
   the browser and would keep only the cells before such an error) and an edge that draw.io's `updateEdgeParent` could
   move into a cell inside itself, which loops forever, in the open editor too. One move can carry another edge's ends
   inside it, and draw.io's order of moves depends on the page and the path (a new page, a live patch), so the rule
   holds for every order: for each cell with ends (draw.io moves those whether or not they say `edge="1"`, reading
   `edge` and `relative` as its codec does) it gathers the cells that could ever be inside it, and refuses it when its
   ends are both among them, unless they sit where no move can change their nearest common cell and that cell is the
   edge or outside it. So an edge with one end inside itself, or both on one shape inside it, is kept. Checked against
   draw.io's own moves on generated pages: none it keeps hangs draw.io, and on agent-like pages 0.1 % are refused that
   draw.io's new-page order would settle. Only cells inside edges take part, and a page that nests them thousands of
   levels deep is refused rather than checked.
3. draw.io prepares the page (shim request `prepare`): the open editor for a live edit, the hidden instance otherwise.
   A new page gets draw.io's own `Graph.normalizeModel` (what drawio-mcp's `normalize-model.js` ports) and a port of
   `label-perimeter.js` (`addLabelPerimeters`, `fitEdgeLabels`) on every cell. An edit gets both only on the cells it
   adds or changes (`diffModelCells` against the page the agent started from): its edges move to the nearest common
   ancestor of their ends and get a geometry, and only containers of its vertices grow (never one styled `expand=0`), so
   the user's other shapes stay as they are. In the open editor the agent's copy of the page may be older than the page:
   there `prepare` leaves edge parents and containers (`live: true`; with an ELK layout pass, which lays out the
   agent's copy in each edge's parent frame, the hidden instance prepares it fully), and the shim's `patch` applies
   those rules to the cells it changes on the page as it is then, in the same undo step, reading the styles the change
   sets (not the view's, which still has the old ones). So a container the user moved or resized meanwhile keeps the
   user's change and grows from there, and a new edge between shapes the user took out of a group meanwhile lands where
   they are now. A container with `transparentBounds` passes the growth on to its own container, as `normalizeModel`
   does. The passes
   run in one model update on a graph that draws nothing and runs none of draw.io's child layouts (stacks, tables), so
   the user's shapes in such a container do not move; the open editor lays them out when the change arrives, and
   drawio-mcp's preparation has no layouts either. The page's own settings (`adaptiveColors`, `background`, grid) stay;
   a page that needs nothing comes back unchanged. Like drawio-mcp's, the preparation is best effort: when it fails, or
   `checkModelXml` refuses what it returns, the page is used as written (and the failure logged); `CANCELLED` and
   draw.io refusing the XML (`PARSE_ERROR`, `INVALID_ARGUMENT`) end the call.
4. A Mermaid flowchart with `postLayout: "elk"` gets the ELK selector (`withElkLayout`, which edits the frontmatter
   draw.io reads, also after blank lines or comments, under a `config:` block or in an inline JSON `config: {…}`, and
   never adds a second one) and draw.io lays it out while converting. The source is read as draw.io 32.6.1's converter
   reads it: its diagram type as the converter detects it (`isFlowchartSource`: indented comments and directives over
   several lines skipped), and its config (`mermaidLayout`, `selectsElkLayout`): the `config` of a frontmatter at the
   start of the trimmed source, up to the first `---` (which `withElkLayout` writes before), then the `init` directives
   right after it, with draw.io's reading of values and keys and its comparison in `getLayoutAlgorithm`, in linear time.
   Another Mermaid type, or a source that has a `layout` of its own (whatever its value), keeps its layout, and the
   result says so whenever draw.io will not use ELK.
5. The layout passes (ELK `verticalFlow` / `horizontalFlow`, `libavoid`) as before, then the checks once more.

Results name what was repaired and how the input was used. An edit of the open diagram without a page changes the page
shown when the agent read it, even when the user switched pages since (the page shown is part of the version token of
the open diagram, so reads by the chat and MCP clients do not mix); an edit of a file returns the version of the file
as saved (saving writes it anew), so the next edit can pass it. `diffModelCells` compares cells in their canonical
form (attribute order and default geometry values ignored), so draw.io writing a page anew does not count as a change;
an edit indexes its page once (`modelCellIndex`). The calls to draw.io have explicit time limits that grow with the
page, as loads and exports do (`drawioRequestTimeoutMs`). The layout values of the tools live in one table
(`DIAGRAM_LAYOUT_VALUES`).

**The draw.io pin moves to 32.6.1** (from 31.5.3), so what the references describe and the preparation writes shows in
GitEdit.md's own editor and images. The shim's draw.io internals are all still there with the same arguments
(`installMessageHandler`, `getFileData`, `diffCells`, `patchPage`, `parseMermaidDiagram`, `importCsv`, the `Sidebar`
palettes, `createTemporaryGraph`, `normalizeModel`, `Editor.exportToCanvas`, `EditorUi.getEmbeddedSvg`), the pruned
webapp is 2,714 files and 57 MB (budget 62 MB), and the images of writes are still byte for byte the editor's
(`compare-write-images.mjs`, fixtures recorded again). draw.io 32 gives every SVG export a random `ge-svg-…` id, which
`normalizeDiagramSave` already replaces with a stable one before a file is written; the comparison ignores it the same
way.

**Not taken:** drawio-mcp's prebuilt shape index and its icon service (D-34 stands: the index is built from the bundled
draw.io's palettes, and nothing calls icons.diagrams.net); its chat-view sections (they size diagrams for an 800-pixel
chat viewer and assume a viewer that routes edges itself); the App server's validation warnings (`checkModelXml`
refuses the same mistakes and names the cells).

## Consequences

- The chat's diagrams follow the same rules and get the same repairs as diagrams from draw.io's own MCP servers. Moving
  to a newer drawio-mcp is one command and a review of the reference diff; Help / About credits drawio-mcp, and its
  licence ships with the bundled editor (`gitedit/ai/LICENSE.drawio-mcp.txt`).
- Diagrams the AI writes carry `labelPerimeter=1`, `defaultLabelBackgroundColor=page` and `labelPlacement=auto`, which
  the bundled draw.io 32.6.1 draws: edge labels cut their line instead of sitting in a box, and connectors end below
  an icon's name. Older draw.io versions ignore the keys.
- The shim's `prepare` and `patch` use `createTemporaryGraph`, `Graph.normalizeModel`, `Graph.isLabelOutsideOnSide`,
  `updateEdgeParent`, `getBoundingBoxFromGeometry`, `isTransparentBounds`, `getCurrentCellStyle`, `getCellStyle`,
  `getLabel` and `layoutManager.setEnabled`; `checkModelXml` mirrors `updateEdgeParent`, and `mermaid.ts` the Mermaid
  converter's config reading and `getLayoutAlgorithm`. They join the draw.io internals the diagram AI flows must be
  checked against after a pin update (D-34). A missing one skips its step. `apps/e2e/tests/web/drawio-ai-shim.spec.ts`
  checks the shim, and the Mermaid ELK selector, against the bundled draw.io.
- Cancelling a chat does not stop a draw.io call that already runs: no tool host call takes an `AbortSignal` yet (an
  older gap that covers every tool), so the time limits bound them.
- An update of the references can fail on purpose: an edit that no longer matches upstream, a reference over 58,000
  characters, or (in the tests) a `create_diagram` description over 2,048 characters once the essentials grow.
