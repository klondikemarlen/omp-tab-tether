import json
import os
import select
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from host import discovery


FIRST = "a" * 32
SECOND = "b" * 32
HEAD_REPO = "author/project"
HEAD_REF = "topic/discovery"

ENDPOINT_FIXTURE = """
import os
import socket
import sys
import time
from contextlib import suppress
from pathlib import Path

response_file = Path(sys.argv[1])
name = f"omp-tab-tether-{os.getpid()}.sock"
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
    server.bind(os.path.join(os.environ["XDG_RUNTIME_DIR"], name))
    server.listen()
    print("ready", flush=True)
    while True:
        connection, _ = server.accept()
        with connection:
            if connection.recv(1) != sys.argv[2].encode("ascii"):
                continue
            if not response_file.exists():
                time.sleep(30)
            else:
                with suppress(BrokenPipeError):
                    connection.sendall(response_file.read_bytes())
"""


def worktree_response(path):
    return json.dumps(os.fspath(path), ensure_ascii=False).encode("utf-8")


def start_ticks(pid):
    process_stat = Path(f"/proc/{pid}/stat").read_text()
    return process_stat.rsplit(")", 1)[1].split()[19]


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.workspace = Path(workspace.name)
        self.runtime = self.workspace / "runtime"
        self.runtime.mkdir(mode=0o700)
        self.registry = self.runtime / "omp-tab-tether-focus-v1"
        self.registry.mkdir(mode=0o700)
        environment = patch.dict(os.environ, {
            "XDG_RUNTIME_DIR": str(self.runtime),
        })
        environment.start()
        self.addCleanup(environment.stop)

    def make_record(self, instance, *, pid=None, epoch=None, focus_ns=0, sequence=0):
        if pid is None:
            pid = os.getpid()

        if epoch is None:
            epoch = start_ticks(pid)

        record = self.registry / f"{instance}.json"
        record.write_text(json.dumps({
            "pid": pid,
            "startTicks": epoch,
            "focusNs": str(focus_ns),
            "sequence": sequence,
        }), encoding="utf-8")
        record.chmod(0o600)
        return record

    def git(self, checkout, *arguments):
        return subprocess.check_output(
            ["/usr/bin/git", "-c", "core.hooksPath=/dev/null", *arguments],
            cwd=checkout,
            env={
                "PATH": "/usr/bin:/bin",
                "GIT_CONFIG_GLOBAL": "/dev/null",
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_AUTHOR_NAME": "Discovery fixture",
                "GIT_AUTHOR_EMAIL": "discovery@example.test",
                "GIT_COMMITTER_NAME": "Discovery fixture",
                "GIT_COMMITTER_EMAIL": "discovery@example.test",
            },
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()

    def make_checkout(self):
        checkout = self.workspace / "checkout"
        checkout.mkdir()
        self.git(checkout, "init", "--initial-branch=main")
        self.git(checkout, "commit", "--allow-empty", "-m", "Base commit")
        self.git(checkout, "remote", "add", "origin", "https://github.com/upstream/project.git")
        self.git(checkout, "remote", "add", "fork", "git@github.com:Author/Project.git")
        self.git(checkout, "switch", "-c", HEAD_REF)
        self.git(checkout, "commit", "--allow-empty", "-m", "PR head")
        self.git(checkout, "config", f"branch.{HEAD_REF}.remote", "fork")
        return checkout

    def start_session(self, checkout, instance):
        process, _ = self.start_endpoint_session(checkout, instance, worktree_response(checkout))
        return process

    def start_session_without_endpoint(self, checkout, instance):
        process = subprocess.Popen(["/usr/bin/sleep", "30"], cwd=checkout)
        self.addCleanup(self.stop_session, process)
        self.make_record(instance, pid=process.pid)
        return process

    def start_endpoint_session(self, checkout, instance, response, *, request="W"):
        response_file = self.workspace / f"{instance}.response"
        if response is not None:
            response_file.write_bytes(response)

        process = subprocess.Popen(
            [sys.executable, "-c", ENDPOINT_FIXTURE, response_file, request],
            cwd=checkout,
            stdout=subprocess.PIPE,
        )
        self.addCleanup(self.stop_session, process)
        with process.stdout:
            self.assertTrue(select.select([process.stdout], [], [], 2)[0], "endpoint did not start")
            self.assertEqual(process.stdout.readline(), b"ready\n")

        self.make_record(instance, pid=process.pid)
        return process, response_file

    def stop_session(self, process):
        process.terminate()
        process.wait(timeout=2)

    def test_lists_each_live_session_claiming_the_exact_review(self):
        revision = "82bde679-eda9-4452-93e6-62eaa70805e8"
        pull_request = "author/project#42"
        claim = json.dumps({"pullRequest": pull_request, "revision": revision}).encode("utf-8")
        self.start_endpoint_session(self.workspace, FIRST, claim, request="P")
        different_claim = json.dumps({"pullRequest": "author/project#43", "revision": revision}).encode("utf-8")
        _, response = self.start_endpoint_session(self.workspace, SECOND, different_claim, request="P")
        snapshot = discovery.snapshot_registrations()

        self.assertEqual(discovery.matching_review_claims(pull_request, (FIRST, SECOND)), {
            FIRST: (snapshot[FIRST], revision),
        })

        response.write_bytes(claim)
        self.assertEqual(discovery.matching_review_claims(pull_request, (FIRST, SECOND)), {
            FIRST: (snapshot[FIRST], revision),
            SECOND: (snapshot[SECOND], revision),
        })

    def test_only_the_requested_session_is_returned_when_both_match(self):
        revision = "82bde679-eda9-4452-93e6-62eaa70805e8"
        pull_request = "author/project#42"
        claim = json.dumps({"pullRequest": pull_request, "revision": revision}).encode("utf-8")
        self.start_endpoint_session(self.workspace, FIRST, claim, request="P")
        self.start_endpoint_session(self.workspace, SECOND, claim, request="P")
        snapshot = discovery.snapshot_registrations()

        matches = discovery.matching_review_claims(pull_request, (SECOND,))

        self.assertEqual(matches, {SECOND: (snapshot[SECOND], revision)})

    def test_an_unresponsive_endpoint_does_not_hide_a_verified_suggestion(self):
        revision = "82bde679-eda9-4452-93e6-62eaa70805e8"
        pull_request = "author/project#42"
        claim = json.dumps({"pullRequest": pull_request, "revision": revision}).encode("utf-8")
        self.start_endpoint_session(self.workspace, FIRST, None, request="P")
        self.start_endpoint_session(self.workspace, SECOND, claim, request="P")
        snapshot = discovery.snapshot_registrations()

        matches = discovery.matching_review_claims(pull_request, (FIRST, SECOND))

        self.assertEqual(matches, {SECOND: (snapshot[SECOND], revision)})

    def test_claim_cannot_outlive_its_registration_even_while_process_is_live(self):
        revision = "82bde679-eda9-4452-93e6-62eaa70805e8"
        pull_request = "author/project#42"
        claim = json.dumps({"pullRequest": pull_request, "revision": revision}).encode("utf-8")
        process, _ = self.start_endpoint_session(self.workspace, FIRST, claim, request="P")
        snapshot = discovery.snapshot_registrations()
        self.make_record(SECOND, pid=process.pid)
        (self.registry / f"{FIRST}.json").unlink()
        latest = discovery.snapshot_registrations()

        with patch.object(discovery, "snapshot_registrations", side_effect=[snapshot, latest]):
            matches = discovery.matching_review_claims(pull_request, (FIRST,))

        self.assertEqual(matches, {})

    def test_snapshot_includes_a_live_registration_before_its_first_focus(self):
        self.make_record(FIRST)
        self.assertEqual(discovery.snapshot_registrations(), {
            FIRST: discovery.Registration(FIRST, os.getpid(), start_ticks(os.getpid()), 0, 0),
        })

    def test_snapshot_preserves_focus_sequence_and_monotonic_timestamp(self):
        focus_ns = time.monotonic_ns()
        self.make_record(FIRST, focus_ns=focus_ns, sequence=3)
        registration = discovery.snapshot_registrations()[FIRST]
        self.assertEqual((registration.focus_ns, registration.sequence), (focus_ns, 3))

    def test_send_context_registrations_do_not_enter_tab_tether_discovery(self):
        self.make_record(FIRST)
        send_context_registry = self.runtime / "omp-terminal-focus-v1"
        send_context_registry.mkdir(mode=0o700)
        self.make_record(SECOND).rename(send_context_registry / f"{SECOND}.json")

        self.assertEqual(set(discovery.snapshot_registrations()), {FIRST})

        (self.registry / f"{FIRST}.json").unlink()
        self.assertEqual(discovery.snapshot_registrations(), {})

    def test_reused_pid_does_not_validate_a_registration_from_another_epoch(self):
        old_epoch = str(int(start_ticks(os.getpid())) + 1)
        self.make_record(FIRST, epoch=old_epoch)
        self.make_record(SECOND)
        self.assertEqual(set(discovery.snapshot_registrations()), {SECOND})

    def test_missing_runtime_setting_does_not_discover_any_registration(self):
        self.make_record(FIRST)
        os.environ.pop("XDG_RUNTIME_DIR")
        self.assertEqual(discovery.snapshot_registrations(), {})

    def test_exited_process_does_not_validate_its_leftover_registration(self):
        child = self.start_session(self.workspace, FIRST)
        self.stop_session(child)
        self.assertEqual(discovery.snapshot_registrations(), {})

    def test_rejects_a_symlink_as_the_runtime_directory(self):
        self.make_record(FIRST)
        linked_runtime = self.workspace / "linked-runtime"
        linked_runtime.symlink_to(self.runtime, target_is_directory=True)

        with patch.dict(os.environ, {"XDG_RUNTIME_DIR": str(linked_runtime)}):
            self.assertEqual(discovery.snapshot_registrations(), {})

    def test_rejects_a_symlink_as_the_registry(self):
        self.make_record(FIRST)
        renamed = self.runtime / "moved"
        self.registry.rename(renamed)
        self.registry.symlink_to(renamed, target_is_directory=True)
        self.assertEqual(discovery.snapshot_registrations(), {})

    def test_rejects_a_non_private_runtime_or_registry(self):
        self.make_record(FIRST)
        for directory in (self.runtime, self.registry):
            with self.subTest(directory=directory.name):
                directory.chmod(0o750)
                self.assertEqual(discovery.snapshot_registrations(), {})
                directory.chmod(0o700)

    def test_rejects_symlinks_fifo_hardlinks_and_non_private_records(self):
        linked = self.make_record(FIRST)
        next_record = self.registry / f"{SECOND}.json"
        for kind in ("symlink", "fifo", "hardlink", "non-private"):
            with self.subTest(kind=kind):
                if kind == "symlink":
                    next_record.symlink_to(linked)
                elif kind == "fifo":
                    os.mkfifo(next_record, mode=0o600)
                elif kind == "hardlink":
                    os.link(linked, next_record)
                else:
                    self.make_record(SECOND).chmod(0o640)

                snapshot = discovery.snapshot_registrations()
                self.assertNotIn(SECOND, snapshot)
                next_record.unlink()

    def test_rejects_focus_values_that_cannot_be_genuine(self):
        future_focus = time.monotonic_ns() + 60_000_000_000
        for focus, sequence in ((future_focus, 1), (0, 1), (1, 0), (1, True)):
            with self.subTest(focus=focus, sequence=sequence):
                self.make_record(FIRST, focus_ns=focus, sequence=sequence)
                self.assertEqual(discovery.snapshot_registrations(), {})

    def test_rejects_duplicate_fields_and_oversized_records(self):
        record = self.make_record(FIRST)
        valid_payload = record.read_text(encoding="utf-8")
        for payload in (valid_payload.replace('"sequence":', '"sequence": 0, "sequence":'), valid_payload + " " * 512):
            with self.subTest(payload_size=len(payload)):
                record.write_text(payload, encoding="utf-8")
                self.assertEqual(discovery.snapshot_registrations(), {})

    def test_an_overflowing_directory_never_yields_a_partial_snapshot(self):
        self.make_record(FIRST)
        self.make_record(SECOND)

        with patch.object(discovery, "MAX_DIRECTORY_ENTRIES", 1):
            self.assertEqual(discovery.snapshot_registrations(), {})

    def test_worktree_endpoints_match_only_exact_heads_in_distinct_linked_checkouts(self):
        checkout = self.make_checkout()
        other_checkout = self.workspace / "other-worktree"
        self.git(checkout, "worktree", "add", "-b", "second-topic", other_checkout, "main")
        self.git(other_checkout, "config", "branch.second-topic.remote", "fork")
        nested_cwd = other_checkout / "nested"
        nested_cwd.mkdir()
        self.start_session(checkout, FIRST)
        self.start_session(nested_cwd, SECOND)
        snapshot = discovery.snapshot_registrations()
        first_sha = self.git(checkout, "rev-parse", "HEAD")
        second_sha = self.git(other_checkout, "rev-parse", "HEAD")
        first_head = (HEAD_REPO, HEAD_REF, first_sha)
        second_head = (HEAD_REPO, "second-topic", second_sha)
        heads = [
            first_head,
            second_head,
            (HEAD_REPO, HEAD_REF, second_sha),
            (HEAD_REPO, "main", first_sha),
            ("unrelated/project", HEAD_REF, first_sha),
            (HEAD_REPO, HEAD_REF, first_sha[:12]),
        ]
        self.assertEqual(discovery.matching_registrations(snapshot, heads), {
            first_head: snapshot[FIRST],
            second_head: snapshot[SECOND],
        })

    def test_registration_without_endpoint_does_not_fall_back_to_launch_checkout(self):
        checkout = self.make_checkout()
        self.start_session_without_endpoint(checkout, FIRST)
        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()

        matches = discovery.inspect_checkout_matches(snapshot, (head,))

        self.assertEqual(matches.registrations, {})
        self.assertTrue(matches.incomplete)

    def test_sessions_launched_from_main_match_their_distinct_active_worktrees(self):
        main = self.make_checkout()
        first_checkout = self.workspace / "first worktree"
        second_checkout = self.workspace / "second-worktree-🧭"
        self.git(main, "switch", "main")
        self.git(main, "worktree", "add", first_checkout, HEAD_REF)
        self.git(main, "worktree", "add", "-b", "second-topic", second_checkout, "main")
        self.git(second_checkout, "config", "branch.second-topic.remote", "fork")
        self.start_endpoint_session(main, FIRST, worktree_response(first_checkout))
        self.start_endpoint_session(main, SECOND, worktree_response(second_checkout))
        snapshot = discovery.snapshot_registrations()
        first_head = (HEAD_REPO, HEAD_REF, self.git(first_checkout, "rev-parse", "HEAD"))
        second_head = (HEAD_REPO, "second-topic", self.git(second_checkout, "rev-parse", "HEAD"))

        self.assertEqual(discovery.matching_registrations(snapshot, (first_head, second_head)), {
            first_head: snapshot[FIRST],
            second_head: snapshot[SECOND],
        })

    def test_moving_back_to_main_replaces_the_linked_worktree_match(self):
        main = self.make_checkout()
        linked = self.workspace / "linked"
        self.git(main, "switch", "main")
        self.git(main, "config", "branch.main.remote", "origin")
        self.git(main, "worktree", "add", linked, HEAD_REF)
        _, response_file = self.start_endpoint_session(main, FIRST, worktree_response(linked))
        topic_head = (HEAD_REPO, HEAD_REF, self.git(linked, "rev-parse", "HEAD"))
        main_head = ("upstream/project", "main", self.git(main, "rev-parse", "HEAD"))
        heads = (topic_head, main_head)
        snapshot = discovery.snapshot_registrations()
        self.assertEqual(discovery.matching_registrations(snapshot, heads), {
            topic_head: snapshot[FIRST],
        })

        response_file.write_bytes(worktree_response(main))

        self.assertEqual(discovery.matching_registrations(snapshot, heads), {
            main_head: snapshot[FIRST],
        })

    def test_two_endpoints_reporting_the_same_worktree_are_ambiguous(self):
        main = self.make_checkout()
        linked = self.workspace / "linked"
        self.git(main, "switch", "main")
        self.git(main, "worktree", "add", linked, HEAD_REF)
        self.start_endpoint_session(main, FIRST, worktree_response(linked))
        self.start_endpoint_session(main, SECOND, worktree_response(linked))
        head = (HEAD_REPO, HEAD_REF, self.git(linked, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()

        matches = discovery.inspect_checkout_matches(snapshot, (head,))

        self.assertEqual(matches.registrations, {})
        self.assertFalse(matches.incomplete)

    def test_worktree_change_during_the_batch_can_invalidate_an_apparently_unique_match(self):
        checkout = self.make_checkout()
        _, first_response = self.start_endpoint_session(checkout, FIRST, b"null")
        self.start_endpoint_session(checkout, SECOND, worktree_response(checkout))
        snapshot = discovery.snapshot_registrations()
        registrations = {
            FIRST: snapshot[FIRST],
            SECOND: snapshot[SECOND],
        }
        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        self.assertEqual(discovery.matching_registrations(registrations, (head,)), {
            head: snapshot[SECOND],
        })

        branch_repository = discovery._branch_repository

        def move_first_session_to_the_checkout(config, branch):
            first_response.write_bytes(worktree_response(checkout))
            return branch_repository(config, branch)

        with patch.object(discovery, "_branch_repository", side_effect=move_first_session_to_the_checkout):
            matches = discovery.inspect_checkout_matches(registrations, (head,))

        self.assertEqual(matches.registrations, {})
        self.assertTrue(matches.incomplete)

    def test_null_endpoint_does_not_fall_back_to_a_matching_launch_checkout(self):
        checkout = self.make_checkout()
        self.start_endpoint_session(checkout, FIRST, b"null")
        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()

        matches = discovery.inspect_checkout_matches(snapshot, (head,))

        self.assertEqual(matches.registrations, {})
        self.assertFalse(matches.incomplete)

    def test_invalid_endpoint_replies_do_not_fall_back_to_a_matching_launch_checkout(self):
        checkout = self.make_checkout()
        _, response_file = self.start_endpoint_session(checkout, FIRST, b"null")
        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()
        invalid_responses = (
            b"",
            b'"\xff"',
            b'"/incomplete',
            b'"/one" "/two"',
            b"{}",
            b'"relative"',
            b'"/any/../checkout"',
            b'"/any\\u0000checkout"',
            b'"/any\\ud800"',
            b'"/' + b"a" * 4095 + b'"',
            worktree_response(checkout) + b" " * 24578,
        )

        for response in invalid_responses:
            with self.subTest(response=response[:40]):
                response_file.write_bytes(response)
                self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_stale_worktree_root_does_not_fall_back_to_a_matching_launch_checkout(self):
        checkout = self.make_checkout()
        missing_worktree = self.workspace / "removed-worktree"
        self.start_endpoint_session(checkout, FIRST, worktree_response(missing_worktree))
        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()

        self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_endpoint_served_by_the_wrong_process_is_not_trusted(self):
        checkout = self.make_checkout()
        expected_session = self.start_session_without_endpoint(checkout, FIRST)
        other_session, _ = self.start_endpoint_session(checkout, SECOND, worktree_response(checkout))
        (self.registry / f"{SECOND}.json").unlink()
        (self.runtime / f"omp-tab-tether-{other_session.pid}.sock").rename(
            self.runtime / f"omp-tab-tether-{expected_session.pid}.sock"
        )
        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()

        self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_disconnected_endpoint_does_not_fall_back_to_a_matching_launch_checkout(self):
        checkout = self.make_checkout()
        session = self.start_session_without_endpoint(checkout, FIRST)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            server.bind(str(self.runtime / f"omp-tab-tether-{session.pid}.sock"))

        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()

        self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_unresponsive_endpoint_is_bounded_by_the_match_deadline(self):
        checkout = self.make_checkout()
        self.start_endpoint_session(checkout, FIRST, None)
        head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        snapshot = discovery.snapshot_registrations()

        with patch.object(discovery, "MAX_MATCH_SECONDS", 0.1):
            started = time.monotonic()
            self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})
            self.assertLess(time.monotonic() - started, 0.5)

    def test_duplicate_head_does_not_poison_a_distinct_head_in_the_same_batch(self):
        checkout = self.make_checkout()
        other_checkout = self.workspace / "other-worktree"
        self.git(checkout, "worktree", "add", "-b", "second-topic", other_checkout, "main")
        self.git(other_checkout, "config", "branch.second-topic.remote", "fork")
        self.start_session(checkout, FIRST)
        self.start_session(other_checkout, SECOND)
        first_head = (HEAD_REPO, HEAD_REF, self.git(checkout, "rev-parse", "HEAD"))
        second_head = (HEAD_REPO, "second-topic", self.git(other_checkout, "rev-parse", "HEAD"))
        heads = (first_head, second_head)

        snapshot = discovery.snapshot_registrations()
        self.assertEqual(discovery.matching_registrations(snapshot, heads), {
            first_head: snapshot[FIRST],
            second_head: snapshot[SECOND],
        })

        self.start_session(checkout, "c" * 32)
        snapshot = discovery.snapshot_registrations()
        self.assertEqual(discovery.matching_registrations(snapshot, heads), {
            second_head: snapshot[SECOND],
        })

    def test_two_live_sessions_on_the_same_head_are_ambiguous_even_without_focus(self):
        checkout = self.make_checkout()
        self.start_session(checkout, FIRST)
        self.start_session(checkout, SECOND)
        sha = self.git(checkout, "rev-parse", "HEAD")
        snapshot = discovery.snapshot_registrations()
        head = (HEAD_REPO, HEAD_REF, sha)
        self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_a_new_duplicate_invalidates_an_older_unique_snapshot(self):
        checkout = self.make_checkout()
        self.start_session(checkout, FIRST)
        old_snapshot = discovery.snapshot_registrations()
        self.start_session(checkout, SECOND)
        sha = self.git(checkout, "rev-parse", "HEAD")
        head = (HEAD_REPO, HEAD_REF, sha)
        self.assertEqual(discovery.matching_registrations(old_snapshot, (head,)), {})

    def test_overlapping_registrations_for_one_process_are_not_a_unique_session(self):
        checkout = self.make_checkout()
        child = self.start_session(checkout, FIRST)
        self.make_record(SECOND, pid=child.pid)
        sha = self.git(checkout, "rev-parse", "HEAD")
        head = (HEAD_REPO, HEAD_REF, sha)
        snapshot = discovery.snapshot_registrations()

        self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_a_retired_or_rotated_registration_cannot_match_an_old_snapshot(self):
        checkout = self.make_checkout()
        child = self.start_session(checkout, FIRST)
        sha = self.git(checkout, "rev-parse", "HEAD")
        old_snapshot = discovery.snapshot_registrations()
        (self.registry / f"{FIRST}.json").unlink()
        self.make_record(SECOND, pid=child.pid)

        head = (HEAD_REPO, HEAD_REF, sha)
        self.assertEqual(discovery.matching_registrations(old_snapshot, (head,)), {})
        new_snapshot = discovery.snapshot_registrations()
        self.assertEqual(discovery.matching_registrations(new_snapshot, (head,)), {
            head: new_snapshot[SECOND],
        })

    def test_detached_head_cannot_match_even_when_sha_and_remote_are_exact(self):
        checkout = self.make_checkout()
        sha = self.git(checkout, "rev-parse", "HEAD")
        self.git(checkout, "switch", "--detach", sha)
        self.start_session(checkout, FIRST)
        snapshot = discovery.snapshot_registrations()
        head = (HEAD_REPO, HEAD_REF, sha)
        self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_a_same_branch_reset_during_inspection_invalidates_the_old_head(self):
        checkout = self.make_checkout()
        self.start_session(checkout, FIRST)
        snapshot = discovery.snapshot_registrations()
        old_sha = self.git(checkout, "rev-parse", "HEAD")
        new_sha = self.git(checkout, "rev-parse", "HEAD^")
        old_head = (HEAD_REPO, HEAD_REF, old_sha)
        new_head = (HEAD_REPO, HEAD_REF, new_sha)
        branch_repository = discovery._branch_repository

        def reset_after_reading_repository(config, branch):
            repo = branch_repository(config, branch)
            self.git(checkout, "reset", "--hard", new_sha)
            return repo

        with patch.object(discovery, "_branch_repository", side_effect=reset_after_reading_repository):
            self.assertEqual(discovery.matching_registrations(snapshot, (old_head,)), {})

        self.assertEqual(discovery.matching_registrations(snapshot, (new_head,)), {
            new_head: snapshot[FIRST],
        })

    def test_untrusted_or_rewritten_remote_urls_do_not_count_as_github_evidence(self):
        checkout = self.make_checkout()
        self.git(checkout, "config", "url.https://github.com/.insteadOf", "alias:")
        self.start_session(checkout, FIRST)
        sha = self.git(checkout, "rev-parse", "HEAD")
        snapshot = discovery.snapshot_registrations()
        head = (HEAD_REPO, HEAD_REF, sha)

        remote_urls = (
            "https://github.com.example.test/author/project.git",
            "https://user:secret@github.com/author/project.git",
            "alias:author/project.git",
            "ext::echo https://github.com/author/project.git",
        )
        for url in remote_urls:
            with self.subTest(url=url):
                self.git(checkout, "config", "remote.fork.url", url)
                self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {})

    def test_conflicting_urls_for_the_branch_remote_do_not_claim_either_repository(self):
        checkout = self.make_checkout()
        self.git(checkout, "config", "remote.fork.url", "https://github.com/different/project.git")
        self.git(checkout, "config", "--add", "remote.fork.url", "https://github.com/author/project.git")
        self.start_session(checkout, FIRST)
        sha = self.git(checkout, "rev-parse", "HEAD")
        snapshot = discovery.snapshot_registrations()
        heads = [
            (HEAD_REPO, HEAD_REF, sha),
            ("different/project", HEAD_REF, sha),
        ]
        self.assertEqual(discovery.matching_registrations(snapshot, heads), {})

    def test_same_sha_forks_need_branch_specific_evidence_to_match(self):
        checkout = self.make_checkout()
        self.git(checkout, "config", "--unset", f"branch.{HEAD_REF}.remote")
        self.start_session(checkout, FIRST)
        sha = self.git(checkout, "rev-parse", "HEAD")
        fork = (HEAD_REPO, HEAD_REF, sha)
        upstream = ("upstream/project", HEAD_REF, sha)
        snapshot = discovery.snapshot_registrations()

        self.assertEqual(discovery.matching_registrations(snapshot, (fork, upstream)), {})
        self.assertEqual(discovery.matching_registrations(snapshot, (fork,)), {})

        self.git(checkout, "config", f"branch.{HEAD_REF}.pushRemote", "fork")
        self.assertEqual(discovery.matching_registrations(snapshot, (fork, upstream)), {
            fork: snapshot[FIRST],
        })

    def test_conflicting_push_and_tracking_remotes_do_not_claim_a_branch(self):
        checkout = self.make_checkout()
        self.git(checkout, "config", f"branch.{HEAD_REF}.pushRemote", "origin")
        self.start_session(checkout, FIRST)
        sha = self.git(checkout, "rev-parse", "HEAD")
        snapshot = discovery.snapshot_registrations()
        heads = [
            (HEAD_REPO, HEAD_REF, sha),
            ("upstream/project", HEAD_REF, sha),
        ]
        self.assertEqual(discovery.matching_registrations(snapshot, heads), {})

    def test_the_only_remote_can_identify_an_untracked_branch(self):
        checkout = self.make_checkout()
        self.git(checkout, "config", "--unset", f"branch.{HEAD_REF}.remote")
        self.git(checkout, "remote", "remove", "origin")
        self.start_session(checkout, FIRST)
        sha = self.git(checkout, "rev-parse", "HEAD")
        snapshot = discovery.snapshot_registrations()
        head = (HEAD_REPO, HEAD_REF, sha)
        self.assertEqual(discovery.matching_registrations(snapshot, (head,)), {
            head: snapshot[FIRST],
        })
