# GitEdit.md

GitEdit.md is an open-source documentation editor for git repositories. You can build and maintain your knowledge base based on git artifacts like commits, branches, reviews, and merges - simplified for non-technical users.

We provide a premium WYSIWYG editor for your contributors, so its almost fun to work on documentation. The pages are 100% GitHub Flavored Markdown (GFM), so there's no vendor lock-in. Developers, product owners, and technical writers can all keep using their preferred tools.

Markdown is plain text, durable, and machine-readable. Unlike PDFs, Word documents, or proprietary formats, it's easy for both humans and AI agents to read.

## Status and download

GitEdit.md is an early desktop app, under active development. Installers for Windows are published on
[gitedit.md](https://gitedit.md), with a separate GitEdit.md Beta that installs next to it; both update themselves.
What changed in each version is in the [release notes](https://gitedit.md/release-notes). macOS and Linux builds are
not published yet, but you can build them yourself.

## Code signing policy

The Windows installers are signed with an open source code signing certificate from [Certum](https://www.certum.eu),
issued to the maintainer (publisher "Open Source Developer, Till Wolff"). The certificate has been ordered; until it is
issued, the installers are unsigned. They are built only from this repository by GitHub Actions on GitHub-hosted
runners; an approver signs each release's installer by hand, with a one-time code for the key in Certum's cloud, and
the release checks that the signed file is exactly the built one before publishing it.

- Committers and reviewers: [Till Wolff](https://github.com/tillwolff)
- Approvers: [Till Wolff](https://github.com/tillwolff)

Changes from anyone else arrive as pull requests and are reviewed before they are merged. The app sends nothing to
other systems except its update check (which can be turned off in Settings › Updates) and the services you use with
it; the [privacy policy](https://gitedit.md/privacy) describes every connection. The full policy, with what is signed
and how to report a problem, is on [gitedit.md/code-signing-policy](https://gitedit.md/code-signing-policy).

## Building from source

You need Node 22.18 or newer, pnpm 11 (`corepack enable`) and git 2.40 or newer.

```sh
pnpm install            # dependencies, the Electron binary and the spelling dictionaries
pnpm dev                # the desktop app in development mode
pnpm dev:web            # the same app in a browser, with sample data
pnpm build:installer    # an installer for your operating system, in apps/desktop/release
```

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, tests, the package
layout and conventions, and the [Contributor License Agreement](CLA.md) that pull requests need. Everyone taking part
follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

GitEdit.md is free software under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only),
© 2026 Till Wolff and GitEdit.md contributors. You may use it for any purpose, including inside your company, and you
may change and share it. If you pass it on to others, changed or not, or let others use a changed version over a
network (for example as a hosted service), you must offer them its complete source code under the same licence. It comes
without any warranty; the [LICENSE](LICENSE) text is what counts. Contributions need the
[Contributor License Agreement](CLA.md); see [CONTRIBUTING.md](CONTRIBUTING.md#license-and-sign-off).

The desktop app includes open source software under its own licenses; the build collects their texts into
`dist/licenses/THIRD-PARTY-NOTICES.txt`, which ships with the app (`resources/licenses`). The bundled draw.io editor
keeps its licence files in its own folder.

Git and the Git logo are either registered trademarks or trademarks of Software Freedom Conservancy, Inc., corporate
home of the Git Project, in the United States and/or other countries. GitEdit.md is not affiliated with, sponsored or
endorsed by the Git Project or Software Freedom Conservancy. Other names are trademarks of their respective owners.

Security issues: see [SECURITY.md](SECURITY.md).
