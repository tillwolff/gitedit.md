// Types of vite-worker-exports.mjs for the Vite configs that use it (apps/desktop's renderer, apps/web).

import type { Alias, Plugin } from 'vite';

export function workerExportCondition(): Plugin;
export function domFreeAliases(): Alias[];
