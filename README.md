# OMP Tab Tether

Pair a Firefox tab with a Ptyxis tab or Tern pane. Selecting one can show the other without moving keyboard focus.

## Get started with Ptyxis

You need desktop Firefox 142 or later and Ptyxis on the same Linux desktop. GNOME on Wayland is the tested setup. Manual pairing doesn’t require Oh My Pi.

1. **Install the Linux helper.** On Ubuntu 26.04 (Intel/AMD 64-bit), follow the [APT setup instructions](docs/obs-apt.md#configure-apt) for the [`omp-tab-tether` package on Open Build Service](https://build.opensuse.org/package/show/home:klondikemarlen:omp-tab-tether/omp-tab-tether).
2. **Add Tab Tether to Firefox.** Open [OMP Tab Tether on Firefox Add-ons](https://addons.mozilla.org/firefox/addon/omp-tab-tether/). If the listing is unavailable, [load the temporary preview included with the helper](docs/linux-preview.md#pair-tabs-in-firefox). Snap and Flatpak Firefox need [an extra setup step](docs/linux-preview.md#install-the-companion-helper).
3. **Pair your first terminal.** On a regular Firefox tab, choose **OMP Tab Tether → Pair a tab…**, then select the Ptyxis tab within 30 seconds. Reopen the popup to see your paired terminals.

See the [Linux guide](docs/linux-preview.md) to install from source, link more terminals, or remove a link. Check the version in Firefox’s Add-ons Manager before setting up optional PR matching:

- **0.14.0:** [Natural pairing](https://github.com/klondikemarlen/omp-tab-tether/blob/03332afd1a8add2acca382b082875f7cf3e80963/docs/linux-preview.md#let-matching-tabs-pair-automatically) can link matching tabs automatically.
- **0.15.0:** With the matching helper and OMP plugin, [Suggestions](docs/linux-preview.md#choose-a-suggested-terminal) lists local matches. You choose every pair.

## Why Firefox asks for permissions

Tab Tether sends no data to the developer. Manual pairing makes no GitHub API requests.

- **`github.com`:** Recognize pull request URLs. In 0.14.0, checking a related issue also reads its PR links locally. In 0.15.0, [Suggestions](docs/linux-preview.md#what-crosses-the-boundary) uses the URL without reading the page.
- **`api.github.com` (optional in 0.14.0):** Natural pairing can send GitHub the repository name and PR number without credentials to check a public PR. Version 0.15.0 removes this permission and lookup.
- **Native messaging:** Talk to the Linux helper to identify and select terminals.
- **Sessions and storage:** Remember your pairing preference and [keep verified pairings during an add-on update](docs/linux-preview.md#pair-tabs-in-firefox).

## Project links

- [Sign a future Firefox release](docs/firefox-signing.md): maintainer workflow for the listed add-on.
- [Changelog](CHANGELOG.md)
- [Interactive popup wireframe](_Design/popup.html): open the HTML file locally to try the design without changing any pairs.

## Development checks

Run `make test` with system Python and Node.js. `make lint` checks Python with Ruff and JavaScript with Oxlint; put `ruff` (0.14.6) and `oxlint` (1.33.0) on `PATH`. Neither tool is installed by `install.py`.
