"""Bounded terminal evidence for reconnecting native-messaging clients."""

import fcntl
import json
import os
import stat
from contextlib import contextmanager, suppress
from pathlib import Path


STORE_DIRECTORY = "omp-tab-tether-pairings-v1"
RECORDS_FILE = "pairings.json"
STAGED_FILE = "pairings.tmp"
MAX_RECORDS = 128
MAX_RECORD_BYTES = 4096
MAX_STORE_BYTES = MAX_RECORDS * (MAX_RECORD_BYTES + 64) + 2
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def is_private(metadata, mode):
    return metadata.st_uid == os.getuid() and stat.S_IMODE(metadata.st_mode) == mode


class PairingStore:
    """Session-scoped records survive host exits, not a desktop replacement.

    Forget and endpoint-loss events remove records. A global oldest-write cap
    also reclaims records for sessions that ended without sending those events.
    """

    def __init__(self, scope):
        self.scope = scope

    def get(self, pairing_id):
        try:
            with self.open_directory() as directory:
                record = self.read(directory).get(pairing_id)
                if record is not None and record.get("scope") == self.scope:
                    return record.get("evidence")
        except OSError:
            pass

        return None

    def remember(self, pairing_id, evidence):
        record = {
            "scope": self.scope,
            "evidence": evidence,
        }
        if len(json.dumps(record)) > MAX_RECORD_BYTES:
            self.forget(pairing_id)
            return

        try:
            with self.open_directory(create=True) as directory:
                records = self.read(directory)
                records.pop(pairing_id, None)
                records[pairing_id] = record
                while len(records) > MAX_RECORDS:
                    del records[next(iter(records))]

                self.write(directory, records)
        except OSError:
            # Pairing in the current process does not require writable storage.
            self.forget(pairing_id)

    def forget(self, pairing_id):
        self.forget_matching(lambda candidate, _evidence: candidate == pairing_id)

    def replace(self, pairing_id, previous, evidence):
        """Do not let a late restore callback overwrite a forget or new record."""
        try:
            with self.open_directory() as directory:
                records = self.read(directory)
                record = records.get(pairing_id)
                if record is None or record.get("scope") != self.scope or record.get("evidence") != previous:
                    return False

                if evidence is None:
                    del records[pairing_id]
                else:
                    record["evidence"] = evidence

                self.write(directory, records)
                return True
        except OSError:
            return False

    def forget_matching(self, matches):
        try:
            with self.open_directory() as directory:
                records = self.read(directory)
                removed = [
                    pairing_id
                    for pairing_id, record in records.items()
                    if (
                        record.get("scope") == self.scope
                        and type(record.get("evidence")) is dict
                        and matches(pairing_id, record["evidence"])
                    )
                ]
                if removed:
                    for pairing_id in removed:
                        del records[pairing_id]

                    self.write(directory, records)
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

    def read(self, directory):
        try:
            entry = os.open(RECORDS_FILE, os.O_PATH | os.O_NOFOLLOW, dir_fd=directory)
        except FileNotFoundError:
            return {}

        try:
            metadata = os.fstat(entry)
            if (
                not stat.S_ISREG(metadata.st_mode)
                or metadata.st_nlink != 1
                or not is_private(metadata, 0o600)
                or metadata.st_size > MAX_STORE_BYTES
            ):
                raise OSError

            with open(f"/proc/self/fd/{entry}", "rb") as stream:
                payload = stream.read(MAX_STORE_BYTES + 1)
        finally:
            os.close(entry)

        try:
            if len(payload) <= MAX_STORE_BYTES:
                records = json.loads(payload)
                if (
                    type(records) is dict
                    and len(records) <= MAX_RECORDS
                    and all(type(record) is dict for record in records.values())
                ):
                    return records
        except (ValueError, RecursionError):
            pass

        return {}

    def write(self, directory, records):
        if not records:
            os.unlink(RECORDS_FILE, dir_fd=directory)
            return

        payload = json.dumps(records).encode("ascii")
        if len(payload) > MAX_STORE_BYTES:
            raise OSError

        with suppress(FileNotFoundError):
            os.unlink(STAGED_FILE, dir_fd=directory)
        staged = os.open(STAGED_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        try:
            with os.fdopen(staged, "wb") as stream:
                stream.write(payload)

            os.replace(STAGED_FILE, RECORDS_FILE, src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            with suppress(FileNotFoundError):
                os.unlink(STAGED_FILE, dir_fd=directory)
