# D-59: An Assisted-by trailer on commits that hold AI changes

Status: Accepted · Date: 2026-12-13 · Touches: FR-AI-22, FR-AI-27, FR-AI-45, D-36

## Context

The AI never commits (FR-AI-22): the chat's and MCP clients' edits are marked until the commit (FR-AI-27, D-36), and
the user commits them like their own. Nothing in the git history said which commits held AI-written text. F53 asked
for a trailer that does, as a safeguard for the EU AI Act's transparency rules (Article 50) and for teams that want to
know where AI wrote.

What the AI Act asks, as researched on 2026-12-13 (not legal advice):

- **Article 50(4)** (from 2 August 2026): whoever *publishes* AI-generated text to inform the public on matters of
  public interest discloses it, unless a person reviewed it and holds editorial responsibility. That is the deployer
  (the user or their organisation), not GitEdit.md; changes reviewed in Changes and committed by a person will mostly
  be exempt; and the disclosure is for readers, which a trailer in the history is not.
- **Article 50(2)**: the *provider* of a system that generates text marks its output in a machine-readable way.
  Open-source systems are not exempt, and GitEdit.md's AI features shipped (0.9.0, 2026-10-15) after 2 August 2026, so
  the grace period to 2 December 2026 does not apply. Standard editing (grammar, spelling, light polishing) is exempt;
  rewrites and summaries are not. Whether a free app over the user's own provider must mark text itself, and how
  (text watermarks are a model-level technique; the Commission's guidelines let providers use upstream solutions but
  keep the responsibility), is not settled.
- Comparable tools: Claude Code and Cursor add a `Co-authored-by` trailer by default; VS Code added
  `Co-authored-by: Copilot` by default in 1.110 and made it opt-in in 1.119 after it appeared on commits Copilot never
  touched; Fedora's AI policy suggests `Assisted-by: <tool>`.
- Sources: the Commission's [FAQ on Article 50](https://digital-strategy.ec.europa.eu/en/faqs/transparency-obligations-under-article-50-ai-act)
  (dates, the grace period, the standard-editing and personal-use exceptions, source code excluded), the
  [Bundesnetzagentur's summary of the Article 50 guidelines](https://bundesnetzagentur.de/EN/Areas/Digitalisation/AI/04_Transparency/guidelines/start.html)
  (upstream solutions, rewrites and summaries in scope, editorial responsibility), The Register on
  [VS Code's Copilot trailer](https://theregister.com/software/2026/05/04/microsoft-fixes-vs-code-after-copilot-credited-human-code/5223936),
  and [Fedora's AI-assisted contributions policy](https://communityblog.fedoraproject.org/council-policy-proposal-policy-on-ai-assisted-contributions/).

## Decision

- **A trailer per AI, only when the commit holds AI changes.** The commit form names the AIs whose change marks are in
  the files it commits (`commitAiNames`: the staged files, or every changed file for "Commit all"); GitEdit.md's own
  chat is `GitEdit.md`, an MCP client keeps its name. With any, "Add Assisted-by: GitEdit.md, Claude Code" shows under
  "Add Signed-off-by", and the commit message gets one `Assisted-by: <name>` line per AI (`withAssistedBy`), placed as
  `git interpret-trailers` would: in the message's trailer block when its last paragraph is one by git's rule, else
  after a blank line, before trailing comment lines; never twice. An MCP client's name is kept to one short line
  without control or format characters.
- **`Assisted-by`, not `Co-authored-by`.** The person is the author and reviewed the change; `Co-authored-by` claims
  authorship, needs an email and makes GitHub show the AI as an author.
- **On by default**, as a user setting on this computer: Settings › AI "Note AI help in commits"
  (`UserSettings.ai.assistedBy`). The checkbox can leave it out for one commit. Off by default would mark almost
  nothing; precise marks (FR-AI-27) avoid VS Code's mistake of marking human commits.
- **What it is not**: neither the Article 50(2) mark nor the Article 50(4) label. It is a provenance note, one of the
  few machine-readable places a plain Markdown file in git has, and a good-faith step alongside the AI activity log
  (FR-AI-14).

## Consequences

- Marks are per file, so a staged file whose AI change is still unstaged counts too: the trailer can say a little too
  much, never too little. Every AI with a mark still in the file is named (`ChangeMarksEntry.ais`).
- The trailer names the tool, not the model: change marks do not record the chat's model. Naming it would need the
  model in each mark.
- Text the AI wrote stays unmarked once the file leaves the repository; if Article 50(2) turns out to apply to
  GitEdit.md, more may be needed (for example front matter or a model-level mark from the provider).
