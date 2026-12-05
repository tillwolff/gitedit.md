import { GitEditError } from '@gitedit/platform';
import { attr, decodeXml, elements, firstElement, officeDocumentPath, openPackage, partText, relationships, type Package } from './ooxml';
import { PREVIEW_LIMITS, type SlideParagraph, type SlideText } from './types';

/**
 * PowerPoint presentations (`.pptx`, `.pptm`; FR-ASSET-12) as text: every slide in presentation order (hidden ones
 * included) with its title (the title placeholder), the other text of its shapes and tables as paragraphs with their
 * outline level, and the speaker notes. Pictures, layout and animations are not shown.
 */
export function readPptx(bytes: Uint8Array): SlideText[] {
  const pkg = openPackage(bytes, (name) => /\.(xml|rels)$/i.test(name) && !/\/(media|embeddings|printerSettings)\//i.test(name));
  const presPath = officeDocumentPath(pkg) ?? 'ppt/presentation.xml';
  const pres = partText(pkg, presPath);
  if (pres === null) throw new GitEditError('PARSE_ERROR', 'This file is not a PowerPoint presentation.');
  const rels = relationships(pkg, presPath);
  const slides: SlideText[] = [];
  for (const id of elements(firstElement(pres, 'sldIdLst')?.inner ?? '', 'sldId')) {
    if (slides.length >= PREVIEW_LIMITS.slides) break;
    const rel = rels.get(attr(id.attrs, 'r:id') ?? '');
    if (!rel) continue;
    const xml = partText(pkg, rel.target);
    if (xml === null) continue;
    slides.push(readSlide(pkg, rel.target, xml, slides.length + 1));
  }
  return slides;
}

function readSlide(pkg: Package, path: string, xml: string, number: number): SlideText {
  let title: string | null = null;
  const paragraphs: SlideParagraph[] = [];
  for (const shape of shapes(xml)) {
    const ph = firstElement(shape, 'ph');
    const type = ph ? attr(ph.attrs, 'type') : null;
    const texts = shapeParagraphs(shape);
    if (texts.length === 0) continue;
    if (title === null && (type === 'title' || type === 'ctrTitle')) {
      title = texts.map((p) => p.text).join(' ');
      continue;
    }
    // Slide numbers, dates and footers repeat the layout; they are not the slide's text.
    if (type === 'sldNum' || type === 'dt' || type === 'ftr') continue;
    paragraphs.push(...texts);
  }
  const notes: string[] = [];
  for (const r of relationships(pkg, path).values()) {
    if (!r.type.endsWith('/notesSlide')) continue;
    const n = partText(pkg, r.target);
    if (!n) continue;
    for (const shape of shapes(n)) {
      const ph = firstElement(shape, 'ph');
      if (ph && attr(ph.attrs, 'type') !== 'body') continue;
      for (const p of shapeParagraphs(shape)) notes.push(p.text);
    }
  }
  return { number, title, paragraphs, notes };
}

/** The text-bearing shapes of a slide in drawing order: shapes (`p:sp`) and table frames (`p:graphicFrame`). */
function shapes(xml: string): string[] {
  const out: { at: number; inner: string }[] = [];
  for (const name of ['sp', 'graphicFrame']) {
    const re = new RegExp(`<(?:\\w+:)?${name}(?=[\\s>])[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g');
    for (let m = re.exec(xml); m !== null; m = re.exec(xml)) out.push({ at: m.index, inner: m[1] ?? '' });
  }
  return out.sort((a, b) => a.at - b.at).map((s) => s.inner);
}

function shapeParagraphs(shape: string): SlideParagraph[] {
  const out: SlideParagraph[] = [];
  for (const p of elements(shape, 'p')) {
    let text = '';
    // Runs, fields (slide numbers, dates) and line breaks in document order.
    for (const m of p.inner.matchAll(/<(?:\w+:)?(t|br)\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?t>)/g)) text += m[1] === 'br' ? '\n' : decodeXml(m[2] ?? '');
    text = text.replace(/[ \t]+/g, ' ').trim();
    if (text === '') continue;
    const pPr = firstElement(p.inner, 'pPr');
    const level = Number(attr(pPr?.attrs ?? '', 'lvl') ?? '0');
    out.push({ text, level: Number.isFinite(level) && level > 0 ? Math.min(level, 8) : 0 });
  }
  return out;
}
