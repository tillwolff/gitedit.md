/**
 * Branch labels of the git graph (FR-GIT-16; Git graph board): which labels a commit gets (`refsByCommit`) and what
 * their tooltip says (`refLabel`), also with several remotes (a fork's `origin` and `upstream`).
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { BranchInfo } from '@gitedit/git';
import { refLabel } from '../src/screens/graph/model';
import { refsByCommit } from '../src/services/real/graph';

const commit = { date: '2026-01-01T00:00:00Z', authorName: 'Test', subject: 'x' };
const local = (name: string, oid: string, upstream?: string): BranchInfo => ({
  name,
  ref: `refs/heads/${name}`,
  kind: 'local',
  isCurrent: false,
  oid,
  ...(upstream ? { upstream: { name: upstream, remote: upstream.slice(0, upstream.indexOf('/')), ahead: 0, behind: 0, gone: false } } : {}),
  lastCommit: commit,
});
const remote = (remoteName: string, name: string, oid: string): BranchInfo => ({
  name: `${remoteName}/${name}`,
  ref: `refs/remotes/${remoteName}/${name}`,
  kind: 'remote',
  isCurrent: false,
  oid,
  remote: remoteName,
  lastCommit: commit,
});
const shortOf = (b: BranchInfo) => (b.kind === 'remote' && b.remote ? b.name.slice(b.remote.length + 1) : b.name);
/** Labels and tooltips per commit, as the screen shows them (several remotes: names with the remote). */
const labels = (branches: readonly BranchInfo[], current: string | null = null) => {
  const refs = refsByCommit(branches, [], { current, headSha: null, remoteLabel: (b) => b.name, shortOf });
  return new Map([...refs].map(([oid, l]) => [oid, l.map(refLabel)]));
};

describe('git graph branch labels (FR-GIT-16)', () => {
  it('says a remote branch is at the same commit as the local one when it is (a fork: origin and upstream)', () => {
    const l = labels([local('main', 'c1', 'origin/main'), remote('origin', 'main', 'c1'), remote('upstream', 'main', 'c1')], 'main');
    // Regression: "Remote upstream/main; local main is at another commit", on the row local main sits on.
    expect(l.get('c1')).toEqual(['Local and origin/main, checked out', 'Remote upstream/main, same commit as local main']);
  });

  it('says so too when the local branch tracks a remote branch of another name', () => {
    const l = labels([local('x', 'c1', 'origin/main'), remote('origin', 'main', 'c1'), remote('origin', 'x', 'c1')]);
    expect(l.get('c1')).toEqual(['Local branch x', 'Remote only: origin/main', 'Remote origin/x, same commit as local x']);
  });

  it('says the local branch is at another commit only when it is, and "remote only" without one', () => {
    const l = labels([local('main', 'c1', 'origin/main'), remote('origin', 'main', 'c2'), remote('origin', 'docs/x', 'c3')]);
    expect(l.get('c1')).toEqual(['Local branch main']);
    expect(l.get('c2')).toEqual(['Remote origin/main; local main is at another commit']);
    expect(l.get('c3')).toEqual(['Remote only: origin/docs/x']);
  });

  it('never says "at another commit" of a local branch on the same commit, nor "remote only" when one exists (property)', () => {
    const oid = fc.constantFrom('c1', 'c2', 'c3');
    const name = fc.constantFrom('main', 'x', 'docs/y');
    const arb = fc.record({
      locals: fc.uniqueArray(
        fc.record({ name, oid, upstream: fc.option(fc.record({ remote: fc.constantFrom('origin', 'upstream'), name }), { nil: undefined }) }),
        {
          selector: (b) => b.name,
          maxLength: 3,
        },
      ),
      remotes: fc.uniqueArray(fc.record({ remote: fc.constantFrom('origin', 'upstream'), name, oid }), {
        selector: (b) => `${b.remote}/${b.name}`,
        maxLength: 6,
      }),
    });
    fc.assert(
      fc.property(arb, ({ locals, remotes }) => {
        const branches = [
          ...locals.map((b) => local(b.name, b.oid, b.upstream ? `${b.upstream.remote}/${b.upstream.name}` : undefined)),
          ...remotes.map((r) => remote(r.remote, r.name, r.oid)),
        ];
        const localOid = new Map<string, string>(locals.map((b) => [b.name, b.oid]));
        const said: string[] = [];
        const truth: string[] = [];
        for (const [at, refs] of refsByCommit(branches, [], { current: null, headSha: null, remoteLabel: (b) => b.name, shortOf })) {
          for (const r of refs) {
            if (r.local || !r.remote) continue;
            const short = r.name.slice(r.remote.length + 1);
            const other = localOid.get(short);
            said.push(refLabel(r));
            truth.push(
              other === undefined
                ? `Remote only: ${r.name}`
                : other === at
                  ? `Remote ${r.name}, same commit as local ${short}`
                  : `Remote ${r.name}; local ${short} is at another commit`,
            );
          }
        }
        expect(said).toEqual(truth);
      }),
    );
  });
});
