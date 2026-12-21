// Linear scans that replace regexes CodeQL flagged as js/polynomial-redos (#196): each must give the same result as
// the regex it replaces (checked against that regex on small inputs) and finish quickly on the inputs that made the
// regex backtrack.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseAskpassPrompt, parseGitHubRemote } from '../src/index';

const oldPassphrase = (prompt: string) => /Enter passphrase for (?:key )?'?([^':]+?)'?:\s*$/.exec(prompt)?.[1];
const oldFingerprint = (prompt: string) => {
  const fp = /(\S+) key fingerprint is (\S+?)\.?\s*$/m.exec(prompt);
  return fp ? { keyType: fp[1]!, fingerprint: fp[2]! } : undefined;
};
const passphrase = (prompt: string) => {
  const r = parseAskpassPrompt(prompt);
  return r.kind === 'passphrase' ? r.keyPath : undefined;
};
const fingerprint = (prompt: string) => {
  const r = parseAskpassPrompt(`continue connecting\n${prompt}`);
  return r.kind === 'host-key' && r.keyType !== undefined ? { keyType: r.keyType, fingerprint: r.fingerprint! } : undefined;
};
const prompts = (...units: string[]) => fc.string({ unit: fc.constantFrom(...units), maxLength: 16 });
const elapsed = (f: () => unknown) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

describe('askpass prompt scans (#196)', () => {
  it('reads the key path like the passphrase regex', () => {
    const cases = [
      "Enter passphrase for key '/home/m/.ssh/id_ed25519': ",
      'Enter passphrase for /k: ',
      "Enter passphrase for 'k':\n",
      'Enter passphrase for key : ',
      'Enter passphrase for key: ',
      "Enter passphrase for ':",
      "Enter passphrase for a'b Enter passphrase for c:",
      "x: Enter passphrase for key 'k' :",
      'Enter passphrase for k: x',
    ];
    expect(cases.map((p) => [p, passphrase(p)])).toEqual(cases.map((p) => [p, oldPassphrase(p)]));
    fc.assert(
      fc.property(prompts('Enter passphrase for ', 'key ', "'", ':', ' ', '\n', 'k', '/'), (p) => {
        expect(passphrase(p)).toBe(oldPassphrase(p));
      }),
      { numRuns: 5000 },
    );
  });

  it('reads the host key fingerprint like the fingerprint regex', () => {
    const cases = [
      'ED25519 key fingerprint is SHA256:abc.\nAre you sure?',
      'RSA key fingerprint is SHA256:abc..',
      'RSA key fingerprint is .',
      'x key fingerprint is y z\nED25519 key fingerprint is w.',
      ' key fingerprint is a',
      'a key fingerprint is key fingerprint is b',
      'a key fingerprint is b \r\nc',
    ];
    expect(cases.map((p) => [p, fingerprint(p)])).toEqual(cases.map((p) => [p, oldFingerprint(`continue connecting\n${p}`)]));
    fc.assert(
      fc.property(prompts(' key fingerprint is ', 'a', '.', ' ', '\t', '\n', '\r', '\u2028'), (p) => {
        expect(fingerprint(p)).toEqual(oldFingerprint(`continue connecting\n${p}`));
      }),
      { numRuns: 5000 },
    );
  });

  it('stays linear on adversarial prompts', () => {
    expect(elapsed(() => parseAskpassPrompt(`${'Enter passphrase for &'.repeat(50_000)}:`))).toBeLessThan(1000);
    expect(elapsed(() => parseAskpassPrompt(`continue connecting ${'!'.repeat(200_000)}`))).toBeLessThan(1000);
    expect(elapsed(() => parseAskpassPrompt(`continue connecting ${'! key fingerprint is '.repeat(20_000)}x y`))).toBeLessThan(1000);
  });
});

describe('GitHub remote scan (#196)', () => {
  it('splits the path like the slash-trimming regexes', () => {
    const oldRef = (path: string) => {
      const parts = path
        .replace(/^\/+/, '')
        .replace(/\.git$/, '')
        .replace(/\/+$/, '')
        .split('/');
      return parts.length !== 2 || !parts[0] || !parts[1] ? null : { provider: 'github', host: 'github.com', owner: parts[0], name: parts[1] };
    };
    const paths = ['acme/platform/', 'acme/platform.git//', 'acme/platform/.git', 'acme//platform', 'acme/platform///'];
    expect(paths.map((path) => [path, parseGitHubRemote(`git@github.com:${path}`)])).toEqual(paths.map((path) => [path, oldRef(path)]));
    fc.assert(
      fc.property(prompts('/', 'a', '.git'), (tail) => {
        expect(parseGitHubRemote(`git@github.com:x${tail}`)).toEqual(oldRef(`x${tail}`));
      }),
      { numRuns: 2000 },
    );
  });

  it('stays linear on many slashes', () => {
    expect(elapsed(() => parseGitHubRemote(`git@github.com:a${'/'.repeat(200_000)}x`))).toBeLessThan(1000);
  });
});
