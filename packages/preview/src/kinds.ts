import type { FileKind, FileType } from './types';

/**
 * File types by name (FR-ASSET-12): what a file is shown as, its label, and the Shiki language of code files. Only the
 * name decides (fast, the same in the tree, the lists and the previews); a file whose name says nothing and whose
 * bytes turn out to be text is still shown as text ({@link sniffKind}).
 */

const IMAGE: Readonly<Record<string, string>> = {
  png: 'PNG image',
  apng: 'PNG image',
  jpg: 'JPEG image',
  jpeg: 'JPEG image',
  jfif: 'JPEG image',
  gif: 'GIF image',
  webp: 'WebP image',
  avif: 'AVIF image',
  bmp: 'BMP image',
  ico: 'Icon',
  svg: 'SVG image',
};

const VIDEO: Readonly<Record<string, string>> = { mp4: 'MP4 video', m4v: 'MP4 video', webm: 'WebM video', ogv: 'Ogg video', mov: 'QuickTime video' };
const AUDIO: Readonly<Record<string, string>> = {
  mp3: 'MP3 audio',
  m4a: 'M4A audio',
  ogg: 'Ogg audio',
  oga: 'Ogg audio',
  wav: 'WAV audio',
  flac: 'FLAC audio',
};

/** Code by extension → [Shiki language id, label]. */
const CODE: Readonly<Record<string, readonly [string, string]>> = {
  ts: ['typescript', 'TypeScript'],
  mts: ['typescript', 'TypeScript'],
  cts: ['typescript', 'TypeScript'],
  tsx: ['tsx', 'TypeScript (TSX)'],
  js: ['javascript', 'JavaScript'],
  mjs: ['javascript', 'JavaScript'],
  cjs: ['javascript', 'JavaScript'],
  jsx: ['jsx', 'JavaScript (JSX)'],
  json: ['json', 'JSON'],
  jsonc: ['jsonc', 'JSON with comments'],
  json5: ['json5', 'JSON5'],
  jsonl: ['jsonl', 'JSON Lines'],
  ndjson: ['jsonl', 'JSON Lines'],
  yaml: ['yaml', 'YAML'],
  yml: ['yaml', 'YAML'],
  toml: ['toml', 'TOML'],
  ini: ['ini', 'INI'],
  cfg: ['ini', 'Configuration'],
  conf: ['ini', 'Configuration'],
  properties: ['ini', 'Properties'],
  env: ['dotenv', 'Environment file'],
  xml: ['xml', 'XML'],
  xsl: ['xsl', 'XSLT'],
  xslt: ['xsl', 'XSLT'],
  plist: ['xml', 'Property list'],
  html: ['html', 'HTML'],
  htm: ['html', 'HTML'],
  css: ['css', 'CSS'],
  scss: ['scss', 'SCSS'],
  sass: ['sass', 'Sass'],
  less: ['less', 'Less'],
  vue: ['vue', 'Vue'],
  svelte: ['svelte', 'Svelte'],
  astro: ['astro', 'Astro'],
  py: ['python', 'Python'],
  pyi: ['python', 'Python'],
  rb: ['ruby', 'Ruby'],
  php: ['php', 'PHP'],
  java: ['java', 'Java'],
  kt: ['kotlin', 'Kotlin'],
  kts: ['kotlin', 'Kotlin'],
  scala: ['scala', 'Scala'],
  groovy: ['groovy', 'Groovy'],
  gradle: ['groovy', 'Gradle'],
  go: ['go', 'Go'],
  rs: ['rust', 'Rust'],
  c: ['c', 'C'],
  h: ['c', 'C header'],
  cpp: ['cpp', 'C++'],
  cc: ['cpp', 'C++'],
  cxx: ['cpp', 'C++'],
  hpp: ['cpp', 'C++ header'],
  hh: ['cpp', 'C++ header'],
  cs: ['csharp', 'C#'],
  fs: ['fsharp', 'F#'],
  vb: ['vb', 'Visual Basic'],
  swift: ['swift', 'Swift'],
  m: ['objective-c', 'Objective-C'],
  mm: ['objective-cpp', 'Objective-C++'],
  dart: ['dart', 'Dart'],
  lua: ['lua', 'Lua'],
  pl: ['perl', 'Perl'],
  pm: ['perl', 'Perl'],
  r: ['r', 'R'],
  jl: ['julia', 'Julia'],
  ex: ['elixir', 'Elixir'],
  exs: ['elixir', 'Elixir'],
  erl: ['erlang', 'Erlang'],
  hs: ['haskell', 'Haskell'],
  clj: ['clojure', 'Clojure'],
  ml: ['ocaml', 'OCaml'],
  zig: ['zig', 'Zig'],
  nim: ['nim', 'Nim'],
  sh: ['shellscript', 'Shell script'],
  bash: ['shellscript', 'Shell script'],
  zsh: ['shellscript', 'Shell script'],
  fish: ['fish', 'Fish script'],
  ps1: ['powershell', 'PowerShell'],
  psm1: ['powershell', 'PowerShell'],
  bat: ['bat', 'Batch file'],
  cmd: ['bat', 'Batch file'],
  sql: ['sql', 'SQL'],
  graphql: ['graphql', 'GraphQL'],
  gql: ['graphql', 'GraphQL'],
  proto: ['proto', 'Protocol Buffers'],
  tf: ['terraform', 'Terraform'],
  tfvars: ['terraform', 'Terraform'],
  hcl: ['hcl', 'HCL'],
  nix: ['nix', 'Nix'],
  dockerfile: ['docker', 'Dockerfile'],
  mk: ['make', 'Makefile'],
  cmake: ['cmake', 'CMake'],
  tex: ['latex', 'LaTeX'],
  bib: ['bibtex', 'BibTeX'],
  diff: ['diff', 'Diff'],
  patch: ['diff', 'Patch'],
  rst: ['rst', 'reStructuredText'],
  adoc: ['asciidoc', 'AsciiDoc'],
  mdx: ['mdx', 'MDX'],
  mermaid: ['mermaid', 'Mermaid'],
  mmd: ['mermaid', 'Mermaid'],
  puml: ['text', 'PlantUML'],
  vim: ['viml', 'Vim script'],
  sol: ['solidity', 'Solidity'],
  prisma: ['prisma', 'Prisma'],
};

/** Code by whole file name (no extension or a telling one). */
const CODE_NAMES: Readonly<Record<string, readonly [string, string]>> = {
  dockerfile: ['docker', 'Dockerfile'],
  containerfile: ['docker', 'Containerfile'],
  makefile: ['make', 'Makefile'],
  gnumakefile: ['make', 'Makefile'],
  justfile: ['just', 'Justfile'],
  jenkinsfile: ['groovy', 'Jenkinsfile'],
  gemfile: ['ruby', 'Gemfile'],
  rakefile: ['ruby', 'Rakefile'],
  vagrantfile: ['ruby', 'Vagrantfile'],
  '.gitignore': ['text', 'Git ignore rules'],
  '.gitattributes': ['text', 'Git attributes'],
  '.editorconfig': ['ini', 'EditorConfig'],
  '.npmrc': ['ini', 'npm configuration'],
  '.env': ['dotenv', 'Environment file'],
  codeowners: ['codeowners', 'Code owners'],
};

const TEXT: Readonly<Record<string, string>> = {
  txt: 'Text file',
  text: 'Text file',
  log: 'Log file',
  out: 'Text file',
  nfo: 'Text file',
  srt: 'Subtitles',
  vtt: 'Subtitles',
};

/** Known binary formats without a preview: their label only. */
const BINARY: Readonly<Record<string, string>> = {
  zip: 'ZIP archive',
  gz: 'Gzip archive',
  tgz: 'Gzip archive',
  tar: 'Tar archive',
  '7z': '7-Zip archive',
  rar: 'RAR archive',
  bz2: 'Bzip2 archive',
  xz: 'XZ archive',
  doc: 'Word 97–2003 document',
  xls: 'Excel 97–2003 workbook',
  ppt: 'PowerPoint 97–2003 presentation',
  odt: 'OpenDocument text',
  ods: 'OpenDocument spreadsheet',
  odp: 'OpenDocument presentation',
  rtf: 'Rich Text document',
  pages: 'Pages document',
  numbers: 'Numbers spreadsheet',
  key: 'Keynote presentation',
  psd: 'Photoshop image',
  ai: 'Illustrator file',
  sketch: 'Sketch file',
  fig: 'Figma file',
  tif: 'TIFF image',
  tiff: 'TIFF image',
  heic: 'HEIC image',
  eps: 'EPS image',
  ttf: 'Font',
  otf: 'Font',
  woff: 'Font',
  woff2: 'Font',
  exe: 'Program',
  dll: 'Library',
  so: 'Library',
  dylib: 'Library',
  bin: 'Binary file',
  dat: 'Data file',
  db: 'Database',
  sqlite: 'SQLite database',
  jar: 'Java archive',
  wasm: 'WebAssembly module',
  iso: 'Disk image',
  dmg: 'Disk image',
  apk: 'Android package',
  epub: 'EPUB book',
  avi: 'AVI video',
  mkv: 'Matroska video',
  wmv: 'Windows Media video',
  aac: 'AAC audio',
  wma: 'Windows Media audio',
};

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The lower-case extension (`report.final.PDF` → `pdf`), `''` without one. Dotfiles (`.env`) have none. */
export function extensionOf(path: string): string {
  const name = nameOf(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

const t = (kind: FileKind, label: string, language: string | null = null): FileType => ({ kind, label, language });

/** What a file is shown as, by its name (FR-ASSET-12). */
export function fileTypeOf(path: string): FileType {
  const name = nameOf(path).toLowerCase();
  if (/\.drawio(\.(svg|png))?$/.test(name))
    return t('diagram', name.endsWith('.drawio') ? 'draw.io diagram' : `draw.io diagram · ${name.endsWith('.svg') ? 'SVG' : 'PNG'}`);
  const ext = extensionOf(path);
  if (ext === 'md' || ext === 'markdown') return t('markdown', 'Page');
  const image = IMAGE[ext];
  if (image) return t('image', image);
  if (ext === 'pdf') return t('pdf', 'PDF document');
  const video = VIDEO[ext];
  if (video) return t('video', video);
  const audio = AUDIO[ext];
  if (audio) return t('audio', audio);
  if (ext === 'csv') return t('table', 'CSV table');
  if (ext === 'tsv' || ext === 'tab') return t('table', 'TSV table');
  if (ext === 'xlsx' || ext === 'xlsm') return t('spreadsheet', 'Excel workbook');
  if (ext === 'docx' || ext === 'docm') return t('document', 'Word document');
  if (ext === 'pptx' || ext === 'pptm') return t('slides', 'PowerPoint presentation');
  const byName = CODE_NAMES[name];
  if (byName) return byName[0] === 'text' ? t('text', byName[1]) : t('code', byName[1], byName[0]);
  const code = CODE[ext];
  if (code) return code[0] === 'text' ? t('text', code[1]) : t('code', code[1], code[0]);
  const text = TEXT[ext];
  if (text) return t('text', text);
  const binary = BINARY[ext];
  if (binary) return t('binary', binary);
  return t('binary', ext ? `${ext.toUpperCase()} file` : 'File');
}

/** Kinds the renderer shows from the file's URL (`<img>`, pdf.js, `<video>`, `<audio>`), without converting. */
export function isMediaKind(kind: FileKind): kind is 'image' | 'pdf' | 'video' | 'audio' {
  return kind === 'image' || kind === 'pdf' || kind === 'video' || kind === 'audio';
}

/** Kinds converted from the file's bytes into a {@link import('./types').FileContent}. */
export function isConvertedKind(kind: FileKind): kind is 'table' | 'spreadsheet' | 'document' | 'slides' | 'code' | 'text' | 'binary' {
  return !isMediaKind(kind) && kind !== 'markdown' && kind !== 'diagram';
}

/** Office files: zip packages with XML parts. */
export function isOfficeKind(kind: FileKind): kind is 'spreadsheet' | 'document' | 'slides' {
  return kind === 'spreadsheet' || kind === 'document' || kind === 'slides';
}

/**
 * A file of an unknown kind whose bytes are text (no NUL in the first 8 KB, git's heuristic) is shown as text, so a
 * `LICENSE` or `CHANGELOG` without an extension still previews.
 */
export function sniffKind(type: FileType, bytes: Uint8Array): FileType {
  const unknown = type.label === 'File' || /^[A-Z0-9]+ file$/.test(type.label);
  if (type.kind !== 'binary' || !unknown) return type;
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return type;
  return t('text', type.label === 'File' ? 'Text file' : type.label);
}
