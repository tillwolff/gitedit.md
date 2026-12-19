# @gitedit/text

The byte <-> text codec and offset helpers. Every read of a text file goes through `decode()`, every write through
`encode()`. **Status: implemented and property-tested.**

## Responsibilities

| File | What it holds |
| --- | --- |
| `src/codec.ts` | `decode(bytes) -> { text, encoding }`, `encode(text, encoding)`, `tryDecode`, `sniffCharset`, `looksBinary`, `normalizeLineBreaks`, `mapEncoding` (moves per-line EOL overrides through edits), `describeEncoding` (status bar labels), `withEol`, `DEFAULT_ENCODING` |
| `src/edits.ts` | `TextEdit { from, to, insert }`, `normalizeEdits`, `applyEdits`, `invertEdits`, `composeEdits`, `mapOffset` (with `assoc`), `mapRange`, `lengthDelta`, `touchesRange`, `diffToEdit` |
| `src/offsets.ts` | `LineIndex` (offset <-> line/column), `positionAt`, `formatPosition` ("Ln 12, Col 4"), `gitLineCount` |
| `src/hash.ts` | `gitBlobOid(bytes)` (cache keys for clean files), `sha256Hex`, `shortOid` |
| `src/strings.ts` | `trimTrailing(s, chars)`, `trimTrailingSeparators` (linear-time stand-ins for `/x+$/` regexes, CodeQL `js/polynomial-redos`) |

## Invariants

- `encode(decode(b).text, decode(b).encoding)` is byte-identical to `b` (UTF-8 with or without BOM, UTF-16 LE/BE
  with BOM, LF, CRLF, CR and mixed line endings).
- Canonical text never contains `\r`. `encode()` throws `INVALID_ARGUMENT` if it does.
- **All offsets in the app are UTF-16 offsets into canonical text** (the CodeMirror 6 and micromark convention).
- Invalid UTF-8, UTF-32 (told apart from UTF-16 by its BOM) or binary content throws `ENCODING_UNSUPPORTED`; the app
  opens such files read-only or not at all.

## Layering

Depends on `@gitedit/platform` only. No DOM, no Node (uses `TextDecoder`, `TextEncoder`, `crypto.subtle`).

## Requirements

FR-EDIT-02 (byte-identical round trip), FR-EDIT-16 (line endings, trailing newline, encoding, BOM), NFR-10.
IMPLEMENTATION 2.5 "Text codec and offsets".

## TODO

- [x] Codec, edits, offsets, hashes
- [x] Property tests (`test/codec.test.ts`, `test/edits.test.ts`, `test/strings.test.ts`)
- [ ] Add legacy charsets only if the fidelity corpus (NFR-01) shows a need; today they are `ENCODING_UNSUPPORTED`

## Tests

`pnpm --filter @gitedit/text test` or `pnpm vitest --project text`.
