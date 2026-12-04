# OMP Tab Tether — Firefox Add-ons listing

## Summary

Switch to a linked Ptyxis terminal tab on Linux and Firefox shows its GitHub pull request without taking keyboard focus.

## Description

Keep your place when reviewing a GitHub pull request. If Firefox is showing a commit you’re commenting on, switching to another linked terminal for that pull request leaves the commit on screen. When you return from a different pull request, Tab Tether shows the last view you chose.

**Install the Linux helper first.** The Firefox add-on cannot switch terminals on its own. On Ubuntu 26.04, [install the `omp-tab-tether` companion package](https://github.com/klondikemarlen/omp-tab-tether/blob/main/docs/obs-apt.md#configure-apt) from the project’s Open Build Service (OBS) APT repository. You need desktop Firefox 142 or later and Ptyxis on the same Linux desktop. See the [Linux setup guide](https://github.com/klondikemarlen/omp-tab-tether/blob/main/docs/linux-preview.md) for desktop requirements, installation from source, and the extra setup for Snap or Flatpak Firefox.

**Link your first terminal**

1. Open the pull request in Firefox. In the **OMP Tab Tether** toolbar panel, choose **Pair with terminal**.
2. Within 30 seconds, switch to the Ptyxis tab you want to link.
3. Reopen the panel. **Paired in both directions** means selecting either tab shows its partner without moving keyboard focus. To link a second terminal, choose **Add another terminal**.

Manual pairing works with private pull requests and needs no extra plugin. To learn pairs for public pull requests instead, install the [Send Context plugin](https://github.com/klondikemarlen/omp-send-context#1-install-the-omp-plugin) (2.10.0 or later) for **Oh My Pi**. Start a session in the pull request’s checkout, or [set up worktree tracking](https://github.com/klondikemarlen/omp-tab-tether/blob/main/docs/linux-preview.md#let-matching-tabs-pair-automatically) if you start on `main`. Choose **Enable natural pairing** in Firefox and approve the permission. Two separate visits to the same pull request and matching terminal can link them. If two terminals match, pair them manually.

**Why Firefox asks for permissions**

Tab Tether uses these permissions to show the pull request or terminal you choose. It sends no data to the developer. Your tab-to-terminal links and local checkout information stay on your computer. Manual pairing makes no GitHub API requests.

- **Access your data for github.com (required):** Tab Tether reads GitHub tab URLs to recognize pull request views and select the right open tab. It doesn’t read comments, drafts, or page contents.
- **Access your data for api.github.com (optional):** Natural pairing sends the repository name and PR number to GitHub without your login credentials. The helper compares the public PR’s head repository, branch, and commit with your local checkout. You can decline this permission and still pair manually without API requests.
- **Native messaging and storage:** Firefox talks to the local helper to select a Ptyxis tab and remembers whether you enabled natural pairing. Neither mode reads terminal output or keystrokes.

## Listing assets

- **[Icon](amo-icon-128.png)** — A navy browser above a navy terminal, joined by a cobalt equals sign.
- **[Screenshot 1](paired-pr-4.png)** — The Ubuntu package terminal is active in Ptyxis. Firefox shows its paired pull request, #4, in Files changed.
- **[Screenshot 2](paired-pr-6.png)** — After switching to the Firefox signing terminal in Ptyxis, Firefox shows the already-open diff for pull request #6. Keyboard focus stays in Ptyxis.

## Re-export the icon

From the repository root:

```sh
inkscape "$PWD/extension/icons/tether.svg" --export-width=128 --export-filename="$PWD/brand/amo-icon-128.png"
```
