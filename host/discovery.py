"""Verify local OMP focus evidence, review claims, and legacy checkout bindings."""

import json
import os
import re
import selectors
import socket
import stat
import struct
import subprocess
import time
from collections import Counter
from collections.abc import Iterable, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path


# The private registration format and ownership checks are shared with omp/focus-registration.js.
REGISTRY_NAME = "omp-tab-tether-focus-v1"
REGISTRATION_NAME = re.compile(r"([0-9a-f]{32})\.json")
DECIMAL = re.compile(r"(?:0|[1-9][0-9]{0,19})")
PROC_ROOT = Path("/proc")
MAX_DIRECTORY_ENTRIES = 512
MAX_REGISTRATION_BYTES = 512
MAX_MATCH_SECONDS = 1
MAX_REVIEW_CLAIM_SECONDS = 0.2
MAX_REVIEW_CLAIM_BYTES = 256
MAX_FOCUS_ARM_SECONDS = 0.2
MAX_SINGLE_FOCUS_ARM_SECONDS = 0.025
MAX_WORKTREE_PATH_BYTES = 4095
MAX_WORKTREE_RESPONSE_BYTES = MAX_WORKTREE_PATH_BYTES * 6 + 2
PEER_CREDENTIALS = struct.Struct("iII")
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
MAX_GIT_OUTPUT = 64 * 1024
GIT_ENV = {
    "PATH": "/usr/bin:/bin",
    "LC_ALL": "C",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_OPTIONAL_LOCKS": "0",
    "GIT_NO_LAZY_FETCH": "1",
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_ALLOW_PROTOCOL": "",
}
OWNER_REPO = r"[a-z0-9-]+/[a-z0-9_.-]+"
HEAD_REPO = re.compile(OWNER_REPO, re.ASCII | re.IGNORECASE)
GITHUB_REMOTE = re.compile(
    rb"(?:https://github\.com/|ssh://(?:git@)?github\.com/|git@github\.com:)"
    rb"([a-z0-9-]+/[a-z0-9_.-]+)",
    re.IGNORECASE,
)
HEAD_SHA = re.compile(r"[0-9a-f]{40}")
PULL_REQUEST_ID = re.compile(r"[a-z0-9-]+/[a-z0-9_.-]+#[1-9][0-9]{0,15}")
CLAIM_REVISION = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


@dataclass(frozen=True)
class Registration:
    instance: str
    pid: int
    start_ticks: str
    focus_ns: int
    sequence: int

    def same_session(self, other):
        return (
            other is not None
            and self.instance == other.instance
            and self.pid == other.pid
            and self.start_ticks == other.start_ticks
        )


Head = tuple[str, str, str]


@dataclass(frozen=True)
class CheckoutMatches:
    registrations: dict[Head, Registration]
    incomplete: bool = False


class IncompleteWorktreeInspection(Exception):
    pass


def snapshot_registrations() -> dict[str, Registration]:
    """Read a bounded snapshot of live registrations, including unfocused sessions."""
    uid = os.getuid()
    try:
        with _private_runtime_directory(uid) as runtime_fd:
            registry_fd = os.open(REGISTRY_NAME, DIRECTORY_FLAGS, dir_fd=runtime_fd)
            try:
                if not _is_private(os.fstat(registry_fd), uid, 0o700):
                    return {}

                return _read_registry(registry_fd, uid)
            finally:
                os.close(registry_fd)
    except (OSError, IncompleteWorktreeInspection):
        return {}


def is_pull_request_id(value):
    return (
        isinstance(value, str)
        and len(value) <= 157
        and PULL_REQUEST_ID.fullmatch(value) is not None
        and int(value.rsplit("#", 1)[1]) < 2**53
    )


def matching_review_claims(pull_request, instances):
    """Read exact PR claims only for sessions with observed terminal identities."""
    registrations = snapshot_registrations()
    if not registrations:
        return {}

    pid_counts = Counter(registration.pid for registration in registrations.values())
    matches = {}
    uid = os.getuid()
    deadline = time.monotonic() + MAX_MATCH_SECONDS
    try:
        with _private_runtime_directory(uid) as runtime_fd:
            for instance in instances:
                now = time.monotonic()
                if now >= deadline:
                    break
                registration = registrations.get(instance)
                if registration is None or pid_counts[registration.pid] != 1:
                    continue

                claim_deadline = min(deadline, now + MAX_REVIEW_CLAIM_SECONDS)
                revision = _matching_review_revision(runtime_fd, registration, uid, claim_deadline, pull_request)
                if revision is not None:
                    matches[instance] = registration, revision
    except (OSError, IncompleteWorktreeInspection):
        return {}

    if not matches:
        return {}

    latest = snapshot_registrations()
    pid_counts = Counter(registration.pid for registration in latest.values())
    return {
        instance: (registration, revision)
        for instance, (registration, revision) in matches.items()
        if pid_counts[registration.pid] == 1 and registration.same_session(latest.get(instance))
    }


def _matching_review_revision(runtime_fd, registration, uid, deadline, pull_request):
    try:
        with _connect_endpoint(runtime_fd, registration.pid, uid, deadline) as endpoint:
            if not _is_live(registration, uid):
                return None
            endpoint.settimeout(_remaining_match_time(deadline))
            endpoint.sendall(b"P")
            response = _read_endpoint_response(endpoint, deadline, MAX_REVIEW_CLAIM_BYTES)
        if not response:
            # Older OMP plugins close the socket for an unknown request.
            return None
        claim = json.loads(response.decode("utf-8"), object_pairs_hook=_unique_json_keys)
    except (OSError, ValueError, RecursionError, IncompleteWorktreeInspection):
        return None

    if (
        type(claim) is dict
        and claim.keys() == {"pullRequest", "revision"}
        and claim["pullRequest"] == pull_request
        and isinstance(claim["revision"], str)
        and CLAIM_REVISION.fullmatch(claim["revision"]) is not None
    ):
        return claim["revision"]

    return None


def arm_focus_reporting():
    """Reassert focus reporting off the UI loop."""
    deadline = time.monotonic() + MAX_FOCUS_ARM_SECONDS
    registrations = snapshot_registrations()
    if not registrations:
        return

    uid = os.getuid()
    try:
        with _private_runtime_directory(uid) as runtime_fd:
            armed_pids = set()
            for registration in registrations.values():
                now = time.monotonic()
                if now >= deadline:
                    break
                if registration.pid in armed_pids:
                    continue

                armed_pids.add(registration.pid)
                endpoint_deadline = min(deadline, now + MAX_SINGLE_FOCUS_ARM_SECONDS)
                _arm_session(runtime_fd, registration, uid, endpoint_deadline)
    except (OSError, IncompleteWorktreeInspection):
        pass


def _arm_session(runtime_fd, registration, uid, deadline):
    try:
        with _connect_endpoint(runtime_fd, registration.pid, uid, deadline) as endpoint:
            if not _is_live(registration, uid):
                return

            endpoint.settimeout(_remaining_match_time(deadline))
            endpoint.sendall(b"F")
            endpoint.settimeout(_remaining_match_time(deadline))
            endpoint.recv(1)  # Wait for the operation to finish, not for focus evidence.
    except (OSError, IncompleteWorktreeInspection):
        return


def matching_registrations(
    registrations: Mapping[str, Registration], heads: Iterable[Head]
) -> dict[Head, Registration]:
    """Match exact (owner/repo, short branch, full SHA) tuples locally. Run off the UI loop."""
    return inspect_checkout_matches(registrations, heads).registrations


def inspect_checkout_matches(
    registrations: Mapping[str, Registration], heads: Iterable[Head]
) -> CheckoutMatches:
    requested_heads = {}
    requested_revisions = {}
    for repo, branch, sha in heads:
        if not HEAD_REPO.fullmatch(repo) or not branch or not HEAD_SHA.fullmatch(sha):
            continue

        try:
            branch_ref = f"refs/heads/{branch}".encode("utf-8")
        except UnicodeEncodeError:
            continue

        sha_bytes = sha.encode("ascii")
        normalized_head = (repo.lower().encode("ascii"), branch_ref, sha_bytes)
        requested_heads.setdefault(normalized_head, []).append((repo, branch, sha))
        requested_revisions.setdefault(branch_ref, set()).add(sha_bytes)

    if not registrations:
        return CheckoutMatches({})
    if not requested_heads:
        return CheckoutMatches({})

    deadline = time.monotonic() + MAX_MATCH_SECONDS
    uid = os.getuid()
    try:
        with _private_runtime_directory(uid) as runtime_fd:
            matches = _match_checkouts(
                registrations.values(), requested_heads, requested_revisions, runtime_fd, uid, deadline
            )

        if (matches and snapshot_registrations() != registrations) or time.monotonic() >= deadline:
            return CheckoutMatches({}, incomplete=True)
    except (OSError, IncompleteWorktreeInspection):
        return CheckoutMatches({}, incomplete=True)

    return CheckoutMatches({
        head: registration
        for normalized_head, registration in matches.items()
        if registration is not None
        for head in requested_heads[normalized_head]
    })


def _match_checkouts(registrations, requested_heads, requested_revisions, runtime_fd, uid, deadline):
    matches = {}
    observations = {}
    inspected_directories = {}

    for registration in registrations:
        if not _is_live(registration, uid):
            continue

        worktree = _read_active_worktree(runtime_fd, registration.pid, uid, deadline)
        checkout, identity = _inspect_session_directory(
            worktree, requested_revisions, inspected_directories, deadline
        )
        observations[registration] = worktree, identity

        if checkout not in requested_heads:
            continue
        if checkout in matches:
            matches[checkout] = None
        else:
            matches[checkout] = registration

    # A session that did not match initially could now make another match ambiguous.
    if any(registration is not None for registration in matches.values()):
        _validate_checkout_observations(observations, runtime_fd, uid, deadline)

    return matches


@contextmanager
def _private_runtime_directory(uid):
    runtime_path = Path(os.environ.get("XDG_RUNTIME_DIR", ""))
    if not runtime_path.is_absolute() or ".." in runtime_path.parts:
        raise IncompleteWorktreeInspection

    runtime_fd = os.open(runtime_path, DIRECTORY_FLAGS)
    try:
        if not _is_private(os.fstat(runtime_fd), uid, 0o700):
            raise IncompleteWorktreeInspection

        yield runtime_fd
    finally:
        os.close(runtime_fd)


def _read_registry(registry_fd, uid):
    registrations = {}
    with os.scandir(registry_fd) as entries:
        for index, entry in enumerate(entries):
            if index == MAX_DIRECTORY_ENTRIES:
                return {}

            name_match = REGISTRATION_NAME.fullmatch(entry.name)
            if name_match is None:
                continue

            registration = _read_registration(registry_fd, entry.name, name_match[1], uid)
            if registration is not None and _is_live(registration, uid):
                registrations[registration.instance] = registration

    return registrations


def _read_registration(registry_fd, name, instance, uid):
    try:
        # Check the inode before opening it for reading, rather than opening a symlink,
        # device, or FIFO even briefly. The descriptor pins the inode across renames.
        entry_fd = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=registry_fd)
        try:
            entry = os.fstat(entry_fd)
            if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
                return None

            if not _is_private(entry, uid, 0o600) or entry.st_size > MAX_REGISTRATION_BYTES:
                return None

            with open(f"/proc/self/fd/{entry_fd}", "rb") as record:
                payload = record.read(MAX_REGISTRATION_BYTES + 1)
        finally:
            os.close(entry_fd)

        if len(payload) > MAX_REGISTRATION_BYTES:
            return None

        data = json.loads(payload.decode("utf-8"), object_pairs_hook=_unique_json_keys)
    except (OSError, ValueError, RecursionError):
        return None

    if type(data) is not dict or data.keys() != {"pid", "startTicks", "focusNs", "sequence"}:
        return None

    pid = data["pid"]
    start_ticks = data["startTicks"]
    focus = data["focusNs"]
    sequence = data["sequence"]
    if type(pid) is not int or not 0 < pid < 2**31:
        return None

    if not isinstance(start_ticks, str) or not DECIMAL.fullmatch(start_ticks):
        return None

    if not isinstance(focus, str) or not DECIMAL.fullmatch(focus):
        return None

    if type(sequence) is not int or not 0 <= sequence <= 2**53 - 1:
        return None

    focus_ns = int(focus)
    if (focus_ns == 0) != (sequence == 0) or focus_ns > time.monotonic_ns():
        return None

    return Registration(instance, pid, start_ticks, focus_ns, sequence)


def _unique_json_keys(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("duplicate registration field")

    return data


def _is_private(metadata, uid, mode):
    return metadata.st_uid == uid and stat.S_IMODE(metadata.st_mode) == mode


def _is_live(registration, uid):
    process_dir = PROC_ROOT / str(registration.pid)
    try:
        if process_dir.stat().st_uid != uid:
            return False

        with (process_dir / "stat").open("rb") as process_stat:
            fields = process_stat.read(4096).rsplit(b")", 1)[-1].split()
    except OSError:
        return False

    # After the closing comm parenthesis, field 3 is state and field 22 is starttime.
    return (
        len(fields) > 19
        and fields[0] not in {b"Z", b"X", b"x"}
        and fields[19] == registration.start_ticks.encode("ascii")
    )


# The wire format is shared with omp/worktree-endpoint.js.
@contextmanager
def _connect_endpoint(runtime_fd, pid, uid, deadline):
    _remaining_match_time(deadline)
    name = f"omp-tab-tether-{pid}.sock"
    metadata = os.stat(name, dir_fd=runtime_fd, follow_symlinks=False)

    if not stat.S_ISSOCK(metadata.st_mode) or metadata.st_uid != uid:
        raise IncompleteWorktreeInspection

    # Resolve the endpoint through the already-validated private runtime directory.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as endpoint:
        endpoint.settimeout(_remaining_match_time(deadline))
        endpoint.connect(f"/proc/self/fd/{runtime_fd}/{name}")
        peer_pid, peer_uid, _ = PEER_CREDENTIALS.unpack(
            endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEER_CREDENTIALS.size)
        )
        if peer_pid != pid or peer_uid != uid:
            raise IncompleteWorktreeInspection

        yield endpoint


def _read_active_worktree(runtime_fd, pid, uid, deadline):
    with _connect_endpoint(runtime_fd, pid, uid, deadline) as endpoint:
        endpoint.settimeout(_remaining_match_time(deadline))
        endpoint.sendall(b"W")
        response = _read_endpoint_response(endpoint, deadline, MAX_WORKTREE_RESPONSE_BYTES)

    try:
        worktree = json.loads(response.decode("utf-8"))
        if worktree is None:
            return None
        if not isinstance(worktree, str) or "\0" in worktree:
            raise IncompleteWorktreeInspection
        if len(worktree.encode("utf-8")) > MAX_WORKTREE_PATH_BYTES:
            raise IncompleteWorktreeInspection
    except (ValueError, RecursionError) as error:
        raise IncompleteWorktreeInspection from error

    if not os.path.isabs(worktree) or ".." in Path(worktree).parts:
        raise IncompleteWorktreeInspection

    return worktree


def _read_endpoint_response(endpoint, deadline, max_bytes):
    response = bytearray()
    while len(response) <= max_bytes:
        endpoint.settimeout(_remaining_match_time(deadline))
        chunk = endpoint.recv(min(4096, max_bytes + 1 - len(response)))
        if not chunk:
            return response

        response.extend(chunk)

    raise IncompleteWorktreeInspection


def _remaining_match_time(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise IncompleteWorktreeInspection

    return remaining


def _inspect_session_directory(directory, requested_revisions, inspected_directories, deadline):
    if directory is None:
        return None, None

    cwd_fd = os.open(directory, os.O_PATH | os.O_DIRECTORY)
    try:
        directory_identity = _directory_identity(os.fstat(cwd_fd))
        if directory_identity not in inspected_directories:
            inspected_directories[directory_identity] = _inspect_checkout(cwd_fd, requested_revisions, deadline)

        return inspected_directories[directory_identity], directory_identity
    finally:
        os.close(cwd_fd)


def _validate_checkout_observations(observations, runtime_fd, uid, deadline):
    for registration, (worktree, identity) in observations.items():
        current_worktree = _read_active_worktree(runtime_fd, registration.pid, uid, deadline)
        if current_worktree != worktree:
            raise IncompleteWorktreeInspection

        if worktree is not None and _directory_identity(os.stat(worktree)) != identity:
            raise IncompleteWorktreeInspection
        if not _is_live(registration, uid):
            raise IncompleteWorktreeInspection


def _directory_identity(directory):
    return directory.st_dev, directory.st_ino


def _inspect_checkout(cwd_fd, requested_revisions, deadline):
    branch = _git_output(cwd_fd, deadline, "symbolic-ref", "--quiet", "--no-recurse", "HEAD")
    if branch is None or not branch.endswith(b"\n"):
        return None

    branch_ref = branch[:-1]
    if branch_ref not in requested_revisions:
        return None

    revision = _git_output(
        cwd_fd, deadline, "rev-parse", "--is-inside-work-tree", "--verify", branch_ref + b"^{commit}"
    )
    if revision is None or not revision.startswith(b"true\n") or not revision.endswith(b"\n"):
        return None

    sha = revision[len(b"true\n"):-1]
    if sha not in requested_revisions[branch_ref]:
        return None

    remote_config = _git_output(
        cwd_fd,
        deadline,
        "config",
        "--no-includes",
        "--null",
        "--get-regexp",
        r"^(remote\..+\.(url|pushurl|fetch)|branch\..+\.(remote|pushremote)|include\.path|includeif\..+\.path)$",
    )
    if remote_config is None:
        return None

    repo = _branch_repository(remote_config, branch_ref.removeprefix(b"refs/heads/"))
    if repo is None:
        return None

    # Check the commit on the checked-out ref again after inspecting repository ownership.
    current_ref = _git_output(
        cwd_fd,
        deadline,
        "for-each-ref",
        "--format=%(HEAD) %(refname) %(objectname)",
        branch_ref,
    )
    expected_ref = b"* " + branch_ref + b" " + sha
    if current_ref is None or expected_ref not in current_ref.splitlines():
        return None

    return repo, branch_ref, sha


def _branch_repository(remote_config, branch):
    branch_keys = {b"branch." + branch + b"." + key for key in (b"remote", b"pushremote")}
    branch_remotes = set()
    remotes = {}
    for entry in remote_config.split(b"\0"):
        key, _, value = entry.partition(b"\n")
        # An unseen include could add another remote or override branch ownership.
        if key == b"include.path" or key.startswith(b"includeif."):
            return None

        if key in branch_keys:
            branch_remotes.add(value)
        elif key.startswith(b"remote."):
            remote_name, _, setting = key[len(b"remote."):].rpartition(b".")
            urls = remotes.setdefault(remote_name, {})
            if setting in (b"url", b"pushurl"):
                urls.setdefault(setting, []).append(value)

    if not branch_remotes:
        if len(remotes) != 1:
            return None

        branch_remotes = remotes.keys()

    # Attribute the branch only when its declared destinations identify one repository.
    # Do not expand insteadOf rules or invoke the configured Git transport or credentials.
    repos = set()
    for remote_name in branch_remotes:
        urls = remotes.get(remote_name)
        if not urls or not urls.get(b"url"):
            return None

        for remote_addresses in urls.values():
            for address in remote_addresses:
                remote = GITHUB_REMOTE.fullmatch(address)
                if remote is None:
                    return None

                repos.add(remote[1].lower().removesuffix(b".git"))
                if len(repos) > 1:
                    return None

    return next(iter(repos), None)


def _git_output(cwd_fd, deadline, *arguments):
    if time.monotonic() >= deadline:
        raise IncompleteWorktreeInspection

    with subprocess.Popen(
        ["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", *arguments],
        cwd=f"/proc/self/fd/{cwd_fd}",
        pass_fds=(cwd_fd,),
        env=GIT_ENV,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as process:
        try:
            output = _read_git_output(process.stdout.fileno(), deadline)
            if process.wait(timeout=max(0, deadline - time.monotonic())) != 0:
                return None

            return output
        except subprocess.TimeoutExpired as error:
            raise IncompleteWorktreeInspection from error
        finally:
            if process.poll() is None:
                process.kill()


def _read_git_output(output_fd, deadline):
    output = bytearray()
    with selectors.DefaultSelector() as selector:
        selector.register(output_fd, selectors.EVENT_READ)
        while len(output) <= MAX_GIT_OUTPUT:
            seconds_left = deadline - time.monotonic()
            if seconds_left <= 0 or not selector.select(seconds_left):
                break

            chunk = os.read(output_fd, 4096)
            if not chunk:
                return bytes(output)

            output.extend(chunk)

    raise IncompleteWorktreeInspection
