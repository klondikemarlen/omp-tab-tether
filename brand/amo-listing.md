# OMP Tab Tether — Firefox Add-ons listing

## Summary

Switch to a paired Ptyxis terminal and Firefox selects its open GitHub pull request tab.

## Description

Keep the right pull request selected in Firefox as you switch between Ptyxis terminals on Linux. Pair each terminal with an open GitHub pull request tab, then switch terminals as usual.

1. Open a GitHub pull request in Firefox, open the OMP Tab Tether toolbar panel, and choose Pair with terminal.
2. Switch to the corresponding Ptyxis terminal within 30 seconds to make the pair.
3. Repeat for another terminal and pull request. Selecting either paired terminal selects its existing pull request tab in Firefox.

Tab Tether does not open, navigate, or reload tabs. It does not raise Firefox or move keyboard focus. Selecting a Firefox tab does not switch terminals. Pairs are session-only; open the panel on a paired tab and choose Unpair to remove its pair. For troubleshooting, you can enable a local debug log, repeat the action, and copy recent events. Turning logging off clears the log.

**Required:** Firefox 140 or later on Linux, desktop-installed Ptyxis, a desktop that exposes it through AT-SPI (GNOME Wayland is the initial target), and the separately installed Tab Tether native host. Snap and Flatpak Firefox also need a native messaging proxy. See the [project’s Linux setup instructions](https://github.com/klondikemarlen/omp-tab-tether) before pairing.

**Privacy:** Pairing is local. The add-on recognizes GitHub pull request URLs inside Firefox; the native host uses desktop accessibility metadata to identify Ptyxis terminals and detect selection. The two exchange pairing IDs, not URLs, page contents, terminal output, or keystrokes. Tab Tether does not send data to a server.

## Listing assets

- **[Icon](amo-icon-128.png)** — A navy browser above a navy terminal, joined by a cobalt equals sign.
- **[Screenshot 1](paired-pr-4.png)** — The Ubuntu package terminal is active in Ptyxis. Firefox shows its paired pull request, #4, in Files changed.
- **[Screenshot 2](paired-pr-6.png)** — After switching to the Firefox signing terminal in Ptyxis, Firefox shows the already-open diff for pull request #6. Keyboard focus stays in Ptyxis.

## Re-export the icon

From the repository root:

```sh
inkscape "$PWD/extension/icons/tether.svg" --export-width=128 --export-filename="$PWD/brand/amo-icon-128.png"
```
