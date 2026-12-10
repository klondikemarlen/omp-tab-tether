"""Bounded terminal evidence for reconnecting native-messaging clients."""

import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import time
import uuid
from contextlib import contextmanager, suppress
from pathlib import Path


STORE_DIRECTORY = "omp-tab-tether-pairings-v1"
_RECORD_NAME = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json")
_STAGED_FILE = "pairing.tmp"
MAX_RECORD_BYTES = 4096
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_PROC_ROOT = Path("/proc")
_ANONYMOUS_PIPE = re.compile(r"pipe:\[[0-9]+\]")
_FIREFOX_EXECUTABLES = {"firefox", "firefox-bin", "firefox-esr"}
_BROWSER_INSPECTION_SECONDS = 0.15
_MAX_PROCESS_ENTRIES = 4096
_MAX_BROWSER_DESCRIPTORS = 4096


class _IncompleteBrowserInspection(Exception):
    pass


def browser_session(stdin_fd, stdout_fd):
    """Identify the live Firefox process on this native messaging connection."""
    if sys.platform != "linux":
        return None

    try:
        stdin_pipe = os.readlink(_PROC_ROOT / "self/fd" / str(stdin_fd))
        stdout_pipe = os.readlink(_PROC_ROOT / "self/fd" / str(stdout_fd))
        if stdin_pipe == stdout_pipe or not all(
            _ANONYMOUS_PIPE.fullmatch(pipe) for pipe in (stdin_pipe, stdout_pipe)
        ):
            return None

        deadline = time.monotonic() + _BROWSER_INSPECTION_SECONDS
        pipes = {stdin_pipe, stdout_pipe}
        owner = _find_browser_pipe_owner(pipes, os.getuid(), deadline)
        if owner is None:
            return None

        process, start_ticks, descriptors = owner
        boot_id = uuid.UUID((_PROC_ROOT / "sys/kernel/random/boot_id").read_text(encoding="ascii").strip())
        if not _still_owns_browser_pipes(process, start_ticks, descriptors, deadline):
            return None
    except (OSError, ValueError, _IncompleteBrowserInspection):
        return None

    identity = f"omp-tab-tether:firefox:{boot_id.hex}:{process.name}:{start_ticks}"
    return hashlib.sha256(identity.encode("ascii")).hexdigest()


def _find_browser_pipe_owner(pipes, uid, deadline):
    parent = _PROC_ROOT / str(os.getppid())
    try:
        if parent.stat().st_uid == uid and _is_firefox_candidate(parent):
            owner = _browser_pipe_owner(parent, pipes, deadline)
            if owner is not None:
                return owner
    except (FileNotFoundError, ProcessLookupError):
        pass

    # A native messaging proxy or wrapper need not hold either browser pipe.
    owner = None
    with os.scandir(_PROC_ROOT) as processes:
        for index, entry in enumerate(processes):
            _check_browser_inspection_budget(index, _MAX_PROCESS_ENTRIES, deadline)
            if not entry.name.isascii() or not entry.name.isdecimal():
                continue

            process = Path(entry.path)
            try:
                if entry.stat(follow_symlinks=False).st_uid != uid or not _is_firefox_candidate(process):
                    continue

                candidate = _browser_pipe_owner(process, pipes, deadline)
            except (FileNotFoundError, ProcessLookupError):
                continue

            if candidate is None:
                continue
            if owner is not None:
                return None

            owner = candidate

    return owner


def _is_firefox_candidate(process):
    try:
        executable = os.readlink(process / "exe")
    except PermissionError:
        # An inaccessible Firefox could still be a second owner.
        with (process / "comm").open(encoding="ascii", errors="replace") as stream:
            if stream.read(16).strip() in _FIREFOX_EXECUTABLES:
                raise
        return False

    return os.path.basename(executable.removesuffix(" (deleted)")) in _FIREFOX_EXECUTABLES


def _browser_pipe_owner(process, pipes, deadline):
    start_ticks = _process_start_ticks(process)
    if start_ticks is None:
        return None

    descriptors = {}
    with os.scandir(process / "fd") as entries:
        for index, entry in enumerate(entries):
            _check_browser_inspection_budget(index, _MAX_BROWSER_DESCRIPTORS, deadline)
            try:
                pipe = os.readlink(entry.path)
            except FileNotFoundError:
                continue

            if pipe not in pipes:
                continue

            descriptors[pipe] = entry.path
            if descriptors.keys() == pipes:
                if _process_start_ticks(process) == start_ticks:
                    return process, start_ticks, descriptors
                return None

    return None


def _still_owns_browser_pipes(process, start_ticks, descriptors, deadline):
    if process.stat().st_uid != os.getuid() or not _is_firefox_candidate(process):
        return False
    if any(os.readlink(path) != pipe for pipe, path in descriptors.items()):
        return False

    return _process_start_ticks(process) == start_ticks and time.monotonic() < deadline


def _process_start_ticks(process):
    with (process / "stat").open("rb") as stream:
        fields = stream.read(4096).rsplit(b")", 1)[-1].split()

    # Fields 3 (state) and 22 (starttime) follow the parenthesized command name.
    if len(fields) <= 19 or fields[0] in (b"Z", b"X", b"x") or not fields[19].isdigit():
        return None

    return int(fields[19])


def _check_browser_inspection_budget(index, limit, deadline):
    if index >= limit or time.monotonic() >= deadline:
        raise _IncompleteBrowserInspection


def is_private(metadata, mode):
    return metadata.st_uid == os.getuid() and stat.S_IMODE(metadata.st_mode) == mode


def _record_name(pairing_id):
    name = f"{pairing_id}.json"
    if _RECORD_NAME.fullmatch(name) is None:
        raise OSError

    return name


class PairingStore:
    """Session-scoped records survive host exits, not a desktop replacement.

    Forget and endpoint-loss events remove records without evicting live peers.
    """

    def __init__(self, scope):
        self.scope = scope

    def get(self, pairing_id):
        try:
            name = _record_name(pairing_id)
            with self.open_directory() as directory:
                return self._read_evidence(directory, name)
        except OSError:
            pass

        return None

    def remember(self, pairing_id, evidence):
        try:
            name = _record_name(pairing_id)
            with self.open_directory(create=True) as directory:
                try:
                    self._write_evidence(directory, name, evidence)
                except OSError:
                    # If the new evidence cannot be stored, do not leave older evidence for this id.
                    self._forget(directory, name)
        except OSError:
            # Pairing in the current process does not require writable storage.
            pass

    def forget(self, pairing_id):
        try:
            name = _record_name(pairing_id)
            with self.open_directory() as directory:
                self._forget(directory, name)
        except OSError:
            pass

    def _forget(self, directory, name):
        if self._read_evidence(directory, name) is not None:
            os.unlink(name, dir_fd=directory)

    def replace(self, pairing_id, previous, evidence):
        """Do not let a late restore callback overwrite a forget or new record."""
        try:
            name = _record_name(pairing_id)
            with self.open_directory() as directory:
                current = self._read_evidence(directory, name)
                if current is None or current != previous:
                    return False

                if evidence is None:
                    os.unlink(name, dir_fd=directory)
                else:
                    self._write_evidence(directory, name, evidence)

                return True
        except OSError:
            return False

    def forget_matching(self, matches):
        try:
            with self.open_directory() as directory:
                with os.scandir(directory) as entries:
                    for entry in entries:
                        name_match = _RECORD_NAME.fullmatch(entry.name)
                        if name_match is None:
                            continue

                        evidence = self._read_evidence(directory, entry.name)
                        if evidence is not None and matches(name_match[1], evidence):
                            with suppress(OSError):
                                os.unlink(entry.name, dir_fd=directory)
        except OSError:
            # Missing storage is normal before the first successful pairing.
            pass

    @contextmanager
    def open_directory(self, *, create=False):
        runtime = Path(os.environ.get("XDG_RUNTIME_DIR", ""))
        if not self.scope or not runtime.is_absolute() or ".." in runtime.parts:
            raise OSError

        runtime_fd = os.open(runtime, DIRECTORY_FLAGS)
        try:
            if not is_private(os.fstat(runtime_fd), 0o700):
                raise OSError
            if create:
                with suppress(FileExistsError):
                    os.mkdir(STORE_DIRECTORY, 0o700, dir_fd=runtime_fd)

            directory = os.open(STORE_DIRECTORY, DIRECTORY_FLAGS, dir_fd=runtime_fd)
            try:
                if not is_private(os.fstat(directory), 0o700):
                    raise OSError

                fcntl.flock(directory, fcntl.LOCK_EX)
                yield directory
            finally:
                os.close(directory)
        finally:
            os.close(runtime_fd)

    def _read_evidence(self, directory, name):
        try:
            entry = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=directory)
            try:
                metadata = os.fstat(entry)
                if (
                    not stat.S_ISREG(metadata.st_mode)
                    or metadata.st_nlink != 1
                    or not is_private(metadata, 0o600)
                    or metadata.st_size > MAX_RECORD_BYTES
                ):
                    return None

                with open(f"/proc/self/fd/{entry}", "rb") as stream:
                    payload = stream.read(MAX_RECORD_BYTES + 1)
            finally:
                os.close(entry)

            if len(payload) > MAX_RECORD_BYTES:
                return None

            record = json.loads(payload)
            if type(record) is dict and record.get("scope") == self.scope:
                evidence = record.get("evidence")
                if type(evidence) is dict:
                    return evidence
        except (OSError, ValueError, RecursionError):
            pass

        return None

    def _write_evidence(self, directory, name, evidence):
        record = {
            "scope": self.scope,
            "evidence": evidence,
        }
        payload = json.dumps(record).encode("ascii")
        if len(payload) > MAX_RECORD_BYTES:
            raise OSError

        with suppress(FileNotFoundError):
            os.unlink(_STAGED_FILE, dir_fd=directory)
        staged = os.open(_STAGED_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        try:
            with os.fdopen(staged, "wb") as stream:
                stream.write(payload)

            os.replace(_STAGED_FILE, name, src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            with suppress(FileNotFoundError):
                os.unlink(_STAGED_FILE, dir_fd=directory)
