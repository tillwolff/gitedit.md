import { describe, expect, it } from 'vitest';
import { drawioConfig, drawioEditorUrl, drawioRenderBase, parseDrawioMessage, parseXml, pngFromDataUri, prettyXml, svgFromDataUri } from '../src/index';
import { drawioRequestTimeoutMs } from '../src/dom/index';

describe('drawioEditorUrl (IMPLEMENTATION 3.9 "URL parameters")', () => {
  it("builds the embed URL that removes draw.io's own Save/Exit buttons and network features", () => {
    const url = new URL(drawioEditorUrl({ base: 'gitedit-drawio://app/31.5.3', dark: true }).replace('gitedit-drawio:', 'https:'));
    expect(url.pathname).toBe('/31.5.3/gitedit.html');
    const p = url.searchParams;
    const expected = {
      embed: '1',
      proto: 'json',
      configure: '1',
      lockdown: '1',
      stealth: '1',
      pwa: '0',
      plugins: '0',
      noSaveBtn: '1',
      saveAndExit: '0',
      noExitBtn: '1',
      ui: 'simple',
      dark: '1',
    };
    expect(Object.fromEntries(Object.keys(expected).map((k) => [k, p.get(k)]))).toEqual(expected);
  });

  it('serves the hidden render instance from its own host on the desktop, so it runs in its own process (D-36)', () => {
    expect(drawioRenderBase('gitedit-drawio://app/31.5.3/')).toBe('gitedit-drawio://render/31.5.3/');
    // dev:web serves draw.io from the app's own origin: one origin, one process.
    expect(drawioRenderBase('/__drawio/31.5.3/')).toBe('/__drawio/31.5.3/');
    expect(drawioRenderBase('http://127.0.0.1:5317/__drawio/31.5.3/')).toBe('http://127.0.0.1:5317/__drawio/31.5.3/');
  });

  it('gives a request time by the diagram’s size, not 30 s for every diagram (slow-disk audit, D-36)', () => {
    expect(drawioRequestTimeoutMs(0)).toBe(10_000);
    expect(drawioRequestTimeoutMs(20_000)).toBe(12_000);
    expect(drawioRequestTimeoutMs(1_000_000)).toBe(110_000);
  });

  it('configures uncompressed XML, no new windows and the pass-through keys', () => {
    const c = drawioConfig();
    expect(c['compressXml']).toBe(false);
    expect(c['suppressNewWindows']).toBe(true);
    expect((c['passThroughKeys'] as { command: string }[]).map((k) => k.command)).toEqual(['save', 'close', 'quickOpen', 'palette', 'focusHeader']);
  });

  it('keeps draw.io from focusing its frame itself only when asked (the hidden render instance)', () => {
    expect(drawioConfig()).not.toHaveProperty('noAutoFocus');
    expect(drawioConfig({ autoFocus: true })).not.toHaveProperty('noAutoFocus');
    expect(drawioConfig({ autoFocus: false })['noAutoFocus']).toBe(true);
  });
});

describe('parseDrawioMessage (protocol rules)', () => {
  it('accepts known events and drops everything else', () => {
    expect(parseDrawioMessage('{"event":"init"}')).toEqual({ event: 'init' });
    expect(parseDrawioMessage('{"event":"autosave","xml":"<mxfile/>","scale":1}')).toEqual({ event: 'autosave', xml: '<mxfile/>' });
    expect(parseDrawioMessage('{"event":"load","xml":"<x/>","containerSize":{"height":0}}')).toEqual({ event: 'load', xml: '<x/>', containerHeight: 0 });
    expect(parseDrawioMessage('{"event":"export","format":"svg","data":"d","xml":"x","message":{"gitEditId":"ge-1","action":"export"}}')).toEqual({
      event: 'export',
      format: 'svg',
      data: 'd',
      xml: 'x',
      message: { gitEditId: 'ge-1' },
    });
    expect(parseDrawioMessage('{"event":"shortcut","command":"save"}')).toEqual({ event: 'shortcut', command: 'save' });
    // The answer to `merge` (reloading a diagram that changed on disk without moving the open page, FR-REPO-09, D-28).
    expect(parseDrawioMessage('{"event":"merge","message":{"action":"merge"}}')).toEqual({ event: 'merge' });
    expect(parseDrawioMessage('{"event":"merge","error":"bad"}')).toEqual({ event: 'merge', error: 'bad' });
    expect(parseDrawioMessage('{"event":"merge","error":{"x":1}}')).toEqual({ event: 'merge', error: 'The diagram could not be merged.' });
    const bad = [{ event: 'init' }, '{', '"init"', '{"event":"autosave"}', '{"event":"autosave","xml":3}', '{"event":"evil"}', '{"event":"openLink"}', 'null'];
    expect(bad.map((b) => parseDrawioMessage(b))).toEqual(bad.map(() => null));
  });

  it('decodes PNG data URIs to the exported bytes', () => {
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 128]);
    expect(pngFromDataUri(`data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`)).toEqual(bytes);
  });

  it('decodes SVG data URIs', () => {
    expect(svgFromDataUri(`data:image/svg+xml;base64,${btoa('<svg/>')}`)).toBe('<svg/>');
    expect(svgFromDataUri('data:image/svg+xml,%3Csvg%2F%3E')).toBe('<svg/>');
    expect(() => svgFromDataUri('data:text/html,<p>')).toThrow(/unexpected SVG export/);
  });
});

describe('parseXml / prettyXml', () => {
  it('decodes entities and CDATA, skips the prolog, and records element offsets', () => {
    const src = '<?xml version="1.0"?>\n<!DOCTYPE x>\n<a k="&lt;b&gt;&#10;&#x41;&amp;"><b/><![CDATA[<raw>]]>t&amp;</a>';
    const doc = parseXml(src);
    expect(doc.prolog).toBe('<?xml version="1.0"?>\n<!DOCTYPE x>\n');
    expect(doc.root.attrs).toEqual([['k', '<b>\nA&']]);
    expect(doc.root.children).toEqual([expect.objectContaining({ kind: 'element', name: 'b' }), { kind: 'text', text: '<raw>' }, { kind: 'text', text: 't&' }]);
    expect(src.slice(doc.root.start, doc.root.end)).toBe(src.slice(src.indexOf('<a')));
  });

  it('reads attributes in either quotes with whitespace around "=", and long runs of whitespace or colons parse in linear time (CodeQL js/polynomial-redos)', () => {
    expect(parseXml(`<a b = "1"\n\tc='2 "x"'d="3"/>`).root.attrs).toEqual([
      ['b', '1'],
      ['c', '2 "x"'],
      ['d', '3'],
    ]);
    const tabs = '\t'.repeat(200_000);
    const colons = ':'.repeat(200_000);
    for (const bad of [`<a${tabs}`, `<a ${colons}`, `<a ${colons}=`, `<a b=${tabs}`]) expect(() => parseXml(bad)).toThrow(/expected/);
    expect(parseXml(`<a${tabs}b="1"${tabs}/>`).root.attrs).toEqual([['b', '1']]);
  });

  it('rejects malformed XML with PARSE_ERROR', () => {
    const codes = ['', '<a>', '<a></b>', '<a b="1></a>', '<a/><b/>'].map((bad) => {
      try {
        parseXml(bad);
        return 'parsed';
      } catch (err) {
        return (err as { code?: string }).code;
      }
    });
    expect(codes).toEqual(['PARSE_ERROR', 'PARSE_ERROR', 'PARSE_ERROR', 'PARSE_ERROR', 'PARSE_ERROR']);
  });

  it('prints the way draw.io desktop writes .drawio files', () => {
    expect(prettyXml(parseXml('<a x="1&#10;2"><b/><c>t</c><d><e/></d></a>').root)).toBe('<a x="1&#10;2">\n  <b />\n  <c>t</c>\n  <d>\n    <e />\n  </d>\n</a>');
  });
});
