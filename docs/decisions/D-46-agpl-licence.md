# D-46: GitEdit.md is open source under AGPL-3.0-only

Status: Accepted · Date: 2026-12-05 · Supersedes: D-45

## Context

D-45 chose FSL-1.1-ALv2 so that only the maintainer could sell GitEdit.md, including as a paid hosted web version.
FSL is not an OSI open source licence, which rules out SignPath Foundation's free code signing (it requires "an
OSI-approved Open Source license without commercial dual-licensing for all components") and makes Certum's Open Source
certificate uncertain, leaving a standard certificate at about EUR 209 a year. The product owner prefers free signing
through SignPath. Of the OSI licences, AGPL-3.0 comes closest to protecting a hosted service. D-45 was never published.

## Decision

- GitEdit.md is licensed under the **GNU Affero General Public License v3.0, only that version (AGPL-3.0-only)**:
  `LICENSE` is the unmodified licence text, the SPDX id is in the root `package.json`, and the desktop build ships the
  text as `resources/licenses/LICENSE.txt`.
- Anyone may use GitEdit.md for any purpose, including internal use at companies, and change, share and host it.
  Whoever conveys it to others, changed or not (sections 4 to 6), or lets users interact with a changed version over a
  network (section 13), must offer its complete source under AGPL-3.0.
- The **CLA** (`CLA.md`) and the DCO sign-off stay: the maintainer can use contributions in a hosted edition with
  closed parts (billing, accounts) and change the licence later, while each contribution stays available under the
  licence it was published with.
- Code copied into our files must keep a permissive licence (MIT, BSD, ISC, Apache-2.0 or similar), so the CLA and the
  maintainer's rights cover every file. Dependencies may use any OSI licence compatible with AGPL-3.0 except AGPL
  itself, which would bind a closed hosted edition.

## Consequences

- GitEdit.md is "open source" again in docs, the README and the AI prompt.
- Others may sell a hosted GitEdit.md, but only with their complete source published; the maintainer keeps the
  exclusive right to closed modifications.
- SignPath Foundation's terms forbid commercial dual-licensing: as long as its signing is used, the desktop app is not
  sold under separate commercial licences. A hosted service of the maintainer is not part of the signed app; confirm
  this with SignPath when applying. SignPath also needs a public GitHub Actions build and approves each release, and
  Windows shows "SignPath Foundation" as the publisher.
- Some companies avoid AGPL software by policy, mostly for code they embed in their own products.
- Every dependency was already compatible with GPL-3.0, so with AGPL-3.0 too; libavoid (LGPL) keeps its own terms.
- AGPL section 5(d) asks interactive interfaces to show "Appropriate Legal Notices" (copyright, no warranty, the
  licence and how to view it). The maintainer is not bound by their own licence, but forks are: Help › About should
  get a licence line and a source link once the repository is public (needs a design board update).
