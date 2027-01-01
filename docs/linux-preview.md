# Connect Firefox to Ptyxis or Tern on Linux

Link the Firefox tabs and terminals you use together. Tab Tether keeps a visible linked tab when it can. Otherwise it tries the preferred link, based on your last manual choice. If that terminal is gone, Tab Tether won’t pick another by name or directory.

## Install the companion helper

The Firefox add-on and the helper run on the same Linux desktop. Use Firefox 142 or later, a desktop with an accessibility service (AT-SPI), and either your distribution’s Ptyxis at `/usr/bin/ptyxis` or [Tern with the window plugin](#pair-a-tern-pane). GNOME on Wayland is the tested setup. Manual pairing does not require Oh My Pi or a separate login.

**Ubuntu 26.04 (Resolute).** Follow [Configure APT](obs-apt.md#configure-apt) to add the OBS repository and install `omp-tab-tether`.

The package owns the native host, Firefox system manifest, and `/usr/share/omp-tab-tether/tab-tether.xpi`. It does not change Firefox profiles or load the extension. Snap and Flatpak Firefox require a [native messaging proxy](https://github.com/flatpak/xdg-native-messaging-proxy); review its security notes before installing `xdg-native-messaging-proxy`. A portal permission prompt is separate from package installation.

**From source instead.** The helper needs `/usr/bin/python3`, PyGObject and the AT-SPI bindings (`python3-gi` and `gir1.2-atspi-2.0` on Ubuntu). Run `./install.py` as your desktop user, or `./install.py --sandboxed` for sandboxed Firefox. Use the XPI path printed by the installer if you need the unsigned preview. If migrating from this installation to apt, remove the per-user preview first (see below): a user manifest can shadow the packaged system manifest.

## Pair tabs in Firefox

These instructions cover 0.15.0. Check the add-on version in `about:addons` and the helper version with `dpkg-query -W omp-tab-tether`. If Mozilla still offers an older version, you can try the matching preview from the helper as described below.

1. Open [OMP Tab Tether on Firefox Add-ons](https://addons.mozilla.org/firefox/addon/omp-tab-tether/) to install the extension. If it’s already installed, skip to step 2. To use the unsigned preview instead, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `tab-tether.xpi`. If sandboxed Firefox cannot see the packaged path, copy the XPI to a new directory it can read:

   ```sh
   preview=$(mktemp -d "$HOME/tab-tether-preview.XXXXXXXX")
   cp /usr/share/omp-tab-tether/tab-tether.xpi "$preview/"
   printf '%s\n' "$preview/tab-tether.xpi"
   ```

   Firefox removes temporary add-ons when it restarts. To use the preview again, repeat **Load Temporary Add-on** with the same XPI. The Mozilla-installed add-on does not need this step.

2. Open the Firefox tab you want to pair, such as your localhost preview. In the Extensions menu (or on the toolbar if pinned), open **OMP Tab Tether** and choose **Pair a tab…**. Use a regular window, not a private one.
3. Select the intended Ptyxis terminal or run **Pair with Firefox** in the intended Tern pane. The popup closes when Firefox loses focus; that's expected. You have 30 seconds. If Firefox asks to allow the native host, review the prompt and retry pairing if it expires.
4. Reopen the popup on the same Firefox tab to see its paired terminals. To add another terminal, choose **Pair a tab…** again. To pair another Firefox tab with the same terminal, start from that Firefox tab.
5. Choose **Unpair** beside a terminal to remove just that link. Other links stay intact.

Pairing belongs to this Firefox tab. Reloading the page keeps the link. Opening another tab, even for the same PR, a commit or a related issue, never creates a link.

**Updating from an earlier version?** Keep Firefox and Ptyxis open and update through Firefox’s Add-ons Manager. Tab Tether keeps links it can verify without selecting either tab. Suggestions start off even if you used Natural pairing.

Earlier shared PR links become individual links only on matching open tabs. Those links still end when the tab leaves the review. If you also paired that tab and terminal manually, the manual link takes precedence, including whether it was paused. A paused link that survives the update stays paused until you choose **Resume**.

If **Unpair** is unavailable just after an update, wait for Tab Tether to finish checking saved links, then try again.

If an update is waiting because the helper couldn’t identify the running Firefox instance, leave both apps open and reopen **OMP Tab Tether** in the toolbar to retry the check. You don’t need to unpair first.

If you upgrade from 0.8.1 or earlier, reinstall manually or replace a temporary preview without an update handoff, pair again.

### Pair a Tern pane

Use version 0.12.0 or later of both the add-on and helper. If either download still offers an older version, use the [source installation](#install-the-companion-helper) and [temporary Firefox preview](#pair-tabs-in-firefox) from the same checkout.

With Tern 1.0.7 and the Ubuntu package, install the optional Tern plugin as your desktop user:

```sh
tern plugin install /usr/share/omp-tab-tether/tern
```

From a source checkout, use `tern plugin install ./tern` instead. [Tern copies the plugin](https://github.com/stencil-hq/tern/blob/e66a2e03e3953996fdecf3edcadeae647b37aa78/docs/src/reference/cli.md#tern-plugin-install), so repeat the installation with `--force` to update it. To remove it, run `tern plugin remove omp-tab-tether`.

Choose **Pair a tab…** in Firefox, then open Tern’s command palette in a running terminal or agent pane and choose **Pair with Firefox**. Repeat for each link. Selecting a different linked pane can change the tab shown in background Firefox. Returning to the same pane by switching applications alone does not count as a pane change. Selecting a linked Firefox tab can show its pane inside the original Tern window without bringing that window forward.

Tern links last for the live connection. Pair again after closing the pane or window, reloading the plugin or restarting the Firefox add-on or helper.

### Choose a suggested terminal

Suggestions are optional and work for public and private GitHub PRs in Ptyxis. Use 0.15.0 of the add-on, helper and OMP plugin together.

1. Install the plugin and start a fresh OMP session:

   ```sh
   omp plugin install github:klondikemarlen/omp-tab-tether
   ```

2. Submit a GitHub PR handoff in OMP. The handoff’s **Location** must identify the PR. A link in the selected text or a matching checkout alone isn’t enough.
3. Turn on **Suggestions** in Firefox. Select each matching Ptyxis tab, then return to the PR in Firefox.
4. Open **OMP Tab Tether** and expand **Suggestions**. Each matching terminal has a short local label and a focus hint. Choose **Pair** beside the one you want. Neither app switches when you pair.

Expanding the row doesn’t toggle the switch. Turning Suggestions off leaves your pairs intact. If a session changes or you don’t recognize a match, use **Pair a tab…** and select the terminal yourself.

### Troubleshoot a pair

Turn on **Debug logging**, switch between Firefox and Ptyxis, then reopen the popup and expand **Debug logging**. Look for a verified Ptyxis tab and, for suggestions, a fresh OMP focus report. If none arrives, start a new OMP session with the plugin installed and select that terminal again. Debug logging works with Suggestions off.

**Copy log** copies recent events. Logging starts off, stays in memory and clears when disabled or when the extension restarts. The log contains no PR names, paths, URLs, titles, terminal text or keystrokes. Nothing is sent automatically.

## What crosses the boundary

Firefox recognizes GitHub PR URLs without reading the page. Manual pairing sends pairing IDs to the helper, not URLs, terminal output or keystrokes. With Suggestions on, opening the popup on a PR sends its repository and number to the local helper. It checks matching OMP sessions on your computer. Tab Tether doesn’t contact GitHub or need credentials.

For Ptyxis, the helper uses accessibility metadata to identify the selected terminal. During pairing it listens specifically for Ptyxis clearing its own GTK notification: that message identifies the focused tab by UUID. It does not read notification text. The helper sends that UUID back to the same Ptyxis process to select the terminal.

For Tern, **Pair with Firefox** starts a local bridge for that window. It exchanges pane IDs and selection confirmations with the helper over your desktop session bus. The helper keeps these links in memory, not in the saved Ptyxis pairings.

For updates, Firefox saves linked tab markers, pairings and preferences in your profile. The helper keeps terminal bindings in your private `$XDG_RUNTIME_DIR/omp-tab-tether-pairings-v1` directory. New links need no saved PR information. Links imported from older versions can retain the repository, PR or commit and Firefox container. A previously learned link also requires the same OMP session and matching local checkout, branch and commit. These records are for updates while both apps stay open, not a backup across restarts or logins.

## Update or remove

If you installed the add-on from Mozilla, remove it in Firefox’s Add-ons Manager (`about:addons`). If you loaded the temporary preview, remove it in `about:debugging`. If you copied the XPI for sandbox access, remove that copy and its now-empty directory. Firefox manages any portal permission separately; apt does not grant or revoke it.

- **Apt installation:** `sudo apt purge omp-tab-tether` removes the package and its host registration. To remove the archive too, follow [Configure APT](obs-apt.md#configure-apt). After an upgrade, refresh any sandbox copy and reload the temporary add-on.
- **Source installation:** remove `~/.mozilla/native-messaging-hosts/org.omp.tab_tether.json`. Under `${XDG_DATA_HOME:-$HOME/.local/share}/omp-tab-tether/`, remove `tab_tether.py`, `discovery.py`, `restoration.py`, `tern_panes.py`, `tab-tether.xpi` and any cached Python bytecode for those modules. Leave other native hosts and registrations alone. To update instead, rerun the installer and reload the temporary add-on.
