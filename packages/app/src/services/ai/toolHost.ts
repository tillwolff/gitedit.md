import { basename, dirname, GitEditError, isGitEditError, isInside, type RelPath } from '@gitedit/platform';
import {
  callerName,
  DIAGRAM_LAYOUT_VALUES,
  remoteImageUrls,
  unifiedDiff,
  type AiCaller,
  type AiToolHost,
  type AppStateInfo,
  type AssetContent,
  type AssetEntry,
  type ChangesInfo,
  type ConventionsInfo,
  type DiagramChange,
  type DiagramEditOutcome,
  type DiagramLayout,
  type DiagramSource,
  type DiffInfo,
  type HistoryEntry,
  type OpenDiagramInfo,
  type PageEntry,
  type PageInfo,
  type ProblemInfo,
  type ProblemsInfo,
} from '@gitedit/ai';
import {
  applyCellOperations,
  checkModelXml,
  diagramModelPages,
  diagramImagePageId,
  diagramVersion,
  diffModelCells,
  findDiagramPage,
  hasDiagramXml,
  isFlowchartSource,
  isMermaidSource,
  leakedArguments,
  mermaidDiagramType,
  modelCellIndex,
  modelPagesFromInput,
  mxfileOf,
  pageForTarget,
  replaceDiagramPage,
  selectsElkLayout,
  withElkLayout,
  type DiagramFormat,
  type DiagramPageRef,
  type ModelCellIndex,
} from '@gitedit/drawio';
import { checksFileTooLarge, parseChecksConfig, type Problem } from '@gitedit/checks';
import { createSlugger, parseTree } from '@gitedit/markdown';
import type { AiDiagramEditorHandle, AiDiagramPage, AppServices, AppliedEditView, EditPlanView, RepoPath, RevisionSpec, TreeSnapshot } from '../types';
import type { AiEnvironment } from './env';

/**
 * The AI tool host (FR-AI-17 to FR-AI-26, FR-AI-41): the tools of `@gitedit/ai` over the app's services, the same in
 * the mock and the real shell. `runTool` has applied the access level, the input schema and the scope policy before
 * any call; this module does the work and keeps AI edits behaving like the user's own (FR-AI-22, D-36):
 *
 * - Text edits go through the page's edit session (`PageEditSession.applyAiEdit`): one undoable change, checked against
 *   the text the agent read, marked with the caller's name until the user commits (FR-AI-27) and written to the file at
 *   once. A page that is not open is opened for the edit and closed again, which writes it; an open page keeps its
 *   editor (sessions count their holders).
 * - Moves, renames, deletes and assets are workspace edits, written at once and undoable like the user's own.
 * - Diagrams change live in the open diagram editor (one undo step, which the editor writes) or are written as the
 *   editor writes them. What the agent sends is prepared the way draw.io's official MCP servers prepare a diagram
 *   (D-43, `inputPages` and `preparedPage` below).
 */

/** What the tool host needs besides the services. */
export interface ToolHostDeps {
  readonly services: () => Omit<AppServices, 'ai'>;
  readonly env: AiEnvironment;
  /** What the user has on screen (FR-AI-21). */
  readonly appState: () => Promise<AppStateInfo>;
  /** The diagram editor while it is open (FR-AI-41). */
  readonly diagram: () => AiDiagramEditorHandle | null;
  /** Remote image addresses an AI edit added (FR-AI-13). */
  readonly noteImages: (urls: readonly string[], by: string) => void;
  /**
   * A workspace edit a tool applied, once its pages took it (FR-AI-24: the app follows a page it moved), with the page
   * tree from before it (what a folder without README.md held, which the edit may have emptied).
   */
  readonly applied?: (plan: EditPlanView, applied: AppliedEditView, tree: TreeSnapshot | null) => void;
}

/** Cell operations of `edit_diagram`. */
type CellOperations = NonNullable<Extract<DiagramChange, { operations: unknown }>['operations']>;

/** One page of what the agent sent: its id and name in an `mxfile` (`null` otherwise), and what it is made of. */
interface InputPage {
  readonly ref: DiagramPageRef | null;
  readonly source: { readonly model: string } | { readonly mermaid: string } | { readonly csv: string } | { readonly operations: CellOperations };
}

/**
 * What the agent sent for a diagram, read into pages (D-43), with the layout to use (the arguments, and those it wrote
 * after its XML), what the repair fixed and what the agent should know about how its input was used.
 */
interface InputPages {
  readonly pages: readonly InputPage[];
  readonly layout: DiagramLayout;
  readonly repaired: string[];
  readonly notes: string[];
}

/** The page an edit changes, with its cells indexed once for every diff of the edit. */
interface BasePage {
  readonly xml: string;
  /** The cells `next` adds, changes or removes against this page (the last result is kept: a page is often diffed twice). */
  readonly diff: (next: string) => ReturnType<typeof diffModelCells>;
}

/** What a diagram tool reports about the agent's input: each repair once, and the notes. */
function inputReport(input: InputPages): { readonly repaired: string[]; readonly notes: string[] } {
  return { repaired: [...new Set(input.repaired)], notes: input.notes };
}

/** Most pages one `create_diagram` writes. */
const MAX_NEW_PAGES = 50;

/** Largest file `add_asset` / `replace_asset` accept. */
export const MAX_ASSET_BYTES = 20 * 1024 * 1024;
/** Longest side of an image sent to a model. */
const IMAGE_SIDE = 1568;

export function createToolHost(deps: ToolHostDeps): AiToolHost {
  const svc = deps.services;
  const env = deps.env;
  /**
   * Diagram pages by the version token the agent was given (edit_diagram compares against what it read), with the page
   * the open editor showed then (an edit without a page changes that one, even when the user switched pages since). The
   * page shown is part of the token, so a read by another caller (the chat and every MCP client share this host) with
   * another page shown never changes what an earlier token stands for. A token of the open diagram therefore never
   * matches the file: after the editor closed, the agent reads the file again.
   */
  const diagramReads = new Map<string, { readonly version: string; readonly pages: readonly AiDiagramPage[]; readonly shown: string | null }>();
  const remember = (pages: readonly AiDiagramPage[], shown: string | null = null): string => {
    const version = diagramVersion(pages);
    const token = shown === null ? version : diagramVersion([{ id: version, xml: `\u0002shown ${shown}` }]);
    // Reads of the same pages share one copy of them.
    const same = [...diagramReads.values()].find((r) => r.version === version);
    diagramReads.delete(token);
    diagramReads.set(token, { version, pages: same?.pages ?? pages, shown });
    while (diagramReads.size > 20) diagramReads.delete(diagramReads.keys().next().value!);
    return token;
  };

  const repo = () => {
    const r = svc().repositories.current.get();
    if (!r) throw new GitEditError('NO_REPOSITORY', 'No repository is open in GitEdit.md.');
    return r;
  };
  const tree = () => svc().workspace.tree.get();
  const titleOf = (path: RelPath): string => {
    const t = tree();
    if (t) for (const n of t.nodes.values()) if (n.pagePath === path) return n.title;
    return basename(path).replace(/\.(md|markdown)$/i, '');
  };
  const isPage = (path: RelPath) => /\.(md|markdown)$/i.test(path);
  /**
   * The folder whose page `path` is (`docs/runbooks/README.md`, FR-TREE-07), with the other pages and files in it, or
   * `null` for any other path. The workspace edits read a folder page's file as its folder: deleting or moving it deletes
   * or moves everything in the folder, which the agent never named. The page's own assets (`runbooks.assets/`) are not
   * others: they go with the page, as a leaf page's do.
   */
  const folderPageOf = (path: RelPath): { readonly folder: RelPath; readonly others: readonly RelPath[] } | null => {
    const t = tree();
    if (!t) return null;
    const n = [...t.nodes.values()].find((x) => x.pagePath === path && x.kind === 'folderPage');
    if (!n) return null;
    const folder = n.id === t.rootId ? t.docsRoot : n.path;
    const others = new Set<RelPath>();
    for (const x of t.nodes.values()) {
      const file = x.pagePath ?? (x.kind === 'asset' && x.ownerPage !== path ? x.path : null);
      if (file && file !== path && isInside(file, folder)) others.add(file);
    }
    return { folder, others: [...others].sort() };
  };
  /**
   * Everything deleting the folder page `path` would delete besides the page and its own assets: the tree's pages and
   * assets of the folder (`folderPageOf`), and every other file on disk in it, which the workspace delete takes too
   * although the page tree does not show it (an API spec, code files, AGENTS.md, files outside `include`). The folder's
   * own order file goes with it. `files` are those the listing shows (`runTool` names only those AI may read); files
   * git ignores are not listed to AI, so the files on disk the listing leaves out are only counted (`hidden`, FR-AI-11).
   */
  const sectionFiles = async (
    path: RelPath,
    section: { readonly folder: RelPath; readonly others: readonly RelPath[] },
  ): Promise<{ readonly files: readonly RelPath[]; readonly hidden: number }> => {
    const t = tree();
    const own = t ? [...t.nodes.values()].filter((x) => x.kind === 'assetFolder' && x.ownerPage === path).map((x) => x.path) : [];
    const goesWith = (file: RelPath) => file === path || file === `${section.folder}/.order` || own.some((a) => isInside(file, a));
    const others = new Set(section.others);
    const [listedFiles, onDisk] = await Promise.all([env.files.listFiles(section.folder), env.files.filesOnDisk(section.folder)]);
    for (const { path: file } of listedFiles) if (!goesWith(file)) others.add(file);
    // The workspace delete walks the disk: a file git ignores (a `.env`, a build folder) would go with the folder.
    const hidden = onDisk.filter((file) => !goesWith(file) && !others.has(file)).length;
    return { files: [...others].sort(), hidden };
  };
  /** The page's current text: the open editor's (the file plus at most the last moment's change), else the file's (FR-AI-17). */
  const currentText = async (path: RelPath) => {
    // Only by its own path, and not when git ignores it: a link or junction must not lead to another file (FR-AI-11).
    await env.files.checkPath(path);
    return svc().pages.markdown(path);
  };
  /** A diagram for AI, with the same checks as a page (FR-AI-11). */
  const diagramFor = async (path: RelPath) => {
    await env.files.checkPath(path);
    return svc().diagrams.open(path);
  };

  const conflicted = (path: RelPath): boolean =>
    svc()
      .merge.session.get()
      ?.conflictedPages.some((p) => p.path === path && p.resolved < p.total) ?? false;

  async function editPage(
    path: RelPath,
    edits: readonly { from: number; to: number; insert: string }[],
    o: { expectText: string; caller: AiCaller; created?: boolean },
  ): Promise<void> {
    if (conflicted(path))
      throw new GitEditError('MERGE_CONFLICT', `${path} has merge conflicts. The user resolves them on the Merge screen; AI can not change it until then.`);
    const by = callerName(o.caller);
    // D-36: written like the user's edits. An open page's editor takes the edit (one more holder of its session); a page
    // that is not open is opened for it, and closing the session writes it. Nothing is held after the call.
    const session = await svc().pages.openEditor(path);
    try {
      if (!session.applyAiEdit) throw new GitEditError('UNSUPPORTED', 'This page can not take AI edits.');
      // Nothing is written to a page deleted on disk until the user puts it back in its open editor.
      if (session.state.get().deleted)
        throw new GitEditError('NOT_FOUND', `${path} was deleted on disk. It is still open in GitEdit.md, where the user can put it back.`, {
          details: { path },
        });
      session.applyAiEdit(edits, { by, expect: o.expectText, ...(o.created ? { created: true } : {}) });
      const before = new Set(remoteImageUrls(o.expectText));
      const added = edits.flatMap((e) => remoteImageUrls(e.insert)).filter((u) => !before.has(u));
      if (added.length) deps.noteImages(added, by);
      // Written now, so the agent hears when the file could not be written (the change stays in an open editor):
      // `flush` rejects when the file does not have the text (a failed write, deleted or replaced on disk meanwhile).
      try {
        await session.flush();
      } catch (err) {
        if (!isGitEditError(err)) throw err;
        throw new GitEditError(err.code, `${path} could not be written: ${err.message}`, { details: { path } });
      }
    } finally {
      await session.close();
    }
  }

  /**
   * Plans and applies a workspace edit; `check` sees the plan first and refuses it by throwing (nothing is written).
   * With `by`, the pages the plan changes are opened for it, so what it writes there (the links a move rewrites) is
   * marked as that caller's change, like its own edits (FR-AI-27).
   */
  async function applyPlan(
    request: Parameters<AppServices['workspace']['plan']>[0],
    check?: (plan: Awaited<ReturnType<AppServices['workspace']['plan']>>) => void,
    by?: string,
  ) {
    const ws = svc().workspace;
    const plan = await ws.plan(request);
    const opened: Awaited<ReturnType<AppServices['pages']['openEditor']>>[] = [];
    let applied: AppliedEditView;
    let before: TreeSnapshot | null = null;
    try {
      check?.(plan);
      if (by)
        for (const f of plan.files) {
          const page = f.change === 'edit' ? f.path : f.change === 'move' ? (f.from ?? null) : null;
          // A page that can not be opened (not text) gets the plan's edits unmarked, as before.
          const session =
            page && isPage(page)
              ? await svc()
                  .pages.openEditor(page)
                  .catch(() => null)
              : null;
          if (session) opened.push(session);
        }
      before = tree();
      applied = await ws.apply(plan.id, by ? { by } : undefined);
    } catch (err) {
      await ws.discardPlan(plan.id).catch(() => {});
      throw err;
    } finally {
      for (const session of opened) await session.close().catch(() => {});
    }
    deps.applied?.(plan, applied, before);
    return { plan, applied };
  }

  /** Moves and renames a page or asset to `to` (a move, then a rename when the name changes). */
  async function moveTo(path: RelPath, to: RelPath, caller: AiCaller): Promise<{ linksRewritten: number; files: number }> {
    const by = callerName(caller);
    if (path === to) return { linksRewritten: 0, files: 0 };
    let current = path;
    let links = 0;
    let files = 0;
    if (dirname(path) !== dirname(to)) {
      const r = await applyPlan({ kind: 'move', source: path, targetFolder: dirname(to) }, undefined, by);
      links += r.plan.summary.linksRewritten;
      files += r.plan.summary.files;
      current = r.applied.resultPath ?? `${dirname(to) ? `${dirname(to)}/` : ''}${basename(path)}`;
    }
    if (basename(current) !== basename(to)) {
      const r = await applyPlan({ kind: 'rename', target: current, newFileName: basename(to), renameFile: true }, undefined, by);
      links += r.plan.summary.linksRewritten;
      files += r.plan.summary.files;
    }
    return { linksRewritten: links, files };
  }

  /** The layout passes asked for (FR-AI-26): ELK first, then libavoid edge routing. */
  async function laidOut(model: string, layout: DiagramLayout): Promise<string> {
    const specs: string[] = [];
    if (layout.postLayout === 'elk') specs.push(layout.direction === 'horizontal' ? 'horizontalFlow' : 'verticalFlow');
    if (layout.routing === 'libavoid') specs.push('libavoid');
    return specs.length ? env.drawio.layout(model, specs) : model;
  }

  /**
   * What the agent sent, read into pages (FR-AI-26, D-43): Mermaid passed as `xml` (no draw.io XML in it, a Mermaid
   * diagram type), or draw.io XML passed as `mermaid` (no Mermaid diagram type), is used as what it is and the agent is
   * told, as drawio-mcp does; XML is repaired, an `mxfile` gives every page with its id and name, and layout arguments
   * the model wrote after the diagram are used when the call did not pass them.
   */
  async function inputPages(source: DiagramSource | { readonly operations: CellOperations }, asked: DiagramLayout | undefined): Promise<InputPages> {
    const repaired: string[] = [];
    const notes: string[] = [];
    let layout: DiagramLayout = asked ?? {};
    if ('operations' in source) return { pages: [{ ref: null, source }], layout, repaired, notes };
    let src: DiagramSource = source;
    if ('xml' in src && !hasDiagramXml(src.xml) && isMermaidSource(src.xml)) {
      src = { mermaid: src.xml };
      notes.push('The xml argument held Mermaid, so it was drawn as Mermaid. Pass Mermaid as mermaid.');
    } else if ('mermaid' in src && !isMermaidSource(src.mermaid) && hasDiagramXml(src.mermaid)) {
      src = { xml: src.mermaid };
      notes.push('The mermaid argument held draw.io XML, so it was used as XML. Pass draw.io XML as xml.');
    }
    if (!('xml' in src)) return { pages: [{ ref: null, source: src }], layout, repaired, notes };
    const input = await modelPagesFromInput(src.xml);
    repaired.push(...input.repairs);
    const leaked = leakedArguments(input.trailing, DIAGRAM_LAYOUT_VALUES);
    for (const key of Object.keys(DIAGRAM_LAYOUT_VALUES) as (keyof DiagramLayout)[]) {
      const value = leaked[key];
      if (value === undefined || layout[key] !== undefined) continue;
      layout = { ...layout, [key]: value };
      repaired.push(`used ${key}: ${value}, written after the diagram`);
    }
    const pages = input.pages.map((p) => ({ ref: input.file ? { id: p.id, name: p.name } : null, source: { model: p.xml } }));
    return { pages, layout, repaired, notes };
  }

  /**
   * draw.io's preparation of a page the agent wrote (D-43): its normalization and drawio-mcp's label passes, on `cells`
   * (every cell for `null`), in the open editor for a live edit and in the hidden instance otherwise. Best effort, like
   * drawio-mcp's: when it fails, or our checks refuse what it returns, the page is used as written. Two failures of
   * draw.io end the call: `CANCELLED` (the repository closed), and draw.io refusing the XML (`PARSE_ERROR`,
   * `INVALID_ARGUMENT`), which it would otherwise cut short wherever it went next.
   */
  async function drawioPrepared(xml: string, cells: readonly string[] | null, live: AiDiagramEditorHandle | null): Promise<string> {
    if (cells?.length === 0) return xml;
    let prepared: string;
    try {
      prepared = await (live ?? env.drawio).prepare(xml, cells);
    } catch (err) {
      if (isGitEditError(err) && (err.code === 'CANCELLED' || err.code === 'PARSE_ERROR' || err.code === 'INVALID_ARGUMENT')) throw err;
      env.onError(err);
      return xml;
    }
    if (prepared === xml) return xml;
    // What draw.io returns is checked too; a page our checks refuse after draw.io's passes (over the size limit, say) is
    // used as written, like any other failure of the preparation.
    try {
      return checkModelXml(prepared).xml;
    } catch (err) {
      env.onError(err);
      return xml;
    }
  }

  /**
   * One page's new model XML, prepared as draw.io's official MCP servers (jgraph/drawio-mcp) prepare a diagram
   * (FR-AI-26, D-43): Mermaid and CSV converted by draw.io (a Mermaid flowchart with `postLayout` gets draw.io's own
   * ELK layout through its source; another type, or a source that chose its own layout, keeps its layout and the agent
   * is told); XML and cell operations checked, then prepared by draw.io on the cells they add or change (`base`: the page
   * before the edit; `null` for a new page: every cell); then the layout passes, whose result is checked once more.
   * `PARSE_ERROR` names what is wrong.
   */
  async function preparedPage(page: InputPage, base: BasePage | null, live: AiDiagramEditorHandle | null, out: InputPages): Promise<string> {
    const src = page.source;
    let layout = out.layout;
    let model: string;
    if ('mermaid' in src || 'csv' in src) {
      let convertible = src;
      if ('mermaid' in src && layout.postLayout === 'elk') {
        let mermaid = src.mermaid;
        if (!isFlowchartSource(mermaid))
          out.notes.push(
            `postLayout applies to Mermaid flowcharts only, so it was not used for this diagram type (${mermaidDiagramType(mermaid) || 'unknown'}); draw.io laid it out with its own layout.`,
          );
        else {
          mermaid = withElkLayout(mermaid);
          if (!selectsElkLayout(mermaid))
            out.notes.push(
              'postLayout was not used: the Mermaid source chooses its own layout (config.layout or flowchart.defaultRenderer in its frontmatter or an init directive), and draw.io kept it. To lay it out with ELK, remove that setting or write layout: elk.',
            );
        }
        convertible = { mermaid };
        // draw.io lays out Mermaid while it converts it: no second layout pass.
        layout = layout.routing ? { routing: layout.routing } : {};
      }
      model = checkModelXml(await (live ?? env.drawio).convert(convertible)).xml;
    } else {
      if ('operations' in src && base === null) throw new GitEditError('INTERNAL', 'Cell operations need the page they change.');
      const written = 'operations' in src ? applyCellOperations(base!.xml, src.operations) : src.model;
      const checked = checkModelXml(written);
      out.repaired.push(...checked.repaired);
      const cells = base === null ? null : base.diff(checked.xml).changedIds;
      // ELK lays out the agent's copy of the whole page, each edge in its parent's frame: prepare that copy fully first
      // (edges moved to their common ancestors, as for a closed file), not as the open editor prepares a live edit.
      model = await drawioPrepared(checked.xml, cells, layout.postLayout === 'elk' ? null : live);
    }
    // Every result above is checked already: only a layout pass makes new XML to check.
    const laid = await laidOut(model, layout);
    return laid === model ? model : checkModelXml(laid).xml;
  }

  /**
   * The input page an edit uses for `target` ({@link pageForTarget}): when the agent sent an `mxfile` with several
   * pages, the one with the target's id or name; the agent is told the others were not used.
   */
  function inputPageFor(input: InputPages, target: DiagramPageRef): InputPage {
    if (input.pages.length === 1) return input.pages[0]!;
    const pick = pageForTarget(
      input.pages.map((p) => ({ ...p.ref!, page: p })),
      target,
    );
    input.notes.push(`The mxfile held ${input.pages.length} pages; only page "${target.name}" was changed (edit_diagram changes one page per call).`);
    return pick.page;
  }

  /** A page as the base of an edit, its cell index built on first use. */
  function basePage(xml: string): BasePage {
    let index: ModelCellIndex | null = null;
    let last: { readonly next: string; readonly result: ReturnType<typeof diffModelCells> } | null = null;
    return {
      xml,
      diff: (next) => (last?.next === next ? last : (last = { next, result: diffModelCells((index ??= modelCellIndex(xml)), next) })).result,
    };
  }

  const host: AiToolHost = {
    async workspace() {
      const r = repo();
      const git = svc().git.state.get();
      const sep = r.absPath.includes('\\') ? '\\' : '/';
      const abs = (root: string) => (root ? `${r.absPath}${sep}${root.split('/').join(sep)}` : r.absPath);
      const spaces = r.spaces.length ? r.spaces : [{ name: 'Docs', root: r.docsRoot, label: '', active: true }];
      return {
        name: r.displayName,
        absPath: r.absPath,
        branch: git?.branch ?? null,
        docsRoots: spaces.map((s) => ({ name: s.name, root: s.root, absPath: abs(s.root), active: s.active })),
        merging: svc().merge.session.get() !== null,
      };
    },

    appState: () => deps.appState(),

    async listPages({ folder }) {
      const t = tree();
      if (!t) return [];
      const out: PageEntry[] = [];
      for (const n of t.nodes.values()) {
        if ((n.kind !== 'page' && n.kind !== 'folderPage') || !n.pagePath) continue;
        if (folder !== null && !isInside(n.pagePath, folder)) continue;
        out.push({
          path: n.pagePath,
          title: n.title,
          description: n.description,
          status: n.draft ? 'draft' : null,
          kind: n.kind,
        });
      }
      return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    },

    async listAssets({ folder }) {
      const t = tree();
      if (!t) return [];
      const assets = [...t.nodes.values()].filter((n) => n.kind === 'asset' && (folder === null || isInside(n.path, folder)));
      const out: AssetEntry[] = [];
      for (const n of assets.slice(0, 1000)) {
        const usedBy = await env.files.assetUsers(n.path).catch(() => []);
        out.push({ path: n.path, type: assetType(n.path), size: n.sizeBytes ?? 0, usedBy });
      }
      return out.sort((a, b) => (a.path < b.path ? -1 : 1));
    },

    async search(query, o) {
      const r = await svc().search.fullText(query, {
        filters: {
          ...(o.folder !== null ? { folder: o.folder } : {}),
          ...(o.tags.length ? { tags: o.tags } : {}),
          ...(o.statuses.length ? { statuses: o.statuses } : {}),
        },
        limit: o.limit,
      });
      return {
        total: r.total,
        indexing: r.indexing,
        hits: r.hits.map((h) => ({ path: h.path, title: h.title, heading: h.heading?.text ?? null, snippet: h.snippet })),
      };
    },

    async readPage(path, { revision }) {
      if (!isPage(path)) throw new GitEditError('INVALID_ARGUMENT', `${path} is not a page. Use read_asset for images, diagrams and other files.`);
      if (revision !== null) {
        const text = await env.files.revisionText(path, revision);
        if (text === null) throw new GitEditError('NOT_FOUND', `${path} does not exist at ${revision}.`);
        return { text, title: titleOf(path) };
      }
      return { text: await currentText(path), title: titleOf(path) };
    },

    async pageInfo(path) {
      if (!isPage(path)) throw new GitEditError('INVALID_ARGUMENT', `${path} is not a page.`);
      const text = await currentText(path);
      // First: the workspace worker reads the page's links in its parse worker, which refuses a page the Markdown parser
      // cannot read within its limits (R3-15, #186) before this thread parses it for its headings.
      const links = await env.files.pageLinks(path, text);
      const headings: PageInfo['headings'][number][] = [];
      const slugger = createSlugger();
      const visit = (node: { type: string; depth?: number; position?: { start: { line: number } }; children?: unknown[] }) => {
        if (node.type === 'heading') {
          const t = plainText(node);
          headings.push({ level: node.depth ?? 1, text: t, anchor: slugger.slug(t), line: node.position?.start.line ?? 0 });
          return;
        }
        for (const c of (node.children ?? []) as (typeof node)[]) visit(c);
      };
      visit(parseTree(text, true) as unknown as Parameters<typeof visit>[0]);
      return { title: titleOf(path), headings, links: links.links, backlinks: links.backlinks };
    },

    async problems({ path }) {
      const st = svc().checks.state.get();
      const list = st.problems.filter((p) => path === null || p.page === path);
      const info: ProblemsInfo = {
        lastRun: st.lastRun ? { finishedAt: st.lastRun.finishedAt, scope: scopeLabel(st.lastRun.scope) } : null,
        stale: st.stale,
        problems: list.map((p) => problemInfo(p, p.status === 'outdated')),
      };
      return info;
    },

    async validatePage(path) {
      if (!isPage(path)) throw new GitEditError('INVALID_ARGUMENT', `${path} is not a page.`);
      const text = await currentText(path);
      const problems = await env.files.checkText(path, text);
      return problems.map((p) => problemInfo(p, false));
    },

    async changes() {
      const c = svc().git.changes.get();
      const files: ChangesInfo['files'][number][] = [];
      if (c)
        for (const g of ['conflicted', 'staged', 'unstaged'] as const)
          for (const e of c.groups[g])
            files.push({
              path: e.path,
              oldPath: e.oldPath ?? null,
              status: g === 'conflicted' ? 'conflicted' : e.status,
              staged: g === 'staged',
              added: e.added ?? null,
              removed: e.removed ?? null,
            });
      return { files };
    },

    async pageHistory(path, limit) {
      const h = await svc().git.pageHistory(path, { limit });
      const out: HistoryEntry[] = [];
      for (const e of h.entries)
        if (e.kind === 'commit' && e.sha) out.push({ sha: e.sha, date: e.date ?? '', author: e.authorName ?? '', subject: e.subject, path: e.pathAtCommit });
      return out;
    },

    async diff({ path, from, to }): Promise<DiffInfo> {
      if (path !== null) {
        const read = async (rev: string) => (rev === 'working' ? currentText(path).catch(() => null) : env.files.revisionText(path, rev));
        const [a, b] = await Promise.all([read(from), read(to)]);
        if (a === null && b === null) throw new GitEditError('NOT_FOUND', `${path} exists in neither ${from} nor ${to}.`);
        return { kind: 'page', text: unifiedDiff(a ?? '', b ?? '', { path }) };
      }
      const compare = svc().compare;
      const session = await compare.open({ base: revSpec(from), compare: revSpec(to) });
      try {
        return { kind: 'files', files: session.files.map((f) => ({ path: f.path, status: f.status })) };
      } finally {
        await compare.close(session.id).catch(() => {});
      }
    },

    async conventions(): Promise<ConventionsInfo> {
      const cfg = svc().workspace.config.get();
      const t = tree();
      const agentFiles: { path: RelPath; text: string }[] = [];
      for (const f of t?.agentFiles ?? []) {
        const text = await readText(env, f.path).catch(() => null);
        if (text !== null) agentFiles.push({ path: f.path, text });
      }
      const checksJson = await readText(env, '.gitedit/checks.json').catch(() => null);
      // A file of more than a megabyte is not used by the checks (R3-9), and is not parsed here either.
      const terminology = checksJson !== null && !checksFileTooLarge(checksJson) ? parseChecksConfig(checksJson).config.terminology : [];
      const schema = await readText(env, '.gitedit/frontmatter.schema.json').catch(() => null);
      return {
        agentFiles,
        style: cfg
          ? {
              bullet: cfg.markdown.bullet,
              emphasis: cfg.markdown.emphasis,
              strong: cfg.markdown.strong,
              headingStyle: cfg.markdown.headingStyle,
              lineWrap: String(cfg.markdown.lineWrap),
            }
          : {},
        templates: await env.files.templates().catch(() => []),
        frontMatterSchema: schema,
        terminology: terminology.map((x) => ({ use: x.use, avoid: [...x.avoid] })),
        commitTemplate: cfg?.git.commitTemplate || null,
      };
    },

    async readAsset(path, { render }): Promise<AssetContent> {
      const lower = path.toLowerCase();
      if (/\.drawio(\.(svg|png))?$/.test(lower)) {
        const file = await diagramFor(path);
        const pages = await diagramModelPages(file.xml);
        const version = remember(pages);
        let image = null;
        if (render) {
          const svg = await svc()
            .diagrams.renderSvg(file.xml)
            .catch(() => null);
          image = svg ? await env.media.rasterizeSvg(svg, IMAGE_SIDE) : null;
        }
        return {
          kind: 'diagram',
          xml: pages.map((p) => `<!-- page "${p.name}" (id ${p.id}) -->\n${p.xml}`).join('\n'),
          version,
          pages: pages.map((p) => p.name),
          image,
        };
      }
      const bytes = await env.files.readFile(path);
      const mime = imageMime(lower);
      if (mime) {
        const image = await env.media.image(bytes, mime, IMAGE_SIDE);
        if (!image) return { kind: 'unsupported', size: bytes.length, type: mime };
        return { kind: 'image', image: { mediaType: image.mediaType, data: image.data }, width: image.width, height: image.height, size: bytes.length };
      }
      if (lower.endsWith('.pdf')) {
        const text = await env.media.pdfText(bytes);
        return text === null ? { kind: 'unsupported', size: bytes.length, type: 'PDF without readable text' } : { kind: 'text', text };
      }
      const text = decodeText(bytes);
      return text === null ? { kind: 'unsupported', size: bytes.length, type: extensionOf(path) || 'binary' } : { kind: 'text', text };
    },

    listFiles: ({ folder }) => env.files.listFiles(folder),

    async readFile(path) {
      const bytes = await env.files.readFile(path);
      const text = decodeText(bytes);
      return text === null ? { binary: true, size: bytes.length } : { text };
    },

    searchFiles: (query, o) => env.files.searchFiles(query, o),

    async openDiagram(): Promise<OpenDiagramInfo | null> {
      const h = deps.diagram();
      if (!h) return null;
      // The same checks as a diagram file (FR-AI-11): the editor shows whatever path the user opened.
      await env.files.checkPath(h.path);
      const d = await h.read();
      const version = remember(d.pages, d.currentPage);
      const current = d.pages.find((p) => p.id === d.currentPage);
      return { path: h.path, version, pages: d.pages, currentPage: current?.name ?? d.currentPage, selection: d.selection };
    },

    drawioReference: (topic) => env.drawio.reference(topic),
    searchShapes: (query, limit) => env.drawio.searchShapes(query, limit),

    // --- writes -----------------------------------------------------------------------------------------------------

    editPage,

    async createPage(path, content, o) {
      const folder = dirname(path);
      const title =
        titleFromMarkdown(content) ??
        basename(path)
          .replace(/\.(md|markdown)$/i, '')
          .replace(/[-_]+/g, ' ');
      const { applied } = await applyPlan({ kind: 'createPage', folder, title, fileName: basename(path) });
      const created = applied.resultPath ?? path;
      const text = await currentText(created);
      // Also when the new page has the content already (a title only): the whole page is the AI's change (FR-AI-27).
      await editPage(created, [{ from: 0, to: text.length, insert: content }], { expectText: text, caller: o.caller, created: true });
    },

    async pageTemplate(name) {
      const list = await env.files.templates();
      const lower = name.toLowerCase();
      const t = list.find((x) => x.name.toLowerCase() === lower || x.path === name || basename(x.path).toLowerCase() === lower);
      return t ? readText(env, t.path) : null;
    },

    async movePage(path, to, o) {
      if (!isPage(to)) throw new GitEditError('INVALID_ARGUMENT', 'The new path of a page must end in .md.');
      const section = folderPageOf(path);
      if (section) {
        const n = section.others.length;
        throw new GitEditError(
          'INVALID_ARGUMENT',
          `${path} is the page of the folder ${section.folder}/: moving or renaming it would move or rename the whole folder${n ? ` with ${n} other file(s) in it` : ''}, so move_page does not do it. To change the section's title, edit the page's first heading or its front matter title; the user can move or rename the folder in the page tree.`,
        );
      }
      return moveTo(path, to, o.caller);
    },

    async deletePage(path) {
      if (!isPage(path)) throw new GitEditError('INVALID_ARGUMENT', `${path} is not a page; use delete_asset for other files.`);
      const section = folderPageOf(path);
      const others = section ? await sectionFiles(path, section) : null;
      // `runTool` words the refusal: it names only the files AI may read (FR-AI-11).
      if (section && others && (others.files.length || others.hidden)) return { refused: { folder: section.folder, ...others } };
      const { plan } = await applyPlan({ kind: 'delete', targets: [path] });
      // The pages that link to the page, or show its images (also those of a section's own assets folder; FR-LINK-03).
      return { brokenLinks: [...new Set(plan.warnings.flatMap((w) => (w.code === 'broken-links' ? (w.paths ?? []) : [])))] };
    },

    async applyFix(problemId, fixIndex, o) {
      const p = svc()
        .checks.state.get()
        .problems.find((x) => x.id === problemId);
      if (!p) throw new GitEditError('NOT_FOUND', `There is no problem ${problemId}. get_problems or validate_page list the current ones.`);
      if (p.status === 'outdated')
        throw new GitEditError('CONFLICT', 'The text of this problem changed since Checks ran. Use validate_page to check the page again.');
      const fix = p.fixes[fixIndex];
      if (!fix) throw new GitEditError('INVALID_ARGUMENT', `Problem ${problemId} has no fix ${fixIndex}.`);
      o.allow?.(p.page);
      const text = await currentText(p.page);
      await editPage(p.page, fix.edits, { expectText: text, caller: o.caller });
      return { path: p.page };
    },

    async addAsset(page, file, o) {
      checkAssetBytes(file.name, file.bytes);
      const { plan } = await applyPlan(
        { kind: 'insertAsset', page, fileName: file.name, bytes: file.bytes, mime: mimeOf(file.name), pasted: false },
        (planned) => {
          if (planned.asset) o.allow?.(planned.asset.path);
        },
      );
      if (!plan.asset) throw new GitEditError('INTERNAL', 'The file could not be stored.');
      return { path: plan.asset.path, markdown: plan.asset.markdown, oversize: plan.asset.oversize };
    },

    async replaceAsset(path, bytes) {
      checkAssetBytes(path, bytes);
      await env.files.replaceFile(path, bytes);
    },

    async moveAsset(path, to, o) {
      if (folderPageOf(path)) throw new GitEditError('INVALID_ARGUMENT', `${path} is the page of a folder, not an asset.`);
      return { linksRewritten: (await moveTo(path, to, o.caller)).linksRewritten };
    },

    async deleteAsset(path) {
      if (folderPageOf(path)) throw new GitEditError('INVALID_ARGUMENT', `${path} is the page of a folder, not an asset; use delete_page.`);
      await applyPlan({ kind: 'delete', targets: [path] });
    },

    assetUsers: (path) => env.files.assetUsers(path),

    async editDiagram(path, change, o): Promise<DiagramEditOutcome> {
      const live = deps.diagram();
      const source = 'operations' in change ? { operations: change.operations } : sourceOf(change);
      if (live && live.path === path) {
        // As for the file below: a version read before the file became a link or was ignored changes nothing (FR-AI-11).
        await env.files.checkPath(path);
        if (!o.expectVersion)
          throw new GitEditError(
            'CONFLICT',
            `${path} is open in the diagram editor. Read it with get_open_diagram first and pass its version, so the user's own edits are kept.`,
          );
        const read = diagramReads.get(o.expectVersion);
        if (!read) throw new GitEditError('CONFLICT', 'That version of the open diagram is not known (any more). Read it again with get_open_diagram.');
        // Without a page: the page shown when the agent read the diagram, not the one shown now.
        const target = findDiagramPage(read.pages, change.page ?? read.shown ?? (await live.read()).currentPage);
        const input = await inputPages(source, change.layout);
        const xml = await preparedPage(inputPageFor(input, target), basePage(target.xml), live, input);
        const r = await live.patch({ pageId: target.id, base: target.xml, xml, by: callerName(o.caller) });
        const after = await live.read();
        return { applied: 'live', version: remember(after.pages, after.currentPage), changed: r.changed, removed: r.removed, ...inputReport(input) };
      }
      const file = await diagramFor(path);
      const pages = await diagramModelPages(file.xml);
      if (o.expectVersion && o.expectVersion !== diagramVersion(pages))
        throw new GitEditError('CONFLICT', `${path} changed since you read it. Read it again with read_asset.`);
      const page = findDiagramPage(pages, change.page);
      const input = await inputPages(source, change.layout);
      const before = basePage(page.xml);
      const xml = await preparedPage(inputPageFor(input, page), before, null, input);
      const counts = before.diff(xml);
      const next = replaceDiagramPage(file.xml, page.id, xml);
      // The page chosen for this file's image (F22) when it has one, else the export page.
      const chosen = diagramImagePageId(file.xml);
      const chosenIndex = chosen === null ? -1 : pages.findIndex((p) => p.id === chosen);
      const imagePage = chosenIndex >= 0 ? chosenIndex : imagePageOf(svc(), pages.length);
      const rendered = await env.drawio.render(next, file.format, imagePage);
      const saved = await svc().diagrams.save({
        path,
        xml: rendered.xml,
        ...(rendered.image !== undefined ? { image: rendered.image } : {}),
        imagePage,
        expectOid: file.oid,
      });
      // The version of the file as written (saving normalizes it), so the next edit can pass it; when the file changed
      // again in the meantime, the version of what this edit wrote, which the next edit finds out of date.
      const stored = await svc()
        .diagrams.open(path)
        .catch(() => null);
      const after = await diagramModelPages(stored?.oid === saved.oid ? stored.xml : rendered.xml);
      return { applied: 'file', version: remember(after), changed: counts.changed, removed: counts.removed, ...inputReport(input) };
    },

    async createDiagram(target, source, o) {
      const input = await inputPages(source, o.layout);
      if (input.pages.length > MAX_NEW_PAGES)
        throw new GitEditError('INVALID_ARGUMENT', `The mxfile has ${input.pages.length} pages, at most ${MAX_NEW_PAGES} can be created at once.`);
      // Every page the agent wrote is kept, with its id (unless missing or repeated) and name (FR-AI-26).
      const ids = new Set<string>();
      const pages: { id: string; name: string; xml: string }[] = [];
      for (const [i, p] of input.pages.entries()) {
        const xml = await preparedPage(p, null, null, input);
        const id = p.ref?.id && !ids.has(p.ref.id) ? p.ref.id : randomId();
        ids.add(id);
        pages.push({ id, name: p.ref?.name || `Page-${i + 1}`, xml });
      }
      const fileXml = mxfileOf(pages);
      const diagrams = svc().diagrams;
      const imagePage = imagePageOf(svc(), pages.length);
      const format = 'path' in target ? formatOf(target.path) : diagrams.defaultFormat();
      if (pages.length > 1)
        input.notes.push(
          `It has ${pages.length} pages (${pages.map((p) => `"${p.name}"`).join(', ')})${format === 'drawio' ? '' : `; its image shows "${pages[imagePage]!.name}"`}.`,
        );
      const result = inputReport(input);
      const rendered = await env.drawio.render(fileXml, format, imagePage);
      if ('path' in target) {
        const r = await diagrams.createAt({
          path: target.path,
          xml: rendered.xml,
          ...(rendered.image !== undefined ? { image: rendered.image } : {}),
          imagePage,
        });
        return { path: r.path, markdown: '', ...result };
      }
      const r = await diagrams.create({
        page: target.page,
        format,
        xml: rendered.xml,
        ...(rendered.image !== undefined ? { image: rendered.image } : {}),
        imagePage,
        ...(target.name ? { name: target.name } : {}),
        // The asset settings choose the folder: a place the caller may not write gets nothing, as add_asset (FR-AI-10).
        ...(o.allow ? { check: o.allow } : {}),
      });
      return { path: r.path, markdown: r.markdown, ...result };
    },
  };
  return host;
}

// --- helpers ------------------------------------------------------------------------------------------------------------

function sourceOf(change: DiagramChange): DiagramSource {
  if ('xml' in change) return { xml: change.xml };
  if ('mermaid' in change) return { mermaid: change.mermaid };
  if ('csv' in change) return { csv: change.csv };
  throw new GitEditError('INVALID_ARGUMENT', 'Give xml, operations, mermaid or csv.');
}

function plainText(node: { type: string; value?: unknown; children?: unknown[] }): string {
  if (typeof node.value === 'string' && (node.type === 'text' || node.type === 'inlineCode')) return node.value;
  return ((node.children ?? []) as (typeof node)[]).map(plainText).join('');
}

function titleFromMarkdown(md: string): string | null {
  const fm = /^---\n[\s\S]*?^title:\s*["']?(.+?)["']?\s*$[\s\S]*?^---$/m.exec(md);
  if (fm?.[1]) return fm[1];
  const h1 = /^#\s+(.+?)\s*#*\s*$/m.exec(md);
  return h1?.[1] ?? null;
}

function scopeLabel(scope: { readonly kind: string; readonly path?: string }): string {
  return scope.kind === 'page' ? `the page ${scope.path ?? ''}` : scope.kind === 'branch' ? 'the pages changed on this branch' : 'all pages';
}

function problemInfo(p: Problem, outdated: boolean): ProblemInfo {
  return {
    id: p.id,
    path: p.page,
    line: p.line,
    column: p.column,
    severity: p.severity,
    rule: p.rule,
    message: p.message,
    quote: p.quote.exact,
    fixes: p.fixes.map((f) => f.label),
    outdated,
  };
}

function revSpec(rev: string): RevisionSpec {
  const r = rev.trim();
  if (r === 'working' || r === 'worktree') return { kind: 'workingTree' };
  if (r === 'staged' || r === 'index' || r === ':') return { kind: 'staged' };
  return { kind: 'commit', sha: r };
}

async function readText(env: AiEnvironment, path: RepoPath): Promise<string> {
  const text = decodeText(await env.files.readFile(path));
  if (text === null) throw new GitEditError('ENCODING_UNSUPPORTED', `${path} is not text.`);
  return text;
}

/** UTF-8 text (BOM dropped, CRLF as LF), or `null` for binary data. */
export function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  } catch {
    return null;
  }
}

function extensionOf(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function assetType(path: string): AssetEntry['type'] {
  const lower = path.toLowerCase();
  if (/\.drawio(\.(svg|png))?$/.test(lower)) return 'diagram';
  if (imageMime(lower) || lower.endsWith('.svg')) return 'image';
  if (lower.endsWith('.pdf')) return 'pdf';
  return 'other';
}

function imageMime(lowerPath: string): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (lowerPath.endsWith('.png')) return 'image/png';
  if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerPath.endsWith('.gif')) return 'image/gif';
  if (lowerPath.endsWith('.webp')) return 'image/webp';
  return null;
}

function mimeOf(name: string): string {
  const lower = name.toLowerCase();
  const image = imageMime(lower);
  if (image) return image;
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.csv')) return 'text/csv';
  return 'application/octet-stream';
}

const SIGNATURES: readonly [RegExp, (b: Uint8Array) => boolean, string][] = [
  [/\.png$/i, (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47, 'PNG'],
  [/\.jpe?g$/i, (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, 'JPEG'],
  [/\.gif$/i, (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46, 'GIF'],
  [/\.webp$/i, (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45, 'WebP'],
  [/\.pdf$/i, (b) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46, 'PDF'],
];

/**
 * Refuses files over {@link MAX_ASSET_BYTES} and bytes that do not match the file type (FR-AI-25); an SVG must be
 * plain SVG without scripts, event handlers or external references, as a pasted one must be.
 */
export function checkAssetBytes(name: string, bytes: Uint8Array): void {
  if (bytes.length === 0) throw new GitEditError('INVALID_ARGUMENT', 'The file is empty.');
  if (bytes.length > MAX_ASSET_BYTES)
    throw new GitEditError(
      'INVALID_ARGUMENT',
      `The file is too large (${Math.round(bytes.length / 1024 / 1024)} MB, at most ${MAX_ASSET_BYTES / 1024 / 1024} MB).`,
    );
  for (const [re, ok, label] of SIGNATURES) if (re.test(name) && !ok(bytes)) throw new GitEditError('INVALID_ARGUMENT', `The bytes are not a ${label} file.`);
  if (/\.svg$/i.test(name)) {
    const text = decodeText(bytes);
    if (text === null || !/<svg[\s>]/i.test(text)) throw new GitEditError('INVALID_ARGUMENT', 'The bytes are not an SVG file.');
    if (/<script[\s>]|\son\w+\s*=|javascript:|<foreignObject[\s>]/i.test(text))
      throw new GitEditError('INVALID_ARGUMENT', 'The SVG has scripts, event handlers or embedded HTML, which GitEdit.md does not store.');
    if (/\b(?:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i.test(text))
      throw new GitEditError('INVALID_ARGUMENT', 'The SVG loads files from other websites; embed them instead.');
  }
}

function formatOf(path: string): DiagramFormat {
  const lower = path.toLowerCase();
  return lower.endsWith('.drawio.svg') ? 'drawio.svg' : lower.endsWith('.drawio.png') ? 'drawio.png' : 'drawio';
}

function imagePageOf(services: Omit<AppServices, 'ai'>, pages: number): number {
  const p = services.diagrams.exportPage();
  return typeof p === 'number' ? Math.min(Math.max(0, p), Math.max(0, pages - 1)) : 0;
}

function randomId(): string {
  const a = new Uint8Array(10);
  crypto.getRandomValues(a);
  return [...a].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
}
