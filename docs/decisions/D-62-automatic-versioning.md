# D-62. One app version and a separate website deployment

Accepted 2026-12-21. Amends D-29, D-41, D-47 and D-50 for #187 and #183.

## Context

Users need to recognise a new feature, a fix and a fundamental change in the way they work.
The desktop and web apps share features and support reports. A website edit should reach readers
without updating either app. The old release job inferred a bump from a shared draft, so a technical
change without a note could not ship. After a beta cut, merging that draft back required matching
entries by their exact wording.

## Decision

Contributors describe each visible change in one Markdown file in `docs/changes/`. Its suffix determines
the group. A new feature earns a minor. Improvements, fixes, security work and internal changes earn
a patch. Only the owner requests the next major, including 1.0.0, through the `RELEASE_MAJOR` repository
variable. This allows a major beta without editing the last production version or changing hotfixes.

Each promotion checks the merged app inputs against its first parent. Without a change it stops before
building or publishing. The same planner previews the release on the owner's PR. Betas use the planned
target and an increasing counter shared by both shells. Production compiles and consumes the fragments in
the version commit. The website and Settings read that history through one parser. Settings also includes
the current beta's pending notes and works offline.

The Website workflow can deploy from `develop` independently. It combines approved website code with
the published download lists and release history. App releases refresh those lists on the latest successful
website deployment and verify the site before tagging. The website has a separate environment and shares
the release queue so two deployments cannot overwrite each other's feeds.

## Consequences

The release job runs on bare Node and needs no package installation alongside the deploy key. A plain git
merge preserves new fragments after the beta cut. The push job can compare the entire tree with git's
own merge. Editing a consumed file after the cut produces a visible conflict. Reviewers check the assembled
notes because a missing feature fragment looks like maintenance. The owner configures the website
environment and deploys it once before the first app release. See [Releasing](../RELEASING.md).
