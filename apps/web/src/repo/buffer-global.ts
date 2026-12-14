import { Buffer } from 'buffer';

/**
 * isomorphic-git (the web engine of `@gitedit/git`, D-12) uses Node's `Buffer`, which browsers do not have: the repo
 * worker installs the `buffer` package's (the one bundlers use for it) before git runs. Imported first by
 * `repo.worker.ts`.
 */
(globalThis as { Buffer?: typeof Buffer }).Buffer ??= Buffer;
