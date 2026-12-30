# OMP Tab Tether

Keep Firefox and your terminal on the same pull request without moving keyboard focus. Selecting a linked terminal can show its PR in Firefox. When the link supports both directions, selecting the PR can also show its terminal.

## Get started

You need desktop Firefox 142 or later and either Ptyxis or Tern on the same Linux desktop. GNOME on Wayland is the tested setup. Manual pairing doesn’t require Oh My Pi.

**Tern requires Tab Tether 0.12.0 or later in both Firefox and the Linux helper.** If either download still offers an older version, use the [source installation and temporary Firefox preview](docs/linux-preview.md#install-the-companion-helper) or keep using Ptyxis.

1. **Install the Linux helper.** On Ubuntu 26.04 (Intel/AMD 64-bit), follow the [APT setup instructions](docs/obs-apt.md#configure-apt) for the [`omp-tab-tether` package on Open Build Service](https://build.opensuse.org/package/show/home:klondikemarlen:omp-tab-tether/omp-tab-tether).
2. **Add Tab Tether to Firefox.** Open [OMP Tab Tether on Firefox Add-ons](https://addons.mozilla.org/firefox/addon/omp-tab-tether/). If the listing is unavailable, [load the temporary preview included with the helper](docs/linux-preview.md#pair-tabs-in-firefox). Snap and Flatpak Firefox need [an extra setup step](docs/linux-preview.md#install-the-companion-helper).
3. **Pair your first terminal.** For Tern, [install the window plugin](docs/linux-preview.md#pair-a-tern-pane) first. On a regular Firefox tab, choose **OMP Tab Tether → Pair a tab…**. Within 30 seconds, select a Ptyxis tab or run **Pair with Firefox** from the intended Tern pane. Reopen the popup to see your paired terminals.

See the [Linux guide](docs/linux-preview.md) to install from source, link more terminals, or remove a link. In Ptyxis, you can also [set up natural pairing](docs/linux-preview.md#let-matching-tabs-pair-automatically) with Oh My Pi.

## Why Firefox asks for permissions

Tab Tether uses these permissions to show the pull request or terminal you choose. It sends no data to the developer. Your tab-to-terminal links and local checkout information stay on your computer. Manual pairing makes no GitHub API requests.

- **`github.com` (required):** Tab Tether reads GitHub tab URLs to recognize pull request views and switch to the right open tab. It doesn’t read comments, drafts, or page contents.
- **`api.github.com` (optional):** If you enable natural pairing, Tab Tether sends GitHub the repository name and PR number without login credentials. The helper compares the public PR’s head repository, branch, and commit with your local checkout. Decline this permission to keep using manual pairing without API requests.
- **Native messaging:** Firefox talks to the Linux helper to select an already open terminal. Neither component reads terminal output or keystrokes.
- **Local storage:** Firefox remembers whether you enabled natural pairing. In 0.8.1, links last only until the add-on restarts. For later versions, see [which links survive an update](docs/linux-preview.md#pair-tabs-in-firefox).

## Project links

- [Sign a future Firefox release](docs/firefox-signing.md): maintainer workflow for the listed add-on.
- [Changelog](CHANGELOG.md)
- [Interactive popup wireframe](_Design/popup.html): open the HTML file locally to try the design without changing any pairs.

## Development checks

Run `make test` with system Python and Node.js. `make lint` checks Python with Ruff and JavaScript with Oxlint; put `ruff` (0.14.6) and `oxlint` (1.33.0) on `PATH`. Neither tool is installed by `install.py`.
