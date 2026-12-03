# OMP Tab Tether

Switch to a linked Ptyxis terminal tab on Linux and Firefox shows its GitHub pull request. If you’re already reviewing a commit from that pull request, Firefox leaves it on screen. Your keyboard focus stays where you put it.

**The Firefox add-on needs a companion helper on the same Linux desktop.** On Ubuntu 26.04, [install the `omp-tab-tether` package from the project’s Open Build Service (OBS) APT repository](docs/obs-apt.md#configure-apt). The old Launchpad PPA is not the current package source.

- [Set up Firefox and link your first terminal](docs/linux-preview.md). Manual pairing does not require Oh My Pi or the Send Context plugin.
- [Sign a future Firefox release](docs/firefox-signing.md): maintainer workflow for the listed add-on.
- [Changelog](CHANGELOG.md)

## Development checks

Run `make test` with system Python and Node.js. `make lint` checks Python with Ruff and JavaScript with Oxlint; put `ruff` (0.14.6) and `oxlint` (1.33.0) on `PATH`. Neither tool is installed by `install.py`.
