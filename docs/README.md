# GitEdit.md documentation

Specifications and decisions for GitEdit.md. Code-level documentation lives in each package's README. Planned work
lives in [GitHub issues](https://github.com/tillwolff/gitedit.md/issues), not in these files.

| Path | What it holds |
| --- | --- |
| [specs/REQUIREMENTS.md](specs/REQUIREMENTS.md) | What we build: vision, scope, functional (`FR-*`) and non-functional (`NFR-*`) requirements |
| [specs/IMPLEMENTATION.md](specs/IMPLEMENTATION.md) | How we build it: architecture, tech stack, key decisions D-01 to D-20, spikes (`S-*`), questions (`Q-*`) |
| [specs/web-git-parity.md](specs/web-git-parity.md) | Web git parity spike: isomorphic-git on OPFS against the desktop CLI engine, gaps, fixes and measurements |
| [decisions/](decisions/README.md) | Architecture decision records from D-21 onwards |
| [security/web-review-brief.md](security/web-review-brief.md) | The security reviews of the web app and the relay before launch (F58): the internal deep review's areas and its findings (no outside review: the owner, 2026-12-19) |
| [RELEASE_NOTES.md](RELEASE_NOTES.md) | What changed in each desktop version, for end users; every PR extends `## Next` (D-29) and the website's release notes page is built from it |

Requirement, decision, spike and question IDs are stable: reference them in code comments, tests, commits and ADRs.
oxfmt does not format this folder.
