import { GitEditError } from '@gitedit/platform';

/**
 * Stands in for `koffi` in the host bundle (D-42). The GitHub Copilot SDK imports koffi (native FFI) only for its
 * experimental in-process transport, which GitEdit never uses (the runtime always runs as its own process over stdio),
 * so the bundle carries no native module for it and pnpm never builds one.
 */
const koffi = {
  load(): never {
    throw new GitEditError('UNSUPPORTED', 'GitEdit.md runs the GitHub Copilot runtime as its own process.');
  },
};

export default koffi;
