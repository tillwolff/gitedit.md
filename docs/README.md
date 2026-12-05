# GitEdit.md documentation

Specifications and decisions for GitEdit.md. Code-level documentation lives in each package's README.

| Path | What it holds |
| --- | --- |
| [specs/REQUIREMENTS.md](specs/REQUIREMENTS.md) | What we build: vision, scope, functional (`FR-*`) and non-functional (`NFR-*`) requirements |
| [specs/IMPLEMENTATION.md](specs/IMPLEMENTATION.md) | How we build it: architecture, tech stack, key decisions D-01 to D-20, spikes (`S-*`), open questions (`Q-*`) |
| [decisions/](decisions/README.md) | Architecture decision records from D-21 onwards |
| [RELEASE_NOTES.md](RELEASE_NOTES.md) | What changed in each desktop version, for end users; every PR extends `## Next` (D-29) and the website's release notes page is built from it |

Requirement, decision, spike and question IDs are stable: reference them in code comments, tests, commits and ADRs.
oxfmt does not format this folder.
