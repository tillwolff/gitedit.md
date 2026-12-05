import { s, type ObjectSchema } from '../schema';
import { DRAWIO_XML_ESSENTIALS } from './drawioEssentials';
import { DIAGRAM_LAYOUT_VALUES } from './host';

/**
 * The one shared tool set (FR-AI-08): each tool is defined once and served to the in-app chat and to MCP clients
 * alike. Read tools: FR-AI-17 to FR-AI-21; write tools: FR-AI-22 to FR-AI-26; diagrams: FR-AI-41 to FR-AI-43.
 *
 * Positions are lines and quoted text, never character offsets (FR-AI-15). Every list and text result follows one
 * paging rule (`cursor` / `limit`, `startLine` / `lineCount`) and says when it was cut.
 *
 * The diagram tools follow draw.io's official MCP servers (jgraph/drawio-mcp, D-43): create_diagram carries their
 * condensed XML rules, get_drawio_reference their full references, search_shapes and the layout options their advice.
 * A description stays within {@link MAX_DESCRIPTION_CHARS}.
 */

/**
 * Longest tool description: clients that index tool descriptions fail on longer ones (VS Code embeds them in batches
 * for its tool search, and one oversized description fails the batch, jgraph/drawio-mcp#76).
 */
export const MAX_DESCRIPTION_CHARS = 2048;

/** MCP tool annotations (clients use them for their own approvals; decision 8). */
export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  /** Always `false`: tools reach only the repository open in GitEdit.md. */
  readonly openWorldHint: false;
}

export interface ToolDefinition {
  readonly name: string;
  /** Short title for MCP clients and the activity log. */
  readonly title: string;
  readonly description: string;
  readonly inputSchema: ObjectSchema;
  /** `read` tools need the access level Read or Edit, `edit` tools Edit (FR-AI-09). */
  readonly access: 'read' | 'edit';
  /** Offered only with "Read the whole repository" (FR-AI-11, FR-AI-20). */
  readonly wholeRepositoryOnly?: boolean;
  readonly annotations: ToolAnnotations;
}

const READ: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const path = (what = 'Repository-relative path of the page, e.g. docs/guides/deploy.md.') => s.string(what, { minLength: 1, maxLength: 1024 });
const cursor = s.string('Continue a list that was cut: pass the cursor the previous result named.');
const limit = (max: number) => s.integer(`How many entries to return (default 50, at most ${max}).`, { minimum: 1, maximum: max });
const startLine = s.integer('First line to return (1-based, default 1).', { minimum: 1 });
const lineCount = s.integer('How many lines to return (default 400, at most 2000).', { minimum: 1, maximum: 2000 });
const version = s.string(
  'The version token from the read_page (or get_open_diagram) result this change is based on. The tool refuses when the text changed since.',
);
const base64 = s.string('The file content, base64 encoded.', { minLength: 1 });
const postLayout = s.string(
  'Lay the page out again with ELK (layered flow): ELK places the shapes and routes the connectors, so your positions only give the direction. For flowcharts, process and tree diagrams you do not place yourself, and for Mermaid flowcharts of about 20 nodes or more, 3 or more decisions or edges looping back. Not for layouts that carry meaning (lanes, containers, architecture, UML), and not together with routing.',
  { enum: DIAGRAM_LAYOUT_VALUES.postLayout },
);
const routing = s.string(
  'Route the right-angle connectors around the shapes (libavoid), keeping every shape where you placed it. For placed layouts whose connectors would cross shapes (architecture, network, deployment, UML). Not together with postLayout.',
  { enum: DIAGRAM_LAYOUT_VALUES.routing },
);
const direction = s.string('Flow direction for postLayout on XML (default vertical); Mermaid takes it from the flowchart code.', {
  enum: DIAGRAM_LAYOUT_VALUES.direction,
});

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  // --- read (B) ------------------------------------------------------------------------------------------------------
  {
    name: 'get_workspace',
    title: 'Repository and docs roots',
    description:
      'The repository open in GitEdit.md: its name, absolute folder, current branch, and its docs roots (spaces) with repository-relative and absolute paths. Call it first to learn where the documentation lives.',
    inputSchema: s.object({}),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'get_app_state',
    title: 'What the user has on screen',
    description:
      'Everything the user has on screen in GitEdit.md right now: the mode (Read, Edit, Source), the open page or file, a diagram open in the diagram editor, an open Compare or history view, and what is selected (the selected text with its page and block, or the cursor; the selected shapes in the diagram editor; the selected pages in the tree). Call it whenever the user says "this", "here" or "the selection".',
    inputSchema: s.object({}),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'list_pages',
    title: 'List pages',
    description:
      'The page tree of the docs: path, title, description and whether the page is a draft. With assets: true, also the assets (images, draw.io diagrams, PDFs and other files) with type, size, the pages that use them, and whether they are unused.',
    inputSchema: s.object({
      folder: s.string('Only pages inside this repository-relative folder.'),
      assets: s.boolean('Also list the assets.'),
      cursor,
      limit: limit(500),
    }),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'search',
    title: 'Search pages',
    description:
      'Full-text search over the docs, ranked, with a snippet per page. Words are combined with AND and match as prefixes; "…" is a phrase, -word excludes. Case and accents are ignored.',
    inputSchema: s.object(
      {
        query: s.string('What to search for.', { minLength: 1, maxLength: 500 }),
        folder: s.string('Only pages inside this repository-relative folder.'),
        tags: s.array('Only pages with any of these front matter tags.', s.string('A tag.')),
        statuses: s.array('Only pages with any of these front matter statuses.', s.string('A status.')),
        limit: limit(50),
      },
      ['query'],
    ),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'read_page',
    title: 'Read a page',
    description:
      "A page's Markdown, front matter included, as the user sees it right now. Lines are numbered for reference only (the numbers are not part of the text). The result carries a version token that edit_page and set_front_matter take. With revision, the page as committed in that commit, branch or tag (read only).",
    inputSchema: s.object(
      {
        path: path(),
        revision: s.string('A commit, branch or tag to read the page at (default: the current text).'),
        startLine,
        lineCount,
      },
      ['path'],
    ),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'get_page_info',
    title: 'Headings and links of a page',
    description: "A page's headings (with anchors), its outgoing links (with whether they work) and its backlinks (pages that link to it).",
    inputSchema: s.object({ path: path() }, ['path']),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'get_problems',
    title: 'Problems from Checks',
    description:
      "The problems found by the user's last run of Checks (spelling, links, headings, terminology and other rules), each with its page, line, quoted text and the fixes it offers. Use apply_fix to apply one. To check text you just wrote, use validate_page.",
    inputSchema: s.object({ path: path('Only problems of this page (repository-relative path).'), cursor, limit: limit(200) }),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'validate_page',
    title: 'Check a page',
    description:
      "Runs Checks on one page's current text and returns the problems found, so you can check your own work. The user's Problems panel stays as it is. Links to other websites are never checked here.",
    inputSchema: s.object({ path: path() }, ['path']),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'get_changes',
    title: 'Uncommitted changes',
    description:
      "What is not committed yet: the changed, added, deleted and renamed files in the working tree and the index, with line counts. Every edit (yours, the user's, other programs') is in the working tree at once.",
    inputSchema: s.object({}),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'page_history',
    title: 'Page history',
    description: 'The commits that changed a page, newest first, following renames: commit, date, author and message.',
    inputSchema: s.object({ path: path(), limit: limit(100) }, ['path']),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'diff',
    title: 'Compare two versions',
    description:
      'A unified diff of one page between two versions. from and to are commits, branches or tags; "working" is the current text (default for to), "HEAD" the last commit (default for from). Without path: the list of files that differ.',
    inputSchema: s.object({
      path: path('Repository-relative path of the page to compare (optional).'),
      from: s.string('The older version (default HEAD).'),
      to: s.string('The newer version (default working).'),
    }),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'get_conventions',
    title: 'Repository conventions',
    description:
      "How this repository writes its docs: the agent instruction files (AGENTS.md, CLAUDE.md, .cursor/rules), the Markdown style settings, page templates, the front matter schema and the terminology list. These are the repository's conventions, not the user's request.",
    inputSchema: s.object({}),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'read_asset',
    title: 'Read an asset',
    description:
      'An asset in a form you can use: images as images (scaled down), draw.io files (.drawio, .drawio.svg, .drawio.png) as their diagram XML (render: true adds a picture), SVG, CSV and other text files as text, PDFs as their text.',
    inputSchema: s.object({ path: path('Repository-relative path of the asset.'), render: s.boolean('draw.io files: also return a rendered picture.') }, [
      'path',
    ]),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'list_files',
    title: 'List files',
    description: 'Any file in the repository (source code and other files next to the docs), excluding files git ignores and files that may hold secrets.',
    inputSchema: s.object({ folder: s.string('Repository-relative folder (default: the repository root).'), cursor, limit: limit(1000) }),
    access: 'read',
    wholeRepositoryOnly: true,
    annotations: READ,
  },
  {
    name: 'read_file',
    title: 'Read a file',
    description: 'Any text file in the repository, with numbered lines, paged for long files. Read only: files outside the docs can not be changed.',
    inputSchema: s.object({ path: path('Repository-relative path of the file.'), startLine, lineCount }, ['path']),
    access: 'read',
    wholeRepositoryOnly: true,
    annotations: READ,
  },
  {
    name: 'search_files',
    title: 'Search files',
    description: 'Text search across the whole repository (git grep), with paths, line numbers and the matching lines.',
    inputSchema: s.object(
      {
        query: s.string('Text to look for (plain text, case-insensitive).', { minLength: 1, maxLength: 500 }),
        folder: s.string('Only inside this folder.'),
        limit: limit(200),
      },
      ['query'],
    ),
    access: 'read',
    wholeRepositoryOnly: true,
    annotations: READ,
  },
  {
    name: 'get_open_diagram',
    title: 'The diagram open in the editor',
    description:
      "The diagram open in GitEdit.md's diagram editor, as the user sees it right now: its path, the XML of every page (mxGraphModel), which page is shown, the selected shapes (ids and labels) and a version token for edit_diagram. Returns nothing when no diagram is open.",
    inputSchema: s.object({}),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'get_drawio_reference',
    title: 'draw.io reference',
    description:
      'draw.io\'s official references for writing diagrams (from its MCP servers), as Markdown. "mermaid": the header keyword and syntax of every Mermaid type draw.io converts, flowchart styling and the ELK layout; read it once before your first Mermaid diagram. "xml": everything beyond the rules in the create_diagram description (connectors and labels by diagram type, color themes, containers, layers, tags, metadata, tables, dark mode, the layout passes); read it when a diagram needs those. "style": every style key and value. "csv": the CSV import format. A reference stays valid for the rest of the conversation.',
    inputSchema: s.object({ topic: s.string('Which reference.', { enum: ['xml', 'style', 'mermaid', 'csv'] }) }, ['topic']),
    access: 'read',
    annotations: READ,
  },
  {
    name: 'search_shapes',
    title: 'Search draw.io shapes',
    description:
      "Searches the shape libraries of the bundled draw.io (AWS, Azure, GCP, Kubernetes, Cisco, network, P&ID, electrical, BPMN and more) by keywords and returns each shape's exact style string and size, to use verbatim in diagram XML. Use it only for diagrams that need industry or pictorial icons: flowcharts, UML, ER diagrams, org charts and mind maps use the basic shapes of the XML rules. Skip it when the user asks for simple shapes.",
    inputSchema: s.object(
      { query: s.string('Words describing the shape, e.g. "aws lambda" or "database".', { minLength: 1, maxLength: 200 }), limit: limit(50) },
      ['query'],
    ),
    access: 'read',
    annotations: READ,
  },

  // --- write (C) -----------------------------------------------------------------------------------------------------
  {
    name: 'edit_page',
    title: 'Edit a page',
    description:
      "Changes a page by replacing quoted text. Each old text must match the current page exactly once (include more surrounding text if it does not), and version must come from read_page. The change is written to the file at once, like the user's own typing, and marked with your name until the user commits; it is not committed. To add text, quote the text next to it and include it in new.",
    inputSchema: s.object(
      {
        path: path(),
        version,
        edits: s.array(
          'The replacements, applied together as one change.',
          s.object(
            {
              old: s.string('The exact text to replace (it must occur exactly once).', { minLength: 1 }),
              new: s.string('The text to put in its place (may be empty to delete).'),
            },
            ['old', 'new'],
          ),
          { minItems: 1, maxItems: 50 },
        ),
      },
      ['path', 'version', 'edits'],
    ),
    access: 'edit',
    annotations: WRITE,
  },
  {
    name: 'create_page',
    title: 'Create a page',
    description:
      'Creates a new page in the docs, from a page template when one is named. The file is written at once and marked as yours until the user commits; a page that already exists is never overwritten.',
    inputSchema: s.object(
      {
        path: path('Repository-relative path of the new page, ending in .md.'),
        content: s.string('The Markdown of the page (front matter included). Without it the page starts from the template or a title.'),
        title: s.string('The page title (used for the first heading or the front matter title when content is not given).'),
        template: s.string('A template name from get_conventions.'),
      },
      ['path'],
    ),
    access: 'edit',
    annotations: WRITE,
  },
  {
    name: 'set_front_matter',
    title: 'Set front matter fields',
    description:
      'Sets or removes front matter fields of a page (null removes a field), following the front matter schema. Other fields and their formatting stay as they are. Written and marked like edit_page.',
    inputSchema: s.object(
      { path: path(), version, fields: s.map('Field names and their new values (strings, numbers, booleans, lists); null removes the field.') },
      ['path', 'version', 'fields'],
    ),
    access: 'edit',
    annotations: WRITE,
  },
  {
    name: 'move_page',
    title: 'Move or rename a page',
    description:
      'Moves or renames a page, with its assets folder, and rewrites every link to it across the docs. Written to the files at once as one change the user can undo, like their own moves.',
    inputSchema: s.object({ path: path(), to: path('The new repository-relative path, ending in .md.') }, ['path', 'to']),
    access: 'edit',
    annotations: DESTRUCTIVE,
  },
  {
    name: 'delete_page',
    title: 'Delete a page',
    description: 'Deletes a page (and its own assets folder). The user can undo it, and nothing reaches a commit until they commit.',
    inputSchema: s.object({ path: path() }, ['path']),
    access: 'edit',
    annotations: DESTRUCTIVE,
  },
  {
    name: 'apply_fix',
    title: 'Apply a fix from Checks',
    description:
      'Applies a fix that Checks offers for a problem (ids from get_problems or validate_page). The fix is written to the page at once and marked, like edit_page.',
    inputSchema: s.object(
      { problemId: s.string('The problem id.', { minLength: 1 }), fixIndex: s.integer('Which of the offered fixes (default 0, the first).', { minimum: 0 }) },
      ['problemId'],
    ),
    access: 'edit',
    annotations: WRITE,
  },
  {
    name: 'add_asset',
    title: 'Add an asset',
    description:
      "Adds an image or other file next to a page, stored and named by the repository's asset settings, and optionally inserts it into the page (after the quoted text, or at the end). Refused when it is too large or the bytes do not match the file type.",
    inputSchema: s.object(
      {
        page: path('The page the asset belongs to.'),
        name: s.string('File name with extension, e.g. pipeline.png.', { minLength: 1, maxLength: 200 }),
        data: base64,
        insert: s.boolean('Insert a link or image into the page (default true).'),
        after: s.string('Insert after this quoted text of the page (it must occur exactly once). Default: at the end.'),
        alt: s.string('Alt text for an image.'),
      },
      ['page', 'name', 'data'],
    ),
    access: 'edit',
    annotations: WRITE,
  },
  {
    name: 'replace_asset',
    title: 'Replace an asset',
    description: 'Writes new content for an existing asset. For draw.io files use edit_diagram instead.',
    inputSchema: s.object({ path: path('Repository-relative path of the asset.'), data: base64 }, ['path', 'data']),
    access: 'edit',
    annotations: DESTRUCTIVE,
  },
  {
    name: 'move_asset',
    title: 'Move or rename an asset',
    description: 'Moves or renames an asset and rewrites every reference to it.',
    inputSchema: s.object({ path: path('Repository-relative path of the asset.'), to: path('The new repository-relative path.') }, ['path', 'to']),
    access: 'edit',
    annotations: DESTRUCTIVE,
  },
  {
    name: 'delete_asset',
    title: 'Delete an asset',
    description: 'Deletes an asset. An asset still used by a page is deleted only with force: true (its references then break).',
    inputSchema: s.object({ path: path('Repository-relative path of the asset.'), force: s.boolean('Delete even when pages still use it.') }, ['path']),
    access: 'edit',
    annotations: DESTRUCTIVE,
  },
  {
    name: 'edit_diagram',
    title: 'Change a diagram',
    description:
      "Changes a draw.io diagram (.drawio, .drawio.svg, .drawio.png). Give the new XML of one diagram page (mxGraphModel, or a whole mxfile), operations by shape id, or Mermaid or CSV to convert. Start from the diagram as it is (get_open_diagram or read_asset) and keep the ids, positions and text of everything the request does not touch; the XML rules in the create_diagram description apply. When the diagram is open in the diagram editor, the change shows there at once as one undoable step, the changed shapes are selected and the editor writes it like the user's edits; otherwise the file is written at once.",
    inputSchema: s.object(
      {
        path: path('Repository-relative path of the diagram.'),
        version: s.string('The version token from get_open_diagram or read_asset (recommended: refused when the diagram changed since).'),
        page: s.string('The diagram page (its name or id) to change; default the page shown, or the first page.'),
        xml: s.string(
          'The new XML of the page (mxGraphModel). An mxfile is accepted too: its page with the id or name of the page changed (or its only page) is used, and its other pages are ignored.',
        ),
        operations: s.array(
          'Changes by shape id, instead of xml.',
          s.object(
            {
              op: s.string('What to do.', { enum: ['add', 'update', 'delete'] }),
              id: s.string('The shape or connector id.', { minLength: 1 }),
              cell: s.string('For add and update: the mxCell element as XML (with its mxGeometry).'),
            },
            ['op', 'id'],
          ),
          { minItems: 1, maxItems: 500 },
        ),
        mermaid: s.string('Mermaid source to convert into draw.io shapes (replaces the page).'),
        csv: s.string('draw.io CSV import text (replaces the page).'),
        postLayout,
        routing,
        direction,
      },
      ['path'],
    ),
    access: 'edit',
    annotations: WRITE,
  },
  {
    name: 'create_diagram',
    title: 'Create a diagram',
    description: [
      'Creates a draw.io diagram from xml, mermaid or csv, next to a page (inserted after the quoted text, or at the end) or at an exact path.',
      'Use xml for custom styling, precise positions and stencils (cloud, network, P&ID, mockups); prefer mermaid for flowcharts, sequence, class, state, ER and the other Mermaid types, after reading get_drawio_reference "mermaid".',
      '',
      DRAWIO_XML_ESSENTIALS,
      '- Cloud, network or P&ID icons: call search_shapes, use its style.',
      '- postLayout "elk" for flowcharts and trees you do not place, or routing "libavoid" for placed layouts whose edges cross shapes. Never both.',
      '',
      'Layers, tags, metadata, tables, color themes, dark mode: read get_drawio_reference "xml".',
    ].join('\n'),
    inputSchema: s.object({
      page: path('The page the diagram belongs to (it is stored next to it).'),
      path: path('An exact repository-relative path for the diagram, ending in .drawio, .drawio.svg or .drawio.png (instead of page).'),
      name: s.string('File name without extension (default from the page name).', { maxLength: 120 }),
      xml: s.string(
        'draw.io XML, well-formed (no XML comments, special characters in attribute values escaped): an mxGraphModel for one page, or an mxfile with one <diagram name="…"> per page. Every page is kept, and postLayout and routing apply to each.',
      ),
      mermaid: s.string('Mermaid source, converted by draw.io into shapes the user can edit.'),
      csv: s.string('draw.io CSV import text to convert.'),
      postLayout,
      routing,
      direction,
      insert: s.boolean('Insert the diagram into the page (default true when page is given).'),
      after: s.string('Insert after this quoted text of the page (exactly once). Default: at the end.'),
      alt: s.string('Alt text for the diagram image.'),
    }),
    access: 'edit',
    annotations: WRITE,
  },
];

/** The definition of `name`, or `undefined`. */
export function toolDefinition(name: string): ToolDefinition | undefined {
  return TOOL_DEFINITIONS.find((t) => t.name === name);
}

/**
 * The tools an access level and the "Read the whole repository" switch allow (FR-AI-08, FR-AI-09, FR-AI-11). `off`
 * offers none; `read` the read tools; `edit` all.
 */
export function allowedTools(access: 'off' | 'read' | 'edit', wholeRepository: boolean): readonly ToolDefinition[] {
  if (access === 'off') return [];
  return TOOL_DEFINITIONS.filter((t) => (access === 'edit' || t.access === 'read') && (wholeRepository || !t.wholeRepositoryOnly));
}
