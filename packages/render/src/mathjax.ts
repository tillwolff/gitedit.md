import { liteAdaptor, type LiteAdaptor } from '@mathjax/src/js/adaptors/liteAdaptor.js';
import type { LiteElement } from '@mathjax/src/js/adaptors/lite/Element.js';
import type { LiteText } from '@mathjax/src/js/adaptors/lite/Text.js';
import { AssistiveMmlHandler } from '@mathjax/src/js/a11y/assistive-mml.js';
import { RegisterHTMLHandler } from '@mathjax/src/js/handlers/html.js';
import { TeX } from '@mathjax/src/js/input/tex.js';
import TexError from '@mathjax/src/js/input/tex/TexError.js';
import { AmsConfiguration } from '@mathjax/src/js/input/tex/ams/AmsConfiguration.js';
import { AmsCdConfiguration } from '@mathjax/src/js/input/tex/amscd/AmsCdConfiguration.js';
import { BaseConfiguration } from '@mathjax/src/js/input/tex/base/BaseConfiguration.js';
import { BboxConfiguration } from '@mathjax/src/js/input/tex/bbox/BboxConfiguration.js';
import { BoldsymbolConfiguration } from '@mathjax/src/js/input/tex/boldsymbol/BoldsymbolConfiguration.js';
import { BraketConfiguration } from '@mathjax/src/js/input/tex/braket/BraketConfiguration.js';
import { CancelConfiguration } from '@mathjax/src/js/input/tex/cancel/CancelConfiguration.js';
import { CasesConfiguration } from '@mathjax/src/js/input/tex/cases/CasesConfiguration.js';
import { CenternotConfiguration } from '@mathjax/src/js/input/tex/centernot/CenternotConfiguration.js';
import { ColorConfiguration } from '@mathjax/src/js/input/tex/color/ColorConfiguration.js';
import { ColortblConfiguration } from '@mathjax/src/js/input/tex/colortbl/ColortblConfiguration.js';
import { EmpheqConfiguration } from '@mathjax/src/js/input/tex/empheq/EmpheqConfiguration.js';
import { EncloseConfiguration } from '@mathjax/src/js/input/tex/enclose/EncloseConfiguration.js';
import { ExtpfeilConfiguration } from '@mathjax/src/js/input/tex/extpfeil/ExtpfeilConfiguration.js';
import { GensymbConfiguration } from '@mathjax/src/js/input/tex/gensymb/GensymbConfiguration.js';
import { MathtoolsConfiguration } from '@mathjax/src/js/input/tex/mathtools/MathtoolsConfiguration.js';
import { MhchemConfiguration } from '@mathjax/src/js/input/tex/mhchem/MhchemConfiguration.js';
import { NewcommandConfiguration } from '@mathjax/src/js/input/tex/newcommand/NewcommandConfiguration.js';
import { PhysicsConfiguration } from '@mathjax/src/js/input/tex/physics/PhysicsConfiguration.js';
import { TextcompConfiguration } from '@mathjax/src/js/input/tex/textcomp/TextcompConfiguration.js';
import { TextMacrosConfiguration } from '@mathjax/src/js/input/tex/textmacros/TextMacrosConfiguration.js';
import { UnicodeConfiguration } from '@mathjax/src/js/input/tex/unicode/UnicodeConfiguration.js';
import { UpgreekConfiguration } from '@mathjax/src/js/input/tex/upgreek/UpgreekConfiguration.js';
import { VerbConfiguration } from '@mathjax/src/js/input/tex/verb/VerbConfiguration.js';
import { mathjax } from '@mathjax/src/js/mathjax.js';
import { SVG } from '@mathjax/src/js/output/svg.js';
import { MathJaxNewcmFont } from '@mathjax/mathjax-newcm-font/js/svg.js';

/**
 * MathJax 4 fallback for formulas KaTeX rejects (FR-MD-05, D-09, IMPLEMENTATION 3.5 "Math"; F26). GitHub renders
 * math with MathJax, so a formula KaTeX cannot render (`\bbox`, `\enclose`, `\cancelto`, `\unicode`, `eqnarray`,
 * mhchem, physics, ...) is tried here before the page shows an error.
 *
 * This module is loaded lazily (`math.ts` imports it on the first formula KaTeX rejects). It is DOM-free: MathJax runs
 * on its lite DOM adaptor and writes SVG with the glyph paths inline (`fontCache: 'none'`), so there are no fonts to
 * load and nothing to fetch; the font's glyph ranges outside the core load as chunks of the bundle.
 *
 * Safety, like KaTeX's `trust: false`: no `html`, `action`, `require`, `autoload`, `setoptions` or `texhtml` package
 * (no `\href`, `\class`, `\style`, `\require`, raw HTML), a macro limit against macro bombs, and the output is written
 * by {@link serialize} from allow lists: only SVG and MathML elements we know, only presentation attributes, no `id`,
 * `class`, `href` or event handler, styles reduced to a few layout properties, and no value that could load anything
 * (`url(`). Output larger than {@link MAX_EX} is rejected like KaTeX's `maxSize`.
 */

/**
 * TeX packages: MathJax's own set without the ones that reach outside the formula (see the module comment). Imported
 * one by one (each registers itself), so the bundle holds only these.
 */
const CONFIGURATIONS = [
  BaseConfiguration,
  AmsConfiguration,
  AmsCdConfiguration,
  BboxConfiguration,
  BoldsymbolConfiguration,
  BraketConfiguration,
  CancelConfiguration,
  CasesConfiguration,
  CenternotConfiguration,
  ColorConfiguration,
  ColortblConfiguration,
  EmpheqConfiguration,
  EncloseConfiguration,
  ExtpfeilConfiguration,
  GensymbConfiguration,
  MathtoolsConfiguration,
  MhchemConfiguration,
  NewcommandConfiguration,
  PhysicsConfiguration,
  TextcompConfiguration,
  TextMacrosConfiguration,
  UnicodeConfiguration,
  UpgreekConfiguration,
  VerbConfiguration,
];

/** Names of the TeX packages MathJax uses ({@link CONFIGURATIONS}). */
export const MATHJAX_PACKAGES: readonly string[] = CONFIGURATIONS.map((c) => c.name);

/**
 * The font's x-height in em. MathJax sizes its SVG in ex, meaning the math font's x-height; in the page an `ex` is
 * the text font's (Geist's is much taller), so the root's sizes are written in em instead: the formula then has the
 * size KaTeX's would (both 1.08em of the text, `styles.css`).
 */
export const EX_IN_EM: number = new MathJaxNewcmFont().params.x_height;

/** `12.3ex` -> `5.437em` ({@link EX_IN_EM}). */
function exToEm(value: string): string {
  return value.replace(/(-?\d*\.?\d+)ex\b/g, (_, n: string) => `${Number((Number(n) * EX_IN_EM).toFixed(3))}em`);
}

/** Largest rendered width / height in ex (KaTeX's `maxSize: 50` is in em per box; this bounds the whole formula). */
const MAX_EX = { width: 4000, height: 400 } as const;

const FONT_PREFIX = '@mathjax/mathjax-newcm-font/js/svg/dynamic/';

/**
 * The font's glyph ranges MathJax loads on demand (`mathjax.asyncLoad`), as static imports so bundlers (Vite) emit
 * them as chunks. A name not listed here is refused: MathJax never loads anything else.
 */
const FONT_RANGES: Record<string, () => Promise<unknown>> = {
  PUA: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/PUA.js'),
  'accents-b-i': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/accents-b-i.js'),
  accents: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/accents.js'),
  arabic: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/arabic.js'),
  arrows: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/arrows.js'),
  'braille-d': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/braille-d.js'),
  braille: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/braille.js'),
  calligraphic: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/calligraphic.js'),
  cherokee: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/cherokee.js'),
  'cyrillic-ss': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/cyrillic-ss.js'),
  cyrillic: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/cyrillic.js'),
  devanagari: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/devanagari.js'),
  'double-struck': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/double-struck.js'),
  fraktur: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/fraktur.js'),
  'greek-ss': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/greek-ss.js'),
  greek: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/greek.js'),
  hebrew: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/hebrew.js'),
  'latin-b': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/latin-b.js'),
  'latin-bi': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/latin-bi.js'),
  'latin-i': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/latin-i.js'),
  latin: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/latin.js'),
  marrows: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/marrows.js'),
  math: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/math.js'),
  'monospace-ex': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/monospace-ex.js'),
  'monospace-l': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/monospace-l.js'),
  monospace: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/monospace.js'),
  mshapes: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/mshapes.js'),
  'phonetics-ss': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/phonetics-ss.js'),
  phonetics: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/phonetics.js'),
  'sans-serif-b': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif-b.js'),
  'sans-serif-bi': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif-bi.js'),
  'sans-serif-ex': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif-ex.js'),
  'sans-serif-i': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif-i.js'),
  'sans-serif-r': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif-r.js'),
  'sans-serif': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/sans-serif.js'),
  script: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/script.js'),
  shapes: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/shapes.js'),
  'symbols-b-i': () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/symbols-b-i.js'),
  symbols: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/symbols.js'),
  variants: () => import('@mathjax/mathjax-newcm-font/js/svg/dynamic/variants.js'),
};

/** The font range a MathJax load request names, or `null` for anything else. */
export function fontRangeOf(name: string): string | null {
  if (!name.startsWith(FONT_PREFIX)) return null;
  const range = name.slice(FONT_PREFIX.length).replace(/\.js$/, '');
  return Object.hasOwn(FONT_RANGES, range) ? range : null;
}

function loadFontRange(name: string): Promise<unknown> {
  const range = fontRangeOf(name);
  return range ? FONT_RANGES[range]!() : Promise.reject(new Error(`MathJax may not load ${name}.`));
}

/** MathJax's verdict that it cannot show a formula (TeX error, too large); other failures (a chunk not loading) are not. */
export class MathJaxRejection extends Error {
  override readonly name = 'MathJaxRejection';
}

interface Engine {
  readonly adaptor: LiteAdaptor;
  readonly svg: SVG<unknown, unknown, unknown>;
}

let engine: Engine | null = null;

function createEngine(): Engine {
  mathjax.asyncLoad = loadFontRange;
  const adaptor = liteAdaptor();
  AssistiveMmlHandler(RegisterHTMLHandler(adaptor));
  return { adaptor, svg: new SVG({ fontCache: 'none', fontData: MathJaxNewcmFont }) };
}

/**
 * A new TeX input jax and document per formula (about a millisecond): MathJax's TeX keeps `\label`s, equation numbers
 * and `\newcommand` / `\def` macros between conversions, so with a shared one a formula's result would depend on the
 * formulas rendered before it (in any page), and a labelled equation would fail its second time.
 */
function convert(e: Engine, src: string, display: boolean): Promise<LiteElement> {
  const tex = new TeX({
    packages: [...MATHJAX_PACKAGES],
    // Like KaTeX's `maxExpand: 1000` (MathJax's default is 10,000).
    maxMacros: 1000,
    formatError: (_jax: unknown, err: unknown) => {
      throw err;
    },
  });
  const doc = mathjax.document('', { InputJax: tex, OutputJax: e.svg });
  return mathjax.handleRetriesFor(() => doc.convert(src, { display })) as Promise<LiteElement>;
}

/**
 * Renders TeX with MathJax: `<span class="ge-mathjax">` holding the SVG (hidden from screen readers) and the MathML
 * with the TeX as annotation (visually hidden, read by screen readers; like KaTeX's HTML + MathML). Rejects with a
 * {@link MathJaxRejection} when MathJax cannot render the formula either; with another error when something failed
 * on the way (then trying again may work).
 */
export async function renderMathJax(tex: string, display: boolean): Promise<string> {
  engine ??= createEngine();
  let node: LiteElement;
  try {
    node = await convert(engine, tex, display);
  } catch (err) {
    if (err instanceof TexError) throw new MathJaxRejection(err.message);
    throw err;
  }
  return serialize(engine.adaptor, node, tex, display);
}

// ------------------------------------------------------------------------------------------------ allow-list writer

const SVG_ELEMENTS = new Set(['svg', 'g', 'path', 'rect', 'polygon', 'polyline', 'line', 'circle', 'ellipse', 'text']);
const MATHML_ELEMENTS = new Set([
  'math',
  'mrow',
  'mi',
  'mn',
  'mo',
  'ms',
  'mtext',
  'mspace',
  'msub',
  'msup',
  'msubsup',
  'mfrac',
  'msqrt',
  'mroot',
  'mstyle',
  'merror',
  'mpadded',
  'mphantom',
  'menclose',
  'munder',
  'mover',
  'munderover',
  'mtable',
  'mtr',
  'mtd',
  'mlabeledtr',
  'mmultiscripts',
  'mprescripts',
  'none',
  'semantics',
]);
/**
 * Dropped with everything in them (could hold markup, scripts or resources). Unknown others are unwrapped: their
 * content stays, without the element and its attributes (the link `\eqref` makes, an `a`, keeps its text, not its
 * `href`).
 */
const DROPPED = new Set([
  'script',
  'style',
  'foreignobject',
  'annotation',
  'annotation-xml',
  'image',
  'feimage',
  'use',
  'iframe',
  'object',
  'embed',
  'title',
  'desc',
]);

const SVG_ATTRIBUTES = new Set([
  'width',
  'height',
  'viewbox',
  'style',
  'stroke',
  'fill',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'fill-opacity',
  'stroke-opacity',
  'opacity',
  'transform',
  'd',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'points',
  'font-size',
  'font-family',
  'font-style',
  'font-weight',
  'text-anchor',
]);
const MATHML_ATTRIBUTES = new Set([
  'display',
  'mathvariant',
  'mathsize',
  'mathcolor',
  'mathbackground',
  'stretchy',
  'fence',
  'separator',
  'lspace',
  'rspace',
  'accent',
  'accentunder',
  'linethickness',
  'columnalign',
  'rowalign',
  'columnspacing',
  'rowspacing',
  'columnlines',
  'rowlines',
  'columnwidth',
  'frame',
  'framespacing',
  'displaystyle',
  'scriptlevel',
  'width',
  'height',
  'depth',
  'voffset',
  'notation',
  'minsize',
  'maxsize',
  'movablelimits',
  'largeop',
  'symmetric',
  'form',
]);
/** Style properties kept on SVG elements (MathJax's own layout); every other declaration is dropped. */
const STYLE_PROPERTIES = new Set([
  'vertical-align',
  'margin-left',
  'margin-right',
  'margin-top',
  'margin-bottom',
  'min-width',
  'font-family',
  'font-style',
  'font-weight',
]);

/** Anything that could load a resource or escape the value (`url(`, `image-set(`, `@import`, CSS escapes, tags). */
function unsafeValue(value: string): boolean {
  return /url\s*\(|image-set|image\s*\(|@import|expression\s*\(|\\|[<>]|javascript:/i.test(value);
}

function safeStyle(style: string): string {
  const kept: string[] = [];
  for (const decl of style.split(';')) {
    const i = decl.indexOf(':');
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).trim();
    if (!STYLE_PROPERTIES.has(prop) || !value || unsafeValue(value) || !/^[\w\s.,%'"#+-]+$/.test(value)) continue;
    kept.push(`${prop}: ${value}`);
  }
  return kept.join('; ');
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, '&quot;');
}

/** Sizes in `ex` of the root SVG (`width="12.3ex"`). */
function exSize(value: string | undefined): number {
  const m = /^(-?[\d.]+)ex$/.exec(value ?? '');
  return m ? Number(m[1]) : 0;
}

/**
 * Writes MathJax's `mjx-container` (SVG + assistive MathML) as our own markup, keeping only allow-listed elements and
 * attributes (see the module comment). Exported for tests.
 */
export function serialize(adaptor: LiteAdaptor, container: LiteElement, tex: string, display: boolean): string {
  let svg = '';
  let mathml = '';
  for (const child of adaptor.childNodes(container)) {
    if (adaptor.kind(child) === 'svg') {
      const el = child as LiteElement;
      if (exSize(adaptor.getAttribute(el, 'width')) > MAX_EX.width || exSize(adaptor.getAttribute(el, 'height')) > MAX_EX.height) {
        throw new MathJaxRejection('The formula is too large to show.');
      }
      svg = writeElement(adaptor, el, 'svg', true);
    } else if (adaptor.kind(child) === 'mjx-assistive-mml') {
      for (const m of adaptor.childNodes(child as LiteElement)) {
        if (adaptor.kind(m) === 'math') mathml = writeMath(adaptor, m as LiteElement, tex, display);
      }
    }
  }
  if (!svg) throw new MathJaxRejection('MathJax returned no picture.');
  const cls = display ? 'ge-mathjax ge-mathjax--display' : 'ge-mathjax';
  return `<span class="${cls}">${svg}${mathml ? `<span class="ge-mathjax__mathml">${mathml}</span>` : ''}</span>`;
}

function writeMath(adaptor: LiteAdaptor, math: LiteElement, tex: string, display: boolean): string {
  // Wrapped in `semantics` with the TeX as annotation, like KaTeX's MathML (copy and screen readers).
  const inner = adaptor
    .childNodes(math)
    .map((c) => writeNode(adaptor, c, 'mathml'))
    .join('');
  const attrs = display ? ' display="block"' : '';
  return `<math xmlns="http://www.w3.org/1998/Math/MathML"${attrs}><semantics><mrow>${inner}</mrow><annotation encoding="application/x-tex">${escapeText(tex)}</annotation></semantics></math>`;
}

function writeNode(adaptor: LiteAdaptor, node: LiteElement | LiteText, ns: 'svg' | 'mathml'): string {
  const kind = adaptor.kind(node);
  if (kind === '#text') return escapeText(adaptor.value(node as LiteText));
  if (kind.startsWith('#')) return '';
  return writeElement(adaptor, node as LiteElement, ns, false);
}

function writeElement(adaptor: LiteAdaptor, el: LiteElement, ns: 'svg' | 'mathml', root: boolean): string {
  const tag = adaptor.kind(el).toLowerCase();
  const children = () =>
    adaptor
      .childNodes(el)
      .map((c) => writeNode(adaptor, c, ns))
      .join('');
  if (DROPPED.has(tag)) return '';
  const known = ns === 'svg' ? SVG_ELEMENTS.has(tag) : MATHML_ELEMENTS.has(tag);
  if (!known || (tag === 'svg' && !root) || tag === 'math') return children();
  const allowed = ns === 'svg' ? SVG_ATTRIBUTES : MATHML_ATTRIBUTES;
  let attrs = '';
  for (const { name, value } of adaptor.allAttributes(el)) {
    const key = name.toLowerCase();
    if (!allowed.has(key)) continue;
    // A style keeps its safe declarations (`safeStyle` checks each); any other value is kept whole or not at all.
    const kept = key === 'style' ? safeStyle(value) : unsafeValue(value) ? '' : value;
    if (!kept) continue;
    let v = root && (key === 'width' || key === 'height' || key === 'style') ? exToEm(kept) : kept;
    // A rule (`\\rule`, `\\hrule`) is a black rectangle in MathJax; KaTeX draws it in the text colour (dark theme).
    if (tag === 'rect' && key === 'fill' && v === 'black') v = 'currentColor';
    attrs += ` ${key === 'viewbox' ? 'viewBox' : key}="${escapeAttr(v)}"`;
  }
  if (root) attrs = ' xmlns="http://www.w3.org/2000/svg"' + attrs + ' aria-hidden="true" focusable="false"';
  return `<${tag}${attrs}>${children()}</${tag}>`;
}
