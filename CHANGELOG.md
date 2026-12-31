# Changelog

## Unreleased

## 0.15.0

- Choose every pairing yourself. New PR, commit and issue tabs stay unpaired until you pair them. Normal add-on updates keep verified links on existing tabs.
- [Suggestions](docs/linux-preview.md#choose-a-suggested-terminal) replaces Natural pairing. Turn it on to choose from matching local Ptyxis terminals, including for private PRs. No GitHub API permission or page reads are needed.

## 0.14.0

- With Natural pairing on, [open commits from a manually paired PR](docs/linux-preview.md#pair-tabs-in-firefox) in new Firefox tabs. They follow the same terminal without interrupting your review.

## 0.13.0

- Check a GitHub issue for a linked PR and pair it with the same terminal without interrupting your review. The check runs in Firefox, including for private repositories.

## 0.12.0

- [Pair a Firefox tab with a Tern pane](docs/linux-preview.md#pair-a-tern-pane) on Linux. Select a different linked tab or pane without moving keyboard focus. Ptyxis still works without the Tern plugin.

## 0.11.0

- Get a pairing suggestion for a private GitHub PR after submitting its handoff in OMP. Accept it to link the related review tabs without interrupting either app.

## 0.10.1

- **Debug logging** shows which Firefox and Ptyxis focus signals arrived, even when Natural pairing is off.

## 0.10.0

- Each terminal appears once in the Firefox popup. **Unpair** removes its connection to this tab and, when indicated, its shared connection to the PR.
- Switch natural pairing and debug logging on or off without expanding their instructions.

## 0.9.0

- Normal Firefox add-on updates keep verified pairings between still-open tabs without changing focus. A manual reinstall starts unpaired. After upgrading from 0.8.1 or earlier, pair once more: those versions kept links only in memory.

## 0.8.1

- The opt-in Firefox debug log now explains why a natural pair is waiting or was refused, and when the first matching visit counted.
- A main OMP session started on `main` can select its PR checkout with `cd /path/to/pr-worktree && git status`. Subagent activity no longer makes it report the launch directory instead. Restart OMP after updating its plugin.

## 0.8.0

- Manually link Firefox tabs, including localhost pages, with multiple Ptyxis terminals. Several Firefox tabs can share one terminal without sharing all their links. No PR, new site permission, or OMP plugin is needed for manual pairing.

## 0.7.0

- Natural pairing now uses Tab Tether’s own OMP plugin. Update the helper and Firefox add-on, install or update the OMP plugin, and start a fresh OMP session. Manual pairing still needs no OMP plugin.
- Enable debug logging in the Firefox panel to see recent pairing events without copying them out.

## 0.6.3

- The Firefox add-on, Ubuntu helper and OMP plugin now share one release number. The add-on requires desktop Firefox 142 or later. Firefox for Android is not supported.

## 0.6.2

- Start OMP on `main`, then switch the agent to a PR worktree. With the OMP worktree integration, natural pairing uses that checkout instead of the launch directory. This updates the Linux helper and adds an optional OMP plugin; the Firefox add-on is unchanged.

## 0.6.1

- Stop advertising Android support. Tab Tether connects Firefox to a terminal on the same Linux desktop.

## 0.6.0

- Keep the current commit or diff open when selecting another terminal for the same PR. If the other app shows a different PR, return to the last view or linked terminal you selected manually.

## 0.5.0

- Natural pairing waits for repeated independent visits before linking one Firefox tab to one Ptyxis tab. Another tab showing the same PR cannot take over that link.

## 0.4.0

- Opt in to automatic pairing for public GitHub pull requests. Select the PR and its matching OMP terminal in either order; a unique match can then follow subsequent switches. Explicit pairing remains available for private PRs, ambiguous matches and terminals without Send Context.

## Earlier releases

- Firefox 0.3.0 with the updated Ubuntu host can show a linked Ptyxis terminal when its PR is selected. Turn tethering off or on for one Firefox tab without disturbing other pairs.
- Install the updated native host and unsigned Firefox preview together from the project's OBS repository for Ubuntu 26.04.
- Pair a live Ptyxis terminal with an existing GitHub pull request tab in Firefox. Switching terminals selects the corresponding tab without navigating or raising Firefox.
- Package the unsigned preview for Ubuntu 26.04 so apt can install and remove the native host, Firefox registration, and add-on together.
- Prepare listed Firefox releases with a non-publishing check before submitting to Mozilla.
- Firefox 0.1.1 uses the Equal Pair Blueprint icon: a browser and terminal linked by a cobalt equals sign.
- Firefox 0.2.0 adds a toolbar panel with pairing instructions, controls for the current tab, and an optional local debug log.
