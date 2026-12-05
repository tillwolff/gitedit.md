/*
 * GitEdit.md shim for the bundled draw.io webapp (IMPLEMENTATION 3.9 "Approach"). MIT licensed, our own code.
 * Runs before draw.io's bootstrap script and adds what the embed protocol lacks:
 *
 * - URL globals that point at diagrams.net, Google or other services are pinned to null, so draw.io never builds a
 *   network URL from them (the CSP blocks such requests anyway; FR-DIO-08).
 * - window.open is a no-op: links go through the protocol's openLink event (suppressNewWindows), never a new window.
 * Plugins are off through the `plugins=0` URL parameter; draw.io's AI features need the network, which the CSP denies.
 */
(function () {
  'use strict';
  // Only globals whose defaults point off this machine; local paths (templates, shapes, resources) keep theirs.
  var pinned = [
    'EXPORT_URL',
    'DRAWIO_BASE_URL',
    'DRAWIO_LIGHTBOX_URL',
    'DRAWIO_VIEWER_URL',
    'VSS_CONVERT_URL',
    'ICONSEARCH_PATH',
    'ICON_SERVICE_PATH',
    'NOTIFICATIONS_URL',
    'DRAWIO_LOG_URL',
    'PLANT_URL',
    'RT_WEBSOCKET_URL',
    'DRAWIO_GITLAB_URL',
    'DRAWIO_GITHUB_URL',
    'DRAWIO_GITHUB_API_URL',
  ];
  for (var i = 0; i < pinned.length; i++) {
    try {
      Object.defineProperty(window, pinned[i], {
        configurable: false,
        enumerable: true,
        get: function () {
          return null;
        },
        set: function () {},
      });
    } catch (e) {
      // already defined: leave it
    }
  }
  window.DRAWIO_PUBLIC_BUILD = true;
  window.mxLoadSettings = true;
  window.open = function () {
    return null;
  };
})();

/*
 * Export page for xmlsvg (FR-DIO-07, D-27). draw.io's embed `export` action renders `xmlpng` for `pageId`, or for the
 * first page unless `currentPage` is true, in a temporary graph; `xmlsvg` always shows the page that is open. This
 * gives `xmlsvg` the same two fields with the same meaning, with the temporary-graph technique draw.io itself uses
 * when it saves a `.svg` file while another page is open (EditorUi.getFileData). Only requests that carry the fields
 * are touched, the user's page and undo history stay as they are, and the embedded XML still holds every page.
 * If draw.io's internals ever change shape, the export falls back to draw.io's own behaviour (the open page).
 *
 * Actual size (`gitEditActualSize: true` on an `xmlpng` or `xmlsvg` export; slow-disk audit, D-36). draw.io draws the
 * open page at the view's zoom and rounds the image's size at that zoom, so an export at another zoom can be a pixel
 * larger or smaller. The hidden render instance asks for every export at 100 %: the open page's view is zoomed to 1
 * right before draw.io draws it, so its images are byte for byte what the editor exports at 100 % (pages that are not
 * open are drawn in a temporary graph at 100 % anyway).
 */
(function () {
  'use strict';
  var pending = null;
  var patched = false;

  window.addEventListener('message', function (evt) {
    // Runs before draw.io's own handler (registered later), for the same message.
    if (evt.source !== window.parent || typeof evt.data !== 'string' || evt.data.lastIndexOf('{"action":"export"', 0) !== 0) return;
    var data;
    try {
      data = JSON.parse(evt.data);
    } catch (e) {
      return;
    }
    if (!data || (data.format !== 'xmlsvg' && data.format !== 'xmlpng')) return;
    var svgPage = data.format === 'xmlsvg' && (data.pageId != null || typeof data.currentPage === 'boolean');
    var atActualSize = data.gitEditActualSize === true;
    if (!svgPage && !atActualSize) return;
    patch();
    pending = {
      svgPage: svgPage,
      pageId: data.pageId != null ? String(data.pageId) : null,
      currentPage: data.currentPage === true,
      background: data.background,
      actualSize: atActualSize,
    };
    // draw.io answers synchronously inside its handler; a request it did not run must not leak into a later export.
    setTimeout(function () {
      pending = null;
    }, 0);
  });

  function patch() {
    var EditorUi = window.EditorUi;
    if (patched || typeof EditorUi !== 'function' || typeof EditorUi.prototype.getEmbeddedSvg !== 'function') return;
    patched = true;
    var original = EditorUi.prototype.getEmbeddedSvg;
    // (xml, graph, url, noHeader, callback, ignoreSelection, redirect, embedImages, background, ...)
    EditorUi.prototype.getEmbeddedSvg = function (xml, graph, url, noHeader, callback) {
      var request = pending;
      pending = null;
      var temp = null;
      try {
        temp = request && request.svgPage && graph === this.editor.graph ? pageGraph(this, request) : null;
      } catch (e) {
        temp = null;
      }
      if (!temp) {
        if (request && request.actualSize && graph === this.editor.graph) actualSize(graph);
        return original.apply(this, arguments);
      }
      var args = Array.prototype.slice.call(arguments);
      var remove = function () {
        if (temp.graph.container && temp.graph.container.parentNode) temp.graph.container.parentNode.removeChild(temp.graph.container);
      };
      args[1] = temp.graph;
      if (request.background == null) args[8] = temp.background;
      args[4] = function (svg) {
        remove();
        if (typeof callback === 'function') callback(svg);
      };
      try {
        return original.apply(this, args);
      } catch (e) {
        remove();
        throw e;
      }
    };
    // xmlpng draws through Editor.exportToCanvas (callback, width, imageCache, background, error, limitHeight,
    // ignoreSelection, scale, transparent, addShadow, converter, graph, ...): the open page's graph is the editor's.
    var Editor = window.Editor;
    if (typeof Editor !== 'function' || typeof Editor.prototype.exportToCanvas !== 'function') return;
    var toCanvas = Editor.prototype.exportToCanvas;
    Editor.prototype.exportToCanvas = function () {
      var request = pending;
      var graph = arguments[11] || this.graph;
      if (request && request.actualSize && graph === this.graph) {
        pending = null;
        actualSize(graph);
      }
      return toCanvas.apply(this, arguments);
    };
  }

  /** Zooms the editor's view to 100 % (synchronous: draw.io draws the export right after). */
  function actualSize(graph) {
    try {
      if (graph.view && graph.view.scale !== 1 && typeof graph.zoomTo === 'function') graph.zoomTo(1);
    } catch (e) {
      // draw.io exports at the zoom it has
    }
  }

  /** A temporary graph showing the requested page, or null when that is the open page (or pages are off). */
  function pageGraph(ui, request) {
    var pages = ui.pages;
    if (!pages || !pages.length || typeof ui.createTemporaryGraph !== 'function' || typeof ui.updatePageRoot !== 'function') return null;
    var page = null;
    var index = -1;
    if (request.pageId != null) {
      for (var i = 0; i < pages.length; i++) {
        if (pages[i].getId() === request.pageId) {
          page = pages[i];
          index = i;
        }
      }
      // An unknown id falls back to the open page, as draw.io does for xmlpng.
      if (!page) return null;
    } else if (!request.currentPage) {
      page = pages[0];
      index = 0;
    }
    if (!page || page === ui.currentPage) return null;
    ui.updatePageRoot(page);
    var editorGraph = ui.editor.graph;
    var graph = ui.createTemporaryGraph(editorGraph.getStylesheet());
    var viewState = page.viewState || {};
    var getGlobalVariable = graph.getGlobalVariable;
    graph.getGlobalVariable = function (name) {
      if (name === 'page') return page.getName();
      if (name === 'pagenumber') return index + 1;
      return getGlobalVariable.apply(this, arguments);
    };
    if (viewState.backgroundImage != null && typeof editorGraph.setBackgroundImage === 'function') {
      graph.setBackgroundImage = editorGraph.setBackgroundImage;
      graph.setBackgroundImage(viewState.backgroundImage);
    }
    if (viewState.shadowVisible != null) graph.shadowVisible = viewState.shadowVisible;
    document.body.appendChild(graph.container);
    graph.model.setRoot(page.root);
    var background = viewState.background != null && viewState.background !== 'none' ? viewState.background : null;
    return { graph: graph, background: background };
  }
})();
