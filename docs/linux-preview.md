# Connect Firefox to Ptyxis or Tern on Linux

Link the Firefox tabs and terminals you use together. Tab Tether keeps a visible linked tab when it can. Otherwise it tries the preferred link, based on your last manual choice. If that terminal is gone, Tab Tether won’t pick another by name or directory.

## Install the companion helper

The Firefox add-on and the helper run on the same Linux desktop. Use Firefox 142 or later, a desktop with an accessibility service (AT-SPI), and either your distribution’s Ptyxis at `/usr/bin/ptyxis` or [Tern with the window plugin](#pair-a-tern-pane). GNOME on Wayland is the tested setup. Manual pairing does not require Oh My Pi or a separate login.

**Ubuntu 26.04 (Resolute).** Follow [Configure APT](obs-apt.md#configure-apt) to add the OBS repository and install `omp-tab-tether`.

The package owns the native host, Firefox system manifest, and `/usr/share/omp-tab-tether/tab-tether.xpi`. It does not change Firefox profiles or load the extension. Snap and Flatpak Firefox require a [native messaging proxy](https://github.com/flatpak/xdg-native-messaging-proxy); review its security notes before installing `xdg-native-messaging-proxy`. A portal permission prompt is separate from package installation.

**From source instead.** The helper needs `/usr/bin/python3`, PyGObject and the AT-SPI bindings (`python3-gi` and `gir1.2-atspi-2.0` on Ubuntu). Run `./install.py` as your desktop user, or `./install.py --sandboxed` for sandboxed Firefox. Use the XPI path printed by the installer if you need the unsigned preview. If migrating from this installation to apt, remove the per-user preview first (see below): a user manifest can shadow the packaged system manifest.

## Pair tabs in Firefox

Check the add-on version in `about:addons` and the helper version with `dpkg-query -W omp-tab-tether`. With 0.7.0, pair from a GitHub pull request. Pairing a localhost page or sharing a terminal across unrelated Firefox tabs requires 0.8.0 of **both** components. If Mozilla still offers an older version, use the matching preview from the helper as described below.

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
5. Choose **Unpair** beside a terminal to stop following it. If the row says other views of the PR are affected, this also removes the shared PR pairing. Other tabs’ individual manual pairings stay intact.

Manual links belong to the individual Firefox tab. To follow a PR across all its recognized views, use [natural pairing](#let-matching-tabs-pair-automatically) below.

With Firefox add-on 0.14.0 or later, you can also pair the PR’s **Commits** tab manually with one terminal. Turn on **Natural pairing**, then open individual commits in new tabs from that list. Firefox must identify the opening tab and the same PR in the same window and container. A standalone `…/commit/<sha>` URL or a pasted link won’t copy the pairing.

Opening several commits in the background leaves your current view in place. Each new link can be paused or removed separately and ends when its tab leaves the PR.

If the PR already has a shared pairing, new commits follow that pairing instead of copying the **Commits** tab’s manual link. To add a separate link, choose **Pair a tab…** on the new commit. Use the same option if you previously removed the shared pairing, paused the original link, or paired the opening tab with more than one terminal.

Starting with 0.9.0 of both the add-on and helper, leave your paired Firefox and Ptyxis tabs open during a normal Firefox add-on update. The running add-on passes its links to the new version without opening, reloading, or selecting a tab. Both ends must still be verifiable. For a learned link, the same OMP session must still match the repository, branch, and commit recorded at pairing time; recovery does not query GitHub for newer commits.

If **Unpair** is unavailable just after an update, wait for Tab Tether to finish checking saved links, then try again.

If an update is waiting because the helper couldn’t identify the running Firefox instance, leave both apps open and reopen **OMP Tab Tether** in the toolbar to retry the check. You don’t need to unpair first.

If you upgrade from 0.8.1 or earlier, reinstall the add-on manually, or replace a temporary preview without an update handoff, pair again. Use **Pair a tab…** for a single Firefox tab, or [let Tab Tether relearn the PR](#let-matching-tabs-pair-automatically) to pair across its overview, diff and commit views. Use Firefox’s Add-ons Manager for normal updates.

### Pair a Tern pane

Use version 0.12.0 or later of both the add-on and helper. If either download still offers an older version, use the [source installation](#install-the-companion-helper) and [temporary Firefox preview](#pair-tabs-in-firefox) from the same checkout.

With Tern 1.0.7 and the Ubuntu package, install the optional Tern plugin as your desktop user:

```sh
tern plugin install /usr/share/omp-tab-tether/tern
```

From a source checkout, use `tern plugin install ./tern` instead. [Tern copies the plugin](https://github.com/stencil-hq/tern/blob/e66a2e03e3953996fdecf3edcadeae647b37aa78/docs/src/reference/cli.md#tern-plugin-install), so repeat the installation with `--force` to update it. To remove it, run `tern plugin remove omp-tab-tether`.

Choose **Pair a tab…** in Firefox, then open Tern’s command palette in a running terminal or agent pane and choose **Pair with Firefox**. Repeat for each link. Selecting a different linked pane can change the tab shown in background Firefox. Returning to the same pane by switching applications alone does not count as a pane change. Selecting a linked Firefox tab can show its pane inside the original Tern window without bringing that window forward.

Tern links last for the live connection. Pair again after closing the pane or window, reloading the plugin or restarting the Firefox add-on or helper. Natural pairing and PR suggestions currently require Ptyxis.

### Let matching tabs pair automatically

1. Use matching versions of the Tab Tether Firefox add-on, Linux helper and OMP plugin. The checkout tracking and diagnostic messages below require 0.8.1 or newer. Install or update Tab Tether in OMP and start a fresh session:

   ```sh
   omp plugin install github:klondikemarlen/omp-tab-tether
   ```

2. Start OMP in the PR checkout. If you start on `main`, have the main agent run `cd /absolute/path/to/pr-worktree && git status` as one Bash command. This also works after resuming a saved session. Instead of `git status`, you can use `pwd`, `git rev-parse HEAD`, or `git rev-parse --show-toplevel`. A nested shell or `git -C` can work in a different checkout, so Tab Tether won’t use either to select one. Editing a file by absolute path doesn’t select its worktree. No separate worktree-status plugin is required.
3. Turn on the **Natural pairing** switch in Firefox and approve the optional permission. Visit the public PR and its matching terminal as you work. The first visit moves nothing. Later, return to those same tabs yourself. Two consistent visits can establish a link; you do not need to race between applications.
4. Other views of that PR can now follow the linked terminal. If two sessions report the same checkout or the branch or commit differs from the published PR head, pair explicitly instead.

### Get a suggestion for a private PR

With **Natural pairing** enabled, submit a GitHub pull request handoff in your OMP session, then open the Tab Tether popup on that PR. Tab Tether uses the handoff’s **Location**, not links in the selected text. If one participating OMP session matches and its Ptyxis tab has been identified, choose **Pair this PR with this terminal?**. This links the PR’s other recognized views without moving either tab.

If the PR or terminal changes before acceptance, the old suggestion no longer applies. If there’s no suggestion, including when two sessions report the same PR, use **Pair a tab…**. An issue or a PR mentioned in prose does not establish a handoff match.

### Pair an issue with its closing PR

With Firefox add-on 0.13.0 or later, keep the paired PR tab open. In the same Firefox container, open the unpaired issue tab and choose **Check for a linked PR** in the popup. This works with manual and learned links, even with Natural pairing off. For private repositories, use the GitHub page you’re already signed into.

If exactly one closing PR and terminal match, choose **Pair issue with Terminal 1** (the number may differ). Neither app switches. The issue gets its own link, so you can unpair it without changing the PR’s links.

The check uses GitHub’s closing relationships from the loaded page, not mentions. If the page is out of date or you navigated from another issue, reload it and check again. If no unique match is available, choose **Pair a tab…** instead.

### Troubleshoot a pair

Turn on **Debug logging**, switch between Firefox and Ptyxis, then reopen the popup and expand **Debug logging**. With matching add-on and helper versions, the log shows whether Firefox focus arrived, whether the Ptyxis monitor started, and whether the helper could match a focused tab to a fresh OMP report. This works with **Natural pairing** off and does not contact GitHub or change links.

If you’re troubleshooting natural pairing, turn it on and try the same switch with the public PR selected. Look for these messages:

- **No OMP session reported terminal focus:** check that Tab Tether’s OMP plugin is installed, start a fresh OMP session in Ptyxis, then switch away from and back to it.
- **No reported checkout matches:** check the session’s worktree, branch and pushed commit against the PR head. Repeating visits won’t fix a checkout mismatch. If several sessions match, use **Pair a tab…** instead.
- **First matching visit recorded:** the first visit deliberately moves nothing. Return to the same PR and terminal on a separate visit.

Use **Copy log** to share it if needed. Logging is off by default, stays in memory, and clears when disabled or when the extension restarts. Tab labels are local to the browser session or debug log. The log contains no PR names, paths, URLs, titles, terminal text or keystrokes. Nothing is sent automatically.

## What crosses the boundary

The Firefox extension recognizes GitHub PR and issue URLs. Only when you check or accept an issue suggestion does it parse the issue page’s embedded data in Firefox to identify closing PRs. This makes no network request and sends no issue data to the helper. Native messages for manual pairing carry pairing IDs, not URLs, terminal output or keystrokes.

For Ptyxis, the helper uses accessibility metadata to identify the selected terminal. During pairing it listens specifically for Ptyxis clearing its own GTK notification: that message identifies the focused tab by UUID. It does not read notification text. The helper sends that UUID back to the same Ptyxis process to select the terminal.

For Tern, **Pair with Firefox** starts a local bridge for that window. It exchanges pane IDs and selection confirmations with the helper over your desktop session bus. The helper keeps these links in memory, not in the saved Ptyxis pairings.

With natural pairing enabled, the suggestion check sends just the repository and PR number to the local helper. It does not pass the handoff, a URL, or credentials. If no suggestion applies, Firefox may send the identifier to GitHub in an anonymous request, even for a private PR. If GitHub returns a public head, the helper compares it with the local checkout. Neither check matches by window title or by which terminal last received a keystroke.

To survive an add-on update, Firefox saves linked tab markers and preferences in your profile. For a commit tab that inherited a link, Firefox also saves the repository, PR number and container locally so it can check the review still matches. The helper keeps one file per terminal binding in your private Linux runtime directory (`$XDG_RUNTIME_DIR/omp-tab-tether-pairings-v1`). A learned binding includes the public PR’s head repository, branch, and commit at pairing time so the helper can check the session’s local checkout. Manual links need no PR information. Neither side saves page contents or terminal text. This is for updates while the apps stay open, not a backup across browser restarts or desktop logins.

## Update or remove

If you installed the add-on from Mozilla, remove it in Firefox’s Add-ons Manager (`about:addons`). If you loaded the temporary preview, remove it in `about:debugging`. If you copied the XPI for sandbox access, remove that copy and its now-empty directory. Firefox manages any portal permission separately; apt does not grant or revoke it.

- **Apt installation:** `sudo apt purge omp-tab-tether` removes the package and its host registration. To remove the archive too, follow [Configure APT](obs-apt.md#configure-apt). After an upgrade, refresh any sandbox copy and reload the temporary add-on.
- **Source installation:** remove `~/.mozilla/native-messaging-hosts/org.omp.tab_tether.json`. Under `${XDG_DATA_HOME:-$HOME/.local/share}/omp-tab-tether/`, remove `tab_tether.py`, `discovery.py`, `restoration.py`, `tern_panes.py`, `tab-tether.xpi` and any cached Python bytecode for those modules. Leave other native hosts and registrations alone. To update instead, rerun the installer and reload the temporary add-on.
