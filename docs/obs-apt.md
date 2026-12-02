# Install Tab Tether on Ubuntu

Already using the working 0.3.0 preview? **You can keep using it.** Set up APT if you want Ubuntu to install the published package and offer future updates. You don’t need to replace Ptyxis or reload Firefox to set up the repository.

## Configure APT

**1. Add the source.** On Ubuntu 26.04 (Intel/AMD 64-bit), download [omp-tab-tether.sources](https://raw.githubusercontent.com/klondikemarlen/omp-tab-tether/main/omp-tab-tether.sources). It contains both the repository address and its public signing key. From the folder containing that file, run:

```bash
sudo install -m 0644 omp-tab-tether.sources /etc/apt/sources.list.d/
sudo apt-get update --error-on=any
apt-cache policy omp-tab-tether
```

For pairing across repeated visits, look for `Candidate: 0.5.0` (or newer) with `download.opensuse.org` under that version. If the update reports a signature error or the candidate comes from another archive, stop before installing.

**2. Install Tab Tether.** For a first install or an upgrade from the old PPA, run:

```bash
sudo apt install omp-tab-tether
```

**Already installed the same version from a local `.deb`?** Use `sudo apt reinstall omp-tab-tether` instead. If APT says it **“cannot be downloaded”**, return to step 1: `/var/lib/dpkg/status` alone means APT knows what’s installed, not where to fetch it. You don’t need to remove your working copy.

Check the installed version with `dpkg-query -W omp-tab-tether`. To connect Firefox, see [Pair tabs in Firefox](linux-preview.md#pair-tabs-in-firefox).

**Migrating from the PPA?** After the new package is installed, disable only `ppa:klondikemarlen/omp-tab-tether` in **Software & Updates → Other Software**. Refresh the package list and check `apt-cache policy omp-tab-tether` again. The OBS repository should still supply the candidate.

### Stop receiving updates

Remove `/etc/apt/sources.list.d/omp-tab-tether.sources`, then run `sudo apt update`. This leaves the package and Firefox settings in place. If you used the older two-file setup, you can also remove `/etc/apt/keyrings/omp-tab-tether-obs.gpg`. To uninstall the package too, see [Update or remove](linux-preview.md#update-or-remove).

## Publish a Reviewed Release

The permanent [OBS project](https://build.opensuse.org/project/show/home:klondikemarlen:omp-tab-tether) builds the `omp-tab-tether` source package for `xUbuntu_26.04` on an `x86_64` worker against `Ubuntu:26.04/universe`. The binary package is `Architecture: all`.

1. Use an authenticated `osc` login at `https://api.opensuse.org` with maintainer access to the dedicated project. For first-time provisioning only, load [`obs/project.xml`](../obs/project.xml) and [`obs/package.xml`](../obs/package.xml) with `osc -A https://api.opensuse.org meta prj home:klondikemarlen:omp-tab-tether -F obs/project.xml` and `osc -A https://api.opensuse.org meta pkg home:klondikemarlen:omp-tab-tether omp-tab-tether -F obs/package.xml`. Create a dedicated key only if `_keyinfo` does not yet return a project-specific key: `osc -A https://api.opensuse.org signkey --create home:klondikemarlen:omp-tab-tether`. Never use `--create` on an archive with an existing key; it replaces that key. Read back the project, source package, repository/worker, and key before first upload.
2. Resolve the exact reviewed, merged Git commit. Query the [published Launchpad binaries](https://api.launchpad.net/1.0/~klondikemarlen/+archive/ubuntu/omp-tab-tether?ws.op=getPublishedBinaries&binary_name=omp-tab-tether&exact_match=true&status=Published), following pagination if present, and use the greatest full Debian version for Resolute (`0.1.0+ppa1` at cutover). The proposed version must compare strictly greater with `dpkg --compare-versions`; also ensure it is greater than any already-published OBS release. Do not upload to the PPA.
3. Prepare the source with Git, Python 3.12+, `dpkg-dev`, and `xz-utils`:

   ```bash
   commit='FULL_REVIEWED_RELEASE_COMMIT'
   latest_ppa_version=0.1.0+ppa1
   version=$(git show "$commit:debian/changelog" | dpkg-parsechangelog -l- -SVersion)
   work=$(mktemp -d)
   python3 scripts/prepare_obs_source.py "$commit" "$latest_ppa_version" "$work/source"
   (cd "$work/source" && sha256sum --strict --check SHA256SUMS)
   ```

   The command builds from the named Git revision, verifies extraction with the `.dsc` checksums, and records the source commit and file hashes. The `3.0 (native)` `.dsc` references one `.tar.xz`. Upload both, not the checksum manifest or a locally built `.deb`.
4. Submit the verified files from an isolated OBS checkout. These commands use the same `work` and `version` as above:

   ```bash
   project=home:klondikemarlen:omp-tab-tether
   package=omp-tab-tether
   stem="${package}_${version##*:}"
   (
     set -euo pipefail
     cd "$work"
     osc -A https://api.opensuse.org checkout "$project" "$package"
     cd "$project/$package"
     cp "$work/source/$stem.dsc" "$work/source/$stem.tar.xz" .
     osc add "$stem.dsc" "$stem.tar.xz"
     osc status
   )
   ```

   For later releases, run `osc rm` on the exact superseded `.dsc` and tarball filenames from this checkout’s tracked sources. Check that `osc status` contains only the intended source changes. In the package checkout run `osc commit -m "Release $version from $commit"`. Confirm the remote source revision with `osc -A https://api.opensuse.org ls -v "$project" "$package"`, then wait for a successful build **and** publication in the project’s `xUbuntu_26.04` results. Use `osc -A https://api.opensuse.org results "$project" "$package"` or the project dashboard. A successful build does not prove that the archive serves the release.

### Verify the Published Binary

The [APT source](../omp-tab-tether.sources) embeds only this project's public key. To audit the published binary separately, confirm the expected fingerprint with `osc -A https://api.opensuse.org api /source/home:klondikemarlen:omp-tab-tether/_keyinfo`; the response must name this project, not its parent. The following checks the archive signature, package index and `.deb` in a disposable directory.

```bash
archive=https://download.opensuse.org/repositories/home:/klondikemarlen:/omp-tab-tether/xUbuntu_26.04/
work=$(mktemp -d)
version=0.5.0  # Set the exact release being verified.
(
  set -euo pipefail
  cd "$work"
  export GNUPGHOME="$work"
  curl -fsSL "${archive}Release.key" -o Release.key
  actual=$(gpg --batch --with-colons --show-keys Release.key |
    awk -F: '$1 == "pub" { primary = 1 } $1 == "fpr" && primary { print $10; primary = 0 }')
  test "$actual" = 8853AD21007718ED718B7667885C669A5BA30264
  gpg --batch --dearmor --output omp-tab-tether-obs.gpg Release.key
  curl -fsSL "${archive}InRelease" -o InRelease
  gpgv --keyring "$work/omp-tab-tether-obs.gpg" --output Release InRelease
  grep -Fx 'Origin: obs://build.opensuse.org/home:klondikemarlen:omp-tab-tether/xUbuntu_26.04' Release
  curl -fsSL "${archive}Packages" -o Packages
  index_hash=$(awk '/^SHA256:$/ { sha256 = 1; next } /^[^ ]/ { sha256 = 0 }
    sha256 && $3 == "Packages" { print $1 }' Release)
  printf '%s  Packages\n' "$index_hash" | sha256sum --strict --check -
  entry=$(awk -v version="$version" 'BEGIN { RS = ""; FS = "\n" }
    {
      delete field
      for (i = 1; i <= NF; i++) {
        separator = index($i, ": ")
        if (separator > 0) field[substr($i, 1, separator - 1)] = substr($i, separator + 2)
      }
    }
    field["Package"] == "omp-tab-tether" && field["Version"] == version && field["Architecture"] == "all" {
      print field["SHA256"], field["Filename"]
    }' Packages)
  [[ $entry =~ ^([[:xdigit:]]{64})[[:space:]]+([^[:space:]]+)$ ]]
  binary_hash=${BASH_REMATCH[1]}
  filename=${BASH_REMATCH[2]}
  curl -fsSL "${archive}${filename#./}" -o indexed.deb
  printf '%s  indexed.deb\n' "$binary_hash" | sha256sum --strict --check -
  test "$(dpkg-deb -f indexed.deb Package)" = omp-tab-tether
  test "$(dpkg-deb -f indexed.deb Version)" = "$version"
  test "$(dpkg-deb -f indexed.deb Architecture)" = all
)
```

### Exercise PPA Migration in Disposable Ubuntu

Use a disposable Ubuntu 26.04 amd64 environment, not the workstation. For the installed Firefox/Ptyxis smoke check use a disposable graphical session with both applications and a fresh Firefox profile.

In the disposable shell, set `version=0.5.0` (or the exact reviewed release you are verifying). Before upgrading, confirm APT offers that version from the OBS repository.

1. Before adding OBS, set up the legacy PPA with its own `Signed-By` keyring. Obtain the full `signing_key_fingerprint` from the [Launchpad PPA API](https://api.launchpad.net/1.0/~klondikemarlen/+archive/ubuntu/omp-tab-tether), verify it against the key downloaded from `https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x<FINGERPRINT>`, and dearmor it into `/etc/apt/keyrings/omp-tab-tether-ppa.gpg`. Use `Types: deb`, `URIs: https://ppa.launchpadcontent.net/klondikemarlen/omp-tab-tether/ubuntu/`, `Suites: resolute`, `Components: main`, and `Signed-By: /etc/apt/keyrings/omp-tab-tether-ppa.gpg` in a separate `.sources` file. Refresh and confirm `apt-cache policy omp-tab-tether` lists PPA origin and version `0.1.0+ppa1`, then install that exact version using `sudo apt-get install omp-tab-tether=0.1.0+ppa1`.
2. Follow [Configure APT](#configure-apt) with the PPA still enabled. Record the installed version, candidate version and candidate OBS URL. Upgrade in place and verify `dpkg-query -W -f='${Version} ${Architecture}\n' omp-tab-tether` reports the intended version and `all`; then disable just the PPA. Refresh and query the candidate again. Remove with `sudo apt-get remove omp-tab-tether`, then clear the disposable download cache with `sudo apt-get clean`. Reinstall with `sudo apt-get install --no-install-recommends "omp-tab-tether=$version"`; confirm that APT downloads it from OBS and query the installed version again. Run [Verify the Published Binary](#verify-the-published-binary) for that version.
3. Start a fresh host process from the path in the installed `/usr/lib/mozilla/native-messaging-hosts/org.omp.tab_tether.json`; in the disposable graphical session, `/usr/lib/omp-tab-tether/tab_tether.py </dev/null` must exit successfully. In fresh Firefox, load `/usr/share/omp-tab-tether/tab-tether.xpi` manually via `about:debugging`, following the [Linux preview instructions](linux-preview.md). Exercise a paired switch and verify the counterpart with the packaged host and add-on, not files in the checkout.
4. Unload the temporary add-on, then `sudo apt-get purge omp-tab-tether`. Check the host, native manifest, and packaged XPI paths above are gone. APT does not remove any separate Firefox copy or portal permission. Tear down the disposable environment after recording the results.
