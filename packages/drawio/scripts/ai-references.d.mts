// Types of ai-references.mjs (the Node script that brings the AI references up to date with jgraph/drawio-mcp).
export interface AiReferenceFile {
  readonly name: string;
  readonly source: string;
  /** What we changed (the provenance line says so), `null` for a file taken unchanged. */
  readonly note: string | null;
  /** `[upstream text, our text]`, each found exactly once upstream. */
  readonly edits: readonly (readonly [string, string])[];
  readonly license?: boolean;
}
export const FILES: readonly AiReferenceFile[];
export const MAX_REFERENCE_CHARS: number;
export function applyEdits(name: string, text: string, edits: readonly (readonly [string, string])[]): string;
export function provenance(file: AiReferenceFile, commit: string): string;
