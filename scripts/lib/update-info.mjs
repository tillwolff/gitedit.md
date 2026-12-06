// electron-updater's update info (`latest.yml`, `beta.yml`, D-35) after the installers it lists changed, for example
// because they were code signed after electron-builder wrote it (D-47). The updater checks an installer against the
// `sha512` (and `size`) listed here, so they must describe the final file.

/**
 * `yml` with the `sha512` and `size` of `file` replaced: in its `files:` entry (`- url: <file>`) and, when the top-level
 * `path:` names it, the top-level `sha512:`. Everything else stays byte for byte. Throws when `yml` does not list `file`.
 */
export function updateInfoWithFile(yml, file, { sha512, size }) {
  const lines = yml.split('\n');
  let inEntry = false;
  let listed = false;
  let topLevelPath = false;
  const unquote = (value) => value.trim().replace(/^['"]|['"]$/g, '');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const item = /^(\s*)- url:\s*(.+)$/.exec(line);
    if (item) {
      inEntry = unquote(item[2] ?? '') === file;
      listed ||= inEntry;
      continue;
    }
    if (!/^\s/.test(line)) inEntry = false;
    if (inEntry) {
      lines[index] = line.replace(/^(\s+sha512:\s*).*$/, `$1${sha512}`).replace(/^(\s+size:\s*).*$/, `$1${size}`);
      continue;
    }
    const path = /^path:\s*(.+)$/.exec(line);
    if (path) topLevelPath = unquote(path[1] ?? '') === file;
  }
  if (!listed) throw new Error(`The update info does not list ${file}.`);
  if (topLevelPath) {
    const index = lines.findIndex((line) => line.startsWith('sha512:'));
    if (index !== -1) lines[index] = `sha512: ${sha512}`;
  }
  return lines.join('\n');
}
