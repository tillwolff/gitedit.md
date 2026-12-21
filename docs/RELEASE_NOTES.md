# Release notes

What changed in each version of the GitEdit.md desktop app, newest first. The website's
[release notes page](../apps/website/README.md#release-notes) is built from this file (D-29), so it is written for the
people who use the app, not for developers.

How to keep it (AGENTS.md "Release notes"):

- Every pull request with a change users notice adds a bullet under `## Next`, in the group that fits:
  `### New`, `### Improved`, `### Fixed` or `### Security`. Changes users do not notice (refactoring, tests,
  build, deploy, docs, the website) get no entry.
- Write for end users: what they can do now or what works better, in the app's own words (page, Edit, Read mode,
  Commit, branch). No requirement or decision IDs, package or function names, git internals, sizes in KB or
  timings in ms.
- A production release renames `## Next` to `## <version> (<YYYY-MM-DD>)` and starts a new, empty `## Next` above it
  ([docs/RELEASING.md](RELEASING.md)). Betas have no release notes: what they bring stays under `## Next`.
- Format: a version may start with one summary paragraph; items are `- ` bullets (continuation lines indented by two
  spaces); inline only `` `code` ``, `**bold**` and `[links](https://...)`. The website build rejects anything else.

## Next

### Improved

- Choose how wide the text of a page is in Read and Edit: drag either edge of the page to make room for wide tables,
  diagrams and code, or narrow it for long text; a double-click on the edge goes back to the default width. Settings
  › Appearance › Page width switches between Default, Full width and your Custom width, and shows the width you chose.
- Scrollbars are slimmer and no longer have arrow buttons at their ends.

### Fixed

- Settings no longer shows a second scrollbar for the whole window next to its own.
- Text and lists no longer shift sideways when a scrollbar appears or disappears.

- The AI assistant now reads the text of PDF files in your repository. Before, it often said a PDF had no readable
  text.
- When the AI assistant cannot find the place on a page for a picture or diagram, it no longer leaves the file behind
  in your repository.
- In the web version in Firefox and Safari, a Word, Excel or PowerPoint file no longer stays loading for ever when the
  document viewer does not start again after the page layout changes: it says the viewer did not start.

### Security

- A page written to be hard to read, for example with hundreds of nested quotes, can no longer freeze GitEdit.md or
  keep search and the page tree from loading. Such a page is shown as its plain text and opens in Source in Edit
  mode, with a note that says why, and search leaves it out.

## 0.17.0 (2026-12-19)

### New

- GitEdit.md now also runs in your browser, with nothing to install: open the web version from the website, open a
  repository from GitHub by its address, edit and commit, and push once you sign in. It keeps working offline after
  one visit. To look around first, the demo opens a sample repository without signing in.

### Fixed

- AI tools such as Claude Code no longer say GitEdit.md is not running when they start while your computer is busy:
  they wait for the app a little longer and find your open repository.

## 0.16.0 (2026-12-19)

### New

- Press **Ctrl+F** (Cmd+F on a Mac) in Read mode to find text on the page: every match is highlighted, **Enter** and
  **Shift+Enter** go to the next and previous match, **Esc** closes the find bar. This works in old versions of a page
  in its history too.
- **Claude plan** in **Settings › AI**: chat with the Claude models of your Claude Pro or Max plan through Claude Code
  on your computer, without an API key. Install Claude Code and sign in there once, then press **Check again**.
- **Sign in to GitHub** in your browser: GitEdit.md shows a short code, copies it and opens GitHub, where you paste it
  and confirm. No personal access token to create anymore, and the sign-in renews itself. Choose on GitHub which
  repositories GitEdit.md may push to with **Choose repositories** in the GitHub account dialog; for an organization's
  repositories, an owner of the organization gives access there. A token still works.
- **Check while typing** in **Settings › Spelling**: the page you are editing gets its underlines for misspelled and
  repeated words, leftover conflict markers and possible secrets a moment after you stop typing, without running
  checks first. Links, grammar and the other checks still wait until you run checks.
- The diagram editor has **Image shows** for diagrams with several pages: choose which page the diagram's picture shows
  in pages and on GitHub. The choice is saved in the diagram file.
- `.gitedit/config.yml` can set how diagram pictures are saved: without a background (`transparent`), with colours that
  follow dark mode on GitHub (`svgTheme: auto`), and with space around the drawing (`border`).
- Print a page, or export it as a PDF or as one HTML file that opens anywhere, from the page's **⋯** menu. Right-click a
  folder in the page tree to export it with every page in it, with a table of contents. Formulas, diagrams and pictures
  come along inside the file.
- Before you commit, GitEdit.md checks the pages you are committing and tells you what it found, such as "2 broken
  links and 1 possible secret", with **Show problems** to see them. Turn on **Stop commits with a possible secret** in
  **Settings › Checks** to stop such commits for everyone working in the repository.
- GitEdit.md now brings its own Git. If Git is not installed on your computer, the app uses the one built into it,
  so you can open, commit, pull and push right away. An installed Git still comes first; **Settings › Git** shows which
  one is in use.
- **Download into repo** for an image from another website, also one the AI added: open the image's settings with a
  double-click or Enter and press **Download into repo**. GitEdit.md saves a copy in your repository, where a pasted
  image would go, and the page shows the copy from then on, so it keeps working offline and when the other website
  changes.

- Grammar and style checks for English pages. Turn on **Check grammar and style** in **Settings › Spelling**, and
  checks also find mistakes such as "a error" or "their" for "they're", with suggestions to fix them. It runs on your
  computer, and nothing is sent anywhere.

- In a PDF you can now select and copy text, and find words with **Find in PDF** (Ctrl+F, or Cmd+F on a Mac): every
  match is highlighted, and Enter and Shift+Enter go to the next and previous one.

- **Find unused files** lists the images, diagrams and other files no page links to, so you can delete old screenshots
  in one go. Open it from the repository menu, or right-click a folder to look only there. Undo brings them back.

- **Copy pages as Markdown**: right-click a folder, or a page with pages below it, in the page tree to copy all those
  pages as one block of text, each with its path, ready to paste into an AI tool such as ChatGPT or Claude.

- **Agent** on selected text now works in **Markdown source** too: select text and press **Agent** to make it shorter,
  clearer or fix its grammar, or say what to change.

- When a commit holds changes the agent or your AI tools made, GitEdit.md adds a line such as **Assisted-by: GitEdit.md**
  to the commit message, so the history shows where AI helped. Uncheck **Add Assisted-by** next to Commit to leave it
  out once, or turn off **Note AI help in commits** in **Settings › AI**.

### Improved

- In the rendered diff, a changed piece of inline code or an inline picture is now filled red where it was removed and
  green where it was added, so a renamed class or command stands out.
- The app icon is larger on the Windows taskbar, in the Start menu and on the desktop: the page now fills its space
  like the icons of other apps.
- Spelling checks a paragraph in another language with that language too: on a German page, an English section is
  spelled as English when English is one of your spelling languages in Settings.
- Better spelling suggestions for German compound words that miss two letters where the parts meet, such as
  "Geburtag" (Geburtstag) or "Autobahnrastätte" (Autobahnraststätte).
- Spelling suggestions for long misspelled German compound words appear faster.
- The diagram editor switches between light and dark at once when the app does, instead of on the next open.
- The diagram editor warns when a very large diagram's PNG picture had to be made smaller.
- Search finds other forms of the words you type, in English and German: "deployed" also finds "deploys" and
  "deploying", "Häuser" finds "Haus". A small typo still finds the word you meant, and the first search after opening
  a repository answers right away, since GitEdit.md remembers its search index between sessions.
- Spelling mistakes and other problems inside code blocks, Mermaid diagrams and math are underlined exactly where they
  are, instead of outlining the whole block.

- Formulas that used to show a math error but display on GitHub now display in GitEdit.md too, such as `\bbox`,
  `\enclose`, `\cancelto`, chemistry with `\ce` and the `eqnarray` environment, in Read and Edit mode and in changes.
- More error messages say in plain words what happened and what you can do. When Git needs a setting changed,
  such as trusting a folder another user account owns, Git LFS or long file paths on Windows, the message explains it
  and **Copy the command** puts the command for a terminal on your clipboard.
- The Windows installer is now signed: Windows names "Open Source Developer Till Jonathan Wolff" as its publisher
  instead of warning about an unknown publisher.

### Fixed

- Inline code and code blocks, such as a file name like `deploy/production.yaml`, are no longer underlined as
  misspelled while you edit.
- Links in Mermaid diagrams open in your browser. Before, clicking one did nothing.
- GitEdit.md installs on Windows on ARM computers: the installer finished but left out the app itself, so it could
  not start.
- Signing in to GitHub with a personal access token works: it always said GitHub can’t be reached.
- **Move to…** no longer does nothing when the page or folder was moved, renamed or deleted while it was open, for
  example by an Undo just before. It now says so, and you can pick it again in the page tree.
- A folder of pages that appears in your repository while GitEdit.md is open, for example one you move in, copy in or
  that an AI tool writes, now shows its pages in the page tree, search and links right away. Before, the pages stayed
  missing until something else changed, and on Linux later changes in its subfolders could go unnoticed.
- When a pull could not put all your changes back and you sort out the overlap after restarting GitEdit.md, example
  conflict lines that belong in a page (such as a code block about Git conflicts) no longer count as unsorted.
- Editing a diagram whose file was saved compressed by draw.io keeps it compressed, so the first change no longer
  rewrites the whole file.
- Undoing a fix, or an edit that removed a problem, brings the problem's underline back right away.
- An open page now always shows your set-aside changes when they come back soon after they were set aside, for
  example when a merge you started in GitEdit.md is cancelled in another tool. Before, mostly on Windows, the page
  could keep showing the file without them although they were back on disk.
- If GitEdit.md's background process stops unexpectedly, the app starts it again and open windows carry on by
  themselves: what you type is still saved and changes to your files show up, without reloading the window.
- Changes that were set aside during a merge or a branch switch no longer come back as staged when another app was
  looking at the repository at that moment.
- An email or web address written with a character reference, such as `me&#64;example.org`, stays as it is written
  when you type next to it. Before, two such addresses in one paragraph were saved with `@` in place of `&#64;`
  after an edit of the text around them. The same goes for a paragraph in which an address stands twice and only
  the second one is a link, such as `docs/me@example.org, me@example.org`.

### Security

- Updates on Windows install only when they are signed by GitEdit.md's publisher, so a changed or unsigned download
  is refused.
- With **Images from other websites: Click to load**, an image you have not loaded can no longer reach the other
  website even by mistake: the desktop app also blocks it at the network level.
- A password or access token written into a repository's remote address no longer appears in the repository's name,
  the window title or the list of recent repositories. It did for an address with one name after the host, such as
  `https://user:token@git.example.com/handbook.git`.
- File patterns in `.gitedit/config.yml` and `.gitedit/checks.json` are now matched in a way that cannot take long,
  however they are written. Before, a pattern in a repository somebody else set up could make the page tree or the
  checks hang. Round brackets in a pattern now stand for themselves: write `{a,b}` for alternatives.
- A settings file larger than 1 MB (`.gitedit/config.yml`, `.gitedit/checks.json` or the project dictionary) is not
  used, and very long lists in these files are cut short. For the checks, **Settings › Checks** says what was left
  out, and adding a word to a project dictionary that would grow past 1 MB is refused with the reason.
- A settings file or the front matter of a page written for that purpose can no longer use up the app's memory or
  keep the app busy for minutes. A `.gitedit/config.yml` with more than 100 mistakes in its YAML, or with YAML
  directives (lines that start with `%` before the content) that are unusually long or are used very many times,
  is not used: the defaults apply, as for any mistake in the file. Front matter like that counts as front matter
  with a mistake.
- The first lines of a page can no longer hold up the page tree. Before, a page in a repository somebody else set up
  could make the tree take seconds or minutes for that one page, with a very long heading or with front matter
  written for that purpose. A heading with more than 256 characters of text is shown in the tree by its first 256
  characters and `…`; the addresses of links, badges and images in a heading are left out before the count. Front
  matter is treated as not valid when it has more than 100 aliases (`*name`), an alias inside the value it stands
  for, more than 64 levels of lists and mappings inside one another, or a key that is itself a list or mapping of
  more than 4 levels. The same limits hold for `.gitedit/config.yml`. Front matter is read as YAML 1.2: a
  `%YAML 1.1` line and tags such as `!!set` or `!!binary` no longer change how a value is read. In front matter of
  more than about 8,000 characters, the tree takes the title, the order and the status only from simple
  `key: value` lines at its start.
- Search finds every page again when a repository holds a page that cannot be read, such as one with a web address
  of many thousand characters. Before, one such page could keep every page after it out of search.

## 0.15.2 (2026-12-09)

### Fixed

- GitEdit.md from the Microsoft Store updates to this version by itself: 0.15.0 and 0.15.1 did not reach the Store.

## 0.15.1 (2026-12-09)

### Fixed

- GitEdit.md 0.15.0 did not reach the Microsoft Store by itself: this version does.

## 0.15.0 (2026-12-09)

### Improved

- GitEdit.md from the Microsoft Store gets each new version right after its release, as soon as Microsoft has
  reviewed it.

## 0.14.0 (2026-12-07)

### Improved

- The start screen says when Git is not installed and links to its download, before you open a folder.

## 0.13.0 (2026-12-07)

### Improved

- **Settings › AI** has **Report an AI answer**: if the agent writes something harmful or inappropriate, write to the
  GitEdit.md team from there.

## 0.12.0 (2026-12-06)

### Improved

- GitEdit.md has a new app icon: the black page with ".md", without the black square around it. When Windows is in
  dark mode, the app and its shortcuts show it in white.

### Fixed

- Checking the pages changed on your branch no longer leaves out a page you are editing when it is saved at the
  moment the check starts.

## 0.11.0 (2026-12-06)

### New

- **Help › About** shows GitEdit.md's open source license, the GNU AGPL 3.0, and links to its source code.
- Mention files in the chat: type **@** to pick a page, folder or other file, or **#** to pick a section of the open
  page by its heading. What you pick goes with your message, so the agent can answer from it right away.
- Right-click selected text in Read or Edit and choose **Add to chat**. The selection shows as a tag above the message
  box, like `deploy.md:12–14`; add as many as you need, and they go with your next message. **Ask in the chat** on a
  selection adds it the same way.
- The text you select shows as a tag above the message box in Read mode too, not only in Edit, and goes with your
  message the same way. Hover a tag to see what it sends, and press its **×** to leave it out.
- Use your **GitHub Copilot** or **ChatGPT** plan for the agent: in Settings › AI, sign in with GitHub or with ChatGPT
  in your browser, with no API key. GitEdit downloads what it needs the first time you sign in, and on Windows removes
  it again when you uninstall GitEdit.md.
- For GitHub Copilot you can use a fine-grained GitHub token instead of signing in: **Use a token instead…** asks for
  a token that needs only the Copilot Requests permission, where signing in gives GitHub Copilot access to your
  repositories. A GitHub CLI sign-in on your computer is not used.
- Set up several AI providers at once: Anthropic, GitHub Copilot, Codex and an OpenAI-compatible server. The model
  picker next to the message box lists the models of every provider that is on, grouped by provider; when two offer
  the same model, its provider's mark tells them apart. If a provider's models could not be listed, **List models
  again** in Settings › AI tries once more.
- **Ask** and **Edit** next to the message box: in Ask, the agent only reads and answers, also where it may change
  pages; switch to Edit to let it make changes. Your choice stays for new conversations.
- Choose which models the chat offers: **Choose models…** in Settings › AI turns each model of a provider on or off.
  Outdated models, those with a newer version from the same provider, start off.
- You can rename a diagram's file while it is open in the diagram editor: press the pencil next to its name. Your
  latest changes are saved first, the file keeps its type, and links to it in your pages are updated.
- In Changes, show the changed files in their folders: choose **Tree** under **Show as** in the **⋯** menu. Under
  **Names** you can also choose whether files are shown by page title or by file name. Your choice is kept.
- Delete branches you no longer need: choose **Delete branch…** in the branch menu, or press the bin next to a branch
  in **Open branch**. Branches on the remote can be deleted too, and when you delete one of your branches you can
  delete its copy on the remote at the same time. A branch that is open in another folder of the same repository
  can be deleted too: that folder is removed first, and if it has changes you have not committed you are asked again.
  The branch you are on, protected branches and the main branch are never deleted.
- When switching branches or starting a merge could not put your set-aside changes back, **Put my changes back**
  now restores them. Where pages changed in the meantime, they keep both versions, as after Sync, so you can choose
  what to keep and mark them resolved.

### Improved

- GitEdit.md has a new logo and app icon: a page with a folded corner and **.md** on it. GitEdit.md Beta shows it
  in black on white.
- The agent knows more about GitEdit.md and what you have on screen, so it can tell you where to find things and
  understands "this" and "here" better.
- The effort next to the message box now offers every level the model has, from None to Ultra depending on the
  model, and each model keeps the effort you chose for it last time. Models start with Medium; Effort is no longer
  in Settings.
- Choosing your docs root now keeps it on your computer by default, so opening a repository no longer adds a settings
  file to it. Pick **For everyone** to save it in the repository and share it with your team.
- Drag the left edge of the chat to make it wider or narrower, beside the page and in the diagram editor; it keeps its
  width. Double-click the edge to go back.
- The chat's message box no longer draws a dark frame when you click into it, and it grows with longer messages.
- The chat stays at the newest message while an answer comes in, also when a long answer is formatted, and your own
  message always comes into view when you send it.
- Ctrl L moves to the chat when it is open but you are working in the page, and closing the chat brings you back to
  the button that opens it.
- The problem count in the status bar now shows how serious the problems are: red with an error icon when there are
  errors, the warning colour and icon when there are only warnings and info, and grey with an info icon for info only.
- The agent draws diagrams with draw.io's latest official guidance: the looks and colour themes you ask for,
  connectors and labels that suit each kind of diagram, and neatly laid out Mermaid flowcharts. Fewer of its diagrams
  come out broken, and connectors between shapes in a group stay inside the group.
- The diagram editor is now draw.io 32.6.1, with draw.io's newest shapes, styles and fixes. In diagrams the agent
  draws, a connector's label now breaks the line instead of sitting in a white box, and a connector that comes from
  below ends under an icon's name instead of crossing it.
- Moving or reordering pages in a folder sorted by front matter order now changes only the order values it has to:
  gaps such as 10, 20, 30 stay, and the other pages are left as they were.
- Ctrl+Enter in a task now checks or unchecks it, and screen readers name each task's checkbox after its text.
- The file trees in Changes and Compare now support Home and End, and the left and right arrows move to a file's folder
  and into an open folder.
- Typing in a very long code block or diagram is now as fast as in a short one.
- The changes of a long page open about twice as fast in Changes and Compare.
- Read mode and the Split preview show a page that holds both versions of a conflict as its plain lines, with a
  short note on how to choose, instead of turning git's marker lines into headings.
- Edit mode shows the two versions of a conflict the same way, as one block you can select and delete but not type
  into, so git's marker lines no longer turn into headings and the versions no longer mix with the rest of the page.
- Long page diffs in Changes, Compare and History open several times faster.
- Typing, spaces and deleting in very long paragraphs, also ones full of links and bold, respond at once again.
- **Help › About** links the privacy policy and says where the license texts of the open source software GitEdit.md
  includes are: they now all ship with the app, in its `resources/licenses` folder.
- The diagram editor's license texts now ship with the app too, with a note on where to get the source code of its
  parts.
- The Windows installer's last page now links to the privacy policy and says that GitEdit.md checks for updates,
  which you can turn off in Settings › Updates.

### Fixed

- When a pull stops at a conflict, the Merge screen shows it as your pull again. It could say "Started outside
  GitEdit.md" and call it a rebase.
- On Windows, GitEdit.md no longer stops working when you close a repository or a window while files in it are
  changing, for example during a build or a sync.
- On Windows, the agent can read, list and search pages in a folder whose `.gitignore` is a link to another
  file. Before, it refused every file in that folder.
- **Commit** no longer goes through when you have not told git your name and email and your computer has a network
  domain name. git used to make up an author from your user account and computer name; now you are asked to set your
  name and email first, as on other computers.
- **Push** no longer sends a branch to a branch of another name. A branch you made from `origin/main` was pushed
  onto `main`; now it is published under its own name.
- **Revert** of a page you renamed or moved brings the page back under its old name. Before, it deleted the page.
- **Unstage** of a renamed page unstages the whole rename, and **Revert** of a new page you already deleted no longer
  fails.
- **Stage all** during a merge leaves the files with conflicts alone, so their conflict markers can no longer be
  committed by mistake. When a pull could not put your uncommitted changes back cleanly, it marks a page resolved
  once you have removed its conflict markers, also in a page that is not saved as UTF-8 or in a repository that makes
  git write longer markers. The checks before a commit find those longer markers too.
- **Sign in to GitHub** with a personal access token works: GitEdit checks the token with GitHub, keeps it in your
  system's keychain, and uses it when git asks for your GitHub sign-in while you push or pull, so no password prompt
  comes up. Git keeps no copy of the token in its own password stores, so after you sign out, pushes no longer use
  it, and every open window shows the sign-in at once. Your own sign-in in Git Credential Manager stays when you sign
  out or use another token. Before, every sign-in failed with "not part of the MVP yet".
- When the agent creates a diagram with several pages, every page is kept, and when it changes one page of a diagram
  with several pages, the change goes to that page. Before, it could replace the page you were looking at with the
  first page.
- When the agent changes the diagram you have open, your other shapes stay as they are: connectors no longer move into
  a group and groups no longer grow because of the agent's change. A group the agent adds a shape to grows from where
  you put it, even if you moved or resized it while the agent was working, a connector it adds between shapes you
  took out of a group meanwhile is no longer lost, and if you switch pages meanwhile, the agent still changes the page
  it read.
- On networks that change or hold back downloads, such as some company networks, downloading an update no longer
  counts past 100 % without end. GitEdit tries once more with the whole installer. If that does not work either,
  Settings › Updates says so and offers **Download version … from the website**, so you can install the update
  yourself.
- When Anthropic refuses a request because of a limit set in your Anthropic Console (for example 0 requests per
  minute for a model), the chat shows Anthropic’s reason instead of saying Anthropic is busy.
- Starting a new conversation while an answer was still coming in could carry parts of the earlier conversation into
  the new one, or keep the earlier one unfinished in the history.
- **Send again** after switching branches no longer sends your message twice.
- A message you send just before you start a new conversation, open an earlier chat or switch repositories no longer
  ends up in that chat. It goes back into the message box with the files and sections you mentioned, so you can send
  it again.
- When the agent deletes a page you have open, the page says it was deleted and offers **Put it back**. A new page
  created later at the same place no longer starts out marked as the agent's change.
- The agent's change marks on a new page are no longer lost when another program renames its file by changing only
  upper and lower case: they show in Changes and the page tree, and are still there when you open the page again.
- A page saved as UTF-32 opens read-only instead of as garbled text you could edit.
- In the Git graph, **Push** is unavailable when there is nothing to push and **Pull** when the branch is not on the
  remote yet. While a pull is stopped at conflicts, both wait until you finish it, here and in the Branch menu, also
  when your git settings pull by merging.
- The agent's change marks on an open page are no longer lost when its file is deleted outside GitEdit.md: **Put it
  back** brings the text back still marked.
- A "provider busy" notice from an earlier message no longer starts spinning again when you send the next one.

- In the diagram editor, typing in a shape's text and copy and paste no longer stop working a moment after your
  changes are saved, or right after the diagram opens. Before, the keys went nowhere until you clicked the drawing
  again.
- The Problems list no longer says it is out of date when GitEdit itself was saving a page at that moment, for
  example right after **Autofix**.
- The commit message no longer changes while you are typing it. Before, staging a file could replace the suggested
  message under you, and what you typed ended up after the new suggestion. A newer suggestion now waits behind **Use
  template**.
- After you typed elsewhere on a page, a quote that starts on the line right below a paragraph could show its
  content with the wrong formatting, for example a lone `-` as an empty bullet, until the page was opened again.
- Turning off **Use AI features**, or the provider the agent is using, stops an answer that is coming in. Before, the
  agent went on sending requests.
- Closing or switching the repository while the agent is answering keeps the conversation in **Chat history**, with
  how it ended: its tools no longer show as running, and when you go on with it the agent knows which changes it
  already made.
- The token count of a long conversation now includes the summary the agent writes of its earlier part, and so does
  the token limit in Settings › AI.
- After you switch between **Ask** and **Edit**, or go on with a chat on another day, on another branch or from an
  earlier version, Anthropic no longer refuses the next message with "Invalid signature in thinking block", and **Try
  again** works.
- With OpenAI's API, the agent no longer fails on its second step whenever it uses a tool while it thinks.
- When an answer is cut off while the agent is writing a change, the half-written change is no longer made: the
  answer stops with **Continue**, and the agent writes it again in full.
- When you press **Stop** while the agent uses several tools, it remembers which ones already made their change, so it
  does not do them twice when you go on.
- When an AI server refuses a request, the chat shows its reason instead of asking you to check your connection.
- An AI tool you allowed in one repository is asked again when its window opens another repository. Before, it showed
  as connected there, and every call it made was refused.
- A request an AI tool took back while GitEdit waited for you to allow the tool no longer runs once you allow it.
- A repository whose GitEdit settings file starts with an invisible byte order mark opens with its settings, instead of
  asking for a docs root.
- Starting GitEdit.md with a folder inside a repository opens that repository without asking you to confirm it, and
  brings its window forward when it is already open instead of opening an empty one.
- After you go **Back** from choosing a docs root, the next repository you open opens in the same window.
- A repository with no pages yet, such as a new one you just cloned, opens on its docs folder instead of "Something
  went wrong".
- In Changes, the staged and unstaged differences are up to date right after you stage or unstage a file. Before, they
  could show the earlier text, or "No differences".
- Large text and CSV files with accents or other non-English letters show their beginning in the preview again, instead
  of "This file is not text that GitEdit can read".
- A link you add whose address or title contains something like `&amp;` keeps exactly that address and title.
- Footnotes with accents or other non-English letters in their label jump to the note and back in Read mode.
- A link to a heading that has an image in it, or to a heading inside a footnote, goes to the same place in Read mode
  as **Quick open**, **Checks** and the editor find.
- Ctrl+click on a link to a heading works in Edit mode also when the link is written with %-codes or in another letter
  case, or the heading is inside a quote, list or footnote, as it does in Read mode.
- Pasting formatted text keeps the spaces next to bold, italic and linked words. Before, words like **Bold** and the
  next one could run together.
- When you remove the page or selection tag above the message box, the agent can no longer read it by asking what is on
  screen either.
- **Agent** on a selection with your own instruction puts only the new text into the page. Before, the agent's
  explanation could end up in the page too. If the answer is cut off because it got too long, your text stays as it
  was and you are asked to select less.
- Triple-clicking a paragraph in Read mode adds only that paragraph to the chat, not the block after it as well.
- Stopping an answer still counts its tokens in the conversation's total and in the token limit, also when you stop
  just as the answer arrives or while the agent sums up a long conversation.
- The chat stays at the newest message after a long formatted answer, and long words in its notices wrap instead of
  running out of the chat. A link that shows its address no longer shows it twice.
- **Stop** while AI writes a commit message gives you back the message you had typed.
- In the **Agent** popover on a selection, Ctrl L does what **Ask in the chat** does: the selection goes into the chat
  as a tag and the chat opens, instead of opening behind the popover.
- An OpenAI-compatible server that can not be reached is no longer shown as **Ready**, and **Test connection** says it
  can not reach the server instead of asking you to choose a model.
- The AI activity log sorts entries into Today and Yesterday by your own time of day, as the times shown next to them.
- When the agent moves or renames a page, the links it updates in other pages are marked as its change too, with the
  purple dot in the page tree and in Changes.
- Undo while typing with a Japanese, Chinese or Korean input method now takes back only what you entered last, not
  everything you typed before it.
- An image on its own line stays an image in Edit after you resize it, so you can resize it again and change its alt
  text.
- **Original size**, resizing and changing the alt text of an image written as HTML change only its own size and alt
  text: alt text with words like "width", with dollar signs or with `>` is kept as typed, and the image stays an
  image.
- In Read mode, links to a heading on another page and headings picked in quick open open the page at that heading
  instead of at the top.
- Formulas on the first page you open in Edit show correctly instead of as red text.
- Moving a page into a folder no longer gives that folder a fixed custom order; folders sorted alphabetically stay
  alphabetical.
- When you move a page with the keyboard, screen readers announce its real position.
- **Compare with previous version** is no longer offered for files that were never committed.
- Checkboxes in task lists line up with their text in Edit.
- The status bar no longer shows "Saved to working tree" and "LF · UTF-8 · Markdown" while you view a PDF,
  spreadsheet, image or other file.
- When a merge into another branch is finished or cancelled outside GitEdit.md, your set-aside changes come back on
  the branch you started from instead of the merge target.
- Right after you rename or move a page, its history, **Compare with previous version** and older versions show its
  earlier versions straight away, not only after you commit the move.
- **Compare with previous** in a page's history works for versions from before the page was renamed or moved.
- **Show older commits** in a page's history no longer skips or repeats a commit when a new commit arrives while the
  history is open.
- **Restore this version** works for versions from before the page was renamed or moved.
- A deleted page is listed in Changes under its title instead of its file name.
- In the Git graph, a remote branch that also exists on your computer is no longer described as "remote only".
- When **Pull** or **Sync** stops at conflicts while putting your commits on top of the remote's, you can resolve them
  in the merge screen and finish or cancel the pull, instead of being stuck. Meanwhile the status bar, the Branch menu,
  Changes and **Merge branches** show your branch and its commits to push and pull, and the message that the pull
  stopped at conflicts goes away once the pull is finished or cancelled, also when another app cancels it.
- **Sync** tells you when it stopped at conflicts and offers to resolve them, and a merge left by your own **Sync** or
  **Pull** is no longer labelled "Started outside GitEdit.md". One another app started in its place, also while the
  repository was closed, is labelled that way, with its own branch names for Mine and Theirs.
- Settings you change in one window are no longer undone by another window, and every open window follows them.
- Repositories you open in another window appear in Welcome's recent list and are no longer dropped from it.
- **Commit all** fills in the repository's commit message template, as it already did once files were staged.
- **Start a change** is offered for the protected branch of every repository you open in a window, not only the first
  one.
- In a copy of a repository that was empty when you cloned it, **Pull** brings in the first pages someone else
  published, instead of offering to publish.
- Right after cloning, the status bar shows when the repository was fetched instead of "Never fetched".
- The **Hook output** section after a commit only appears when a hook printed something.
- When another app is using git, Changes offers **Retry**.
- Error messages no longer stay on screen after you switch to another repository, and messages no longer cover the
  buttons of an open dialog.
- On Windows, committing, merging, moving a page or applying set-aside changes right after another app used git no
  longer fails with "Permission denied".
- When another app used git just as you switched branches or merged with changes set aside, new pages no longer stay
  behind in the set-aside changes: everything comes back when you switch back.
- Asking the agent to delete or move a section's overview page no longer deletes or renames the whole section with
  every page in it. The agent is told what to do instead.
- When an OpenAI-compatible server stops an answer partway through, the chat says the connection broke and offers
  **Try again**, and **Rewrite** no longer replaces your text with the cut-off answer.
- **Rewrite** no longer puts a refusal or an empty answer into your page, and **Suggest** keeps the commit message you
  typed when the model writes none.
- Switching branches or merging while a file is open in another app, such as Excel or Word, no longer makes your new
  pages disappear or undoes your edits: the switch stops and your changes stay where they were. A terminal open in a
  new folder no longer gets in the way, and your new pages come back when you switch back.
- When the chat or an AI tool moves or renames the page you have open, or you undo a move, the page stays open at its
  new place instead of showing "This page does not exist", and what you type there is saved. Before, your typing could
  be lost while the status still said saved, for example after a rename that only changed upper and lower case.
- Renaming or moving a page keeps your last edits even when they could not be saved yet, for example on a read-only
  file. The page at its new name shows them with the reason they are not saved. A choice between your version and a
  change made on disk now waits there too.
- A page an AI tool creates with only a title is now marked as its change in the page tree and in Changes, like any
  other page it creates.
- If two sessions of the same AI tool (for example two terminals) ask to connect at the same time, allowing one now
  closes the other "Allow …?" too. Before, a second dialog stayed open, and its "Don't allow" did nothing.
- Pasting into a table cell no longer splits the table, also with paragraphs or a list copied on the same page or a
  web page selection with a table and other content: text goes into the cell as one line, and copied table cells fill
  the table you paste into. A table pasted from a web page or document whose cells hold several paragraphs or
  list items keeps the words in each cell apart.
- Backspace or Delete next to the page properties no longer deletes them. Next to an HTML block, a comment or a link
  definition, the first press selects it and the second deletes it, also with Delete at the end of a list or a quote.
- Tab in a numbered list that does not start at 1 now indents the item instead of merging it into the line above.
- Typing a paragraph between two list items (Enter, Enter, then text) keeps the rest of the list as it was, numbers
  included.
- Pressing Enter at the start of a checked task keeps that task checked.
- Find and replace keeps a link when the match ends at the end of the link text.
- Editing the text of a web or email address written in angle brackets now also changes where the link points.
- Starting a sub-item right below an item's text (Enter then Tab, Enter at the start of the first sub-item, or deleting
  its text) no longer turns the item's text into a heading or merges the sub-items into it.
- Replacing the whole text of a link that points to a link definition keeps that reference, so the definition at the
  end of the page stays in use.
- When switching branches or starting a merge stops because another app is using git and your changes cannot be put
  back, the message now says where your changes are kept.
- Sync no longer says it synced when a page you were editing was also changed on the remote. It now tells you which
  page overlaps and opens it, so you can choose what to keep, and you can commit once you have sorted it out, also
  when you had edited other pages too. An image or other file changed on both sides keeps your version next to it,
  marked "(mine)".
- Switching back to a branch with **Stash them here** now brings back the changes you had set aside on it.
- Sync no longer goes round in circles when your git settings allow only fast-forward pulls and both you and the
  remote have new commits. It explains the setting and offers to put your commits on top or merge them, just this
  once.
- When a branch was deleted on the remote, for example after its pull request was merged, GitEdit.md now tells you so
  in the status bar, the branch menu and Sync, and offers to switch away, instead of offering to publish it again.
  **Commit & push** no longer publishes it again either.
- In a repository that is not connected to a remote, Sync and Publish now say so instead of offering to publish.
- When git does not know your name and email yet, committing now tells you that, instead of pointing at the
  repository settings file, and the reminder goes away once you have set them.
- When a commit check fails without ending its message with a new line, GitEdit.md shows the check's message cleanly
  and says that the check failed.
- Temporary files GitEdit.md creates while saving no longer show up in Changes or end up in your commits.
- **Compare with previous version** on a page that has only one saved version shows the page as newly added instead of
  an empty comparison.
- A linked repository (submodule) inside your docs now shows up clearly in Changes, and Discard no longer appears to
  succeed while leaving it changed. Edits inside it no longer make **Commit all** offer a commit that cannot be made.
- A folder in your docs that is a git repository of its own no longer stops **Commit all** and **Stage all** from
  working.
- Changes set aside when switching branches come back again after you renamed a page and created a new page with its
  old name, also when the file name has capitals, such as FAQ.md.
- In a space ordered by front matter, a page you drag between two pages of another folder now lands where you dropped
  it, and a page dropped onto a folder sorted by title is sorted by its title there. Dragging a folder without a
  README.md above a page explains that the folder needs a README.md to be ordered, instead of changing two pages
  while the tree stays as it was.
- A folder without a README.md now also lists its folders, with how many pages each holds, instead of saying it has no
  pages.
- Renaming or moving a page now also updates links in pages left out of the page tree with `exclude:` in
  `.gitedit/config.yml`, when those pages changed in another app after the repository was opened.
- CSV and text files saved by Excel or other Windows programs in the Windows character set now show their preview and
  their changes, with a note that the file is not saved as UTF-8.
- Selecting the text of a link and typing new text keeps the link, also for links that use a link definition.
- Adding an item to a list in a quote or callout that another list follows no longer adds blank lines between the
  other items.
- Pressing Backspace on the empty line that Enter twice leaves in a list goes back to the end of the item, and the
  rest of the list joins up again.
- Deleting or moving the last page out of a folder without a README.md, yourself or by the agent, no longer leaves
  "Folder not found" on screen. You go to the nearest folder that is left.
- Search no longer finds pages that your settings exclude from the page tree.
- On German, French and other keyboards whose letters sit elsewhere, shortcuts now go by the letter you press: Ctrl+Y
  no longer undoes a merge choice, and Ctrl+Z no longer closes the diagram viewer.
- If a newer update fails to download while another update is waiting, Settings › Updates now offers that version as
  a download from the website, instead of a **Restart to update** button that could not work.
- **Reset all settings…** now also turns **Check for updates automatically** back on.
- Editing a draw.io diagram stored with Windows line endings no longer changes its other pages, and Changes shows only
  the lines you edited instead of the whole diagram.
- The front matter error in Problems now names the same line as its Problems row and the page's properties.
- A link to a folder written in a different letter case is now a warning with a fix that corrects the case. Before,
  it was an error saying the folder does not exist, and its only fix removed the link.
- **Format page** keeps inline formulas written as `$x$` instead of turning them all into GitHub's backtick form.
- The draw.io item in the slash menu now shows the format your repository creates new diagrams in, such as
  `.drawio.svg`.
- Pressing Enter at the start of the first item of a list in a callout adds an item above it and keeps the callout.
- Clearing the text of a task keeps its sub-tasks as sub-tasks.
- **Restore this version** keeps a page's Windows line endings when git converts line endings on checkout (the Git for
  Windows default), and restoring the version a page already has no longer rewrites the file.
- Finishing a merge keeps the Windows line endings of the pages you resolved, like the pages git merged on its own, and
  no longer fails when git is set to refuse mixed line endings.
- On Windows, pages in very deeply nested folders now show up in the page tree and in Changes, and **Commit all**
  includes them.
- In **Choose base commit** and **Choose commit to compare**, the arrow keys now move the keyboard focus along with the
  highlighted branch or commit, and Enter uses the one you moved to.
- Esc closes the find bar also when one of its buttons, such as **Match case** or **Next match**, has the focus.
- In a code block's language list, the arrow keys now reach **Plain text (no language)**, so you can remove a block's
  language without the mouse. A language with a name of several words, such as MS SQL or Web IDL, is now kept instead
  of being turned into the name's first word.
- Code blocks get the language name you pick, such as javascript, html or json, so Read mode and GitHub highlight
  them, and typing a short name such as ts, js or sh in the language list picks that language first.
- Typing `---` as the first line of a callout keeps the callout.
- Ctrl+Enter on a selected code block, rule or image adds a line below it instead of deleting it.
- Pressing Enter at the start of a list item's second paragraph keeps the spacing of the list.
- Pages you staged stay staged after Sync brings in your colleagues' changes, also when Sync stops at conflicting
  commits and you finish or cancel it, and a page you moved stays a move.
- Sync works when you have uncommitted changes in a repository set to pull with merges.
- Pressing Enter in a deeply nested list no longer turns it into a divider and a code block.
- Pressing Enter in a list inside a quote or callout no longer reformats tables, numbering or other text elsewhere in
  that quote.
- In Changes, using **Stage all**, **Unstage all** or **Mark resolved** from the keyboard keeps the focus in Changes
  instead of sending it to the top of the window.
- In Changes, staging, unstaging or reverting a file from the keyboard moves the focus to the next file instead of
  losing it, in both the list and the tree view.
- In Compare's page tree, a section where only its own page changed is no longer shown as an open folder with nothing
  under it.
- In Compare, Tab reaches the page tree again after you close the folder of the selected page.
- Removing a tag above the chat's message box with the keyboard keeps the focus in the message form.
- On the merge screen, leaving the editor for a conflict (Esc, Ctrl+Enter, **Cancel** or **Done**) puts the focus back
  on that conflict's **Edit** button.
- After you sort out edits that overlapped a Sync and mark them resolved or commit them, the extra copy of your
  edits that git kept no longer piles up, also after a restart.
- Putting set-aside changes back never stops halfway: if a page has new edits, nothing is touched and the message names
  the page.
- In repositories that set their own length for conflict markers, the checks always find a leftover conflict marker
  line, **Stage all** and **Commit all** no longer mark a page resolved while git's markers are still in it, and the
  merge screen shows open conflicts with the markers git wrote.
- When you delete one of git's marker lines in a page that still has a conflict, Read, the Split preview and Edit
  keep showing the marker lines that are left as plain lines, instead of turning them into a heading.
- Typing in a heading at the start of a list item no longer writes the item's `[ ]` as `[ ]`.
- Typing in a list next to a task item without text no longer changes an empty heading or a heading underline in the same list.
- Editing a task whose text starts on the line after its checkbox keeps that line's indent, also inside a quote.
- Delete at the end of a paragraph or heading right before an alert selects the alert first, instead of taking its first line out of it.
- A page open in Edit shows git's leftover marker lines as soon as git reports the file as conflicted, and as Markdown again once it is resolved, without opening the page again.
- Moving a conflict block up or down in Edit updates the leftover marker lines it passes, so none of them stays shown as a quote.
- Moving a list whose last item ends in an unfinished code block to the end of a page, or away from it, no longer adds a blank line to the code or drops the page's last line break.
- Backspace and Delete no longer move an alert into a list item or a quote, where it turned into a plain quote.
- A page you staged stays staged after Sync when a teammate moved or renamed it or its folder, also when you had moved
  it into a folder they renamed.
- Sync no longer fails when you and a teammate both changed an image that the teammate also moved; your version is
  kept next to it, marked "(mine)".
- Starting an empty sub-item under a task whose text you deleted no longer turns the task into a heading or a plain
  `[ ]` item.
- After Sync or **Put my changes back** changed a page, the page tree and the messages about it keep the page's title
  instead of showing its file name for a moment.
- Pictures in your pages show their newest version when the image file changes outside GitEdit.md, for example in
  an image editor or when you switch branches. Before, Read, Edit and above all comparisons of a page could keep
  showing the old picture until you restarted the app.
- **Changes** shows a page's comparison as the file is now when it changed again, also when the number of changed
  lines stayed the same.
- Pages show what is on disk after many files changed at once outside GitEdit.md, for example when you switch branches
  in a terminal or a sync app updates the folder.
- With git older than 2.46, a merge that another program briefly interrupted (for example a `git status` in a
  terminal or an editor) no longer says it merged when nothing was merged; it tries again. With git older than 2.44,
  setting your changes aside and putting them back also try again in that case instead of failing.

### Security

- Pages and files the agent may not read (under **Files AI never reads**, or outside the docs) no longer go to the AI
  provider as the page, selection or diagram on screen, with **Agent** on a selection, as a selection you added with
  **Add to chat**, or as changes in a suggested commit message.
- Text in a page can no longer pass itself off as your message or as what the app tells the agent.
- A chat message or **Add to chat** selection still on its way when you open another repository is no longer sent
  from that repository, even when its chat is off, and does not show up in its chat history or message box.
- The agent's page list, search results and the problems from Checks leave out the files it may not read, and the
  agent can no longer store a file, fix or diagram where it may not write, not even for a moment.
- A link or junction in your repository can no longer lead GitEdit into the repository's git folder, and the agent
  reads a file only by its own name: other names for it (a link, another letter case, Windows' alternative names) can
  no longer get around **Files AI never reads**, and it can no longer change agent instructions or GitEdit's settings
  by writing their names in another letter case. This now holds for pages and diagrams the agent reads or changes,
  for pages you mention with **@** and for **Add to chat** too, and for file and folder names with accented letters
  that a Mac stored in another form.
- A link inside a folder whose name has accented letters can no longer lead GitEdit.md to read or change files
  outside the repository.
- The agent no longer reads files inside a submodule, files git ignores whose name starts with a colon or contains
  brackets, `*` or `?`, or, on Windows, files a `.gitignore` in a very deeply nested folder leaves out, so they stay
  private. When git cannot read an ignore file, the agent reads, lists and searches nothing.
- **Disconnect** in the status bar keeps an AI tool out of that repository until you start a new session of the tool,
  also when you close the repository and open it again.
- **Reveal in file manager** opens only folders inside the repository open in the window, and GitEdit.md no longer
  connects to a network share you have not opened or allowed.
- While you are signed in to GitHub, GitEdit.md gives your GitHub sign-in only to github.com itself. A repository
  address made to look like github.com can no longer get it without asking you, also with an older git.
- Update checks no longer send an ID of your installation, and the ID that earlier versions saved on your computer is removed.
- GitEdit.md comes with the latest security fixes of the browser engine it runs on. Among them, it no longer trusts
  certificates from a certificate authority that was compromised. HTML in pages and Mermaid diagrams is cleaned more
  strictly, closing several ways unsafe content could slip through.
- An API key you saved for an OpenAI-compatible server is sent only to that server. When you switch to
  another server, enter its key again in **Settings › AI**.

## 0.10.1 (2026-10-20)

### Fixed

- The download is much smaller again: the installer of version 0.10.0 carried files GitEdit never uses.

## 0.10.0 (2026-10-20)

No more Save: every change is written to its file as you make it, and changes from other programs show up at once.
GitEdit now also opens PDFs, Word, PowerPoint and Excel files in your docs, compares both versions of them, and
highlights code in colour.

### New

- **Open any file in your docs, not only pages.** PDFs, Word documents, PowerPoint slides, Excel workbooks, CSV
  tables, images, video, audio and code open read-only on a page of their own: from the page tree (with **Show
  assets**), from a link in Read mode, or at an older version. Word and PowerPoint files look the way Word and
  PowerPoint lay them out, large ones show their progress, and a file you opened before shows again at once while the
  app is open and the file has not changed.
- **Compare both versions of a file.** In **Changes**, **Compare** and when you choose a side in a merge, PDFs, Word
  documents, slides and images show both versions side by side and scroll together. Tables line up row by row with
  the changed cells marked, and **Text** shows what changed in the words of Word, Excel, PowerPoint and CSV files.

### Improved

- **Code blocks are highlighted in colour**, in Read mode and while you edit, with the colours you know from
  GitHub. They follow the light or dark theme.
- **No more Save.** Every change you make to a page or a diagram is saved to its file as you type, so other programs
  always see what you see and nothing is lost when GitEdit closes. Commit in **Changes** to keep a version; Ctrl S
  still saves at once if you like pressing it. The Save button, the unsaved dots, the **Unsaved** group in Changes
  and the autosave setting are gone.
- **Changes made by other programs show up at once**, even on the page you are editing, and are marked **Changed
  outside GitEdit.md** until you commit. What you typed in the meantime is kept and combined with them, even in the
  same paragraph. Where you both changed the same words, a window shows **Yours** and **On disk** side by side and you
  choose what to keep; nothing is saved until you do, and if the file changes again while you choose, the window asks
  once more. The diagram editor does the same shape by shape: a shape you moved while another program renamed it keeps
  both changes, and where you both changed the same shape you choose, with pictures of both versions. A page deleted in
  another program can be put back with one click.
- **The agent and your AI tools save their edits like you do.** Their changes are written to the file at once and
  stay marked with the purple bar and dot until you commit, even after you close and reopen the page.
- Changes that an earlier version of GitEdit kept for you still show in **Recover unsaved changes** once, so you can
  restore them into the file or discard them.
- **Nothing waits for the disk.** Typing, drawing, switching to Read, pasting images and closing the diagram editor
  stay instant, also on an old computer or while other programs keep the disk busy. The status bar says **Saving…**
  when the disk is slow, and closing GitEdit waits until your changes are saved. If a diagram cannot be saved after you
  closed it, a message offers to open it again.
- Typing in long pages is faster, also with empty lines or many marked changes, and changes other programs make in
  several places of a long page show up faster.

### Fixed

- A diagram you change in the diagram editor now shows up in **Changes** and as changed in the page tree right away,
  and stays up to date, instead of only after something else in the repository changed.
- The page tree no longer gets stuck on file names instead of page titles, or misses a page another program just
  added, when a repository opens or you switch spaces while files change. It now shows the current pages and titles.
- An image or file you paste or drop into a page now lands where you pasted it, also when saving it takes a while and
  you keep typing, select other text, undo something, or switch to Source or Read mode meanwhile. Nothing you type or
  select meanwhile is replaced, files pasted one after another stay in the order you pasted them, and a file pasted in
  an empty line goes into that line, in front of anything you typed there. Before, it could land where your cursor had
  moved to, replace the text you had just selected, or not appear at all.
- Switching between Read, Edit and Markdown source at the top of a page now keeps the top in view, with the page's
  properties. Before, Edit and the source opened scrolled past them.
- **Start a change** no longer pops up while you are only reading a page on a protected branch such as `main`. It is
  offered when you switch to Edit.
- A page you just created is ready for typing: the cursor waits after its title, instead of in the page tree.
- When GitEdit updates the links in a page you are typing in, because you moved or renamed the page they point to, what
  you just typed on the same line is kept. Where you changed the link itself, a window asks which version to keep.
  Before, the updated line replaced your typing.
- **Commit & push** no longer sticks out of the Changes panel when the commit button reads **Commit all** with many
  files. It moves to its own row.
- On Windows, pressing **Finish** in the installer with **Run GitEdit.md** checked now closes the installer right
  away. Before, its last page stayed on screen and did not respond until GitEdit.md had started, which could take a
  while the first time.

## 0.9.0 (2026-10-15)

AI comes to GitEdit when you want it: an agent beside the page, help with selected text and commit messages, and your
own AI tools working in your repositories. GitEdit now also updates itself on Windows and Linux.

### New

- **AI, when you want it.** AI is off until you turn it on for a repository in **Settings › AI**. Use your own key
  for Anthropic or OpenAI, or any OpenAI-compatible server such as Ollama for models on your computer. **Use AI features**
  turns everything off again with one switch.
- **Agent:** a chat beside the page (the chat icon in the page header, **Agent** in the page menu, or Ctrl L). Ask
  about the page, or say what to change: the agent reads your pages, checks its work and edits pages, front matter,
  assets and diagrams. Its changes stay unsaved and are marked with a purple bar until you save, Ctrl Z undoes each
  one, and nothing is committed until you commit it in Changes.
- **Agent on a selection** in Edit: make text shorter, clearer or fix its grammar, or say what should change.
- **Suggest** next to the commit message writes a message from the changes you are about to commit.
- **Your AI tools in GitEdit:** Claude Code, Claude Desktop, Cursor and other MCP tools can work in the repositories
  open in GitEdit while it runs. Copy the setup from **Settings › AI › Your AI tools**. Each tool asks for your OK the
  first time, its edits are marked like the agent's, and the status bar shows who is connected, with Disconnect.
- The agent works in the open **diagram editor** too: it adds and changes shapes while you watch, as one step you can
  undo, and can turn Mermaid or CSV into a draw.io diagram.
- Pages and files show a **purple dot** when the AI made the last unsaved change, and **AI activity** in Settings
  lists everything the agent and your AI tools read and changed in the last 30 days.
- GitEdit updates itself on Windows and Linux. It looks for a new version when it starts and every few hours,
  downloads it in the background (on Windows only the parts that changed) and shows **Update to** in the status bar,
  or at the top of the start screen, once it is ready. Press it to restart into the new version; your unsaved changes
  are kept. **Settings > Updates** shows your version, checks on request, links to what is new and lets you turn the
  automatic check off. On Linux, installing asks for your password.

### Improved

- **Page history** is in the page header in Edit too, next to Save.

### Fixed

- On Windows computers with an Arm processor, and on some Macs, GitEdit could not open any repository. It now opens
  them and notices pages changed in other programs.
- Opening a folder by starting GitEdit with it, for example from the command line, now shows why it could not be
  opened, offers to create a repository for a folder that is not one, and says when it is open in another window.
  Before, the start screen stayed as it was.
- Undoing every change in the diagram editor now shows the diagram as saved again, also for diagrams first made in
  another program.

### Security

- Your API key is kept in your system's keychain and is only used by GitEdit's background process. Files that hold
  secrets, such as `.env`, and files git ignores are never sent to AI, and images the AI adds from other websites only
  load when you click them.

## 0.8.0 (2026-10-12)

Run checks finds broken links, misspelled words and other problems in your pages, and a new Settings screen brings
every option together.

### New

- **Run checks** in the status bar finds problems in your pages: broken links and images, misspelled words, skipped
  heading levels, images without alt text, leftover conflict markers and TODOs, and passwords or keys pasted into a
  page. Check the page you are on or all pages. Checks run only when you ask, in the background, and can be
  cancelled. **Check this page** is in the page menu too.
- The **Problems** panel lists what was found, grouped by page. Filter it by errors, warnings and info or by kind of
  problem, and click a problem to go right to it, also on a page that is not open yet. Pages with problems get a
  badge in the page tree.
- Problems are underlined in Edit and in the Markdown source. Point at one, or press F8, to see what is wrong and fix
  it with one click; every fix can be undone. You can also ignore a problem once, ignore a rule on one page, or turn
  a rule off for the whole repository.
- **Autofix** in the Problems panel fixes all listed problems that have a safe fix in one go, such as a word typed
  twice, a link whose upper and lower case does not match the file, or a product name spelled the wrong way.
- Spelling in English and German, including long German compound words, and in many more languages. English (US) is
  built in; add other languages in **Settings**, where each dictionary is downloaded once and then works offline. A
  page can name its language in its front matter, such as `lang: de`. English accepts words borrowed with their
  accents, such as café, naïve and résumé, and Swiss German pages accept ss in place of ß. Words written in another
  alphabet than the page's language, such as Chinese or Russian words on an English page, are left alone.
- Add words the spell checker does not know to the project dictionary, which your team shares through the
  repository, or to your own dictionary. A repository can also list the preferred spelling of terms in
  `.gitedit/checks.json`, such as **GitHub** instead of Github.
- Links to other websites can be checked too, once you turn on **Check links to other websites** for the repository
  in **Settings**. Until then, running checks never uses the internet. The check only contacts public websites,
  never your computer or devices on your local network, even when a link or a redirect points there.
- **Settings** > **Checks** shows the repository's shared checks settings and project dictionary: how many words the
  dictionary has, and what in the settings file has a problem and is skipped. **Open file** opens them in the app
  your computer uses for them; **Create file** starts a new one, ready to commit and share.
- A new **Settings** screen, also open while you work in a repository, brings together appearance, pages and
  editing, spelling, changes and compare, diagrams, git and accounts.
- **Settings** > **Git** shows which git program GitEdit.md uses and whether it was found automatically. Press
  **Choose…** to use another one, such as a newer git: GitEdit.md checks that it is git and new enough, and uses it
  right away, without a restart. **Use the git found automatically** goes back. When git is missing or too old,
  **Open settings** now leads straight to this section.
- Images stored on other websites can wait until you ask for them: choose **Click to load** for **Images from other
  websites** in **Settings**. Pages then show a placeholder for each such image, in Read, Edit, the Markdown preview
  and in changes, and contact no other website until you click it. **Load all images on this page** loads the rest.
- Remove a repository from **Recent repositories** on the start screen: point at it and press the **×**, or select it
  and press **Delete**. Only the list entry goes; the folder is not changed.

### Improved

- **Text size** in **Settings** now makes page text larger or smaller in Edit and in the Markdown source too, not only
  in Read. Menus and panels keep their size.
- The repository name at the top of the page tree now opens a menu with **Switch repository…**, **Settings** and
  **Close repository**, instead of closing the repository right away.
- Undo takes back a paste, a drag and drop or a fix on its own: what you type right after it is undone separately.

### Fixed

- A branch that is open in another folder of the same repository (a git worktree) can now be opened from the branch
  list: it is marked **other folder**, and opening it switches the window to that folder instead of failing. The page
  you are reading stays open, and uncommitted changes stay in the folder you made them in. If that folder was deleted,
  **Open it here** opens the branch in the current folder.
- Recent repositories on the start screen list a repository once, even when you work in several of its folders (git
  worktrees). The entry opens the folder you used last and shows the branch you had open, also after switching
  branches.
- Images whose address starts with `//` now show in Edit, as they already did in Read.
- Putting your set-aside changes back after a merge, or when you open a branch again, no longer fails now and then
  while another git tool is looking at the repository.
- Right after opening a repository, **Changes** no longer shows every line of a staged page as added for a moment.
- A branch switch, commit or other change made in another git tool now always shows in the status bar, also right
  after choosing another git program in **Settings**. Before, such a change could go unnoticed until the next one.

### Security

- Mermaid diagrams can no longer make the app contact other websites through their theme settings.

## 0.7.0 (2026-10-11)

Search the text of every page, and fold subpages away in the page tree.

### New

- Search the text of every page with **Ctrl Shift F** (**⌘ Shift F** on a Mac). Results show the matching words in
  context and open the page at the right section. Narrow them down by folder, tag or status, use quotes for an exact
  phrase, and put a minus in front of a word to leave pages out. When quick open finds no page or heading, it offers
  to search the page text instead.

### Improved

- In the page tree, click the page you are on to fold its subpages away, and click it again to show them. Clicking
  any other page still just opens it.

### Fixed

- Installing a new version on Windows no longer removes GitEdit.md from the taskbar and the Start menu, and no
  longer brings back a desktop shortcut you deleted. GitEdit.md's window now also shares the taskbar button of a
  pinned GitEdit.md instead of opening a second one.

## 0.6.0 (2026-10-11)

Read and Edit now apply to the whole app.

### Improved

- Read and Edit now apply to the whole app instead of one page: switch to **Edit** once and every page you open
  from the tree, a link or quick open is ready to edit, until you switch back to **Read**. The app remembers the
  mode the next time you start it.

## 0.5.0 (2026-10-10)

A git graph shows the whole history of every branch, and on Windows and Linux the window gives its title bar to the
app.

### New

- **Git graph**: press **Git graph** in the status bar to see every local and remote branch and tag as one history,
  with branches, merges and your uncommitted changes. Select a commit to read its message and see which pages it
  changed, then open any page's changes side by side or inline. Fetch, pull, push and new branch are right at the
  top.

### Improved

- On Windows and Linux the window no longer has a separate title bar and menu bar: the top of each screen is the
  top of the window, with minimize, maximize and close at its right end. Drag the empty part of the top bar to move
  the window, and double-click it to maximize. Ctrl and `+`, `-` or `0` still zoom the window.

## 0.4.0 (2026-10-09)

Diagrams open much faster and get a read-only viewer, and the page tree can be made wider.

### New

- Drag the divider next to the page tree to make the left panel wider. Double-click it to go back to the default
  width. The app remembers the width.
- Clicking a diagram in Read mode opens it in a viewer with zoom and pan. **Edit diagram** switches to the editor.
  Diagrams in old versions of a page open in the viewer too.

### Improved

- Diagrams open much faster. The diagram editor now gets ready in the background after the app starts, and stays
  ready after you close it, so the next diagram opens almost at once. If you prefer, turn off **Prepare the diagram
  editor after start-up** in Settings; the editor then gets ready the first time you open a diagram.

### Fixed

- In a side-by-side diff, the old side now shows the images and diagrams as they were in that version, not as they
  are now. Plain `.drawio` diagrams show in diffs and old versions instead of a broken image.
- Merging, and bringing back changes you set aside, no longer fail right away while another program is using the
  repository; GitEdit.md waits a moment and tries again.
- Switching to Edit right after discarding unsaved changes no longer sends the page back to Read mode.
- On Windows, Push, Pull and Fetch now ask for your user name and password on every Git setup. On some setups the
  request used to fail without a message.
- The "/" menu no longer keeps redrawing itself when the mouse pointer rests where it opens, which made its entries
  hard to click.

## 0.3.0 (2026-10-08)

draw.io diagrams arrive: create, edit and view them right next to your pages.

### New

- Edit draw.io diagrams in a large editor over the page. **Save** writes only the diagram file, **Discard** throws the
  changes away; neither touches the page itself.
- New diagrams are `.drawio.png` files by default, so they show as images on GitHub too. Choose the page the image
  shows, or let it follow the page that is open when you save.
- **New diagram** in the page tree's context menu and folder menu. Diagram files appear in the tree and open in a
  diagram viewer.
- Plain `.drawio` files render in Read and Edit mode, with an offer to convert them to `.drawio.svg`. Converting
  renames the file and updates every link to it, and can be undone.
- **Recover unsaved changes**: after a crash or an unexpected quit, review each kept draft side by side with the
  file on disk before you restore or discard it. Diagrams are included.
- **This page changed on disk**: when another program changes a page you are editing, compare both versions and keep
  yours or take the one on disk. Diagrams get the same choice.

### Improved

- Merges now list changed images and other assets: the merge preview counts them, the "Merged cleanly" list shows
  them under their page, and a conflicting asset can be resolved by keeping one side.

### Fixed

- Edits typed in the last second or two before quitting are no longer lost.
- A merge whose only conflict was an image no longer gets stuck.

## 0.2.0 (2026-10-07)

A faster app and a round of security hardening.

### Improved

- The app starts faster.
- Switching between pages is faster, up to three times faster for pages you have already opened.
- Opening a branch shows its progress at once: a bar along the top of the window and the current step in the status
  bar. If it fails, the branch picker reopens with the error.

### Fixed

- Opening a repository on Windows no longer flashes a console window.
- Instruction files for coding agents (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, Cursor and Copilot rules) no longer
  show up as pages in the page tree.
- GitEdit.md no longer asks again whether to open a folder you started it with.

### Security

- The app opens, creates and clones repositories only in folders you picked or confirmed.
- Repositories can be cloned only over HTTPS and SSH.
- Opening a repository someone else prepared can no longer run programs on your computer.
- Web pages can no longer start GitEdit.md through `gitedit://` links.

## 0.1.0 (2026-10-05)

The first version of the desktop app for Windows, macOS and Linux.

### New

- Open, create or clone a git repository and browse its documentation in a page tree.
- Read pages rendered like on GitHub, including tables, task lists, code, math and Mermaid diagrams, with an outline
  of the page.
- Edit pages in a WYSIWYG editor that writes plain GitHub Flavored Markdown and changes only the lines you touched,
  or switch to the Markdown source.
- Create, rename, move and delete pages; links to them are kept up to date, and every change can be undone.
- Find any page with quick open.
- Review your changes as rendered or source diffs, then commit them. With nothing selected, **Commit** commits every
  change; each file can also be reverted on its own.
- Work on branches: create and open them, compare them, and merge them with guided conflict resolution.
- See the history of a page and open any earlier version.
