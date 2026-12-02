# Linux preview: pair a terminal with a pull request

Select a linked pull request in Firefox to show its terminal in Ptyxis. Select the terminal to show the existing Firefox tab again, without navigating or reloading the diff. Pair explicitly, or turn on automatic pairing for public GitHub PRs.

## Install the preview

Use Firefox, distro-installed `/usr/bin/ptyxis`, and a desktop exposing Ptyxis through AT-SPI (GNOME Wayland is the initial target). The native host uses `/usr/bin/python3`, PyGObject and the Atspi 2.0 typelib; on Ubuntu the latter packages are `python3-gi` and `gir1.2-atspi-2.0`. Explicit pairing does not require an OMP plugin or browser login.

**Ubuntu 26.04 (Resolute).** Follow [Configure APT](obs-apt.md#configure-apt) for the dedicated OBS repository, then install `omp-tab-tether`. If you installed the old Launchpad preview, keep that source enabled until APT shows the new OBS version as the candidate. You do not need a different Ptyxis.

The package owns the native host, Firefox system manifest, and `/usr/share/omp-tab-tether/tab-tether.xpi`. It does not change Firefox profiles or load the extension. Snap and Flatpak Firefox require a [native messaging proxy](https://github.com/flatpak/xdg-native-messaging-proxy); review its security notes before installing `xdg-native-messaging-proxy`. A portal permission prompt is separate from package installation.

**From source instead.** Run `./install.py` as your desktop user, or `./install.py --sandboxed` for sandboxed Firefox. Use the XPI path printed by the installer. If migrating from this installation to apt, remove the per-user preview first (see below): a user manifest can shadow the packaged system manifest.

## Pair tabs in Firefox

1. Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `tab-tether.xpi`. If sandboxed Firefox cannot see the packaged path, copy the XPI to a new directory it can read:

   ```sh
   preview=$(mktemp -d "$HOME/tab-tether-preview.XXXXXXXX")
   cp /usr/share/omp-tab-tether/tab-tether.xpi "$preview/"
   printf '%s\n' "$preview/tab-tether.xpi"
   ```

2. Open a GitHub PR in Firefox. In the Extensions menu (or on the toolbar if pinned), open **OMP Tab Tether** and choose **Pair with terminal**.
3. Immediately select the intended Ptyxis terminal. The popup closes when Firefox loses focus; that's expected. You have 30 seconds. If Firefox asks to allow the native host, review the prompt and retry pairing if it expires.
4. Reopen the popup on the same PR. **Paired in both directions** means either side can select the other. **Terminal-to-Firefox switching only** means the helper could identify the terminal but could not obtain its live selection ID. Check that the updated native host is installed, then unpair and try again.
5. Repeat for a second PR. With Firefox focused, select PR A, then B, then A. To pause one link without forgetting it, choose **Turn off tethering** on that tab; select **Turn on tethering** to resume. **Unpair** removes the link.

Links belong to the running session, not your Git history. Closing a paired tab, restarting the host, or reloading the add-on can require pairing again. Firefox does not substitute another tab just because it has the same URL. If you're testing the unsigned preview, load the temporary add-on again after restarting Firefox.

### Let matching tabs pair automatically

1. Install the 0.5.0 host and load the matching Firefox add-on. Use [Send Context](https://github.com/klondikemarlen/omp-send-context) 2.10.0 or later in a fresh OMP session in the PR's worktree. Leave Linux focus routing enabled; diagnostic logging is not required.
2. Choose **Enable natural pairing** and approve the optional browsing-activity permission. Visit the public PR and its matching terminal as you work. The first visit moves nothing. Later, return to those same tabs yourself. Two consistent visits can establish a link; you do not need to race between applications.
3. On your next switch the existing counterpart follows. The link belongs to those two live tabs, not every tab showing that PR. If two terminals share the checkout, the local branch or commit differs from the published PR head, or the PR is private, use **Pair with terminal** instead.

### Troubleshoot a pair (Firefox extension 0.2.0 or newer)

Open the toolbar panel, enable debug logging, then repeat the action that failed. Choose **Copy debug log** to put the recent events on your clipboard. Logging is off by default, stays in memory, and clears when disabled or when the extension restarts. It records pairing and helper events, not PR names, URLs, terminal text, or keystrokes. Nothing is sent automatically.

## What crosses the boundary

The Firefox extension recognizes GitHub PR URLs and keeps their tab IDs in the browser. The helper uses accessibility metadata to identify the selected terminal. During pairing it listens specifically for Ptyxis clearing its own GTK notification: that message identifies the focused tab by UUID. It does not read notification text. The helper sends that UUID back to the same Ptyxis process to select the terminal. Native messages to Firefox carry pairing IDs, not URLs, terminal output or keystrokes.

With automatic pairing enabled, Firefox asks GitHub's API for the selected PR's head repository, branch and commit without sending login credentials. The native helper compares that metadata with local Git worktrees. It uses private Send Context registrations and fresh terminal-focus events, not terminal input, titles or the last console to receive a keystroke.

## Update or remove

Remove the temporary add-on in `about:debugging` before uninstalling either version. If you copied the XPI for sandbox access, remove that copy and its now-empty directory. Firefox manages any portal permission separately; apt does not grant or revoke it.

- **Apt installation:** `sudo apt purge omp-tab-tether` removes the package and its host registration. To remove the archive too, follow [Configure APT](obs-apt.md#configure-apt). After an upgrade, refresh any sandbox copy and reload the temporary add-on.
- **Source installation:** remove `~/.mozilla/native-messaging-hosts/org.omp.tab_tether.json`. Under `${XDG_DATA_HOME:-$HOME/.local/share}/omp-tab-tether/`, remove `tab_tether.py`, `discovery.py`, `tab-tether.xpi` and any `__pycache__/discovery.*.pyc` files. Leave other native hosts and registrations alone. To update instead, rerun the installer and reload the temporary add-on.
