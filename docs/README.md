# GitEdit.md documentation

Decisions, release and security documents for GitEdit.md. Code-level documentation lives in each package's README. Planned work
lives in [GitHub issues](https://github.com/tillwolff/gitedit.md/issues), not in these files.

| Path | What it holds |
| --- | --- |
| [decisions/](decisions/README.md) | Architecture decision records: D-01 to D-20 in one record, then one file each |
| [security/web-review-brief.md](security/web-review-brief.md) | The security reviews of the web app and the relay before launch (F58): the internal deep review's areas and its findings (no outside review: the owner, 2026-12-19) |
| [RELEASE_NOTES.md](RELEASE_NOTES.md) | What changed in each desktop version, for end users; every PR extends `## Next` (D-29) and the website's release notes page is built from it |

Decision IDs are stable: reference them in code comments, tests, commits and other decisions. The specs that used to
be here (`docs/specs`: requirements, implementation plan) were removed in #190 and stay in git history; the web git
parity report moved to [packages/git](../packages/git/web-git-parity.md).
oxfmt does not format this folder.
