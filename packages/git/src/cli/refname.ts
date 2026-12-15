/**
 * A branch name the web engine can use (its config and its ref files): a valid one ({@link branchNameProblem}) without
 * `"`, which isomorphic-git writes unescaped into a config section name (`[branch "<name>"]`; F58 security review, S5;
 * git allows `"`, nobody uses it), and in NFC, the only form the browser's storage keeps apart (F58 review part 2).
 */
export function isConfigSafeBranchName(name: string): boolean {
  return branchNameProblem(name) === null && !name.includes('"') && isNfc(name);
}

/** `name` is in Unicode NFC: the browser's storage stores another form as its NFC twin (F58 review part 2). */
export const isNfc = (name: string): boolean => name.normalize('NFC') === name;

/**
 * Validates a branch name with git's `check-ref-format --branch` rules, without spawning git (UI feedback while
 * typing). Returns `null` when valid, else a short reason (English sentence fragment for the field hint).
 *
 * Rules (git-check-ref-format(1), applied to `refs/heads/<name>`): no empty name, no leading `-`, not `HEAD` or
 * `@`, no ASCII control characters, space, `~ ^ : ? * [ \`, no `..`, no `@{`, no leading/trailing or doubled `/`,
 * no component starting with `.` or ending with `.lock`, no trailing `.`.
 */
export function branchNameProblem(name: string): string | null {
  if (name === '') return 'Enter a branch name.';
  if (name.startsWith('-')) return 'A branch name cannot start with "-".';
  if (name === 'HEAD' || name === '@') return `"${name}" is reserved by git.`;
  if (/[\0-\x20\x7f]/.test(name)) return 'A branch name cannot contain spaces or control characters.';
  const bad = /[~^:?*[\\]/.exec(name);
  if (bad) return `A branch name cannot contain "${bad[0]}".`;
  if (name.includes('..')) return 'A branch name cannot contain "..".';
  if (name.includes('@{')) return 'A branch name cannot contain "@{".';
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) return 'A branch name cannot start or end with "/" or contain "//".';
  if (name.endsWith('.')) return 'A branch name cannot end with ".".';
  for (const part of name.split('/')) {
    if (part.startsWith('.')) return 'No part of a branch name can start with ".".';
    if (part.endsWith('.lock')) return 'No part of a branch name can end with ".lock".';
  }
  return null;
}
