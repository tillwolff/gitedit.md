// Compares the image the open diagram editor exported for a write with what the hidden render instance renders for it
// (D-36, slow-disk audit; README "Images of writes"), with the real bundled draw.io in Electron. An Electron main
// script, not part of any build:
//
//   pnpm --filter @gitedit/desktop exec electron ../../packages/drawio/scripts/compare-write-images.mjs [--record]
//   (Linux without a display: prefix `xvfb-run -a` and pass `--no-sandbox` to electron)
//
// The editor frame is on `gitedit-drawio://app/…`, the render frame on `gitedit-drawio://render/…` (its own process,
// printed). Each case loads the same two-page diagram into both and compares the image bytes (PNG: every chunk but the
// embedded XML; SVG: everything but the `content` attribute and draw.io's random `ge-svg-…` id, which
// `normalizeDiagramSave` replaces with a stable one before a file is written). `--record` writes the `write-*` fixtures of
// `test/export.test.ts`. Exits with 1 when a case that must match does not.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, protocol } from 'electron';
import { overlayDir, webappDir } from './webapp.mjs';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const record = process.argv.includes('--record');
const version = JSON.parse(readFileSync(join(pkgRoot, 'drawio.json'), 'utf8')).version;

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'gitedit-drawio', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
]);

function page(id, name, cols, rows, background, label) {
  let cells = '<mxCell id="0"/><mxCell id="1" parent="0"/>';
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const v = `${id}v${r}_${c}`;
      cells += `<mxCell id="${v}" value="${label} ${r}.${c}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;shadow=1;" vertex="1" parent="1"><mxGeometry x="${c * 200}" y="${r * 140}" width="140" height="70" as="geometry"/></mxCell>`;
      if (c > 0)
        cells += `<mxCell id="${id}e${r}_${c}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;" edge="1" parent="1" source="${id}v${r}_${c - 1}" target="${v}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
    }
  return `<diagram id="${id}" name="${name}"><mxGraphModel dx="0" dy="0" grid="1" gridSize="10"${background ? ` background="${background}"` : ''}><root>${cells}</root></mxGraphModel></diagram>`;
}
const TWO_PAGES = `<mxfile host="GitEdit">${page('p1', 'Page-1', 3, 1, '#FFF2CC', 'Alpha')}${page('p2', 'Page-2', 2, 1, '#E1D5E7', 'Beta')}</mxfile>`;
const LARGE = `<mxfile host="GitEdit">${page('b1', 'Page-1', 20, 15, null, 'Box')}</mxfile>`;

const params = (dark) =>
  `embed=1&proto=json&configure=1&lockdown=1&stealth=1&pwa=0&plugins=0&splash=0&noSaveBtn=1&saveAndExit=0&noExitBtn=1&spin=1&libraries=1&ui=simple&dark=${dark}&lang=en`;
const host = `<!doctype html><html><body style="margin:0">
<iframe id=ed sandbox="allow-scripts allow-same-origin" src="gitedit-drawio://app/${version}/gitedit.html?${params(process.env.DARK === '1' ? 1 : 0)}" style="width:1300px;height:850px;border:0"></iframe>
<div style="position:fixed;left:-12000px;top:0;width:1024px;height:768px;opacity:0"><iframe id=re sandbox="allow-scripts allow-same-origin" src="gitedit-drawio://render/${version}/gitedit.html?${params(0)}" style="width:100%;height:100%;border:0"></iframe></div>
<script>
const frames = { ed: document.getElementById('ed'), re: document.getElementById('re') };
const origins = { ed: 'gitedit-drawio://app', re: 'gitedit-drawio://render' };
const pending = { ed: null, re: null };
const booted = { ed: false, re: false };
window.req = (k, msg) => new Promise((r) => { pending[k] = r; frames[k].contentWindow.postMessage(JSON.stringify(msg), origins[k]); });
addEventListener('message', (e) => {
  const k = e.origin === origins.ed ? 'ed' : e.origin === origins.re ? 're' : null;
  if (!k || typeof e.data !== 'string') return;
  const m = JSON.parse(e.data);
  if (m.event === 'configure') return frames[k].contentWindow.postMessage(JSON.stringify({ action: 'configure', config: { compressXml: false, suppressNewWindows: true, settingsName: 'gitedit', enableAi: false } }), origins[k]);
  if (m.event === 'init') { booted[k] = true; if (booted.ed && booted.re) document.title = 'init'; return; }
  if (m.event === 'autosave') return;
  if (pending[k]) { const p = pending[k]; pending[k] = null; p(m); }
});
</script></body></html>`;

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
};

const bytesOf = (dataUri) => Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64');
function drawn(dataUri) {
  const b = bytesOf(dataUri);
  if (!dataUri.startsWith('data:image/png'))
    return b
      .toString('utf8')
      .replace(/ content="[^"]*"/, '')
      .replace(/ge-svg-[\w-]+/g, 'ge-svg-id');
  const parts = [];
  for (let i = 8; i < b.length;) {
    const len = b.readUInt32BE(i);
    const type = b.toString('latin1', i + 4, i + 8);
    if (type !== 'tEXt') parts.push(`${type}:${b.subarray(i + 8, i + 8 + len).toString('hex')}`);
    i += 12 + len;
  }
  return parts.join('|');
}

app.whenReady().then(async () => {
  protocol.handle('app', () => new Response(host, { headers: { 'content-type': 'text/html' } }));
  protocol.handle('gitedit-drawio', (request) => {
    const rel = decodeURIComponent(new URL(request.url).pathname).replace(`/${version}/`, '/');
    const file = rel === '/gitedit.html' || rel.startsWith('/gitedit/') ? join(overlayDir, rel) : join(webappDir(), rel);
    try {
      return new Response(readFileSync(file), { headers: { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  const win = new BrowserWindow({ width: 1300, height: 850, show: true, webPreferences: { sandbox: true, contextIsolation: true } });
  const js = (s) => win.webContents.executeJavaScript(s);
  win.webContents.on('page-title-updated', async (_e, title) => {
    if (title !== 'init') return;
    let failed = false;
    try {
      const frame = (k) => win.webContents.mainFrame.frames.find((f) => f.url.startsWith(`gitedit-drawio://${k}/`));
      console.log(`processes: editor ${frame('app').osProcessId}, render ${frame('render').osProcessId}, app ${win.webContents.mainFrame.osProcessId}`);
      const hook = `(function(){var o=EditorUi.prototype.getFileData;EditorUi.prototype.getFileData=function(){window.__ui=this;return o.apply(this,arguments)};})();1`;
      await frame('app').executeJavaScript(hook);
      // What the editor sent for a write before (DiagramEditor), and what the render instance sends (DrawioRenderer).
      const editorPng = (x) => ({ action: 'export', format: 'xmlpng', border: 0, scale: 1, spinKey: 'saving', ...x });
      const editorSvg = (x) => ({
        action: 'export',
        format: 'xmlsvg',
        border: 0,
        theme: 'light',
        embedImages: true,
        embedFonts: true,
        spinKey: 'saving',
        ...x,
      });
      const renderPng = (x) => ({ action: 'export', format: 'xmlpng', border: 0, scale: 1, ...x, gitEditActualSize: true });
      const renderSvg = (x) => ({
        action: 'export',
        format: 'xmlsvg',
        border: 0,
        theme: 'light',
        embedImages: true,
        embedFonts: true,
        ...x,
        gitEditActualSize: true,
      });
      const onPage2 = '__ui.selectPage(__ui.pages[1]);1';
      const cases = [
        {
          name: 'png, first page (editor on page 1)',
          xml: TWO_PAGES,
          ed: editorPng({ currentPage: false, background: '#FFF2CC' }),
          re: renderPng({ currentPage: false, background: '#FFF2CC' }),
        },
        { name: 'svg, first page (editor on page 1)', xml: TWO_PAGES, ed: editorSvg({ currentPage: false }), re: renderSvg({ currentPage: false }) },
        {
          name: 'png, first page (editor on page 2)',
          xml: TWO_PAGES,
          setup: onPage2,
          ed: editorPng({ currentPage: false, background: '#FFF2CC' }),
          re: renderPng({ currentPage: false, background: '#FFF2CC' }),
          record: 'p1',
        },
        {
          name: 'svg, first page (editor on page 2)',
          xml: TWO_PAGES,
          setup: onPage2,
          ed: editorSvg({ currentPage: false }),
          re: renderSvg({ currentPage: false }),
          record: 'p1',
        },
        {
          name: 'png, page 2 by id',
          xml: TWO_PAGES,
          setup: onPage2,
          ed: editorPng({ pageId: 'p2', currentPage: false, background: '#E1D5E7' }),
          re: renderPng({ pageId: 'p2', currentPage: false, background: '#E1D5E7' }),
          record: 'p2',
        },
        {
          name: 'png, 300 shapes (editor at 100 %)',
          xml: LARGE,
          setup: '__ui.editor.graph.zoomTo(1);1',
          ed: editorPng({ currentPage: false }),
          re: renderPng({ currentPage: false }),
        },
        {
          name: 'png, 300 shapes (editor at the zoom it fitted, informational)',
          xml: LARGE,
          ed: editorPng({ currentPage: false }),
          re: renderPng({ currentPage: false }),
          mayDiffer: true,
        },
      ];
      for (const c of cases) {
        await js(`req('ed', ${JSON.stringify({ action: 'load', xml: c.xml, autosave: 1 })})`);
        await js(`req('ed', { action: 'export', format: 'xml', gitEditId: 'x' })`);
        if (c.setup) await frame('app').executeJavaScript(c.setup);
        const a = await js(`req('ed', ${JSON.stringify({ ...c.ed, gitEditId: 'e' })})`);
        await js(`req('re', ${JSON.stringify({ action: 'load', xml: c.xml, autosave: 1 })})`);
        const b = await js(`req('re', ${JSON.stringify({ ...c.re, gitEditId: 'r' })})`);
        const same = drawn(a.data) === drawn(b.data);
        if (!same && !c.mayDiffer) failed = true;
        console.log(`${same ? 'same     ' : 'DIFFERENT'} ${c.name}`);
        if (record && c.record) {
          const ext = a.data.startsWith('data:image/png') ? 'png' : 'svg';
          const dir = join(pkgRoot, 'test', 'fixtures');
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, `write-editor-${c.record}.${ext}`), bytesOf(a.data));
          writeFileSync(join(dir, `write-render-${c.record}.${ext}`), bytesOf(b.data));
        }
      }
    } catch (err) {
      console.error(err);
      failed = true;
    }
    app.exit(failed ? 1 : 0);
  });
  await win.loadURL('app://gitedit/index.html');
  setTimeout(() => {
    console.error('draw.io did not start');
    app.exit(1);
  }, 120_000);
});
