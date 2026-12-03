# OMP Tab Tether — Firefox Add-ons listing

## Summary

Select a linked Firefox pull request tab to show its Ptyxis terminal, or switch terminals to follow along in Firefox.

## Description

Review a PR across several Firefox tabs and Ptyxis terminals without losing your place. If you're commenting on a commit, selecting another linked terminal for that PR leaves the commit tab visible. When switching back from a different PR, Tab Tether shows the last view you chose yourself.

1. Open a GitHub pull request in Firefox, open the OMP Tab Tether toolbar panel, and choose Pair with terminal.
2. Switch to the corresponding Ptyxis terminal within 30 seconds to make the pair.
3. To link another terminal to the same PR, choose Add another terminal and switch to it. A shared checkout does not automatically link every terminal.

Prefer to pair as you work? With Send Context 2.10.0 or later in OMP, choose **Enable natural pairing** and approve the optional Firefox permission. Return to the same public PR tab and terminal on separate visits. The first visit doesn't move anything. Repeated matches can link a terminal if its checkout matches the published head repository, branch and commit. If two sessions match, pair explicitly instead.

Tab Tether does not open, navigate, or reload tabs. Pause one Firefox view without unlinking the other views, or unpair a terminal from the toolbar panel. For troubleshooting, enable the local debug log, repeat the action, and copy recent events. Turning logging off clears the log.

**Required:** Firefox 140 or later on Linux, desktop-installed Ptyxis, a desktop that exposes it through AT-SPI (GNOME Wayland is the initial target), and the separately installed Tab Tether native host. Snap and Flatpak Firefox also need a native messaging proxy. See the [project’s Linux setup instructions](https://github.com/klondikemarlen/omp-tab-tether) before pairing.

**Privacy:** Explicit pairing stays local. If you enable natural pairing, Firefox sends the selected GitHub PR's repository and number to GitHub's API without credentials, then sends head repository, branch and commit metadata to the local helper. The helper compares local worktrees and session focus with a narrowly filtered Ptyxis tab notification. It does not read notification text, page contents, terminal output, or keystrokes.

## Listing assets

- **[Icon](amo-icon-128.png)** — A navy browser above a navy terminal, joined by a cobalt equals sign.
- **[Screenshot 1](paired-pr-4.png)** — The Ubuntu package terminal is active in Ptyxis. Firefox shows its paired pull request, #4, in Files changed.
- **[Screenshot 2](paired-pr-6.png)** — After switching to the Firefox signing terminal in Ptyxis, Firefox shows the already-open diff for pull request #6. Keyboard focus stays in Ptyxis.

## Re-export the icon

From the repository root:

```sh
inkscape "$PWD/extension/icons/tether.svg" --export-width=128 --export-filename="$PWD/brand/amo-icon-128.png"
```
