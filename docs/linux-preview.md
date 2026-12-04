# Connect Firefox to a Ptyxis terminal on Linux

Switch between a PR's overview, diff, or commit views and its linked Ptyxis terminals. If the other app already shows that PR, it stays put. Otherwise Tab Tether returns to the last view or linked terminal you selected manually, without moving keyboard focus.

## Install the companion helper

The Firefox add-on and the helper run on the same Linux desktop. Use Firefox 142 or later, Ptyxis installed by your distribution at `/usr/bin/ptyxis`, and a desktop that makes terminal focus available through its accessibility service (AT-SPI). GNOME on Wayland is the tested setup. Manual pairing does not require Oh My Pi or a separate login.

**Ubuntu 26.04 (Resolute).** Follow [Configure APT](obs-apt.md#configure-apt) to add the OBS repository and install `omp-tab-tether`.

The package owns the native host, Firefox system manifest, and `/usr/share/omp-tab-tether/tab-tether.xpi`. It does not change Firefox profiles or load the extension. Snap and Flatpak Firefox require a [native messaging proxy](https://github.com/flatpak/xdg-native-messaging-proxy); review its security notes before installing `xdg-native-messaging-proxy`. A portal permission prompt is separate from package installation.

**From source instead.** The helper needs `/usr/bin/python3`, PyGObject and the AT-SPI bindings (`python3-gi` and `gir1.2-atspi-2.0` on Ubuntu). Run `./install.py` as your desktop user, or `./install.py --sandboxed` for sandboxed Firefox. Use the XPI path printed by the installer if you need the unsigned preview. If migrating from this installation to apt, remove the per-user preview first (see below): a user manifest can shadow the packaged system manifest.

## Pair tabs in Firefox

1. Open [OMP Tab Tether on Firefox Add-ons](https://addons.mozilla.org/firefox/addon/omp-tab-tether/) to install the extension. If it’s already installed, skip to step 2. To use the unsigned preview instead, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `tab-tether.xpi`. If sandboxed Firefox cannot see the packaged path, copy the XPI to a new directory it can read:

   ```sh
   preview=$(mktemp -d "$HOME/tab-tether-preview.XXXXXXXX")
   cp /usr/share/omp-tab-tether/tab-tether.xpi "$preview/"
   printf '%s\n' "$preview/tab-tether.xpi"
   ```

2. Open a GitHub PR in Firefox. In the Extensions menu (or on the toolbar if pinned), open **OMP Tab Tether** and choose **Pair with terminal**.
3. Immediately select the intended Ptyxis terminal. The popup closes when Firefox loses focus; that's expected. You have 30 seconds. If Firefox asks to allow the native host, review the prompt and retry pairing if it expires.
4. Reopen the popup on the same PR. **Paired in both directions** means either side can select the other. **Terminal-to-Firefox switching only** means the helper could identify the terminal but could not obtain its live selection ID. Check that the updated native host is installed, then unpair and try again.
5. To link your test terminal as well, choose **Add another terminal** on the same PR and switch to it. Select a commit in Firefox, then switch to your test terminal: the commit stays open. If you visit another PR and return, the test terminal is preferred until you manually choose a different linked terminal.
6. **Pause this Firefox view** excludes just this tab; **Resume this Firefox view** includes it again. To remove a terminal link, use its numbered **Unpair** button. Other terminals stay linked.

Use commit links from the PR's **Commits** tab. URLs such as `…/pull/42/commits/<sha>` identify their PR even if opened directly. A standalone `…/commit/<sha>` can follow only if Firefox identifies it as a new tab opened from that PR in the same repository and browsing context. Pasting a commit URL does not establish a link: one commit can belong to several PRs.

Links and preferences belong to the current session, not your Git history. Restarting the host or reloading the add-on requires pairing again. If testing the unsigned preview, load the temporary add-on again after restarting Firefox.

### Let matching tabs pair automatically

1. Use matching versions of the Tab Tether Firefox add-on, Linux helper and OMP plugin (0.7.0 or newer). Install Tab Tether in OMP and start a fresh session:

   ```sh
   omp plugin install github:klondikemarlen/omp-tab-tether
   ```

2. If you start OMP in the PR checkout, no other plugin is needed. If you start on `main` and the agent switches worktrees, install [OMP Worktree Status](https://github.com/klondikemarlen/omp-worktree-status). Tab Tether then checks the worktree it reports, not every worktree in the repository.
3. Choose **Enable natural pairing** in Firefox and approve the optional permission. Visit the public PR and its matching terminal as you work. The first visit moves nothing. Later, return to those same tabs yourself. Two consistent visits can establish a link; you do not need to race between applications.
4. Other views of that PR can now follow the linked terminal. If two sessions report the same checkout, the branch or commit differs from the published PR head, or the PR is private, pair the terminal explicitly instead.

### Troubleshoot a pair

Open the toolbar panel and choose **Enable debug logging**. Repeat the action, then reopen the panel to see recent events. Use **Copy debug log** if you want to share them. Logging is off by default, stays in memory, and clears when disabled or when the extension restarts. The log does not include PR names, URLs, terminal text, or keystrokes. Nothing is sent automatically.

## What crosses the boundary

The Firefox extension recognizes GitHub PR URLs and keeps their tab IDs in the browser. The helper uses accessibility metadata to identify the selected terminal. During pairing it listens specifically for Ptyxis clearing its own GTK notification: that message identifies the focused tab by UUID. It does not read notification text. The helper sends that UUID back to the same Ptyxis process to select the terminal. Native messages to Firefox carry pairing IDs, not URLs, terminal output or keystrokes.

With natural pairing enabled, Firefox asks GitHub for the selected public PR’s head repository, branch and commit without sending login credentials. The helper checks that metadata against the checkout of a focused OMP session running Tab Tether. It doesn’t match by window title or by which terminal last received a keystroke.

## Update or remove

If you installed the add-on from Mozilla, remove it in Firefox’s Add-ons Manager (`about:addons`). If you loaded the temporary preview, remove it in `about:debugging`. If you copied the XPI for sandbox access, remove that copy and its now-empty directory. Firefox manages any portal permission separately; apt does not grant or revoke it.

- **Apt installation:** `sudo apt purge omp-tab-tether` removes the package and its host registration. To remove the archive too, follow [Configure APT](obs-apt.md#configure-apt). After an upgrade, refresh any sandbox copy and reload the temporary add-on.
- **Source installation:** remove `~/.mozilla/native-messaging-hosts/org.omp.tab_tether.json`. Under `${XDG_DATA_HOME:-$HOME/.local/share}/omp-tab-tether/`, remove `tab_tether.py`, `discovery.py`, `tab-tether.xpi` and any `__pycache__/discovery.*.pyc` files. Leave other native hosts and registrations alone. To update instead, rerun the installer and reload the temporary add-on.
