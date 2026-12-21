# GitEdit.md documentation

Decisions, release and security documents for GitEdit.md. Code-level documentation lives in each package's README. Planned work
lives in [GitHub issues](https://github.com/tillwolff/gitedit.md/issues), not in these files.

| Path | What it holds |
| --- | --- |
| [decisions/](decisions/README.md) | Architecture decision records, one file each from D-21 |
| [security/web-review-brief.md](security/web-review-brief.md) | The security reviews of the web app and the relay before launch (F58): the internal deep review's areas and its findings (no outside review: the owner, 2026-12-19) |
| [RELEASE_NOTES.md](RELEASE_NOTES.md) | Desktop and web release history for users, assembled from per-change notes in `docs/changes/` and shown on the website (D-29, #187) |

Decision IDs are stable: reference them in code comments, tests, commits and other decisions. The specs that used to
be here (`docs/specs`: requirements, implementation plan, the key decisions D-01 to D-20 and the web git parity report)
were removed in #190 and stay in git history.
oxfmt does not format this folder.
