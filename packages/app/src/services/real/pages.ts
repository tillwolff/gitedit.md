import { basename, comparePathKey, Emitter, GitEditError, ValueStore, isGitEditError, type EventSource, type RelPath } from '@gitedit/platform';
import { DEFAULT_ENCODING, diffToEdit, mapEncoding, type TextEdit } from '@gitedit/text';
import type { MermaidRenderer, MermaidRenderRequest, MermaidRenderResult } from '@gitedit/render';
import { createMermaidHost } from '@gitedit/render/dom';
import { markdownRefusalMessage } from '@gitedit/markdown';
import { nodeIdForPath, type LinkTarget } from '@gitedit/workspace';
import type { AppliedSummary, PageFile } from '../../workers/api';
import type { LinkTargetView, PageDiffView, PageDraftCompareView, PageDraftView, PageEditSession, PageService, PageView, TextDiffRequest } from '../types';
import type { RealContext } from './context';
import { assetToken, versionedAssetUrl } from '../assetVersions';
import { plainPageRender } from '../plainPage';
import { RealPageSession, fileInfoOf, type CarriedEdits, type UnwrittenMove } from './session';
import { crumbsOf } from './workspace';
import { docsRel } from './gitHost';

/**
 * Pages (FR-MD-*, FR-EDIT-*, FR-REPO-09, FR-GIT-09, D-36): Read mode data rendered in the markdown worker (per-block
 * cache), Mermaid in the sandbox frame (`gitedit-render://`), edit sessions over the workspace worker (writes through
 * the codec shortly after every change, disk-change reactions, change marks), time travel through the git port, and
 * the recovery drafts earlier versions kept.
 */
export interface PagesModule {
  readonly service: PageService;
  /** Open sessions (flushAll, checks buffers). */
  readonly sessions: ReadonlyMap<RelPath, RealPageSession>;
  /** Sessions opening and closing, and every change of an open session's text (checks re-anchoring, FR-CHECK-03). */
  readonly sessionChanges: EventSource<SessionChange>;
  /** The HEAD commit as the git state sees it (set once the git module exists); keys the "Last change" cache. */
  setHeadSource(head: () => string | null): void;
  /**
   * The files git reports as conflicted (unmerged paths, set once the git module exists): Read, the preview and the
   * editor count their lone or unclosed marker lines as git's (FR-GIT-03, FR-GIT-07).
   */
  /** git's conflicted files now, and a subscription to their changes (the open editors follow, FR-GIT-03). */
  setConflictedSource(conflicted: () => readonly RelPath[], changes: (listener: () => void) => () => void): void;
}

/**
 * What happened to an open edit session (synchronous, on the typing path). `opened`: the session exists (its text is
 * the file's); `changed`: its text went from `prev` to `text` through `edits`; `closed`: the page has no open buffer
 * any more (its text is the file again, `session.disk.text`).
 */
export type SessionChange =
  | { readonly kind: 'opened'; readonly path: RelPath; readonly session: RealPageSession }
  | {
      readonly kind: 'changed';
      readonly path: RelPath;
      readonly session: RealPageSession;
      readonly prev: string;
      readonly edits: readonly TextEdit[];
      readonly text: string;
    }
  | { readonly kind: 'closed'; readonly path: RelPath; readonly session: RealPageSession };

export function createPagesModule(ctx: RealContext): PagesModule {
  const ws = ctx.workspaceWorker;
  const md = ctx.markdownWorker;
  /**
   * The page's `conflict-marker-size` (`.gitattributes`, one cached `git check-attr` in the host) as a render request
   * field: Read and the preview show the regions between git's markers of that length as their lines (FR-GIT-07). No
   * attribute, or a host that cannot answer, leaves the length to the renderer, which infers it from the text.
   */
  const markerSizeOf = async (path: RelPath): Promise<{ conflictMarkerSize?: number }> => {
    const r = ctx.repo.get();
    if (!r) return {};
    try {
      const size = (await ctx.host.remote.gitConflictMarkerSizes(r.repoId, [path])).find(([p]) => p === path)?.[1];
      return size === undefined ? {} : { conflictMarkerSize: size };
    } catch {
      return {};
    }
  };
  const sessions = new Map<RelPath, RealPageSession>();
  const opening = new Map<RelPath, Promise<RealPageSession>>();
  const drafts = new ValueStore<readonly { path: RelPath; savedAt: number; baseBlobOid: string | null }[]>([]);
  /** Drafts kept by earlier versions (NFR-05, D-28, D-36), identity-stable between equal lists. */
  const draftViews = new ValueStore<readonly PageDraftView[]>([], sameDraftViews);
  const sessionChanges = new Emitter<SessionChange>();
  let headOf: (() => string | null) | null = null;
  let conflictedOf: (() => readonly RelPath[]) | null = null;

  /** Key for comparing paths under the file system's case rules (NFR-10). */
  const pathKey = (p: string): string => comparePathKey(p, ctx.repo.get()?.fsCaps.caseSensitive ?? true);
  /**
   * git's conflict markers in the working-tree page as render request fields: the marker length, and `conflicted` while
   * git reports the file as conflicted, so its marker lines left without their region show as git's too (FR-GIT-03).
   */
  const conflictsOf = async (path: RelPath): Promise<{ conflictMarkerSize?: number; conflicted?: boolean }> => {
    const size = await markerSizeOf(path);
    const key = pathKey(path);
    return conflictedOf?.().some((p) => pathKey(p) === key) ? { ...size, conflicted: true } : size;
  };
  /** Whether `path` is `base` or inside it, under the file system's case rules. */
  const within = (path: string, base: string): boolean => {
    const k = pathKey(path);
    const b = pathKey(base);
    return k === b || k.startsWith(`${b}/`);
  };
  /**
   * The open session of a file (D-36: one per file). On a case-insensitive disk a file renamed outside GitEdit.md in
   * case only is still the page open under its old spelling, which keeps that path: opened, edited or reached by a
   * workspace edit under the new spelling (as the tree and the AI's file list show it), it is that session. Not a session
   * moving away with its file ({@link RealPageSession.movedAway}): it ends once its last write landed, and after a
   * case-only rename in GitEdit.md the new spelling would find it.
   */
  const sessionOf = (path: string): RealPageSession | undefined => {
    const s = sessions.get(path);
    if (s && !s.movedAway) return s;
    if ((ctx.repo.get()?.fsCaps.caseSensitive ?? true) === true) return undefined;
    const key = pathKey(path);
    for (const [p, open] of sessions) if (!open.movedAway && pathKey(p) === key) return open;
    return undefined;
  };
  /** Pages moving with their file (D-36), until the last write landed at the new path. */
  const moves = new Set<{ readonly from: RelPath; readonly to: RelPath; readonly done: Promise<void> }>();
  const moveSession = (s: RealPageSession, to: RelPath) => {
    const move = {
      from: s.path,
      to,
      done: s
        .movedTo(to)
        .then((unwritten) => {
          if (unwritten) takeOver(to, unwritten);
        })
        .catch(ctx.onError),
    };
    moves.add(move);
    void move.done.then(() => moves.delete(move));
  };
  /**
   * What a page that moved could not write at its new path (the write failed, or a choice between two versions waits,
   * D-37) goes on in a session there, so the move loses nothing (D-36). The page screen following the move gets it back
   * ({@link RealPageSession.revive}); until then it writes like a page being closed, and when that fails too, or the
   * choice waits, it stays, and a notification opens it.
   */
  const takeOver = (to: RelPath, u: UnwrittenMove) => {
    if (sessionOf(to)) {
      // The new path is open already (it should not be): the edits cannot join it, so the user hears of them.
      ctx.notifications.emit({ id: ctx.nextId('n'), kind: 'error', message: `${basename(to)} moved, and your last edits could not be saved there.` });
      return;
    }
    const s = register(to, u.disk, u.carried);
    void ws.trackOpen(to, { oid: u.disk.oid }).catch(() => {});
    void s.close({ keep: true }).catch(ctx.onError);
  };

  const titleOf = (path: RelPath): string => {
    const t = ctx.tree.get();
    const id = t ? nodeIdForPath(t, path) : null;
    return (id && t?.nodes.get(id)?.title) || path.slice(path.lastIndexOf('/') + 1);
  };
  const refreshDraftViews = () =>
    draftViews.set(
      [...drafts.get()]
        .sort((a, b) => b.savedAt - a.savedAt)
        .map((d) => ({ path: d.path, title: titleOf(d.path), savedAt: new Date(d.savedAt).toISOString() })),
    );
  const refreshDrafts = async () => {
    drafts.set(ctx.repo.get() ? await ws.draftList().catch(() => []) : []);
    refreshDraftViews();
  };
  ctx.repo.subscribe((r) => {
    if (r) void refreshDrafts();
    else {
      drafts.set([]);
      refreshDraftViews();
    }
  });
  ctx.tree.subscribe(() => {
    if (drafts.get().length) refreshDraftViews();
  });

  // --- writes (D-36) -------------------------------------------------------------------------------------------------
  const flushAll = async () => {
    // A page deleted on disk writes nothing until it is put back (its flush rejects NOT_FOUND), and one whose edits met a
    // change on disk at the same words nothing until the user chose (CONFLICT, D-37): nothing to report here.
    await Promise.all([...sessions.values()].filter((s) => !s.state.get().deleted && !s.state.get().conflict).map((s) => s.flush().catch(ctx.onError)));
  };
  ctx.hooks.flushPages.add(flushAll);

  // --- disk changes (FR-REPO-09, D-36) ------------------------------------------------------------------------------
  ctx.onWorkspaceEvent('open-file', (r) => {
    const s = sessions.get(r.path);
    if (!s) return;
    // Decided now: a reload that arrives while GitEdit's own git operation runs is that operation's (no marks).
    const own = ctx.ownOperationRunning();
    void s.onDiskChanged(r.kind, r.kind === 'deleted' ? null : r.diskOid, own).catch(ctx.onError);
  });
  ctx.onWorkspaceEvent('content-changed', (e) => {
    // New asset URLs first, so the views these invalidations refetch (a diff of an image) already ask for the new bytes.
    if (e.unnamed) ctx.assetVersions.worktree();
    else ctx.assetVersions.files([...e.paths, ...(e.removed ?? [])]);
    for (const path of e.paths) ctx.invalidations.emit({ scope: 'page', path });
    // Files changed that are not named (a checkout outside GitEdit.md, a burst of changes, a lost watch): every view
    // may show an old version, a Read view of a page as well as a diff (FR-REPO-09).
    if (e.unnamed) ctx.invalidations.emit({ scope: 'all' });
  });
  // The index, HEAD or a branch moved (a commit, a stage, a checkout, a pull, also outside GitEdit.md): assets at `:` or
  // a named revision (the old side of a diff) may have other bytes now.
  ctx.host.on('repo-change', (e) => {
    if (e.repoId !== ctx.repo.get()?.repoId) return;
    if (e.change.kinds.some((k) => k === 'head' || k === 'index' || k === 'refs' || k === 'operation')) ctx.assetVersions.revs();
  });

  // --- structural edits reach open documents ----------------------------------------------------------------------
  ctx.hooks.afterApply.add((a: AppliedSummary, reason, by) => {
    // The workspace reports no disk change for its own edits: a file it wrote again (an undone delete) gets a new URL.
    ctx.assetVersions.files(a.changedPaths);
    /** Open pages the edit's text edits or moves reach. */
    const handled = new Set<RelPath>();
    for (const d of a.openDocumentEdits) {
      const from = d.movedFrom ?? d.path;
      const s = sessionOf(from);
      if (!s) continue;
      handled.add(s.path);
      // `fromOid`: the session takes the edits only onto the text they were made for (a write of its own may have met
      // the applied file already).
      s.applyStructuralEdits(d.edits, d.toOid ?? null, reason, d.fromOid ?? null, by);
      // The marks follow the file to its new text (the move's own edits, e.g. rewritten links, map them).
      if (d.movedFrom !== undefined && d.movedFrom !== d.path) moveSession(s, d.path);
    }
    for (const m of a.moves) {
      // A move of a file, or of a folder (folder pages too): the marks of every file inside go along (D-36), and pages
      // open inside follow to their new paths.
      ctx.marks.move(m.from, m.to);
      for (const [path, s] of sessions) {
        const to = pathKey(path) === pathKey(m.from) ? m.to : within(path, m.from) ? `${m.to}${path.slice(m.from.length)}` : null;
        if (to === null) continue;
        handled.add(path);
        if (s.movedAway || a.openDocumentEdits.some((d) => sessionOf(d.movedFrom ?? d.path) === s)) continue;
        moveSession(s, to);
      }
    }
    // Any other open page whose file the edit changed: deleted (the AI's delete_page, a deleted folder) or created again
    // (Undo of that delete). The workspace worker reports no disk change for its own edit, so the page reads its file now
    // (GitEdit's change: no marks): a deleted one shows it deleted ("Put it back", D-36) instead of writing on as if the
    // file were there, and its marks go with the status read after it closes.
    for (const [path, s] of sessions) {
      if (handled.has(path) || !a.changedPaths.some((c) => within(path, c))) continue;
      void s.onDiskChanged('changed', null, true).catch(ctx.onError);
    }
  });

  // --- closing the repository: pending writes first (D-36) ------------------------------------------------------------
  ctx.hooks.beforeClose.add(async () => {
    for (const s of Array.from(sessions.values())) await s.close({ force: true }).catch(ctx.onError);
    sessions.clear();
    opening.clear();
  });

  // --- Mermaid (FR-MD-04): one sandbox frame per window ----------------------------------------------------------
  let mermaid: MermaidRenderer | null = null;
  const mermaidHost = (): MermaidRenderer => (mermaid ??= createMermaidHost({ url: ctx.deps.mermaidUrl ?? 'gitedit-render://mermaid/index.html' }));
  /** No sandbox in this shell (`mermaidUrl: null`): the diagram's place says so, the page stays as it is. */
  const noMermaid = async (request: MermaidRenderRequest): Promise<MermaidRenderResult> => ({
    width: 0,
    height: 0,
    ariaLabel: 'Diagram',
    error: { message: 'Diagrams cannot be drawn here: this build of the app has no diagram sandbox.', line: Math.max(1, request.startLine) },
  });

  const assetUrlOf = ctx.deps.assetUrl ?? gitEditAssetUrl;

  /** A new session in the table (the caller has the worker track its file). */
  const register = (path: RelPath, disk: PageFile, carried?: CarriedEdits): RealPageSession => {
    const s = new RealPageSession(
      {
        ctx,
        onClosed: (closed) => {
          if (sessions.get(closed.path) === closed) sessions.delete(closed.path);
          sessionChanges.emit({ kind: 'closed', path: closed.path, session: closed });
        },
        onTextChange: (changed, prev, edits) => sessionChanges.emit({ kind: 'changed', path: changed.path, session: changed, prev, edits, text: changed.text }),
      },
      { path, disk, ...(carried ? { carried } : {}) },
    );
    sessions.set(path, s);
    sessionChanges.emit({ kind: 'opened', path, session: s });
    return s;
  };

  const openSession = async (path: RelPath): Promise<RealPageSession> => {
    await ctx.ready();
    ctx.requireRepo();
    // A page moving to or from this path writes its last change first: the new session reads the file with it (D-36).
    const key = pathKey(path);
    await Promise.all([...moves].filter((m) => pathKey(m.to) === key || pathKey(m.from) === key).map((m) => m.done));
    // The page that moved here left what it could not write in a session here: that one is the page (D-36).
    const taken = sessionOf(path);
    if (taken && !taken.closedForGood) {
      if (taken.closed) taken.revive();
      else taken.retain();
      await taken.checkMarkdown();
      return taken;
    }
    const disk = await ws.readPage(path);
    if (disk.undecodable)
      throw new GitEditError('ENCODING_UNSUPPORTED', 'This file is not UTF-8 or UTF-16 text, so it can only be read.', { details: { path } });
    const s = register(path, disk);
    // R3-15, #186: the editor is created for the session's text; a page the parser must not be given opens in Source.
    await Promise.all([ws.trackOpen(path, { oid: disk.oid }), s.checkMarkdown()]);
    return s;
  };

  /** A kept draft against the disk (NFR-05, D-36): what restoring would write, and how the disk moved since. */
  const reconcileDraft = async (path: RelPath): Promise<{ text: string; diskText: string | null; savedAt: number; disk: PageDraftCompareView['disk'] }> => {
    const file = await ws.readPage(path).catch((err: unknown) => {
      if (isNotFound(err)) return null;
      throw err;
    });
    const r = await ws.draftReconcile(path, file ? { text: file.text, oid: file.oid } : null);
    if (r.kind === 'none') {
      void refreshDrafts();
      throw new GitEditError('NOT_FOUND', `${path.slice(path.lastIndexOf('/') + 1)} has no kept draft any more.`, { details: { path } });
    }
    const savedAt = r.draft.savedAt;
    if (file === null || r.kind === 'orphaned') return { text: r.draft.text, diskText: null, savedAt, disk: 'deleted' };
    if (r.kind === 'merged') return { text: r.text, diskText: file.text, savedAt, disk: 'merged' };
    return { text: r.draft.text, diskText: file.text, savedAt, disk: r.kind === 'conflict' ? 'conflict' : 'unchanged' };
  };

  /** Two texts of a page through the markdown worker's rendered + source diff (D-28). */
  const diffTexts = async (req: TextDiffRequest): Promise<PageDiffView> => {
    await ctx.ready();
    const d = await md.diffPage(
      { path: req.path, oldText: req.oldText, newText: req.newText, ignoreWhitespace: req.ignoreWhitespace ?? false },
      req.signal ? { signal: req.signal } : undefined,
    );
    const docsRoot = ctx.config.get()?.space.root ?? ctx.tree.get()?.docsRoot ?? '';
    return {
      title: titleOf(req.path),
      path: req.path,
      displayPath: docsRel(docsRoot, req.path),
      additions: d.additions,
      deletions: d.deletions,
      chip: req.chip ?? null,
      left: req.left,
      right: req.right,
      changes: d.changes,
      rendered: d.rendered,
      source: d.source,
      frontMatter: d.frontMatter,
      binary: null,
    };
  };

  const service: PageService = {
    async view(path, o): Promise<PageView> {
      await ctx.ready();
      ctx.requireRepo();
      const tree = await ctx.whenTree();
      // "Last change" needs git (a process per call on Windows): it runs alongside reading and rendering the page
      // instead of before it.
      const lastP = (headOf ? ws.lastCommit(path, headOf()) : ws.lastCommit(path)).catch(() => null);
      const sizeP = conflictsOf(path);
      // An open page is what its file becomes (D-36): Read shows its text at once, also while its last write is still on
      // its way to a slow disk (reading the file then would show the page without the last edits, and jump when the
      // write lands). Not while the file is gone on disk: the page says so.
      const open = sessions.get(path);
      const oid = open && !open.closedForGood && !open.state.get().deleted ? open.disk.oid : null;
      const file =
        open && oid !== null ? { text: open.text, encoding: open.encoding, oid, readOnlyReason: open.state.get().readOnlyReason } : await ws.readPage(path);
      if (o?.signal?.aborted) throw new GitEditError('CANCELLED', 'The page view was cancelled.');
      // R3-15, #186: a page the Markdown parser must not be given (past its length, nesting or time limit in the parse
      // worker) is shown as its text; the markdown worker never gets it.
      const refusal = await ctx.pages.check(file.text);
      if (o?.signal?.aborted) throw new GitEditError('CANCELLED', 'The page view was cancelled.');
      const rendered = refusal
        ? plainPageRender(path, file.text)
        : await md.render(
            { path, text: file.text, rev: null, theme: ctx.theme.get(), variant: 'page', ...(await sizeP) },
            o?.signal ? { signal: o.signal } : undefined,
          );
      const last = await lastP;
      const id = nodeIdForPath(tree, path);
      const node = id ? tree.nodes.get(id) : undefined;
      return {
        path,
        nodeId: id ?? path,
        kind: node?.kind === 'folderPage' ? 'folderPage' : 'page',
        title: node?.title || rendered.title || path.slice(path.lastIndexOf('/') + 1),
        breadcrumbs: crumbsOf(tree, path),
        gitStatus: node?.status ?? null,
        lastCommit: last
          ? { kind: 'commit', date: last.date, sha: last.sha, shortSha: last.sha.slice(0, 7), subject: last.subject, authorName: last.authorName }
          : null,
        hasPreviousVersion: last !== null,
        fileInfo: fileInfoOf(file.encoding),
        rendered,
        oid: file.oid,
        readOnlyReason: file.readOnlyReason,
        tooComplex: refusal ? markdownRefusalMessage(refusal) : null,
      };
    },
    async render(request) {
      await ctx.ready();
      return md.render(
        {
          path: request.path,
          text: request.text,
          rev: request.rev ?? null,
          theme: ctx.theme.get(),
          variant: request.variant ?? 'page',
          ...(await (request.rev ? markerSizeOf(request.path) : conflictsOf(request.path))),
        },
        request.signal ? { signal: request.signal } : undefined,
      );
    },
    renderMermaid: (request: MermaidRenderRequest) => (ctx.deps.mermaidUrl === null ? noMermaid(request) : mermaidHost().render(request)),
    // Files that changed in this window (a saved diagram, FR-DIO-05; a change on disk, FR-REPO-09) and assets at a
    // revision that moved carry a cache-busting token, so <img> shows the new version.
    assetUrl(path, rev) {
      const r = ctx.repo.get();
      return r ? versionedAssetUrl(assetUrlOf(r.repoId, rev ?? null, path), assetToken(ctx.assetVersions.get(), path, rev ?? null)) : '';
    },
    assetVersions: ctx.assetVersions.value,
    async assetBytes(path, o) {
      await ctx.ready();
      const { repoId } = ctx.requireRepo();
      try {
        return await ctx.host.remote.fsReadFile(repoId, path, o?.signal ? { signal: o.signal } : undefined);
      } catch (err) {
        if (isGitEditError(err, 'NOT_FOUND')) return null;
        throw err;
      }
    },
    async resolveLink(fromPage, href) {
      await ctx.ready();
      if (href.startsWith('#')) return { kind: 'anchor', anchor: decodeAnchor(href.slice(1)) };
      const t = await ws.resolveLink(fromPage, href);
      return linkView(t, href, ctx);
    },
    async markdown(path) {
      const s = sessions.get(path);
      if (s) return s.text;
      await ctx.ready();
      return (await ws.readPage(path)).text;
    },
    async openEditor(path): Promise<PageEditSession> {
      // Every caller holds the session until it closes it (the page screen, the AI keeping a page it changed). One that
      // is still writing its last change after its close is opened again as it is (D-36).
      // The editor shows git's conflict regions as Read does (FR-GIT-03, FR-GIT-07): the marker length and whether the
      // file is conflicted are read every time an editor opens the page.
      const markersP = ctx
        .ready()
        .then(() => conflictsOf(path))
        .then(
          (c): PageEditSession['conflictMarkers'] => ({
            ...(c.conflictMarkerSize !== undefined ? { size: c.conflictMarkerSize } : {}),
            conflicted: c.conflicted ?? false,
          }),
          () => undefined,
        );
      const existing = sessionOf(path);
      if (existing && !existing.closedForGood) {
        if (existing.closed) existing.revive();
        else existing.retain();
        existing.setConflictMarkers(await markersP);
        return existing.api;
      }
      const key = pathKey(path);
      let p = opening.get(key);
      let created = false;
      if (!p) {
        created = true;
        p = openSession(path).finally(() => opening.delete(key));
        opening.set(key, p);
      }
      const [s, markers] = await Promise.all([p, markersP]);
      if (!created) s.retain();
      s.setConflictMarkers(markers);
      return s.api;
    },
    flushAll,
    changeMarks: ctx.marks.summary,
    async atRevision(path, sha) {
      await ctx.ready();
      const tree = await ctx.whenTree();
      const rev = await ws.revision(path, sha);
      const rendered = await md.render({
        path: rev.pathAtRevision,
        text: rev.text,
        rev: rev.commit.sha,
        theme: ctx.theme.get(),
        variant: 'page',
        ...(await markerSizeOf(path)),
      });
      const id = nodeIdForPath(tree, path);
      return {
        path,
        pathAtRevision: rev.pathAtRevision,
        sha: rev.commit.sha,
        shortSha: rev.commit.sha.slice(0, 7),
        date: rev.commit.date,
        subject: rev.commit.subject,
        authorName: rev.commit.authorName,
        title: rendered.title || (id ? tree.nodes.get(id)?.title : undefined) || path.slice(path.lastIndexOf('/') + 1),
        breadcrumbs: crumbsOf(tree, path),
        rendered,
        fileInfo: fileInfoOf(rev.encoding),
      };
    },
    async downloadImage() {
      // Composed in index.ts: needs the workspace service's asset plan (F15).
      throw new GitEditError('INTERNAL', 'downloadImage is wired by createRealServices.');
    },
    async restoreRevision() {
      // Replaced in createRealServices: restore is a planned WorkspaceEdit (preview, undo) through the workspace service.
      throw new GitEditError('INTERNAL', 'restoreRevision is wired by createRealServices.');
    },
    drafts: draftViews,
    async listDrafts() {
      await ctx.ready();
      await refreshDrafts();
      return draftViews.get();
    },
    async draftDiff(path, o): Promise<PageDraftCompareView> {
      await ctx.ready();
      ctx.requireRepo();
      const r = await reconcileDraft(path);
      const diff = await diffTexts({
        path,
        oldText: r.diskText,
        newText: r.text,
        left: { label: 'On disk', detail: r.diskText === null ? 'deleted' : 'the file now' },
        right: { label: 'Your draft', detail: r.disk === 'merged' ? 'merged with the file on disk' : 'kept by an earlier version' },
        chip: 'Draft',
        ...(o?.ignoreWhitespace !== undefined ? { ignoreWhitespace: o.ignoreWhitespace } : {}),
        ...(o?.signal ? { signal: o.signal } : {}),
      });
      return { path, title: titleOf(path), savedAt: new Date(r.savedAt).toISOString(), disk: r.disk, diff };
    },
    async restoreDraft(path) {
      await ctx.ready();
      ctx.requireRepo();
      const r = await reconcileDraft(path);
      const recreated = r.disk === 'deleted';
      const open = sessionOf(path);
      if (open && !open.closed) {
        // The page is open: the draft replaces its text as one undoable change, written like any edit.
        open.replaceText(r.text);
        if (open.state.get().deleted) await open.putBack();
        else await open.flush();
        const err = open.state.get().error;
        if (err) throw new GitEditError(err.code, err.message, { details: { path } });
      } else {
        const disk = recreated ? null : await ws.readPage(path);
        await ws.savePage(path, r.text, {
          encoding: disk ? mapEncoding(disk.encoding, diffToEdit(disk.text, r.text)) : DEFAULT_ENCODING,
          expectOid: disk ? disk.oid : null,
        });
      }
      await ws.draftDiscard(path).catch(ctx.onError);
      await refreshDrafts();
      ctx.invalidations.emit({ scope: 'page', path });
      return { recreated };
    },
    async discardDraft(path) {
      await ctx.ready();
      ctx.requireRepo();
      await ws.draftDiscard(path);
      await refreshDrafts();
      ctx.invalidations.emit({ scope: 'page', path });
    },
    diffTexts: (request) => diffTexts(request),
  };
  return {
    service,
    sessions,
    sessionChanges,
    setHeadSource(head) {
      headOf = head;
    },
    setConflictedSource(conflicted, changes) {
      conflictedOf = conflicted;
      // A file git now reports as conflicted, or no longer: its open editor projects the page with that (FR-GIT-03).
      changes(() => {
        const keys = new Set(conflicted().map(pathKey));
        for (const s of sessions.values()) {
          const m = s.conflictMarkers;
          if (m && m.conflicted !== keys.has(pathKey(s.path))) s.setConflictMarkers({ ...m, conflicted: !m.conflicted });
        }
      });
    },
  };
}

function linkView(t: LinkTarget, href: string, ctx: RealContext): LinkTargetView {
  switch (t.kind) {
    case 'page':
      return t.exists
        ? { kind: 'page', path: t.path, anchor: t.anchor }
        : { kind: 'broken', href, reason: t.caseMismatch ? `The file is named "${t.caseMismatch}".` : 'There is no page at this path.' };
    case 'folder': {
      if (!t.exists) return { kind: 'broken', href, reason: 'There is no folder at this path.' };
      const tree = ctx.tree.get();
      const id = tree ? nodeIdForPath(tree, t.path) : null;
      const n = id ? tree?.nodes.get(id) : undefined;
      if (n?.kind === 'folderPage' && n.pagePath) return { kind: 'page', path: n.pagePath, anchor: null };
      return { kind: 'folder', path: t.path };
    }
    case 'asset':
      return t.exists ? { kind: 'asset', path: t.path } : { kind: 'broken', href, reason: 'There is no file at this path.' };
    case 'anchor':
      return { kind: 'anchor', anchor: t.anchor };
    case 'external':
      return { kind: 'external', url: t.url };
    case 'outside':
      return { kind: 'broken', href, reason: 'The link points outside the repository.' };
    case 'invalid':
      return { kind: 'broken', href, reason: t.reason };
  }
}

/**
 * `gitedit-asset://<repoId>/<rev|worktree>/<path>` (the desktop asset scheme, FR-MD-08). Same as `@gitedit/render`
 * `gitEditAssetUrl`, repeated here so the main thread does not load the render pipeline (it runs in the worker).
 */
export function gitEditAssetUrl(repoId: string, rev: string | null, path: RelPath): string {
  const encoded = path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  return `gitedit-asset://${encodeURIComponent(repoId)}/${rev === null ? 'worktree' : encodeURIComponent(rev)}/${encoded}`;
}

function decodeAnchor(a: string): string {
  try {
    return decodeURIComponent(a);
  } catch {
    return a;
  }
}

function sameDraftViews(a: readonly PageDraftView[], b: readonly PageDraftView[]): boolean {
  return a.length === b.length && a.every((d, i) => d.path === b[i]!.path && d.savedAt === b[i]!.savedAt && d.title === b[i]!.title);
}

export function isNotFound(err: unknown): boolean {
  return isGitEditError(err, 'NOT_FOUND');
}
