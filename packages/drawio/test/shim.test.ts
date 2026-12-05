// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { drawioPngExportRequest, drawioSvgExportRequest } from '../src/index';

/**
 * Our shim's actual-size exports (`webapp/gitedit/shim.js`; slow-disk audit, D-36) against a stand-in for draw.io's
 * EditorUi / Editor: the open page is zoomed to 100 % right before draw.io draws it, only when the request asks for
 * it, and never for a page drawn in a temporary graph. That the images then equal the editor's at 100 % byte for byte
 * was measured with the real draw.io in Electron (see the package README, "Images of writes").
 */
interface FakeGraph {
  readonly name: string;
  readonly view: { scale: number };
  zoomTo(scale: number): void;
}

const log: string[] = [];
function graph(name: string, scale: number): FakeGraph {
  return {
    name,
    view: { scale },
    zoomTo(s) {
      log.push(`zoom ${name} ${s}`);
      this.view.scale = s;
    },
  };
}

class Editor {
  readonly graph = graph('editor', 0.65);
  exportToCanvas(..._args: unknown[]): void {
    const g = (_args[11] as FakeGraph | undefined) ?? this.graph;
    log.push(`png ${g.name} at ${g.view.scale}`);
  }
}

class EditorUi {
  readonly editor = new Editor();
  readonly pages = null;
  getEmbeddedSvg(_xml: string, g: FakeGraph): void {
    log.push(`svg ${g.name} at ${g.view.scale}`);
  }
}

/** draw.io's own message handler, registered after the shim's: it draws the export synchronously. */
function drawioExport(ui: EditorUi, request: Record<string, unknown>, o: { readonly temporary?: boolean } = {}): void {
  window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(request), source: window.parent }));
  const g = o.temporary ? graph('temporary', 1) : ui.editor.graph;
  if (request['format'] === 'xmlpng') ui.editor.exportToCanvas(() => {}, null, null, null, null, null, null, 1, false, false, null, g, 0);
  else ui.getEmbeddedSvg('<mxfile/>', g);
}

beforeAll(() => {
  Object.assign(window, { EditorUi, Editor });
  // The shim is a classic script that runs before draw.io's bootstrap.
  new Function(readFileSync(join(import.meta.dirname, '../webapp/gitedit/shim.js'), 'utf8'))();
});

describe('webapp/gitedit/shim.js: exports at 100 % (the render instance, D-36)', () => {
  it('zooms the open page to 100 % right before draw.io draws an xmlpng or xmlsvg export that asks for it', () => {
    const ui = new EditorUi();
    log.length = 0;
    drawioExport(ui, { ...drawioPngExportRequest({ actualSize: true }), gitEditId: 'a' });
    expect(log).toEqual(['zoom editor 1', 'png editor at 1']);

    const svgUi = new EditorUi();
    log.length = 0;
    drawioExport(svgUi, { ...drawioSvgExportRequest({ actualSize: true }), gitEditId: 'b' });
    expect(log).toEqual(['zoom editor 1', 'svg editor at 1']);
  });

  it('leaves the zoom alone without the request field (the editor) and for a page drawn in a temporary graph', () => {
    const ui = new EditorUi();
    log.length = 0;
    drawioExport(ui, { ...drawioPngExportRequest(), gitEditId: 'c' });
    drawioExport(ui, { ...drawioSvgExportRequest(), gitEditId: 'd' });
    drawioExport(ui, { ...drawioPngExportRequest({ page: { id: 'p2' }, actualSize: true }), gitEditId: 'e' }, { temporary: true });
    expect(log).toEqual(['png editor at 0.65', 'svg editor at 0.65', 'png temporary at 1']);
    expect(ui.editor.graph.view.scale).toBe(0.65);
  });
});
