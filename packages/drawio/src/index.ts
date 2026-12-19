/**
 * `@gitedit/drawio` (D-17, IMPLEMENTATION 3.9, FR-DIO-*): everything about draw.io diagrams that is not UI.
 *
 * - Root entry (DOM-free, runs in workers and Node): diagram formats, reading the embedded `mxfile` XML out of
 *   `.drawio`, `.drawio.svg` and `.drawio.png`, the canonical form for dirty tracking, and `normalizeDiagramSave`
 *   (the `DrawioNormalizer`) that turns draw.io's export into minimal-diff file bytes, and `mergeDiagrams`, the
 *   three-way merge of an open diagram's changes with a change on disk (D-38).
 * - `./dom`: `DrawioClient`, one draw.io instance in a cross-origin iframe, speaking the JSON embed protocol.
 * - `./webapp` (Node scripts): where the pinned, pruned webapp lives and how it is fetched (`scripts/fetch.mjs`).
 */
export {
  blankDiagramXml,
  canonicalDiagramXml,
  diagramFormatOf,
  diagramMime,
  diagramImagePageId,
  diagramPages,
  extractDiagramXml,
  IMAGE_PAGE_ATTR,
  isDiagramPath,
  normalizeDiagramSave,
  svgRootTag,
  svgWithContent,
  type DiagramFormat,
  type DiagramPageInfo,
  type DiagramSaveInput,
  type DiagramSaveOutput,
} from './diagram';
export { base64ToBytes, bytesToBase64, compressDiagram, decompressDiagram } from './bytes';
export { crc32, isPng, MAX_CANVAS_SIDE, pngExportDownscaled, pngSize, readPngChunks, readPngDiagram, writePngDiagram, type PngChunk } from './png';
export {
  DRAWIO_ENTRY,
  DRAWIO_PNG_SCALE,
  DRAWIO_RENDER_HOST,
  DRAWIO_VERSION,
  MAX_MESSAGE_LENGTH,
  PASS_THROUGH_KEYS,
  drawioConfig,
  drawioEditorUrl,
  drawioPngExportRequest,
  drawioRenderBase,
  drawioSvgExportRequest,
  imageExportPage,
  parseDrawioMessage,
  parseDrawioAiMessage,
  type DrawioAiMessage,
  pngFromDataUri,
  svgFromDataUri,
  type DrawioCommand,
  type DrawioEvent,
  type DrawioExportPage,
  type DrawioExportSize,
  type DrawioPngExportOptions,
  type DrawioSvgExportOptions,
  type ImageExportPage,
  type DrawioUrlOptions,
  type PassThroughKey,
} from './protocol';
export { parseXml, prettyXml, serializeXml, type XmlDocument, type XmlElement, type XmlNode, type XmlText } from './xml';
export {
  applyCellOperations,
  checkModelXml,
  diagramModelPages,
  diagramVersion,
  diffModelCells,
  findDiagramPage,
  hasDiagramXml,
  leakedArguments,
  MAX_MODEL_CELLS,
  MAX_MODEL_CHARS,
  modelCellIndex,
  modelCells,
  modelPagesFromInput,
  mxfileOf,
  pageForTarget,
  repairDiagramXml,
  replaceDiagramPage,
  type CellOperation,
  type DiagramModelPage,
  type DiagramPageRef,
  type ModelCellIndex,
} from './ai';
export { isFlowchartSource, isMermaidSource, mermaidDiagramType, mermaidLayout, selectsElkLayout, withElkLayout } from './mermaid';
export { mergeDiagrams, type DiagramChoice, type DiagramChoices, type DiagramConflict, type DiagramMerge } from './merge';
export { searchShapeIndex, searchWords, soundex, type ShapeIndexEntry, type ShapeMatch } from './shapes';
