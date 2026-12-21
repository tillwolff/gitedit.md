// Types of nginx-headers.mjs for the TypeScript files that use it (the web app's and the website's vite.config.ts).

export function nginxSecurityHeaders(conf: string, env?: Readonly<Record<string, string>>): [name: string, value: string][];
