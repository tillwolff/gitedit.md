// Types of vite.viewer.config.mjs (the Vite build of the Word and PowerPoint viewer page, D-40).
import type { InlineConfig } from 'vite';
export const VIEWER_APP_ORIGINS: readonly string[];
export function viewerViteConfig(o?: {
  outDir?: string;
  appOrigins?: readonly string[];
  mode?: string;
  sourcemap?: boolean;
  base?: string;
  target?: string;
}): InlineConfig;
declare const config: InlineConfig;
export default config;
