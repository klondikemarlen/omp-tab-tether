# Ubuntu APT releases on OBS

The source and binary package are both `omp-tab-tether`. The permanent [OBS project](https://build.opensuse.org/project/show/home:klondikemarlen:omp-tab-tether) builds `xUbuntu_26.04` on `x86_64` against `Ubuntu:26.04/universe`. The supported APT target is Ubuntu 26.04 (Resolute) amd64. The Debian binary is `Architecture: all`; the OBS build worker and initial client support do not change the binary architecture.

## Configure APT

Use [`omp-tab-tether.sources`](../omp-tab-tether.sources) from a reviewed release. It names only the permanent archive and pins both a dedicated keyring and the full signing fingerprint. The fingerprint `8853AD21007718ED718B7667885C669A5BA30264` comes from the project’s authenticated OBS control plane, not the archive mirror. Maintainers can confirm it with `osc -A https://api.opensuse.org api /source/home:klondikemarlen:omp-tab-tether/_keyinfo`; the returned `keyinfo` project must be `home:klondikemarlen:omp-tab-tether`, not its parent.

From the release checkout, in Bash with `curl`, `gpg`, and `gpgv` installed:

```bash
repo=$PWD
archive=https://download.opensuse.org/repositories/home:/klondikemarlen:/omp-tab-tether/xUbuntu_26.04/
fingerprint=8853AD21007718ED718B7667885C669A5BA30264
work=$(mktemp -d)
(
  set -euo pipefail
  cd "$work"
  export GNUPGHOME="$work"
  curl -fsSL "${archive}Release.key" -o Release.key
  actual=$(gpg --batch --with-colons --show-keys Release.key |
    awk -F: '$1 == "pub" { primary = 1 } $1 == "fpr" && primary { print $10; primary = 0 }')
  test "$actual" = "$fingerprint"
  gpg --batch --dearmor --output omp-tab-tether-obs.gpg Release.key
  curl -fsSL "${archive}InRelease" -o InRelease
  gpgv --keyring "$work/omp-tab-tether-obs.gpg" --output Release InRelease
  grep -Fx 'Origin: obs://build.opensuse.org/home:klondikemarlen:omp-tab-tether/xUbuntu_26.04' Release
  sudo install -d -m 0755 /etc/apt/keyrings
  sudo install -m 0644 omp-tab-tether-obs.gpg /etc/apt/keyrings/omp-tab-tether-obs.gpg
  sudo install -m 0644 "$repo/omp-tab-tether.sources" /etc/apt/sources.list.d/omp-tab-tether.sources
  sudo apt-get -o APT::Update::Error-Mode=any update
  apt-cache policy omp-tab-tether
)
```

Stop on any error. Before installing or upgrading, `apt-cache policy` must show the intended release (at cutover, `0.3.0`) as the candidate and list the permanent OBS URL as the only archive for that version. An existing PPA user should leave the PPA enabled during this check and upgrade in place with `sudo apt-get install omp-tab-tether`. Confirm the installed version with `dpkg-query -W omp-tab-tether`. Once the OBS origin and installed version are verified, disable only the `ppa:klondikemarlen/omp-tab-tether` source: add `Enabled: no` to its deb822 stanza, or comment out its entry in a legacy `.list` file. Refresh APT and confirm OBS is still the candidate. Do not disable unrelated sources; the old PPA remains available and gets no new uploads.

If you already installed a local preview `.deb` with the same version as the OBS candidate, use `sudo apt-get install --reinstall omp-tab-tether` after checking the origin above. A normal upgrade leaves the locally built copy installed.

To stop receiving OBS updates, remove `/etc/apt/sources.list.d/omp-tab-tether.sources` and `/etc/apt/keyrings/omp-tab-tether-obs.gpg`, then refresh APT. This does not uninstall the package. Firefox add-on activation and portal permissions are not managed by APT.

## Publish a Reviewed Release

1. Use an authenticated `osc` login at `https://api.opensuse.org` with maintainer access to the dedicated project. For first-time provisioning only, load [`obs/project.xml`](../obs/project.xml) and [`obs/package.xml`](../obs/package.xml) with `osc -A https://api.opensuse.org meta prj home:klondikemarlen:omp-tab-tether -F obs/project.xml` and `osc -A https://api.opensuse.org meta pkg home:klondikemarlen:omp-tab-tether omp-tab-tether -F obs/package.xml`. Create a dedicated key only if `_keyinfo` does not yet return a project-specific key: `osc -A https://api.opensuse.org signkey --create home:klondikemarlen:omp-tab-tether`. Never use `--create` on an archive with an existing key; it replaces that key. Read back the project, source package, repository/worker, and key before first upload.
2. Resolve the exact reviewed, merged Git commit. Query the [published Launchpad binaries](https://api.launchpad.net/1.0/~klondikemarlen/+archive/ubuntu/omp-tab-tether?ws.op=getPublishedBinaries&binary_name=omp-tab-tether&exact_match=true&status=Published), following pagination if present, and use the greatest full Debian version for Resolute (`0.1.0+ppa1` at cutover). The proposed version must compare strictly greater with `dpkg --compare-versions`; also ensure it is greater than any already-published OBS release. Do not upload to the PPA.
3. Prepare the source with Git, Python 3.12+, `dpkg-dev`, and `xz-utils`:

   ```bash
   commit='FULL_REVIEWED_RELEASE_COMMIT'
   latest_ppa_version=0.1.0+ppa1
   version=0.3.0  # Use the full version from the reviewed debian/changelog.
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

Use the same disposable `work` directory as in [Configure APT](#configure-apt), with its `Release` extracted from the verified `InRelease`. Confirm the `Packages` SHA256 against that signed metadata before reading the package stanza. Then verify the indexed file hash and independently query the `.deb` metadata:

```bash
version=0.3.0  # Set the exact release being verified.
(
  set -euo pipefail
  cd "$work"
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

1. Before adding OBS, set up the legacy PPA with its own `Signed-By` keyring. Obtain the full `signing_key_fingerprint` from the [Launchpad PPA API](https://api.launchpad.net/1.0/~klondikemarlen/+archive/ubuntu/omp-tab-tether), verify it against the key downloaded from `https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x<FINGERPRINT>`, and dearmor it into `/etc/apt/keyrings/omp-tab-tether-ppa.gpg`. Use `Types: deb`, `URIs: https://ppa.launchpadcontent.net/klondikemarlen/omp-tab-tether/ubuntu/`, `Suites: resolute`, `Components: main`, and `Signed-By: /etc/apt/keyrings/omp-tab-tether-ppa.gpg` in a separate `.sources` file. Refresh and confirm `apt-cache policy omp-tab-tether` lists PPA origin and version `0.1.0+ppa1`, then install that exact version using `sudo apt-get install omp-tab-tether=0.1.0+ppa1`.
2. Follow [Configure APT](#configure-apt) with the PPA still enabled. Record the observed pre-upgrade installed version, candidate version, and candidate OBS URL. Upgrade in place and verify `dpkg-query -W -f='${Version} ${Architecture}\n' omp-tab-tether` reports `0.3.0 all`; then disable just the PPA. Refresh and query the candidate again. Remove with `sudo apt-get remove omp-tab-tether`, then clear the disposable environment's download cache with `sudo apt-get clean`. Reinstall with `sudo apt-get install --no-install-recommends omp-tab-tether=0.3.0`; confirm that APT downloads it from OBS and query the installed version again. Run [Verify the Published Binary](#verify-the-published-binary) for that version.
3. Start a fresh host process from the path in the installed `/usr/lib/mozilla/native-messaging-hosts/org.omp.tab_tether.json`; in the disposable graphical session, `/usr/lib/omp-tab-tether/tab_tether.py </dev/null` must exit successfully. In fresh Firefox, load `/usr/share/omp-tab-tether/tab-tether.xpi` manually via `about:debugging`, following the [Linux preview instructions](linux-preview.md). Exercise a paired switch and verify the counterpart with the packaged host and add-on, not files in the checkout.
4. Unload the temporary add-on, then `sudo apt-get purge omp-tab-tether`. Check the host, native manifest, and packaged XPI paths above are gone. APT does not remove any separate Firefox copy or portal permission. Tear down the disposable environment after recording the results.
