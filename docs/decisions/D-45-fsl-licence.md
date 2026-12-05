# D-45: GitEdit.md is source-available under FSL-1.1-ALv2

Status: Superseded by D-46 · Date: 2026-12-05 · Replaces: the MIT licence declared before publication

## Context

The source is about to be published (one squashed commit in a new public repository). The product owner wants anyone
to be able to use, copy, change and self-host GitEdit.md, while keeping the exclusive right to sell it, in particular
as a paid hosted web version for people who do not want to install the desktop app. MIT, declared until now, allows
anyone to sell a hosted GitEdit.md. Compared: MIT, AGPL-3.0 with a CLA (others may sell hosting but must publish their
changes), PolyForm Shield (no competing products, forever) and the Functional Source License.

## Decision

- GitEdit.md is licensed under the **Functional Source License 1.1, Apache 2.0 Future License (FSL-1.1-ALv2)**, the
  unmodified template from fsl.software with "Copyright 2026 Till Wolff" (`LICENSE`; SPDX id in the root
  `package.json`).
- Any use is allowed except a **Competing Use**: making the software available to others in a commercial product or
  service that substitutes for it, for another product of ours built on it, or offers the same or substantially
  similar functionality. Internal use at companies, non-commercial education and research, and professional services
  are allowed.
- Each version becomes **Apache-2.0 two years after it is made available**. In practice every commit pushed to the
  public repository starts its own clock; code that is never published (for example private parts of a hosted
  service) starts none.
- Contributions need the **GitEdit.md CLA** (`CLA.md`): a non-exclusive licence to the maintainer that allows any
  licence, including proprietary and hosted editions, plus a patent licence; contributors keep their copyright, and
  each contribution stays available under the licence of the version it lands in. The DCO sign-off stays.

## Consequences

- FSL is not an OSI open source licence. Docs, the website and the app say "source-available" (or "Fair Source"),
  never "open source". The third-party software the app bundles is still open source and is called that.
- Code copied in from elsewhere must be under a permissive licence (MIT, BSD, ISC, Apache-2.0 or similar); GPL, LGPL
  and AGPL code cannot be copied into our files. Bundled dependencies keep their own licences
  (`THIRD-PARTY-NOTICES.txt`).
- Code signing: SignPath Foundation's free certificates require an OSI licence, so they are out; Certum's Open Source
  Code Signing certificate is sold for projects "working under Open Source licenses" and may be refused.
- D-42 assumed an open source app. GitEdit.md never ships the GitHub Copilot or Codex runtimes (they are downloaded on
  first sign-in), so their redistribution terms do not depend on our licence. OpenAI's reported terms allow the Codex ChatGPT sign-in for
  local and open-source apps but not commercial or hosted services: the free desktop app stays a local app, but a paid
  hosted edition must not offer that sign-in without checking OpenAI's terms again.
- The licence of a published version cannot be taken back; a later change (for example to a different licence)
  applies only to versions published after it, which the CLA allows for contributions.
