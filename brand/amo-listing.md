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

**Choose a suggested terminal**

Manual pairing needs no OMP plugin. For public and private GitHub pull requests, you can [set up local suggestions](https://github.com/klondikemarlen/omp-tab-tether/blob/main/docs/linux-preview.md#choose-a-suggested-terminal) with Oh My Pi in Ptyxis. Turn on **Suggestions**, expand the row, then choose **Pair** beside a matching terminal. Nothing pairs automatically.

**Why Firefox asks for permissions**

Tab Tether sends no data to the developer. Pairing and suggestions run locally, without GitHub API requests or page reads.

- **Access your data for github.com:** Tab Tether recognizes pull request URLs for suggestions and verifies older links. Suggestions share the repository and PR number with the local helper only.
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
