# OMP Tab Tether

Pair a Firefox tab with a Ptyxis tab or Tern pane. Selecting one can show the other without moving keyboard focus. You choose every pair.

## Get started with Ptyxis

You need desktop Firefox 142 or later and Ptyxis on the same Linux desktop. GNOME on Wayland is the tested setup. Manual pairing doesn’t require Oh My Pi.

1. **Install the Linux helper.** On Ubuntu 26.04 (Intel/AMD 64-bit), follow the [APT setup instructions](docs/obs-apt.md#configure-apt) for the [`omp-tab-tether` package on Open Build Service](https://build.opensuse.org/package/show/home:klondikemarlen:omp-tab-tether/omp-tab-tether).
2. **Add Tab Tether to Firefox.** Open [OMP Tab Tether on Firefox Add-ons](https://addons.mozilla.org/firefox/addon/omp-tab-tether/). If the listing is unavailable, [load the temporary preview included with the helper](docs/linux-preview.md#pair-tabs-in-firefox). Snap and Flatpak Firefox need [an extra setup step](docs/linux-preview.md#install-the-companion-helper).
3. **Pair your first terminal.** On a regular Firefox tab, choose **OMP Tab Tether → Pair a tab…**, then select the Ptyxis tab within 30 seconds. Reopen the popup to see your paired terminals.

See the [Linux guide](docs/linux-preview.md) to install from source, link more terminals, or remove a link. For GitHub pull requests, you can also [choose from suggested Ptyxis tabs](docs/linux-preview.md#choose-a-suggested-terminal) running Oh My Pi.

## Why Firefox asks for permissions

Tab Tether sends no data to the developer. Pairing and suggestions run locally, without GitHub API requests or page reads.

- **`github.com`:** Recognize PR URLs for optional suggestions and verify links from earlier versions. See [what the helper receives](docs/linux-preview.md#what-crosses-the-boundary).
- **Native messaging:** Talk to the Linux helper to identify and select terminals.
- **Sessions and storage:** Remember your Suggestions setting and [keep verified pairings during an add-on update](docs/linux-preview.md#pair-tabs-in-firefox).

## Project links

- [Sign a future Firefox release](docs/firefox-signing.md): maintainer workflow for the listed add-on.
- [Changelog](CHANGELOG.md)
- [Interactive popup wireframe](_Design/popup.html): open the HTML file locally to try the design without changing any pairs.

## Development checks

Run `make test` with system Python and Node.js. `make lint` checks Python with Ruff and JavaScript with Oxlint; put `ruff` (0.14.6) and `oxlint` (1.33.0) on `PATH`. Neither tool is installed by `install.py`.
