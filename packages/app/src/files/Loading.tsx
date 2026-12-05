import { ProgressBar, Spinner } from '@gitedit/ui';

/** What a slow file is doing: a caption, the share done (`null`: unknown, indeterminate) and the step. */
export interface LoadingProgress {
  readonly caption: string;
  readonly fraction: number | null;
  readonly detail: string;
}

/**
 * Loading a file (D-40): a spinner, or with `progress` (Word and PowerPoint files in the viewer frame) a progress bar,
 * indeterminate until the share done is known, with the step it is at ("Reading the file", "Slide 3 of 12").
 */
export function Loading({ label, progress }: { readonly label: string; readonly progress?: LoadingProgress | null }) {
  if (!progress) {
    return (
      <div className="ge-fp-message">
        <Spinner size={16} label={label} />
        <span>{label}…</span>
      </div>
    );
  }
  const known = progress.fraction !== null;
  return (
    <div className="ge-fp-converting" data-testid="file-converting">
      <span className="ge-fp-converting__caption">
        <span>{`${progress.caption}…`}</span>
        <span>{known ? `${Math.round(progress.fraction! * 100)}%` : ''}</span>
      </span>
      <ProgressBar label={progress.caption} {...(known ? { value: progress.fraction! * 100 } : { isIndeterminate: true })} />
      <span className="ge-fp-converting__hint">{progress.detail}</span>
    </div>
  );
}
