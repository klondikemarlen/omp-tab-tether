# OMP Tab Tether

Link Firefox tabs to Ptyxis terminals on Linux. Your PR and localhost preview can share a terminal, and a Firefox tab can follow both your editor and test terminals. Selecting either side shows a linked tab in the other app without moving keyboard focus.

## Get started

You need desktop Firefox 142 or later and Ptyxis on the same Linux desktop. GNOME on Wayland is the tested setup. Manual pairing doesn’t require Oh My Pi.

1. **Install the Linux helper.** On Ubuntu 26.04 (Intel/AMD 64-bit), follow the [APT setup instructions](docs/obs-apt.md#configure-apt) for the [`omp-tab-tether` package on Open Build Service](https://build.opensuse.org/package/show/home:klondikemarlen:omp-tab-tether/omp-tab-tether).
2. **Add Tab Tether to Firefox.** Open [OMP Tab Tether on Firefox Add-ons](https://addons.mozilla.org/firefox/addon/omp-tab-tether/). If the listing is unavailable, [load the temporary preview included with the helper](docs/linux-preview.md#pair-tabs-in-firefox). Snap and Flatpak Firefox need [an extra setup step](docs/linux-preview.md#install-the-companion-helper).
3. **Link your first terminal.** Open the Firefox tab you want to link, choose **OMP Tab Tether → Pair with terminal** from the Extensions menu, then select the Ptyxis tab within 30 seconds. Repeat from another Firefox tab to share that terminal, or choose **Add another terminal** on the first tab.

See the [Linux guide](docs/linux-preview.md) to install from source, link more terminals, or remove a link. If you start Oh My Pi on `main` and move into a PR worktree, [set up natural pairing for that workflow](docs/linux-preview.md#let-matching-tabs-pair-automatically).

## Why Firefox asks for permissions

Tab Tether uses these permissions to show the pull request or terminal you choose. It sends no data to the developer. Your tab-to-terminal links and local checkout information stay on your computer. Manual pairing makes no GitHub API requests.

- **`github.com` (required):** Tab Tether reads GitHub tab URLs to recognize pull request views and switch to the right open tab. It doesn’t read comments, drafts, or page contents.
- **`api.github.com` (optional):** If you enable natural pairing, Tab Tether sends GitHub the repository name and PR number without login credentials. The helper compares the public PR’s head repository, branch, and commit with your local checkout. Decline this permission to keep using manual pairing without API requests.
- **Native messaging and storage:** Native messaging connects Firefox to the local helper that selects the Ptyxis tab. Local storage remembers whether you enabled natural pairing. Neither requires access to terminal output or keystrokes.

## Project links

- [Sign a future Firefox release](docs/firefox-signing.md): maintainer workflow for the listed add-on.
- [Changelog](CHANGELOG.md)

## Development checks

Run `make test` with system Python and Node.js. `make lint` checks Python with Ruff and JavaScript with Oxlint; put `ruff` (0.14.6) and `oxlint` (1.33.0) on `PATH`. Neither tool is installed by `install.py`.
