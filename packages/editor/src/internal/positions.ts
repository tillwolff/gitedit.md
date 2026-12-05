import { offsetToPm, pmToOffset, type Projection } from '@gitedit/md-bridge';

/** {@link pmToOffset} that never throws (`0` for a position the projection cannot place). */
export function safeToOffset(p: Projection, pos: number): number {
  try {
    return pmToOffset(p, pos);
  } catch {
    return 0;
  }
}

/** {@link offsetToPm} that never throws (`0` for an offset the projection cannot place). */
export function safeToPm(p: Projection, offset: number, assoc: -1 | 1 = 1): number {
  try {
    return offsetToPm(p, offset, assoc);
  } catch {
    return 0;
  }
}
