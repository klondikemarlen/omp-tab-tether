# OMP Tab Tether — Firefox Add-ons listing

## Summary

Link Firefox tabs to Ptyxis terminals on Linux. Switch between them without moving keyboard focus.

## Description

Pair your localhost preview and pull request with the same terminal, or link a second terminal to just one Firefox tab. Tab Tether keeps an already visible linked tab when it can. If a switch is needed, your last manual choice sets the preference. If the preferred switch would move keyboard focus, Tab Tether leaves things as they are.

**Install the Linux helper first.** The Firefox add-on cannot switch terminals on its own. On Ubuntu 26.04, [install the `omp-tab-tether` companion package](https://github.com/klondikemarlen/omp-tab-tether/blob/main/docs/obs-apt.md#configure-apt) from the project’s Open Build Service (OBS) APT repository. You need desktop Firefox 142 or later and Ptyxis on the same Linux desktop. See the [Linux setup guide](https://github.com/klondikemarlen/omp-tab-tether/blob/main/docs/linux-preview.md) for desktop requirements, installation from source, and the extra setup for Snap or Flatpak Firefox.

**Link your first terminal**

1. Open the Firefox tab you want to link in a regular window. In the **OMP Tab Tether** toolbar panel, choose **Pair a tab…**.
2. Within 30 seconds, switch to the Ptyxis tab you want to link.
3. Reopen the panel to see the link. Choose **Pair a tab…** again to add another terminal.

**Link a related issue**

With add-on 0.13.0 or later, keep the paired pull request open and choose **Check for a linked PR** on a GitHub issue in the same Firefox container. If one closing pull request matches one terminal, you can pair the issue with that terminal. This works for private repositories too, without another login or an API request.

Manual pairing with Ptyxis needs no extra plugin. To learn pairs for public pull requests, [install Tab Tether’s own Oh My Pi plugin](https://github.com/klondikemarlen/omp-tab-tether/blob/main/docs/linux-preview.md#let-matching-tabs-pair-automatically). Start OMP in the pull request’s checkout, or follow the same guide to track worktrees when you start on `main`. Turn on **Natural pairing** in Firefox and approve the permission. Two separate visits to the same pull request and matching terminal can link them. If two terminals match, pair them manually.

**Why Firefox asks for permissions**

Tab Tether uses these permissions to show the pull request or terminal you choose. It sends no data to the developer. Your tab-to-terminal links and local checkout information stay on your computer. Manual pairing makes no GitHub API requests.

- **Access your data for github.com (required):** Tab Tether recognizes pull request and issue URLs. Only when you check or accept an issue suggestion does it read the issue page’s embedded data locally to identify closing PRs. No issue data leaves Firefox.
- **Access your data for api.github.com (optional):** Natural pairing sends the repository name and PR number to GitHub without your login credentials. The helper compares the public PR’s head repository, branch, and commit with your local checkout. You can decline this permission and still pair manually without API requests.
- **Native messaging:** Firefox talks to the local helper to select the Ptyxis tab you linked. Tab Tether does not read terminal output or keystrokes.
- **Sessions and storage:** Tab Tether marks the Firefox tabs you pair so a normal add-on update can keep their links and preferences. It does not read recently closed tabs or reopen them.

## Listing assets

- **[Icon](amo-icon-128.png)** — A navy browser above a navy terminal, joined by a cobalt equals sign.
- **[Screenshot 1](paired-pr-4.png)** — The Ubuntu package terminal is active in Ptyxis. Firefox shows its paired pull request, #4, in Files changed.
- **[Screenshot 2](paired-pr-6.png)** — After switching to the Firefox signing terminal in Ptyxis, Firefox shows the already-open diff for pull request #6. Keyboard focus stays in Ptyxis.

## Re-export the icon

From the repository root:

```sh
inkscape "$PWD/extension/icons/tether.svg" --export-width=128 --export-filename="$PWD/brand/amo-icon-128.png"
```
