/*
 * GitEdit.md AI shim for the bundled draw.io webapp (FR-AI-26, FR-AI-41 to FR-AI-43; D-34, D-43). MIT licensed, our own
 * code, except the label passes, ported from jgraph/drawio-mcp (Apache-2.0, see gitedit/ai/LICENSE.drawio-mcp.txt).
 * Loaded after shim.js and before draw.io's bootstrap. It gives GitEdit what the JSON embed protocol lacks for AI:
 *
 * - read: every page of the open diagram (unsaved changes included), the page shown and the selected shapes;
 * - patch: an AI edit applied the way draw.io's own AI chat applies its changes (EditorUi.diffCells against the page
 *   as the agent read it, then EditorUi.patchPage in one model update): one undo step that keeps the user's own edits
 *   to other shapes and the view, raises draw.io's autosave, and selects what changed. Only the cells the edit adds or
 *   changes get draw.io's clean-up (normalizeCells), on the page as it is then, so the user's other shapes stay out of
 *   the AI's change;
 * - convert: Mermaid (EditorUi.parseMermaidDiagram) and CSV (EditorUi.importCsv) to native shapes, on this computer;
 * - prepare: a page an AI wrote, made ready the way draw.io's official MCP servers (jgraph/drawio-mcp) make theirs
 *   (D-43): draw.io's own Graph.normalizeModel for a new diagram, its rules on the cells of a change only for an edit
 *   (normalizeCells), then labelPerimeter and the edge label gap and placement. Best effort, as drawio-mcp's: a page it
 *   cannot prepare comes back as the agent wrote it;
 * - shapes: an index of the sidebar libraries with their exact styles; reference: the bundled AI references;
 * - view: a push message when the page shown or the selection changes (the chat's context chips);
 * - theme: switches the editor between light and dark at once (Q-36), with draw.io's own EditorUi.setDarkMode.
 *
 * Messages are plain objects { gitedit: 1, id, type, ... } from the parent window only (draw.io ignores non-string
 * messages); answers go to the parent's origin as { gitedit: 1, id, ok, result | error: { code, message } }. Every
 * draw.io function used is feature-detected; a missing one answers UNSUPPORTED instead of breaking the editor (prepare
 * and the clean-up skip that step instead). Labels are read as text through an inert DOMParser, never put into the DOM.
 */
(function () {
  'use strict';
  var ge = { ui: null, hooked: false, origin: null };

  // --- reaching the EditorUi: draw.io's plugin hook, or the embed message handler as a fallback ------------------------
  function attach(ui) {
    if (!ui || ge.ui === ui) return;
    ge.ui = ui;
    try {
      var g = ui.editor.graph;
      g.getSelectionModel().addListener(mxEvent.CHANGE, pushView);
      ui.editor.addListener('pageSelected', pushView);
    } catch (e) {
      // no live view events; reads still work
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var orig = window.checkAllLoaded;
    if (typeof orig !== 'function') return;
    window.checkAllLoaded = function () {
      try {
        if (!ge.hooked && window.mxScriptsLoaded && window.mxWinLoaded && typeof window.App === 'function') {
          ge.hooked = true;
          if (typeof window.App.initPluginCallback === 'function') window.App.initPluginCallback();
          if (window.Draw && typeof window.Draw.loadPlugin === 'function') window.Draw.loadPlugin(attach);
          var EditorUi = window.EditorUi;
          if (EditorUi && EditorUi.prototype && typeof EditorUi.prototype.installMessageHandler === 'function') {
            var install = EditorUi.prototype.installMessageHandler;
            EditorUi.prototype.installMessageHandler = function () {
              attach(this);
              return install.apply(this, arguments);
            };
          }
        }
      } catch (e) {
        // draw.io starts as usual
      }
      return orig.apply(this, arguments);
    };
  });

  // --- the message channel --------------------------------------------------------------------------------------------
  window.addEventListener('message', function (evt) {
    var data = evt.data;
    if (evt.source !== window.parent || !data || typeof data !== 'object' || data.gitedit !== 1 || typeof data.type !== 'string') return;
    evt.stopImmediatePropagation();
    ge.origin = evt.origin;
    var id = data.id;
    var reply = function (ok, value) {
      var msg = { gitedit: 1, id: id, ok: ok };
      if (ok) msg.result = value;
      else msg.error = value;
      window.parent.postMessage(msg, evt.origin);
    };
    var fail = function (e) {
      reply(false, { code: (e && e.code) || 'INTERNAL', message: String((e && e.message) || e || 'draw.io failed.') });
    };
    try {
      var handler = HANDLERS[data.type];
      if (!handler) throw err('UNSUPPORTED', 'Unknown request ' + data.type + '.');
      var out = handler(data);
      if (out && typeof out.then === 'function')
        out.then(function (v) {
          reply(true, v);
        }, fail);
      else reply(true, out);
    } catch (e) {
      fail(e);
    }
  });

  function err(code, message) {
    var e = new Error(message);
    e.code = code;
    return e;
  }

  function ui() {
    if (!ge.ui || !ge.ui.editor || !ge.ui.editor.graph) throw err('UNSUPPORTED', 'The diagram editor is not ready.');
    return ge.ui;
  }

  function need(obj, name) {
    if (!obj || typeof obj[name] !== 'function') throw err('UNSUPPORTED', 'This version of draw.io has no ' + name + '.');
  }

  /** The text of a cell's label (HTML labels parsed inertly). */
  function labelOf(g, cell) {
    var l = '';
    try {
      l = String(g.getLabel(cell) || '');
      if (g.isHtmlLabel(cell)) l = new DOMParser().parseFromString(l, 'text/html').body.textContent || '';
    } catch (e) {
      l = '';
    }
    return l.replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  function viewState() {
    var u = ge.ui;
    if (!u || !u.editor) return null;
    var g = u.editor.graph;
    return {
      pageId: u.currentPage ? u.currentPage.getId() : null,
      pageName: u.currentPage ? u.currentPage.getName() : null,
      selected: g.getSelectionCount(),
    };
  }

  var viewTimer = null;
  function pushView() {
    if (!ge.origin || viewTimer) return;
    viewTimer = setTimeout(function () {
      viewTimer = null;
      var v = viewState();
      if (v) window.parent.postMessage({ gitedit: 1, event: 'view', view: v }, ge.origin);
    }, 50);
  }

  /**
   * `xml` parsed by the browser, or PARSE_ERROR: the browser's XML parser stops at the first error (a repeated
   * attribute, an undeclared prefix) and keeps only what came before it, which would silently drop the rest of the page.
   */
  function parsed(xml) {
    var doc = mxUtils.parseXml(xml);
    var error = doc && doc.getElementsByTagName ? doc.getElementsByTagName('parsererror')[0] : null;
    if (error)
      throw err(
        'PARSE_ERROR',
        'draw.io can not read this XML: ' +
          String(error.textContent || '')
            .replace(/\s+/g, ' ')
            .trim(),
      );
    return doc;
  }

  /** A model decoded from XML, or from a document `parsed` already returned. */
  function decode(xml) {
    var doc = typeof xml === 'string' ? parsed(xml) : xml;
    var model = new mxGraphModel();
    new mxCodec(doc).decode(doc.documentElement, model);
    return model;
  }

  function waitFor(test, ms) {
    return new Promise(function (resolve, reject) {
      var start = Date.now();
      (function poll() {
        if (test()) resolve();
        else if (Date.now() - start > ms) reject(err('TIMEOUT', 'draw.io did not get ready in time.'));
        else setTimeout(poll, 50);
      })();
    });
  }

  // --- requests -------------------------------------------------------------------------------------------------------
  var HANDLERS = {
    // Light or dark at once (Q-36, F24): draw.io's own switch (the contrast button), not persisted in its settings. The
    // diagram, its undo history and the open page stay; UNSUPPORTED where draw.io cannot switch (no light-dark()).
    theme: function (data) {
      var u = ui();
      need(u, 'setDarkMode');
      var dark = data.dark === true;
      var Ed = window.Editor;
      if (!Ed || typeof Ed.isDarkMode !== 'function') throw err('UNSUPPORTED', 'This version of draw.io has no dark mode.');
      if (Ed.isDarkMode() !== dark) u.setDarkMode(dark);
      if (Ed.isDarkMode() !== dark) throw err('UNSUPPORTED', 'draw.io cannot switch between light and dark here.');
      return { dark: dark };
    },
    hello: function () {
      var u = ge.ui;
      return {
        version: window.EditorUi ? String(window.EditorUi.VERSION || '') : '',
        ready: !!u,
        caps: {
          patch: !!(u && typeof u.diffCells === 'function' && typeof u.patchPage === 'function'),
          mermaid: !!(window.EditorUi && typeof window.EditorUi.isMermaidSupported === 'function' && window.EditorUi.isMermaidSupported()),
          csv: !!(u && typeof u.importCsv === 'function'),
          shapes: !!(u && u.sidebar && u.sidebar.taglist),
        },
      };
    },

    read: function () {
      var u = ui();
      need(u, 'getFileData');
      var g = u.editor.graph;
      // All pages, uncompressed, with the edits not saved yet (what the embed protocol's autosave sends).
      var xml = u.getFileData(true, null, null, null, true, false, null, null, null, true);
      var cells = g.getSelectionCells();
      var selection = [];
      for (var i = 0; i < cells.length && i < 500; i++) selection.push({ id: cells[i].getId(), label: labelOf(g, cells[i]), edge: g.model.isEdge(cells[i]) });
      return {
        xml: xml,
        currentPage: u.currentPage ? u.currentPage.getId() : null,
        selection: selection,
        editing: g.isEditing(),
      };
    },

    patch: function (req) {
      var u = ui();
      need(u, 'diffCells');
      need(u, 'patchPage');
      need(u, 'getPageById');
      var g = u.editor.graph;
      if (g.isEditing()) throw err('BUSY', 'The user is typing a label right now. Try again in a moment.');
      var page = u.getPageById(String(req.pageId));
      if (!page) throw err('NOT_FOUND', 'The diagram has no page ' + req.pageId + ' any more.');
      var base = decode(String(req.base));
      var next = decode(String(req.xml));
      // The root keeps its id, or the diffs would read every cell as new.
      keepRootId(base, next);
      if (page !== u.currentPage) u.selectPage(page);
      var patch = u.diffCells(base.root, next.root);
      var parts = diffParts(patch);
      var edit = null;
      var listener = function (sender, evt) {
        edit = evt.getProperty('edit');
      };
      g.model.addListener(mxEvent.UNDO, listener);
      g.model.beginUpdate();
      try {
        u.patchPage(page, patch, null, true);
        // draw.io's own clean-up of model XML (edge parents, missing geometry, containers that clip their children), on
        // the cells this edit adds or changes only, on the page as it is now (D-43): an edge moves into the cells its
        // ends are in now and a container grows around what the user has now, not as in the agent's older copy, and the
        // user's other shapes stay out of the AI's change. In the same model update, so it is part of the AI's undo
        // step. Best effort: the edit as the agent wrote it.
        try {
          normalizeCells(g, touchedCells(parts));
        } catch (e) {
          // the patch stands
        }
      } finally {
        g.model.endUpdate();
        g.model.removeListener(listener);
      }
      var cells = edit && typeof g.getSelectionCellsForChanges === 'function' ? g.getSelectionCellsForChanges(edit.changes) : [];
      g.setSelectionCells(cells);
      if (cells.length) g.scrollCellToVisible(cells[0]);
      return { inserted: parts.inserted.length, updated: Object.keys(parts.updated).length, removed: parts.removed.length, selected: cells.length };
    },

    convert: function (req) {
      var u = ui();
      if (typeof req.mermaid === 'string') return mermaid(u, req.mermaid);
      if (typeof req.csv === 'string') return csv(u, req.csv);
      throw err('INVALID_ARGUMENT', 'Give mermaid or csv.');
    },

    shapes: function () {
      return shapeIndex(ui());
    },

    reference: function (req) {
      // The CSV import format is documented by draw.io's own example (Arrange > Insert > CSV).
      if (req.topic === 'csv') {
        if (!window.Editor || typeof window.Editor.defaultCsvValue !== 'string') throw err('UNSUPPORTED', 'The CSV reference is missing.');
        return (
          '# draw.io CSV import\n\nLines starting with ## are comments, lines starting with # configure the import, the rest is CSV with a ' +
          "header row. This is draw.io's own example:\n\n```\n" +
          window.Editor.defaultCsvValue +
          '\n```\n'
        );
      }
      var files = { xml: 'xml-reference.md', style: 'style-reference.md', mermaid: 'mermaid-reference.md' };
      var name = files[req.topic];
      if (!name) throw err('INVALID_ARGUMENT', 'Unknown reference ' + req.topic + '.');
      // drawio-mcp's references describe the newest draw.io; say which one draws the diagrams here (D-34, D-43).
      var version = window.EditorUi && window.EditorUi.VERSION ? String(window.EditorUi.VERSION) : '';
      var note = version
        ? '> GitEdit.md draws diagrams with draw.io ' +
          version +
          '. Style keys the reference marks as newer are kept in the file, and show in newer draw.io versions only.\n\n'
        : '';
      return fetch('gitedit/ai/' + name).then(function (r) {
        if (!r.ok) throw err('NOT_FOUND', 'The ' + req.topic + ' reference is missing.');
        return r.text().then(function (text) {
          return note + text;
        });
      });
    },

    /**
     * { xml, cells, live } -> the page's model XML prepared (D-43): `cells` null for a new diagram (the whole page, by
     * draw.io's normalizeModel), or the ids of the cells an edit adds or changes (only those). `live: true` with `cells`
     * (an edit of the open diagram) leaves edge parents and containers as they are: `patch` applies those rules on the
     * page as it is then, which may have changed since the agent read it. Errors: PARSE_ERROR for XML the browser can
     * not read, INVALID_ARGUMENT for XML that is not one page's mxGraphModel. Otherwise best effort, like drawio-mcp:
     * whatever fails here returns the page as it came, and a page that needs nothing comes back byte for byte.
     */
    prepare: function (req) {
      var xml = String(req.xml);
      // XML draw.io can not read is an error, not a page to prepare: draw.io would drop part of it wherever it went next.
      var doc = parsed(xml);
      if (!doc.documentElement || doc.documentElement.nodeName !== 'mxGraphModel') throw err('INVALID_ARGUMENT', 'Give the model of one page (mxGraphModel).');
      var u = ge.ui;
      if (!u || !u.editor || !u.editor.graph || typeof u.createTemporaryGraph !== 'function') return xml;
      var only = null;
      if (Array.isArray(req.cells)) {
        only = Object.create(null);
        for (var i = 0; i < req.cells.length; i++) only[String(req.cells[i])] = true;
      }
      var g = null;
      try {
        g = u.createTemporaryGraph(u.editor.graph.getStylesheet());
        return prepared(g, xml, doc, only, req.live === true);
      } catch (e) {
        return xml;
      } finally {
        if (g && typeof g.destroy === 'function') {
          try {
            g.destroy();
          } catch (e) {
            // a temporary graph nobody sees
          }
        }
      }
    },
  };

  /** `xml` (parsed: `doc`) prepared on the temporary graph `g`; `xml` itself when nothing changed. */
  function prepared(g, xml, doc, only, live) {
    var model = g.getModel();
    // Nothing below reads the view: the clean-up works on geometries, getCellStyle on the model and the stylesheet, and
    // getLabel falls back to getCellStyle. Without rendering, setRoot builds no DOM for the page.
    quiet(g);
    model.setRoot(decode(doc).root);
    var changed = 0;
    model.addListener(mxEvent.CHANGE, function (sender, evt) {
      changed += countedChanges(evt);
    });
    // One model update for all of it: one view validation, one layout manager pass and one automatic label placement
    // at the end, instead of one per changed cell (which made a page of thousands of cells take minutes).
    model.beginUpdate();
    try {
      try {
        // draw.io's own clean-up (what drawio-mcp's normalize-model.js ports): edges at the nearest common ancestor of
        // their ends, a geometry for edges written without one, containers grown around children they would clip.
        normalizeCells(g, only, live);
      } catch (e) {
        // Nothing half cleaned up: the label passes run on the page as it came.
        model.setRoot(decode(doc).root);
      }
      addLabelPerimeters(g, only);
      fitEdgeLabels(g, only);
    } finally {
      model.endUpdate();
    }
    if (!changed) return xml;
    var out = new mxCodec().encode(model);
    // The model's own settings (adaptiveColors, background, grid, page size) stay as they were.
    var el = doc.documentElement;
    for (var a = 0; a < el.attributes.length; a++) out.setAttribute(el.attributes[a].name, el.attributes[a].value);
    return mxUtils.getXml(out);
  }

  /**
   * A temporary graph that draws nothing and runs no layouts: a style key or a container that grew would otherwise make
   * draw.io's layout manager lay out a stack or table container again and move the user's shapes in it, which
   * drawio-mcp's preparation (a model without layouts) never does. The open editor lays them out when the change arrives.
   */
  function quiet(g) {
    if (g.view) g.view.rendering = false;
    if (g.layoutManager && typeof g.layoutManager.setEnabled === 'function') g.layoutManager.setEnabled(false);
  }

  /** The changes of one model update that count: those after its last root change (a reset to the page as it came). */
  function countedChanges(evt) {
    var list = evt && typeof evt.getProperty === 'function' ? evt.getProperty('changes') : null;
    if (!list || typeof list.length !== 'number') return 1;
    var n = 0;
    for (var i = list.length - 1; i >= 0; i--) {
      if (typeof mxRootChange === 'function' && list[i] instanceof mxRootChange) break;
      n++;
    }
    return n;
  }

  /** The root of `next` gets the id of the root of `base` (models decoded from XML). */
  function keepRootId(base, next) {
    if (base.root && next.root && base.root.getId() !== next.root.getId()) next.root.setId(base.root.getId());
  }

  /**
   * The lists of a diffCells result: inserted cells (EditorUi.DIFF_INSERT, cells as JSON with their id), updated ones
   * (EditorUi.DIFF_UPDATE, a map from id to what changed) and removed ones (EditorUi.DIFF_REMOVE).
   */
  function diffParts(diff) {
    var EU = window.EditorUi || {};
    return {
      inserted: diff[EU.DIFF_INSERT || 'i'] || [],
      updated: diff[EU.DIFF_UPDATE || 'u'] || {},
      removed: diff[EU.DIFF_REMOVE || 'r'] || [],
    };
  }

  /**
   * The ids of the cells a diffCells result (its {@link diffParts}) adds or changes, as a set, leaving out those whose
   * only change is their place among their siblings (`previous`, after a cell inserted before them).
   */
  function touchedCells(parts) {
    var ids = Object.create(null);
    var inserted = parts.inserted;
    for (var i = 0; i < inserted.length; i++) if (inserted[i] && inserted[i].id != null) ids[String(inserted[i].id)] = true;
    var updated = parts.updated;
    for (var id in updated) {
      var keys = Object.keys(updated[id] || {});
      if (keys.length > 1 || (keys.length === 1 && keys[0] !== 'previous')) ids[id] = true;
    }
    return ids;
  }

  /**
   * draw.io's clean-up of model XML (Graph.normalizeModel, D-43). `only` null (a new diagram, as drawio-mcp prepares
   * one): the whole page. Otherwise (an edit: a set of cell ids) the same rules on those cells only, so the user's other
   * shapes stay as they are:
   * - an edge moves to the nearest common ancestor of its ends (mxGraphModel.updateEdgeParent) and gets a relative
   *   geometry when it has none;
   * - the container of a vertex grows (never shrinks or moves) to the vertex's bounds (getBoundingBoxFromGeometry), as
   *   normalizeModel grows one around its children: not when the container is collapsed or either has no absolute
   *   geometry, and not when it says expand=0 (the editor's own rule, Graph.isExtendParent). A container with
   *   transparentBounds (its bounds are its children's) does not grow but passes the change on to its own container. A
   *   container that grew makes its own container grow in turn, deepest first.
   * `live` (the open diagram's prepare, whose copy of the page may be out of date): only the geometry of edges, no moves
   * and no growth, which `patch` does on the page as it is. The rules read the styles in the model, not the view's
   * states, which on the open diagram still hold the styles from before the change. Every draw.io function is
   * feature-detected; a missing one skips its step.
   */
  function normalizeCells(g, only, live) {
    if (only == null) {
      if (typeof g.normalizeModel === 'function') g.normalizeModel();
      return;
    }
    var model = g.getModel();
    var root = model.getRoot();
    var levels = [];
    var queued = Object.create(null);
    var depth = function (cell) {
      var d = 0;
      for (var p = model.getParent(cell); p != null; p = model.getParent(p)) d++;
      return d;
    };
    var enqueue = function (cell) {
      var id = cell.getId();
      if (queued[id]) return;
      queued[id] = true;
      var d = depth(cell);
      (levels[d] = levels[d] || []).push(cell);
    };
    var edgeParents = !live && typeof model.updateEdgeParent === 'function';
    var containers =
      !live && typeof g.getBoundingBoxFromGeometry === 'function' && typeof g.isTransparentBounds === 'function' && typeof g.getCurrentCellStyle === 'function';
    // getCurrentCellStyle (also in isTransparentBounds and getBoundingBoxFromGeometry) reads the view's state of a cell,
    // which the open diagram revalidates only when its model update ends: read the model's style instead.
    var ownStyle = Object.prototype.hasOwnProperty.call(g, 'getCurrentCellStyle') ? g.getCurrentCellStyle : null;
    var currentStyle = g.getCurrentCellStyle;
    if (containers)
      g.getCurrentCellStyle = function (cell) {
        return currentStyle.call(this, cell, true);
      };
    model.beginUpdate();
    try {
      for (var id in only) {
        var cell = model.getCell(id);
        if (cell == null) continue;
        if (model.isEdge(cell)) {
          if (edgeParents) model.updateEdgeParent(cell, root);
          if (model.getGeometry(cell) == null) {
            var eg = new mxGeometry();
            eg.relative = true;
            model.setGeometry(cell, eg);
          }
        } else if (containers && model.isVertex(cell)) enqueue(cell);
      }
      // Deepest first: a container is looked at once all its queued children grew it (its level is above theirs).
      for (var d = levels.length - 1; d > 0; d--) {
        var level = levels[d] || [];
        for (var i = 0; i < level.length; i++) {
          var child = level[i];
          var parent = model.getParent(child);
          if (parent == null || !model.isVertex(parent) || model.isCollapsed(parent)) continue;
          if (g.isTransparentBounds(parent)) {
            enqueue(parent);
            continue;
          }
          if (String(g.getCurrentCellStyle(parent).expand) === '0') continue;
          var pg = model.getGeometry(parent);
          var cg = model.getGeometry(child);
          if (pg == null || pg.relative || cg == null || cg.relative) continue;
          var box = g.getBoundingBoxFromGeometry([child], false);
          if (box == null) continue;
          var w = Math.max(pg.width, box.x + box.width);
          var h = Math.max(pg.height, box.y + box.height);
          if (w > pg.width || h > pg.height) {
            pg = pg.clone();
            pg.width = w;
            pg.height = h;
            model.setGeometry(parent, pg);
            enqueue(parent);
          }
        }
      }
    } finally {
      if (containers) {
        if (ownStyle) g.getCurrentCellStyle = ownStyle;
        else delete g.getCurrentCellStyle;
      }
      model.endUpdate();
    }
  }

  // --- drawio-mcp's label passes (shared/label-perimeter.js at 1feb159, Apache-2.0; modified: ported to this draw.io's
  // own Graph, limited to the cells of a change, numbers read from style strings; D-43) ----------------------------------
  // Every pass adds style keys only, to the cells in `only` (all cells when null), and leaves keys a cell already has.

  function num(v, dflt) {
    var n = parseFloat(v);
    return isFinite(n) ? n : dflt;
  }

  function hasKey(style, key) {
    return new RegExp('(^|;)' + key + '=').test(style || '');
  }

  function appendStyle(model, cell, entries) {
    var s = model.getStyle(cell) || '';
    model.setStyle(cell, s + (s.length > 0 && s.charAt(s.length - 1) !== ';' ? ';' : '') + entries);
  }

  function eachCell(model, visit) {
    (function walk(cell) {
      for (var i = 0; i < model.getChildCount(cell); i++) {
        var child = model.getChildAt(cell, i);
        visit(child, cell);
        walk(child);
      }
    })(model.getRoot());
  }

  function labeled(g, cell) {
    var l = g.getLabel(cell);
    return l != null && String(l).trim().length > 0;
  }

  /**
   * labelPerimeter=1 on vertices with a label outside the shape on one side: an edge from that side ends at the label,
   * not inside it, as on icons from draw.io's sidebar (draw.io releases that know the key).
   */
  function addLabelPerimeters(g, only) {
    // draw.io's own rule for a label outside the shape, centered on one side.
    var onSide = window.Graph && window.Graph.isLabelOutsideOnSide;
    if (typeof onSide !== 'function') return;
    var model = g.getModel();
    eachCell(model, function (cell) {
      if ((only && !only[cell.getId()]) || !model.isVertex(cell) || !labeled(g, cell)) return;
      var style = g.getCellStyle(cell);
      if (style.labelPerimeter == null && onSide(style)) appendStyle(model, cell, 'labelPerimeter=1;');
    });
  }

  /** Absolute bounds of a vertex: its geometry plus the origins of the vertices it is in. */
  function absoluteBounds(model, cell) {
    var geo = model.getGeometry(cell);
    if (geo == null || geo.relative) return null;
    var x = geo.x;
    var y = geo.y;
    var parent = model.getParent(cell);
    while (parent != null && model.isVertex(parent)) {
      var pg = model.getGeometry(parent);
      if (pg == null || pg.relative) return null;
      x += pg.x;
      y += pg.y;
      parent = model.getParent(parent);
    }
    return { x: x, y: y, width: geo.width, height: geo.height };
  }

  /** How far a shape's outline is inside its bounds at `dy` from its middle (rhombus and ellipse narrow). */
  function insetAt(style, bounds, dy) {
    var t = Math.min(1, Math.abs(dy) / (bounds.height / 2));
    if (style.shape === 'rhombus' || style.perimeter === 'rhombusPerimeter') return (bounds.width / 2) * t;
    if (style.shape === 'ellipse' || style.shape === 'doubleEllipse' || style.perimeter === 'ellipsePerimeter')
      return (bounds.width / 2) * (1 - Math.sqrt(1 - t * t));
    return 0;
  }

  /** A label line without its `<…>` tags, to count the characters it shows (a measurement, not a sanitizer). */
  function withoutTags(line) {
    var out = '';
    var from = 0;
    for (;;) {
      var open = line.indexOf('<', from);
      var close = open < 0 ? -1 : line.indexOf('>', open + 1);
      if (close < 0) return out + line.slice(from);
      out += line.slice(from, open);
      from = close + 1;
    }
  }

  /** Estimated label size: 0.6 em per character (0.64 bold), 1.2 em per line, 2 px spacing on each side. */
  function labelSize(text, style) {
    var size = num(style.fontSize, 11);
    var bold = (num(style.fontStyle, 0) & 1) === 1;
    var lines = String(text).split(/<br\s*\/?>|\n/);
    var longest = 0;
    for (var i = 0; i < lines.length; i++) longest = Math.max(longest, withoutTags(lines[i]).replace(/&[a-z#0-9]+;/gi, 'x').length);
    return { width: longest * size * (bold ? 0.64 : 0.6) + 4, height: lines.length * size * 1.2 + 4 };
  }

  /** Where an edge with a fixed connection point (exitX/exitY, entryX/entryY) leaves or enters a vertex, or null. */
  function fixedPoint(style, bounds, prefix) {
    var x = num(style[prefix + 'X'], NaN);
    var y = num(style[prefix + 'Y'], NaN);
    if (!isFinite(x) || !isFinite(y)) return null;
    return { x: bounds.x + x * bounds.width, y: bounds.y + y * bounds.height, side: x === 0 || x === 1 ? 'h' : 'v' };
  }

  /** Whether an edge's label fits above the line: a straight horizontal edge between two vertices side by side. */
  function isLabelAboveLine(g, edge, style) {
    var model = g.getModel();
    var source = model.getTerminal(edge, true);
    var target = model.getTerminal(edge, false);
    var geo = model.getGeometry(edge);
    var raw = model.getStyle(edge) || '';
    if (
      source == null ||
      target == null ||
      geo == null ||
      !model.isVertex(source) ||
      !model.isVertex(target) ||
      (geo.points != null && geo.points.length > 0) ||
      (geo.offset != null && (geo.offset.x !== 0 || geo.offset.y !== 0)) ||
      hasKey(raw, 'verticalAlign') ||
      hasKey(raw, 'labelPosition') ||
      hasKey(raw, 'verticalLabelPosition') ||
      style.curved == 1 ||
      /Elbow|elbowEdgeStyle|entityRelation|segmentEdgeStyle/.test(style.edgeStyle || '')
    )
      return false;
    var a = absoluteBounds(model, source);
    var b = absoluteBounds(model, target);
    if (a == null || b == null) return false;
    var exit = fixedPoint(style, a, 'exit');
    var entry = fixedPoint(style, b, 'entry');
    if ((exit != null && exit.side !== 'h') || (entry != null && entry.side !== 'h')) return false;
    var y1 = exit != null ? exit.y : a.y + a.height / 2;
    var y2 = entry != null ? entry.y : b.y + b.height / 2;
    if (Math.abs(y1 - y2) > 2 || (exit == null && entry == null && Math.abs(a.y + a.height / 2 - (b.y + b.height / 2)) > 2)) return false;
    var left = a.x <= b.x ? a : b;
    var right = left === a ? b : a;
    var gap = right.x - (left.x + left.width);
    if (gap <= 0 || (geo.x != null && geo.x !== 0)) return false;
    var leftStyle = g.getCellStyle(left === a ? source : target);
    var rightStyle = g.getCellStyle(left === a ? target : source);
    var size = labelSize(g.getLabel(edge), style);
    var dy = Math.abs(y1 - (left.y + left.height / 2)) + size.height / 2;
    return size.width <= gap + 2 * Math.min(insetAt(leftStyle, left, dy), insetAt(rightStyle, right, dy));
  }

  /**
   * The label gap on edges and on the labeled label cells of edges (the line stops at the text; draw.io releases after
   * 32.5.5), the label above the line on straight horizontal edges where it fits, and labelPlacement=auto on labeled
   * edges. Labels the diagram places itself and explicit backgrounds stay as they are.
   */
  function fitEdgeLabels(g, only) {
    var model = g.getModel();
    var gapEntries = function (cell) {
      var raw = model.getStyle(cell) || '';
      var bg = /(^|;)labelBackgroundColor=([^;]*)/.exec(raw);
      if (hasKey(raw, 'defaultLabelBackgroundColor') || (bg != null && bg[2] !== 'default')) return '';
      return (bg == null ? 'labelBackgroundColor=default;' : '') + 'defaultLabelBackgroundColor=page;';
    };
    eachCell(model, function (cell, parent) {
      if (only && !only[cell.getId()]) return;
      var hasLabel = labeled(g, cell);
      var isEdge = model.isEdge(cell);
      if (!isEdge && !(hasLabel && model.isVertex(cell) && model.isEdge(parent))) return;
      var style = g.getCellStyle(cell);
      var entries = gapEntries(cell);
      if (hasLabel && isEdge && isLabelAboveLine(g, cell, style)) entries += 'verticalAlign=bottom;';
      if (hasLabel && isEdge && !hasKey(model.getStyle(cell), 'labelPlacement') && !hasKey(model.getStyle(cell), 'verticalAlign') && style.horizontal != 0)
        entries += 'labelPlacement=auto;';
      if (entries) appendStyle(model, cell, entries);
    });
  }

  function mermaid(u, text) {
    need(u, 'parseMermaidDiagram');
    return waitFor(function () {
      return !window.EditorUi.isMermaidSupported || window.EditorUi.isMermaidSupported();
    }, 10000).then(function () {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          reject(err('TIMEOUT', 'The Mermaid conversion did not finish.'));
        }, 30000);
        var done = function (xml) {
          clearTimeout(timer);
          try {
            if (
              window.mxMermaidToDrawio &&
              typeof window.mxMermaidToDrawio.wrapGroup === 'function' &&
              typeof window.EditorUi.getInsertMermaidConfig === 'function'
            )
              xml = window.mxMermaidToDrawio.wrapGroup(xml, text, window.EditorUi.getInsertMermaidConfig());
          } catch (e) {
            // keep the unwrapped cells
          }
          resolve(modelXml(u, xml));
        };
        var failed = function (e) {
          clearTimeout(timer);
          reject(err('PARSE_ERROR', 'Mermaid: ' + ((e && e.message) || String(e))));
        };
        u.parseMermaidDiagram(text, null, done, failed, failed);
      });
    });
  }

  /** Cells XML (an mxGraphModel or bare cells) as a whole page model. */
  function modelXml(u, xml) {
    var doc = mxUtils.parseXml(xml);
    if (doc.documentElement && doc.documentElement.nodeName === 'mxGraphModel') return mxUtils.getXml(doc.documentElement);
    var cells = u.stringToCells(xml);
    var g = u.createTemporaryGraph(u.editor.graph.getStylesheet());
    g.model.beginUpdate();
    try {
      g.importCells(cells, 20, 20, g.getDefaultParent());
    } finally {
      g.model.endUpdate();
    }
    return mxUtils.getXml(new mxCodec().encode(g.getModel()));
  }

  function csv(u, text) {
    need(u, 'importCsv');
    return new Promise(function (resolve, reject) {
      var tg = u.createTemporaryGraph(u.editor.graph.getStylesheet());
      var handleError = u.handleError;
      var animation = u.allowAnimation;
      var finished = false;
      var restore = function () {
        u.handleError = handleError;
        u.allowAnimation = animation;
      };
      var timer = setTimeout(function () {
        if (finished) return;
        finished = true;
        restore();
        reject(err('TIMEOUT', 'The CSV import did not finish.'));
      }, 30000);
      u.handleError = function (e) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        restore();
        reject(err('PARSE_ERROR', 'CSV: ' + ((e && e.message) || String(e))));
      };
      u.allowAnimation = false;
      try {
        u.importCsv(
          text,
          function () {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            restore();
            resolve(mxUtils.getXml(new mxCodec().encode(tg.getModel())));
          },
          tg,
          true,
        );
      } catch (e) {
        u.handleError(e);
      }
    });
  }

  /** Every shape of the sidebar libraries with its title, search words, library and exact style (or cells). */
  function shapeIndex(u) {
    var sb = u.sidebar;
    if (!sb || !sb.taglist) throw err('UNSUPPORTED', 'The shape libraries are not loaded.');
    if (typeof sb.updateSearchIndex === 'function') {
      try {
        sb.updateSearchIndex();
      } catch (e) {
        // the libraries' own entries are enough
      }
    }
    var byFn = new Map();
    for (var tag in sb.taglist) {
      if (/^[A-Z]\d{3}$/.test(tag)) continue; // Soundex keys
      var entries = sb.taglist[tag] && sb.taglist[tag].entries;
      if (!entries) continue;
      for (var i = 0; i < entries.length; i++) {
        var fn = entries[i];
        var list = byFn.get(fn);
        if (!list) byFn.set(fn, (list = []));
        list.push(tag);
      }
    }
    var out = [];
    var seen = {};
    var captured = null;
    var createItem = sb.createItem;
    sb.createItem = function (cells, title, showLabel, showTitle, width, height) {
      captured = { cells: cells, title: title, w: width, h: height };
      return document.createElement('a');
    };
    try {
      byFn.forEach(function (tags, fn) {
        captured = null;
        try {
          fn();
        } catch (e) {
          return;
        }
        if (!captured || !captured.cells || !captured.cells.length) return;
        var c = captured.cells;
        var one = c.length === 1 && !c[0].getChildCount();
        var style = one ? c[0].getStyle() || '' : undefined;
        var xml = one ? undefined : mxUtils.getXml(sb.graph.encodeCells(c));
        var key = (style || xml || '') + '|' + (captured.title || '');
        if (seen[key]) return;
        seen[key] = true;
        var lib = fn.parentLibraries && fn.parentLibraries[0] ? fn.parentLibraries[0].id || null : null;
        var geo = c[0].getGeometry();
        out.push({
          title: String(captured.title || ''),
          tags: tags.join(' '),
          lib: lib,
          type: c[0].isEdge() ? 'edge' : 'vertex',
          style: style,
          xml: xml,
          w: Math.round(captured.w || (geo && geo.width) || 0),
          h: Math.round(captured.h || (geo && geo.height) || 0),
        });
      });
    } finally {
      sb.createItem = createItem;
    }
    return out;
  }
})();
