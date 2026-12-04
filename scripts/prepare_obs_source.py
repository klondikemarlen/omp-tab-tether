"""Prepare the unsigned Debian source pair for OBS from a reviewed Git commit."""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path


REPOSITORY = Path(__file__).resolve().parents[1]
PACKAGE = "omp-tab-tether"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit", help="Full reviewed release commit SHA")
    parser.add_argument("latest_ppa_version", help="Newest published Debian version in the Resolute PPA")
    parser.add_argument("output", type=Path, help="New directory for the .dsc, tarball and checksum manifest")
    args = parser.parse_args()

    try:
        prepare_sources(args.commit, args.latest_ppa_version, args.output.resolve())
    except (OSError, ValueError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"OBS source preparation: {error}\n")


def prepare_sources(commit, latest_ppa_version, output):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Use the full reviewed release commit SHA.")

    resolved = subprocess.check_output(
        ["git", "rev-parse", "--verify", f"{commit}^{{commit}}"], cwd=REPOSITORY, text=True
    ).strip()
    if resolved != commit:
        raise ValueError("The SHA must identify a commit, not a tag object.")
    if output.exists():
        raise ValueError(f"Output directory already exists: {output}")

    with tempfile.TemporaryDirectory(prefix="tab-tether-obs-") as temp_dir:
        workspace = Path(temp_dir)
        source = workspace / PACKAGE
        source.mkdir()
        with subprocess.Popen(["git", "archive", commit], cwd=REPOSITORY, stdout=subprocess.PIPE) as archive:
            with archive.stdout, tarfile.open(fileobj=archive.stdout, mode="r|") as tar:
                tar.extractall(source, filter="data")
            if archive.wait() != 0:
                raise ValueError(f"Could not archive {commit}.")

        changelog = subprocess.check_output(["dpkg-parsechangelog"], cwd=source, text=True)
        fields = dict(line.split(": ", 1) for line in changelog.splitlines() if ": " in line and not line[0].isspace())
        if fields.get("Source") != PACKAGE or fields.get("Distribution") != "resolute":
            raise ValueError(f"Expected a Resolute changelog for {PACKAGE}.")

        version = fields["Version"]
        for manifest in ("extension/manifest.json", "package.json"):
            manifest_version = json.loads((source / manifest).read_text())["version"]
            if manifest_version != version:
                raise ValueError(f"{manifest} version {manifest_version} must match Debian version {version}.")

        if subprocess.run(["dpkg", "--validate-version", latest_ppa_version]).returncode != 0:
            raise ValueError(f"Invalid PPA version: {latest_ppa_version!r}.")
        if subprocess.run(["dpkg", "--compare-versions", version, "gt", latest_ppa_version]).returncode != 0:
            raise ValueError(f"{version} must be newer than PPA version {latest_ppa_version}.")

        subprocess.run(["dpkg-source", "-Zxz", "-b", source.name], cwd=workspace, check=True)
        stem = f"{PACKAGE}_{version.split(':', 1)[-1]}"
        dsc = workspace / f"{stem}.dsc"
        tarball = workspace / f"{stem}.tar.xz"
        subprocess.run(
            ["dpkg-source", "--require-strong-checksums", "-x", dsc, workspace / "verified"], check=True
        )

        output.mkdir()
        with (output / "SHA256SUMS").open("x", encoding="ascii") as manifest:
            manifest.write(f"# reviewed-source-commit: {commit}\n")
            for file in (dsc, tarball):
                with file.open("rb") as artifact:
                    digest = hashlib.file_digest(artifact, "sha256").hexdigest()
                manifest.write(f"{digest}  {file.name}\n")
                shutil.move(file, output / file.name)

    print(f"Prepared {PACKAGE} {version} from {commit} in {output}")


if __name__ == "__main__":
    main()
