// Loaded by every Vitest project (`setupFiles`): automated tests behave the same on every run, so that a failure can be
// reproduced from the commit alone (see CONTRIBUTING.md "Tests").
//
// fast-check property tests draw their inputs from one fixed seed unless a test names its own; without this every run
// drew new random inputs, and the release checks could fail on a commit that had passed an hour before.
// FC_SEED=<n> runs them with another seed (to look for new cases by hand); a failure prints the seed and path to replay.
import fc from 'fast-check';

const seed = Number(process.env['FC_SEED'] ?? 20261206);
if (!Number.isSafeInteger(seed)) throw new Error(`FC_SEED must be an integer, not ${process.env['FC_SEED']}.`);
fc.configureGlobal({ ...fc.readConfigureGlobal(), seed });
