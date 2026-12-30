import io
import json
import os
import stat
import unittest
from concurrent.futures import Future
from contextlib import ExitStack, nullcontext
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch
from uuid import UUID

from gi.repository import Gio, GLib

from host.discovery import CheckoutMatches, Registration
from host.restoration import STORE_DIRECTORY, PairingStore, browser_session
from host.tern_panes import TernPanes

from host.tab_tether import (
    ACCESSIBLE_ROOT,
    FOCUS_CREDIT_SECONDS,
    FOCUS_TAB_ACTION,
    GROUP_SELECT_CAPABILITY_ID,
    GROUP_SELECT_SECONDS,
    GTK_ACTIONS,
    GTK_NOTIFICATIONS,
    HEADER,
    MAX_MESSAGE_BYTES,
    NOTIFICATIONS_PATH,
    PTYXIS_APP,
    PTYXIS_PATH,
    REMOVE_NOTIFICATION,
    AccessibilitySession,
    Atspi,
    AutomaticBinding,
    CommandDecoder,
    FocusCapture,
    InvalidMessage,
    NaturalFocus,
    NativeHost,
    Pairing,
    Pairings,
    PtyxisOwner,
    PtyxisSession,
    ReverseTarget,
    Selection,
    UncertainTree,
    registration_for_focus,
    write_event,
)


FIRST = "00000000-0000-4000-8000-000000000001"
SECOND = "00000000-0000-4000-8000-000000000002"
THIRD = "00000000-0000-4000-8000-000000000004"
OBSERVATION = "00000000-0000-4000-8000-000000000003"
FIRST_VISIT = 1
SECOND_VISIT = 2
THIRD_VISIT = 3
PTYXIS_A = "10000000-0000-4000-8000-000000000001"
PTYXIS_B = "10000000-0000-4000-8000-000000000002"
OWNER = PtyxisOwner(":1.21", 412)
BUS = ":1.7"
FRAME = (BUS, "/frame")
TERMINAL = (BUS, "/terminal")
OTHER_TERMINAL = (BUS, "/other-terminal")
FOCUSED = Selection(FRAME, TERMINAL, True)
OTHER_FOCUSED = Selection(FRAME, OTHER_TERMINAL, True)
HEAD = ("head-owner/head-repo", "feature/example", "a" * 40)
OMP_INSTANCE = "a" * 32


def native_frame(kind, pairing_id, **fields):
    payload = json.dumps({
        "type": kind,
        "id": pairing_id,
        **fields,
    }).encode("utf-8")
    return HEADER.pack(len(payload)) + payload


class FramingTests(unittest.TestCase):
    def test_split_header_and_multiple_commands(self):
        arm = native_frame("arm", FIRST)
        forget = native_frame("forget", FIRST)
        decoder = CommandDecoder()

        self.assertEqual(list(decoder.feed(arm[:2])), [])
        self.assertEqual(list(decoder.feed(arm[2:-1])), [])
        self.assertEqual(list(decoder.feed(arm[-1:] + forget)), [
            ("arm", FIRST),
            ("forget", FIRST),
        ])

    def test_oversized_frame_fails_before_waiting_for_its_payload(self):
        header = HEADER.pack(MAX_MESSAGE_BYTES + 1)

        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(header))

    def test_shared_arm_uses_only_an_opaque_request_id(self):
        self.assertEqual(list(CommandDecoder().feed(native_frame("arm-shared", FIRST))), [
            ("arm-shared", FIRST),
        ])
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("arm-shared", FIRST, url="https://example.org/")))
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("arm-shared", GROUP_SELECT_CAPABILITY_ID)))

    def test_restore_accepts_only_an_opaque_pairing_id(self):
        self.assertEqual(list(CommandDecoder().feed(native_frame("restore", FIRST))), [
            ("restore", FIRST),
        ])
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("restore", FIRST, url="https://example.org/")))
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("restore", GROUP_SELECT_CAPABILITY_ID)))

    def test_browser_session_recheck_accepts_only_the_capability_id(self):
        frame = native_frame("check-browser-session", GROUP_SELECT_CAPABILITY_ID)

        self.assertEqual(list(CommandDecoder().feed(frame)), [
            ("check-browser-session", GROUP_SELECT_CAPABILITY_ID),
        ])
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("check-browser-session", FIRST)))
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame(
                "check-browser-session", GROUP_SELECT_CAPABILITY_ID, browserSession="claimed-process",
            )))

    def test_select_uses_the_existing_opaque_pairing_id(self):
        self.assertEqual(list(CommandDecoder().feed(native_frame("select", FIRST))), [
            ("select", FIRST),
        ])

    def test_group_selection_and_cancellation_use_only_opaque_ids(self):
        additional_sibling = "00000000-0000-4000-8000-000000000005"
        frame = native_frame("select-siblings", FIRST, siblings=[additional_sibling, SECOND])
        frame += native_frame("select-group", FIRST, siblings=[THIRD])
        frame += native_frame("cancel-select", GROUP_SELECT_CAPABILITY_ID)

        self.assertEqual(list(CommandDecoder().feed(frame)), [
            ("select-siblings", FIRST, None, None, (additional_sibling, SECOND)),
            ("select-group", FIRST, None, None, (THIRD,)),
            ("cancel-select", GROUP_SELECT_CAPABILITY_ID),
        ])

    def test_malformed_group_selection_is_rejected(self):
        oversized = [f"00000000-0000-4000-8000-{index:012x}" for index in range(100, 165)]
        for kind in ("select-siblings", "select-group"):
            for siblings in (None, SECOND, [FIRST], [SECOND, SECOND], ["not-an-id"], [7], oversized):
                with self.subTest(kind=kind, siblings=siblings), self.assertRaises(InvalidMessage):
                    list(CommandDecoder().feed(native_frame(kind, FIRST, siblings=siblings)))
            with self.subTest(kind=kind), self.assertRaises(InvalidMessage):
                list(CommandDecoder().feed(native_frame(kind, FIRST, siblings=[], head="unexpected")))

        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("cancel-select", FIRST)))

    def test_verify_selection_requires_only_the_pairing_id_and_a_positive_safe_token(self):
        frame = native_frame("verify-selection", FIRST, visit=17)
        self.assertEqual(list(CommandDecoder().feed(frame)), [
            ("verify-selection", FIRST, None, 17),
        ])

        for visit in (None, True, 0, -1, 1.0, 2**53):
            with self.subTest(visit=visit), self.assertRaises(InvalidMessage):
                list(CommandDecoder().feed(native_frame("verify-selection", FIRST, visit=visit)))
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("verify-selection", FIRST, visit=17, head=HEAD)))

    def test_non_uuid_command_is_rejected(self):
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("arm", "not-an-id")))

    def test_learning_commands_identify_the_exact_head_and_visit(self):
        repository, branch, sha = HEAD
        head = {
            "repository": repository.upper(),
            "branch": branch,
            "sha": sha,
        }
        frame = (
            native_frame("visit", FIRST, head=head, visit=FIRST_VISIT)
            + native_frame("confirm", FIRST, head=head, visit=FIRST_VISIT)
        )

        self.assertEqual(list(CommandDecoder().feed(frame)), [
            ("visit", FIRST, HEAD, FIRST_VISIT),
            ("confirm", FIRST, HEAD, FIRST_VISIT),
        ])

    def test_visit_requires_a_full_sha(self):
        repository, branch, sha = HEAD
        frame = native_frame("visit", FIRST, visit=FIRST_VISIT, head={
            "repository": repository,
            "branch": branch,
            "sha": sha[:7],
        })

        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(frame))

    def test_visit_requires_a_positive_safe_json_integer(self):
        repository, branch, sha = HEAD
        head = {
            "repository": repository,
            "branch": branch,
            "sha": sha,
        }

        for visit in (False, True, -1, 0, 1.0, 2**53, "1"):
            with self.subTest(visit=visit), self.assertRaises(InvalidMessage):
                list(CommandDecoder().feed(native_frame("visit", FIRST, visit=visit, head=head)))

    def test_visit_accepts_the_largest_safe_json_integer(self):
        repository, branch, sha = HEAD
        visit = 2**53 - 1
        frame = native_frame("visit", FIRST, visit=visit, head={
            "repository": repository,
            "branch": branch,
            "sha": sha,
        })

        self.assertEqual(list(CommandDecoder().feed(frame)), [("visit", FIRST, HEAD, visit)])

    def test_observe_and_unwatch_use_the_existing_opaque_id(self):
        frame = native_frame("observe", OBSERVATION) + native_frame("unwatch", FIRST)

        self.assertEqual(list(CommandDecoder().feed(frame)), [
            ("observe", OBSERVATION),
            ("unwatch", FIRST),
        ])

    def test_events_use_byte_length_and_only_send_the_type_and_id(self):
        stream = io.BytesIO()

        write_event(stream, "selected", FIRST)

        frame = stream.getvalue()
        self.assertEqual(HEADER.unpack_from(frame), (len(frame) - HEADER.size,))
        self.assertEqual(json.loads(frame[HEADER.size:]), {
            "type": "selected",
            "id": FIRST,
        })

    def test_shared_capture_reports_only_the_request_and_canonical_ids(self):
        stream = io.BytesIO()

        write_event(stream, "paired-existing", SECOND, existing=FIRST)

        self.assertEqual(json.loads(stream.getvalue()[HEADER.size:]), {
            "type": "paired-existing",
            "id": SECOND,
            "existing": FIRST,
        })

    def test_automatic_confirmation_events_include_the_visit_and_head(self):
        repository, branch, sha = HEAD
        stream = io.BytesIO()

        write_event(stream, "confirm", FIRST, visit=SECOND_VISIT, head=HEAD)

        self.assertEqual(json.loads(stream.getvalue()[HEADER.size:]), {
            "type": "confirm",
            "id": FIRST,
            "visit": SECOND_VISIT,
            "head": {
                "repository": repository,
                "branch": branch,
                "sha": sha,
            },
        })

    def test_learning_status_frame_contains_only_visit_correlation_and_reason(self):
        stream = io.BytesIO()

        write_event(stream, "learning-status", FIRST, visit=FIRST_VISIT, reason="no-matching-checkout")

        self.assertEqual(json.loads(stream.getvalue()[HEADER.size:]), {
            "type": "learning-status",
            "id": FIRST,
            "visit": FIRST_VISIT,
            "reason": "no-matching-checkout",
        })

    def test_restored_event_contains_only_pairing_id_and_verified_capabilities(self):
        stream = io.BytesIO()

        write_event(stream, "restored", FIRST, reverse=False)

        self.assertEqual(json.loads(stream.getvalue()[HEADER.size:]), {
            "type": "restored",
            "id": FIRST,
            "reverse": False,
        })

    def test_restore_readiness_advertises_recheck_without_claiming_a_browser_session(self):
        stream = io.BytesIO()

        write_event(stream, "restore-ready", GROUP_SELECT_CAPABILITY_ID, can_recheck_browser_session=True)

        self.assertEqual(json.loads(stream.getvalue()[HEADER.size:]), {
            "type": "restore-ready",
            "id": GROUP_SELECT_CAPABILITY_ID,
            "canRecheckBrowserSession": True,
        })


class PairingTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.now = 0
        self.pairings = Pairings(self.emit, clock=lambda: self.now)

    def emit(self, kind, pairing_id, *, existing=None):
        if existing is not None:
            self.events.append((kind, pairing_id, existing))
        else:
            self.events.append((kind, pairing_id))

    def test_pairing_requires_current_terminal_focus(self):
        self.pairings.arm(FIRST, 30, None)
        selection = Selection(FRAME, TERMINAL, False)

        self.pairings.observe(selection, {FRAME}, {TERMINAL})

        self.assertEqual(self.events, [])

    def test_existing_focus_does_not_complete_a_new_arm(self):
        self.pairings.arm(FIRST, 30, FOCUSED)

        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})

        self.assertEqual(self.events, [])

    def test_fresh_focus_after_leaving_the_original_terminal_pairs(self):
        self.pairings.arm(FIRST, 30, FOCUSED)
        self.pairings.observe(None, set(), set())

        self.pairings.observe(FOCUSED, {FRAME}, set())

        self.assertEqual(self.events, [("paired", FIRST)])

    def test_focus_on_another_widget_is_not_evidence_for_pairing(self):
        self.pairings.arm(FIRST, 30, None)

        self.pairings.observe(FOCUSED, set(), {(BUS, "/other-widget")})

        self.assertEqual(self.events, [])

    def test_pairing_deadline_applies_even_before_timeout_callback(self):
        self.pairings.arm(FIRST, 30, None)
        self.now = 30

        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})

        self.assertEqual(self.events, [("expired", FIRST)])

    def test_pairing_is_selected_once_on_return_even_without_terminal_focus(self):
        self.pairings.arm(FIRST, 30, None)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})
        self.pairings.observe(None, set(), set())
        visible = Selection(FRAME, TERMINAL, False)

        self.pairings.observe(visible, {FRAME}, set())
        self.pairings.observe(visible, set(), set())

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("selected", FIRST),
        ])

    def test_rebinding_notifies_old_then_new_id(self):
        self.pairings.arm(FIRST, 30, None)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})
        self.pairings.observe(None, set(), set())
        self.pairings.arm(SECOND, 30, None)

        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("forgotten", FIRST),
            ("paired", SECOND),
        ])

    def test_shared_capture_routes_selection_and_cleanup_through_the_canonical_id(self):
        target = ReverseTarget(OWNER, PTYXIS_A)
        self.pairings.arm(FIRST, 30, None, share_existing=True)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: target)
        self.pairings.observe(None, set(), set())
        self.pairings.arm(SECOND, 30, None, share_existing=True)
        self.pairings.observe(FOCUSED, {FRAME}, set())

        self.pairings.forget(SECOND)
        self.pairings.observe(None, set(), set())
        self.pairings.observe(FOCUSED, {FRAME}, set())
        self.pairings.remove_accessible(FRAME)
        self.pairings.forget(FIRST)
        self.pairings.arm(THIRD, 30, None, share_existing=True)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: target)

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("reverse-ready", FIRST),
            ("paired-existing", SECOND, FIRST),
            ("selected", FIRST),
            ("forgotten", FIRST),
            ("paired", THIRD),
            ("reverse-ready", THIRD),
        ])

    def test_shared_capture_upgrades_only_the_canonical_reverse_target(self):
        self.pairings.arm(FIRST, 30, None, share_existing=True)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})
        self.pairings.observe(None, set(), set())
        self.pairings.arm(SECOND, 30, None, share_existing=True)
        target = ReverseTarget(OWNER, PTYXIS_A)

        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: target)
        self.pairings.remove_owner(OWNER.name)

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("paired-existing", SECOND, FIRST),
            ("reverse-ready", FIRST),
            ("forgotten", FIRST),
        ])

    def test_shared_capture_rejects_conflicting_terminal_identity(self):
        target = ReverseTarget(OWNER, PTYXIS_A)
        for selection, captured in (
            (FOCUSED, ReverseTarget(OWNER, PTYXIS_B)),
            (Selection((BUS, "/other-frame"), TERMINAL, True), target),
        ):
            with self.subTest(selection=selection, captured=captured):
                self.pairings.arm(FIRST, 30, None, share_existing=True)
                self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: target)
                self.pairings.observe(None, set(), set())
                self.pairings.arm(SECOND, 30, None, share_existing=True)

                self.pairings.observe(selection, {selection.frame}, {TERMINAL}, lambda _: captured)
                self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})
                self.pairings.forget(FIRST)

                self.assertEqual(self.events, [
                    ("paired", FIRST),
                    ("reverse-ready", FIRST),
                    ("forgotten", SECOND),
                    ("forgotten", FIRST),
                ])
                self.events.clear()

    def test_shared_capture_cannot_give_one_stock_tab_uuid_two_canonical_ids(self):
        target = ReverseTarget(OWNER, PTYXIS_A)
        self.pairings.arm(FIRST, 30, None, share_existing=True)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: target)
        self.pairings.arm(SECOND, 30, FOCUSED, share_existing=True)

        self.pairings.observe(OTHER_FOCUSED, set(), {OTHER_TERMINAL}, lambda _: target)
        self.pairings.observe(FOCUSED, set(), {TERMINAL})

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("reverse-ready", FIRST),
            ("forgotten", SECOND),
            ("selected", FIRST),
        ])

    def test_shared_capture_cannot_reuse_the_selection_that_preceded_its_arm(self):
        self.pairings.arm(FIRST, 30, None, share_existing=True)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})
        self.pairings.arm(SECOND, 30, FOCUSED, share_existing=True)

        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})
        self.now = 30
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("expired", SECOND),
        ])

    def test_browser_forget_cancels_a_pending_arm(self):
        self.pairings.arm(FIRST, 30, None)

        self.pairings.forget(FIRST)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})

        self.assertEqual(self.events, [("forgotten", FIRST)])

    def test_disappearing_terminal_cannot_select_its_old_pairing(self):
        self.pairings.arm(FIRST, 30, None)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})

        self.pairings.remove_terminal(TERMINAL)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("forgotten", FIRST),
        ])

    def test_genuine_reverse_pair_is_advertised_after_forward_pairing_without_tab_uuid(self):
        self.pairings.arm(FIRST, 30, None)

        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: ReverseTarget(OWNER, PTYXIS_A))

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("reverse-ready", FIRST),
        ])

    def test_one_stock_uuid_cannot_match_two_live_terminal_objects(self):
        target = ReverseTarget(OWNER, PTYXIS_A)
        self.pairings.arm(FIRST, 30, None)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: target)
        self.pairings.arm(SECOND, 30, FOCUSED)

        self.pairings.observe(OTHER_FOCUSED, set(), {OTHER_TERMINAL}, lambda _: target)

        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("reverse-ready", FIRST),
            ("paired", SECOND),
        ])

    def test_reverse_selection_echo_does_not_prevent_a_later_manual_return(self):
        self.pairings.arm(FIRST, 30, None)
        self.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: ReverseTarget(OWNER, PTYXIS_A))
        self.pairings.observe(OTHER_FOCUSED, set(), set())
        self.events.clear()

        self.pairings.expect_reverse_echo(TERMINAL)
        self.pairings.observe(FOCUSED, set(), set())
        self.pairings.observe(OTHER_FOCUSED, set(), set())
        self.pairings.observe(FOCUSED, set(), set())

        self.assertEqual(self.events, [("selected", FIRST)])


def withdrawal(tab_uuid, *, sender=OWNER.name, app=PTYXIS_APP):
    message = Gio.DBusMessage.new_method_call(
        GTK_NOTIFICATIONS, NOTIFICATIONS_PATH, GTK_NOTIFICATIONS, REMOVE_NOTIFICATION,
    )
    message.set_sender(sender)
    message.set_body(GLib.Variant("(ss)", (app, tab_uuid)))
    return message


class FocusCaptureTests(unittest.TestCase):
    def setUp(self):
        self.now = 10
        self.capture = FocusCapture(FIRST, OWNER, clock=lambda: self.now)

    def receive(self, message):
        self.capture.filter_message(None, message, True, None)

    def test_stock_withdrawal_correlates_with_one_fresh_terminal_focus(self):
        self.receive(withdrawal(PTYXIS_A))
        self.capture.record_focus(TERMINAL, True)

        reverse = self.capture.reverse_for(FOCUSED, lambda _: Atspi.Role.TERMINAL)

        self.assertEqual(reverse, ReverseTarget(OWNER, PTYXIS_A))

    def test_foreign_sender_and_other_application_do_not_supply_a_tab_uuid(self):
        self.capture.record_focus(TERMINAL, True)
        self.receive(withdrawal(PTYXIS_A, sender=":1.22"))
        self.receive(withdrawal(PTYXIS_A, app="org.example.Other"))

        reverse = self.capture.reverse_for(FOCUSED, lambda _: Atspi.Role.TERMINAL)

        self.assertIsNone(reverse)

    def test_rapid_switch_cannot_attach_the_first_uuid_to_the_second_terminal(self):
        self.capture.record_focus(TERMINAL, True)
        self.receive(withdrawal(PTYXIS_A))
        self.capture.record_focus(TERMINAL, False)
        self.capture.record_focus(OTHER_TERMINAL, True)

        reverse = self.capture.reverse_for(OTHER_FOCUSED, lambda _: Atspi.Role.TERMINAL)

        self.assertIsNone(reverse)

    def test_second_stock_withdrawal_invalidates_an_otherwise_single_focus(self):
        self.receive(withdrawal(PTYXIS_A))
        self.receive(withdrawal(PTYXIS_B))
        self.capture.record_focus(OTHER_TERMINAL, True)

        reverse = self.capture.reverse_for(OTHER_FOCUSED, lambda _: Atspi.Role.TERMINAL)

        self.assertIsNone(reverse)

    def test_stale_withdrawal_does_not_match_a_later_terminal_focus(self):
        self.receive(withdrawal(PTYXIS_A))
        self.now = 11
        self.capture.record_focus(TERMINAL, True)

        reverse = self.capture.reverse_for(FOCUSED, lambda _: Atspi.Role.TERMINAL)

        self.assertIsNone(reverse)


class ReverseSelectionTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.host = NativeHost.__new__(NativeHost)
        self.host.staged_group = None
        self.host.pairings = Pairings(lambda *event: self.events.append(event), clock=lambda: 0)
        self.host.tern = TernPanes(self.host.pairings, self.host.emit, self.host.clear_terminal_selection)
        self.host.pairing_store = PairingStore(None)
        self.host.capture = None
        self.host.passive_capture = None
        self.host.natural = Mock()
        self.host.accessibility = Mock(spec=AccessibilitySession)
        self.host.accessibility.confirms_owner.return_value = True
        self.host.accessibility.can_select_tab.return_value = True
        self.host.ptyxis = Mock(spec=PtyxisSession)
        self.host.ptyxis.verified_owner.return_value = OWNER
        self.host.pairings.arm(FIRST, 30, None)
        reverse = ReverseTarget(OWNER, PTYXIS_A)
        self.host.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _: reverse)
        self.events.clear()

    def test_select_acts_on_the_bound_terminal_uuid(self):
        self.host.handle_command("select", FIRST)

        self.host.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_select_does_not_cross_an_owner_restart(self):
        self.host.ptyxis.verified_owner.return_value = PtyxisOwner(":1.22", 413)

        self.host.handle_command("select", FIRST)

        self.host.ptyxis.select.assert_not_called()
        self.assertEqual(self.events, [("forgotten", FIRST)])

    def test_removing_the_frame_prevents_selecting_its_former_tab(self):
        self.host.pairings.remove_accessible(FRAME)

        self.host.handle_command("select", FIRST)

        self.host.ptyxis.select.assert_not_called()

    def show_tree(self, *frame_selections, active_frame=None, focused_terminal=None):
        roles = {}
        tree_children = {
            (BUS, ACCESSIBLE_ROOT): [],
        }
        states = {}
        for frame, *terminals in frame_selections:
            roles[frame] = Atspi.Role.FRAME
            tree_children[(BUS, ACCESSIBLE_ROOT)].append(frame)
            states[frame] = showing()
            if frame == active_frame:
                states[frame][0] |= 1 << Atspi.StateType.ACTIVE

            tree_children[frame] = terminals
            for terminal in terminals:
                roles[terminal] = Atspi.Role.TERMINAL
                states[terminal] = showing()
                if terminal == focused_terminal:
                    states[terminal][0] |= 1 << Atspi.StateType.FOCUSED

        tree = AccessibleTree(roles, tree_children, states)
        tree.applications = {
            BUS: (OWNER.pid, []),
        }
        tree.confirms_owner = Mock(return_value=True)
        self.host.accessibility = tree
        self.enterContext(patch("host.tab_tether.is_ptyxis", return_value=True))

    def bind_sibling(self, *, pairing_id=SECOND, frame=FRAME, terminal=OTHER_TERMINAL, reverse=None):
        self.host.pairings.arm(pairing_id, 30, None)
        self.host.pairings.observe(Selection(frame, terminal, True), {frame}, {terminal}, lambda _: reverse)
        self.events.clear()

    def test_group_keeps_the_current_sibling_even_if_the_preferred_was_last_observed(self):
        self.bind_sibling()
        self.host.pairings.observe(FOCUSED, {FRAME}, {TERMINAL})
        self.show_tree((FRAME, OTHER_TERMINAL))

        self.host.handle_command("select-group", FIRST, siblings=[SECOND])

        self.host.ptyxis.select.assert_not_called()

    def test_group_keeps_a_showing_sibling_in_another_background_window(self):
        second_frame = (BUS, "/second-frame")
        unlinked = (BUS, "/unlinked")
        self.bind_sibling(frame=second_frame, reverse=ReverseTarget(OWNER, PTYXIS_B))
        self.show_tree((FRAME, unlinked), (second_frame, OTHER_TERMINAL))

        self.host.handle_command("select-group", FIRST, siblings=[SECOND])

        self.host.ptyxis.select.assert_not_called()

    def test_group_keeps_a_visible_link_from_the_first_of_two_staged_frames(self):
        siblings = [f"00000000-0000-4000-8000-{index:012x}" for index in range(100, 230)]

        for index, sibling in enumerate(siblings):
            self.bind_sibling(pairing_id=sibling, terminal=(BUS, f"/linked-{index}"))
        self.show_tree((FRAME, (BUS, "/linked-0")))

        self.host.handle_command("select-siblings", FIRST, siblings=siblings[:64])
        self.host.handle_command("select-siblings", FIRST, siblings=siblings[64:128])
        self.host.handle_command("select-group", FIRST, siblings=siblings[128:])

        self.host.ptyxis.select.assert_not_called()

    def test_overlapping_staged_and_final_links_do_not_carry_into_the_next_selection(self):
        self.bind_sibling(pairing_id=SECOND)
        self.show_tree((FRAME, OTHER_TERMINAL))

        self.host.handle_command("select-siblings", FIRST, siblings=[SECOND])
        self.host.handle_command("select-group", FIRST, siblings=[SECOND])
        self.host.ptyxis.select.assert_not_called()

        self.host.handle_command("select-group", FIRST)

        self.host.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_group_keeps_a_visible_link_only_in_the_second_staged_frame(self):
        final_sibling_id = "00000000-0000-4000-8000-000000000005"
        self.bind_sibling(pairing_id=SECOND, terminal=(BUS, "/hidden-first-sibling"))
        self.bind_sibling(pairing_id=THIRD)
        self.bind_sibling(pairing_id=final_sibling_id, terminal=(BUS, "/hidden-final-sibling"))
        self.show_tree((FRAME, OTHER_TERMINAL))

        self.host.handle_command("select-siblings", FIRST, siblings=[SECOND])
        self.host.handle_command("select-siblings", FIRST, siblings=[THIRD])
        self.host.handle_command("select-group", FIRST, siblings=[final_sibling_id])

        self.host.ptyxis.select.assert_not_called()

    def test_group_chunks_cannot_keep_a_terminal_linked_only_to_another_tab(self):
        self.bind_sibling(reverse=ReverseTarget(OWNER, PTYXIS_B))
        third_terminal = (BUS, "/third-terminal")
        self.bind_sibling(pairing_id=THIRD, terminal=third_terminal)
        self.show_tree((FRAME, third_terminal))

        self.host.handle_command("select-siblings", FIRST, siblings=[THIRD])
        self.host.handle_command("select-siblings", SECOND, siblings=[FIRST])
        self.host.handle_command("select-group", SECOND)

        self.host.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_B))

    def test_interleaving_a_cancel_discards_staged_siblings(self):
        self.bind_sibling()
        self.show_tree((FRAME, OTHER_TERMINAL))

        self.host.handle_command("select-siblings", FIRST, siblings=[SECOND])
        self.host.handle_command("cancel-select", GROUP_SELECT_CAPABILITY_ID)

        self.host.ptyxis.select.assert_not_called()

        self.host.handle_command("select-group", FIRST)

        self.host.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_group_selects_only_the_preferred_when_no_live_sibling_shows_the_pr(self):
        unlinked = (BUS, "/unlinked")
        self.bind_sibling(reverse=ReverseTarget(OWNER, PTYXIS_B))
        self.show_tree((FRAME, unlinked))

        self.host.handle_command("select-group", FIRST, siblings=[SECOND, THIRD])

        self.host.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_group_will_not_redirect_input_in_another_active_ptyxis_window(self):
        second_frame = (BUS, "/second-frame")
        self.show_tree((FRAME, OTHER_TERMINAL), (second_frame,), active_frame=second_frame)

        self.host.handle_command("select-group", FIRST)

        self.host.ptyxis.select.assert_not_called()

    def test_group_will_not_guess_when_the_live_tree_is_ambiguous(self):
        unlinked = (BUS, "/unlinked")
        self.show_tree((FRAME, OTHER_TERMINAL, unlinked))

        self.host.handle_command("select-group", FIRST)

        self.host.ptyxis.select.assert_not_called()

    def test_group_never_activates_a_sibling_when_the_preferred_link_is_gone(self):
        self.bind_sibling(reverse=ReverseTarget(OWNER, PTYXIS_B))
        self.host.pairings.forget(FIRST)
        self.show_tree((FRAME, TERMINAL))

        self.host.handle_command("select-group", FIRST, siblings=[SECOND])

        self.host.ptyxis.select.assert_not_called()

    def test_verify_selection_replies_only_for_the_bound_focused_terminal(self):
        self.show_tree((FRAME, TERMINAL), active_frame=FRAME, focused_terminal=TERMINAL)
        stream = io.BytesIO()

        with patch("host.tab_tether.sys.stdout", Mock(buffer=stream)):
            self.host.handle_command("verify-selection", FIRST, visit_token=17)

        self.assertEqual(json.loads(stream.getvalue()[HEADER.size:]), {
            "type": "selection-verified",
            "id": FIRST,
            "visit": 17,
        })
        self.host.ptyxis.select.assert_not_called()

    def test_verify_selection_refuses_when_focus_left_ptyxis_even_if_terminal_reports_focus(self):
        self.show_tree((FRAME, TERMINAL), focused_terminal=TERMINAL)
        self.host.emit = Mock()

        self.host.handle_command("verify-selection", FIRST, visit_token=17)

        self.host.emit.assert_not_called()

    def test_verify_selection_refuses_when_another_terminal_now_has_focus(self):
        self.show_tree((FRAME, TERMINAL, OTHER_TERMINAL), active_frame=FRAME, focused_terminal=OTHER_TERMINAL)
        self.host.emit = Mock()

        self.host.handle_command("verify-selection", FIRST, visit_token=17)

        self.host.emit.assert_not_called()

    def test_verify_selection_refuses_a_forgotten_binding_even_if_its_tab_is_focused(self):
        self.show_tree((FRAME, TERMINAL), active_frame=FRAME, focused_terminal=TERMINAL)
        self.host.pairings.forget(FIRST)
        self.host.emit = Mock()

        self.host.handle_command("verify-selection", FIRST, visit_token=17)

        self.host.emit.assert_not_called()

    def test_verify_selection_refuses_an_uncertain_accessibility_tree(self):
        self.show_tree((FRAME, TERMINAL), active_frame=FRAME, focused_terminal=TERMINAL)
        self.host.accessibility.parent = Mock(side_effect=UncertainTree)
        self.host.emit = Mock()

        self.host.handle_command("verify-selection", FIRST, visit_token=17)

        self.host.emit.assert_not_called()

    def test_activation_uses_the_unique_owner_and_no_platform_data(self):
        session = PtyxisSession(Mock(), Mock(), Mock())

        with patch("host.tab_tether.call") as call:
            session.select(ReverseTarget(OWNER, PTYXIS_A))

        _, destination, path, interface, method, _, arguments = call.call_args.args
        self.assertEqual((destination, path, interface, method, arguments.unpack()), (
            ":1.21",
            PTYXIS_PATH,
            GTK_ACTIONS,
            "Activate",
            (FOCUS_TAB_ACTION, [PTYXIS_A], {}),
        ))


class FocusRegistrationTests(unittest.TestCase):
    def test_focus_requires_a_registration_newer_than_observation_start(self):
        focus = NaturalFocus(FOCUSED, ReverseTarget(OWNER, PTYXIS_A), 10)
        registration = Registration(OMP_INSTANCE, 700, "421", 10_000_000_000, 1)
        with patch("host.tab_tether.discovery.snapshot_registrations", return_value={
            registration.instance: registration,
        }):
            self.assertEqual(registration_for_focus(focus, 10_000_000_000), (None, "no-fresh-focus-registration"))
            self.assertEqual(registration_for_focus(focus, 9_999_999_999), (registration, None))

    def test_overlapping_focus_evidence_is_refused_even_when_one_session_is_closer(self):
        focus = NaturalFocus(FOCUSED, ReverseTarget(OWNER, PTYXIS_A), 10)
        matching = Registration(OMP_INSTANCE, 700, "421", 10_000_000_000, 1)
        overlapping = Registration("b" * 32, 701, "422", 10_100_000_000, 1)
        with patch("host.tab_tether.discovery.snapshot_registrations", return_value={
            matching.instance: matching,
            overlapping.instance: overlapping,
        }):
            self.assertEqual(registration_for_focus(focus, 9_000_000_000), (None, "ambiguous-focus-registration"))


class BrowserSessionTests(unittest.TestCase):
    stdin_pipe = "pipe:[518]"
    stdout_pipe = "pipe:[827]"

    def setUp(self):
        self.proc = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch("host.restoration._PROC_ROOT", self.proc))
        self.mock_getppid = self.enterContext(patch("host.restoration.os.getppid", return_value=32))
        self.enterContext(patch("host.restoration.time.monotonic", return_value=100))
        self.stdio = self.proc / "self/fd"
        self.stdio.mkdir(parents=True)
        (self.stdio / "0").symlink_to(self.stdin_pipe)
        (self.stdio / "1").symlink_to(self.stdout_pipe)
        self.boot_id = self.proc / "sys/kernel/random/boot_id"
        self.boot_id.parent.mkdir(parents=True)
        self.boot_id.write_text("98a14560-d64d-4e73-b1af-9f335d73dd1b\n", encoding="ascii")

    def process(self, pid, executable, *pipes, start_ticks=8200):
        process = self.proc / str(pid)
        (process / "fd").mkdir(parents=True)
        (process / "exe").symlink_to(executable)
        self.write_process_stat(process, start_ticks)
        for fd, pipe in enumerate(pipes, start=17):
            (process / "fd" / str(fd)).symlink_to(pipe)
        return process

    def write_process_stat(self, process, start_ticks):
        (process / "stat").write_text(f"{process.name} (name with a ) parenthesis) S {'0 ' * 18}{start_ticks}\n",
                                      encoding="ascii")

    def test_direct_firefox_parent_proves_identity_without_a_system_wide_scan(self):
        self.process(32, "/usr/lib/firefox-esr/firefox-esr", self.stdout_pipe, self.stdin_pipe)

        with patch("host.restoration._MAX_PROCESS_ENTRIES", 0):
            session = browser_session(0, 1)

        self.assertRegex(session, r"^[0-9a-f]{64}$")

    def test_proxy_and_tracing_wrapper_report_the_browser_identity_not_their_own(self):
        self.process(32, "/usr/libexec/xdg-native-messaging-proxy")
        self.process(55, "/usr/bin/strace", self.stdin_pipe, self.stdout_pipe)
        self.process(201, "/home/qa/firefox-developer/firefox", self.stdin_pipe, self.stdout_pipe)

        proxied_session = browser_session(0, 1)
        self.mock_getppid.return_value = 55
        traced_session = browser_session(0, 1)
        self.mock_getppid.return_value = 201
        direct_session = browser_session(0, 1)

        self.assertRegex(proxied_session, r"^[0-9a-f]{64}$")
        self.assertEqual(traced_session, proxied_session)
        self.assertEqual(direct_session, proxied_session)

    def test_reopening_the_host_with_new_pipes_preserves_the_browser_session(self):
        firefox = self.process(32, "/usr/bin/firefox", self.stdin_pipe, self.stdout_pipe)
        first_session = browser_session(0, 1)
        for link in (self.stdio / "0", firefox / "fd/17"):
            link.unlink()
            link.symlink_to("pipe:[662]")
        for link in (self.stdio / "1", firefox / "fd/18"):
            link.unlink()
            link.symlink_to("pipe:[724]")

        self.assertRegex(first_session, r"^[0-9a-f]{64}$")
        self.assertEqual(browser_session(0, 1), first_session)

    def test_reused_pid_or_new_boot_cannot_reuse_the_browser_session(self):
        firefox = self.process(32, "/usr/bin/firefox", self.stdin_pipe, self.stdout_pipe)
        old_session = browser_session(0, 1)
        self.write_process_stat(firefox, 8700)
        reused_pid_session = browser_session(0, 1)
        self.boot_id.write_text("64181e6d-355c-4fcc-8743-385eb00cb00d\n", encoding="ascii")
        new_boot_session = browser_session(0, 1)

        for session in (old_session, reused_pid_session, new_boot_session):
            self.assertRegex(session, r"^[0-9a-f]{64}$")
        self.assertEqual(len({old_session, reused_pid_session, new_boot_session}), 3)

    def test_each_pipe_owned_by_a_different_browser_does_not_prove_identity(self):
        self.process(32, "/usr/bin/firefox", self.stdin_pipe, "pipe:[42]")
        self.process(67, "/snap/firefox/9303/usr/lib/firefox/firefox", self.stdout_pipe)

        self.assertIsNone(browser_session(0, 1))

    def test_different_processes_with_the_same_start_ticks_have_different_browser_sessions(self):
        self.process(32, "/usr/lib/firefox/firefox", self.stdin_pipe, self.stdout_pipe)
        self.process(67, "/usr/lib/firefox/firefox", self.stdin_pipe, self.stdout_pipe)
        first_session = browser_session(0, 1)

        self.mock_getppid.return_value = 67
        other_session = browser_session(0, 1)

        self.assertRegex(first_session, r"^[0-9a-f]{64}$")
        self.assertRegex(other_session, r"^[0-9a-f]{64}$")
        self.assertNotEqual(first_session, other_session)

    def test_two_firefox_candidates_owning_both_pipes_is_ambiguous(self):
        self.process(32, "/usr/libexec/xdg-native-messaging-proxy")
        self.process(67, "/snap/firefox/9303/usr/lib/firefox/firefox", self.stdin_pipe, self.stdout_pipe)
        self.process(68, "/usr/lib/firefox/firefox", self.stdin_pipe, self.stdout_pipe)

        self.assertIsNone(browser_session(0, 1))

    def test_unprovable_descriptor_inspection_omits_identity(self):
        self.process(32, "/usr/libexec/xdg-native-messaging-proxy")
        self.process(67, "/usr/lib/firefox/firefox", self.stdin_pipe, self.stdout_pipe)

        with patch("host.restoration._MAX_BROWSER_DESCRIPTORS", 1):
            session = browser_session(0, 1)

        self.assertIsNone(session)


class RestorationTests(unittest.TestCase):
    def setUp(self):
        self.runtime = Path(self.enterContext(TemporaryDirectory()))
        runtime_dir = str(self.runtime)
        self.enterContext(patch.dict(os.environ, {
            "XDG_RUNTIME_DIR": runtime_dir,
        }))
        self.accessibility = self.enterContext(patch("host.tab_tether.AccessibilitySession")).return_value
        self.accessibility.restoration_scope.return_value = "desktop-a"
        self.accessibility.limit_automatic_queries.side_effect = nullcontext
        self.accessibility.confirms_owner.return_value = True
        self.accessibility.confirms_restored_endpoint.return_value = True
        self.ptyxis = self.enterContext(patch("host.tab_tether.PtyxisSession")).return_value
        self.ptyxis.verified_owner.return_value = OWNER
        self.mock_write_event = self.enterContext(patch("host.tab_tether.write_event"))
        self.idle_callbacks = []
        self.enterContext(patch("host.tab_tether.GLib.idle_add", side_effect=self.queue_idle))
        self.registration = Registration(OMP_INSTANCE, 918, "2401", 900, 2)
        self.live_inspection = CheckoutMatches({
            HEAD: self.registration,
        })
        self.mock_inspect_heads = self.enterContext(patch("host.tab_tether.inspect_heads", return_value=self.live_inspection))

    def test_startup_sends_the_browser_session_in_restore_ready(self):
        browser = "a" * 64
        host = self.connect()
        host.loop = Mock()
        stream = io.BytesIO()
        self.mock_write_event.side_effect = write_event
        with (
            patch("host.tab_tether.GLib.io_add_watch"),
            patch("host.tab_tether.restoration.browser_session", return_value=browser),
            patch("host.tab_tether.sys.stdout", Mock(buffer=stream)),
        ):
            host.run()

        stream.seek(0)
        for _ in range(4):
            (size,) = HEADER.unpack(stream.read(HEADER.size))
            stream.seek(size, io.SEEK_CUR)
        (size,) = HEADER.unpack(stream.read(HEADER.size))
        self.assertEqual(json.loads(stream.read(size)), {
            "type": "restore-ready",
            "id": GROUP_SELECT_CAPABILITY_ID,
            "browserSession": browser,
        })

    def queue_idle(self, callback, *args):
        self.idle_callbacks.append((callback, args))
        return 1

    def finish_idle(self):
        callback, args = self.idle_callbacks.pop(0)
        callback(*args)

    def connect(self):
        host = NativeHost()
        self.addCleanup(host.stop)
        return host

    def save_manual_pair(self, *, reverse=True):
        host = self.connect()
        reverse_target = None
        if reverse:
            reverse_target = ReverseTarget(OWNER, PTYXIS_A)

        host.pairings.arm(FIRST, float("inf"), None)
        host.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _selection: reverse_target)
        host.stop()
        self.mock_write_event.reset_mock()

    def save_automatic_pair(self):
        host = self.connect()
        reverse = ReverseTarget(OWNER, PTYXIS_A)
        automatic = AutomaticBinding(HEAD, self.registration)
        host.pairings.bind_automatically(FIRST, FOCUSED, reverse, automatic, FIRST_VISIT)

        host.stop()
        self.mock_write_event.reset_mock()

    def request_automatic_restore(self, host):
        future = Future()
        with patch.object(host.natural.worker, "submit", return_value=future) as submit:
            host.handle_command("restore", FIRST)
            self.finish_idle()

        work, heads = submit.call_args.args
        future.set_result(work(heads))

    def test_fresh_host_restores_manual_pair_without_focus_or_selection_echo(self):
        self.save_manual_pair()
        host = self.connect()

        host.handle_command("restore", FIRST)
        host.pairings.observe(FOCUSED, set(), set())

        self.mock_write_event.assert_called_once()
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("restored", FIRST))
        self.assertEqual(self.mock_write_event.call_args.kwargs, {
            "head": None,
            "reverse": True,
        })
        self.ptyxis.select.assert_not_called()
        self.accessibility.selection.assert_not_called()

        host.pairings.observe(FOCUSED, set(), {TERMINAL})
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("selected", FIRST))

    def test_fresh_host_restores_forward_only_pair_without_inventing_reverse(self):
        self.save_manual_pair(reverse=False)
        host = self.connect()

        host.handle_command("restore", FIRST)

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("restored", FIRST))
        self.assertFalse(self.mock_write_event.call_args.kwargs["reverse"])

    def test_record_from_another_desktop_session_is_not_a_capability(self):
        self.save_manual_pair()
        self.accessibility.restoration_scope.return_value = "desktop-b"
        host = self.connect()

        host.handle_command("restore", FIRST)

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))
        self.assertIsNone(host.pairings.binding(FIRST))

    def test_replaced_ptyxis_owner_expires_old_pair_even_with_same_pid(self):
        self.save_manual_pair()
        self.ptyxis.verified_owner.return_value = PtyxisOwner(":1.89", OWNER.pid)
        host = self.connect()

        host.handle_command("restore", FIRST)

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))
        self.assertIsNone(host.pairings.binding(FIRST))
        self.assertIsNone(host.pairing_store.get(FIRST))

    def test_unknown_forget_deletes_record_before_restore_on_fresh_host(self):
        self.save_manual_pair()
        host = self.connect()

        host.handle_command("forget", FIRST)
        host.handle_command("restore", FIRST)

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))
        self.assertIsNone(host.pairings.binding(FIRST))

    def test_endpoint_removal_deletes_unloaded_record(self):
        self.save_manual_pair()
        host = self.connect()

        host.terminal_removed(TERMINAL)
        host.handle_command("restore", FIRST)

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))
        self.assertIsNone(host.pairings.binding(FIRST))

    def test_automatic_restore_rechecks_local_checkout_and_retains_motion_guards(self):
        self.save_automatic_pair()
        refreshed_registration = replace(self.registration, sequence=7, focus_ns=1100)
        self.mock_inspect_heads.return_value = CheckoutMatches({
            HEAD: refreshed_registration,
        })
        host = self.connect()

        self.request_automatic_restore(host)
        self.finish_idle()

        self.mock_inspect_heads.assert_called_once_with({HEAD})
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("restored", FIRST))
        self.assertEqual(self.mock_write_event.call_args.kwargs["head"], HEAD)

        future = Future()
        with patch("host.tab_tether.matching_heads", return_value={}):
            with patch.object(host.natural.worker, "submit", return_value=future) as submit:
                host.handle_command("select", FIRST)

        work, heads = submit.call_args.args
        future.set_result(work(heads))
        self.finish_idle()
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("forgotten", FIRST))
        self.ptyxis.select.assert_not_called()

    def test_automatic_restore_with_replaced_registration_keeps_shared_manual_pair_only(self):
        original = self.connect()
        reverse = ReverseTarget(OWNER, PTYXIS_A)
        automatic = AutomaticBinding(HEAD, self.registration)
        original.pairings.bind_automatically(FIRST, FOCUSED, reverse, automatic, FIRST_VISIT)
        original.pairings.arm(SECOND, float("inf"), None, share_existing=True)
        original.pairings.observe(FOCUSED, {FRAME}, {TERMINAL}, lambda _selection: reverse)
        original.stop()
        self.mock_write_event.reset_mock()

        replacement_registration = replace(self.registration, start_ticks="2402")
        self.mock_inspect_heads.return_value = CheckoutMatches({
            HEAD: replacement_registration,
        })
        host = self.connect()

        self.request_automatic_restore(host)
        self.finish_idle()

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("restored", FIRST))
        self.assertEqual(self.mock_write_event.call_args.kwargs, {
            "head": None,
            "reverse": True,
        })
        self.assertIsNone(host.pairings.binding(FIRST).automatic)

    def test_delayed_automatic_restore_callback_rechecks_live_checkout(self):
        self.save_automatic_pair()
        host = self.connect()
        delayed_check = Future()
        fresh_check = Future()

        with patch.object(host.natural.worker, "submit", side_effect=(delayed_check, fresh_check)):
            host.handle_command("restore", FIRST)
            self.finish_idle()
            delayed_check.set_result(self.live_inspection)
            with patch("host.tab_tether.time.monotonic", return_value=float("inf")):
                self.finish_idle()

            self.mock_write_event.assert_not_called()
            with patch("host.tab_tether.time.monotonic", return_value=10):
                fresh_check.set_result(self.live_inspection)
                self.finish_idle()

        self.mock_write_event.assert_called_once()
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("restored", FIRST))
        self.assertEqual(self.mock_write_event.call_args.kwargs["head"], HEAD)

    def test_two_delayed_automatic_checks_leave_evidence_for_a_fresh_host(self):
        self.save_automatic_pair()
        host = self.connect()
        delayed_check = Future()
        delayed_retry = Future()

        with patch.object(host.natural.worker, "submit", side_effect=(delayed_check, delayed_retry)):
            host.handle_command("restore", FIRST)
            self.finish_idle()
            for proof in (delayed_check, delayed_retry):
                proof.set_result(self.live_inspection)
                with patch("host.tab_tether.time.monotonic", return_value=float("inf")):
                    self.finish_idle()

        self.mock_write_event.assert_not_called()
        host.stop()
        replacement = self.connect()
        with patch("host.tab_tether.time.monotonic", return_value=10):
            self.request_automatic_restore(replacement)
            self.finish_idle()

        self.mock_write_event.assert_called_once()
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("restored", FIRST))
        self.assertEqual(self.mock_write_event.call_args.kwargs["head"], HEAD)

    def test_incomplete_checkout_inspection_does_not_expire_a_learned_link(self):
        self.save_automatic_pair()
        host = self.connect()
        incomplete = CheckoutMatches({}, inspection_failure="incomplete-checkout-inspection")
        first = Future()
        retry = Future()

        with patch.object(host.natural.worker, "submit", side_effect=(first, retry)):
            host.handle_command("restore", FIRST)
            self.finish_idle()
            first.set_result(incomplete)
            self.finish_idle()

            self.mock_write_event.assert_not_called()
            self.assertIsNone(host.pairings.binding(FIRST))
            retry.set_result(self.live_inspection)
            self.finish_idle()

        self.mock_write_event.assert_called_once()
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("restored", FIRST))
        self.assertEqual(self.mock_write_event.call_args.kwargs["head"], HEAD)

    def test_forget_while_automatic_recheck_is_in_flight_cannot_revive_record(self):
        self.save_automatic_pair()
        host = self.connect()

        self.request_automatic_restore(host)
        host.handle_command("forget", FIRST)
        self.finish_idle()

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))
        self.assertIsNone(host.pairings.binding(FIRST))
        self.assertIsNone(host.pairing_store.get(FIRST))

    def test_terminal_unverifiable_after_native_host_restart_expires_pair(self):
        self.save_manual_pair()
        self.accessibility.confirms_restored_endpoint.return_value = False
        host = self.connect()

        host.handle_command("restore", FIRST)

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))
        self.assertIsNone(host.pairings.binding(FIRST))
        self.ptyxis.select.assert_not_called()

    def save_129_automatic_pairs(self):
        original = self.connect()
        pairing_ids = []
        live_terminals = set()
        live_heads = {}

        for index in range(129):
            pairing_id = str(UUID(int=index + 1, version=4))
            tab_uuid = str(UUID(int=index + 1000, version=4))
            terminal = (BUS, f"/terminal{index}")
            head = (HEAD[0], HEAD[1], f"{index + 1:040x}")
            instance = f"{index + 1:032x}"
            pid = 918 + index
            registration = replace(self.registration, instance=instance, pid=pid)
            selection = Selection(FRAME, terminal, True)
            reverse = ReverseTarget(OWNER, tab_uuid)
            automatic = AutomaticBinding(head, registration)
            original.pairings.bind_automatically(pairing_id, selection, reverse, automatic, index + 1)
            pairing_ids.append(pairing_id)
            live_terminals.add(terminal)
            live_heads[head] = registration

        original.stop()
        return pairing_ids, live_terminals, live_heads

    def test_persists_all_129_learned_tethers(self):
        directory = self.runtime / STORE_DIRECTORY

        pairing_ids, _, _ = self.save_129_automatic_pairs()

        persisted_ids = {record.stem for record in directory.glob("*.json")}
        self.assertEqual(persisted_ids, set(pairing_ids))

    def test_restores_oldest_learned_tether_last_in_a_batch_of_129_after_restart(self):
        pairing_ids, live_terminals, live_heads = self.save_129_automatic_pairs()
        self.mock_write_event.reset_mock()
        closed_id = pairing_ids[-1]
        live_terminals.remove((BUS, "/terminal128"))
        self.accessibility.confirms_restored_endpoint.side_effect = lambda pair: pair.terminal in live_terminals
        self.mock_inspect_heads.return_value = CheckoutMatches(live_heads)
        host = self.connect()
        future = Future()

        oldest_id, *newer_ids = pairing_ids
        oldest_head = (HEAD[0], HEAD[1], "0" * 39 + "1")

        # Ask for the oldest last, after both the former storage and queue limits.
        with patch.object(host.natural.worker, "submit", return_value=future) as submit:
            for pairing_id in (*newer_ids, oldest_id):
                host.handle_command("restore", pairing_id)

            self.finish_idle()

        work, heads = submit.call_args.args
        with patch("host.tab_tether.time.monotonic", return_value=10):
            future.set_result(work(heads))
            self.finish_idle()

        expected_earlier_events = [("restored", pairing_id) for pairing_id in newer_ids[:-1]]
        expected_earlier_events.append(("expired", closed_id))
        events = self.mock_write_event.call_args_list
        self.assertEqual([event.args[1:] for event in events[:-1]], expected_earlier_events)
        self.assertEqual(events[-1].args[1:], ("restored", oldest_id))
        self.assertEqual(events[-1].kwargs, {
            "head": oldest_head,
            "reverse": True,
        })

    def test_deletes_learned_record_when_its_terminal_cannot_be_verified(self):
        self.save_automatic_pair()
        record = self.runtime / STORE_DIRECTORY / f"{FIRST}.json"
        self.assertTrue(record.is_file())
        self.accessibility.confirms_restored_endpoint.return_value = False
        host = self.connect()

        with patch("host.tab_tether.time.monotonic", return_value=10):
            self.request_automatic_restore(host)
            self.finish_idle()

        self.assertFalse(record.exists())

    def test_writes_private_runtime_directory_and_record_when_saving_a_pair(self):
        directory = self.runtime / STORE_DIRECTORY
        record = directory / f"{FIRST}.json"

        self.save_manual_pair()

        record_stat = record.stat()
        self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(record_stat.st_mode), 0o600)
        self.assertEqual(record_stat.st_uid, os.getuid())
        self.assertEqual(json.loads(record.read_text())["scope"], "desktop-a")

    def test_expires_restore_request_when_saved_record_is_public(self):
        self.save_manual_pair()
        record = self.runtime / STORE_DIRECTORY / f"{FIRST}.json"
        record.chmod(0o644)
        host = self.connect()

        host.handle_command("restore", FIRST)

        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))

    def test_symlinked_record_is_not_restored(self):
        self.save_manual_pair()
        record = self.runtime / STORE_DIRECTORY / f"{FIRST}.json"
        target = record.rename(self.runtime / "evidence.json")
        record.symlink_to(target)

        host = self.connect()
        host.handle_command("restore", FIRST)

        self.mock_write_event.assert_called_once()
        self.assertEqual(self.mock_write_event.call_args.args[1:], ("expired", FIRST))


class NaturalPairingTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.events = []
        self.learning_statuses = []
        self.jobs = []
        self.registrations = {}
        self.live_heads = {
            HEAD: OMP_INSTANCE,
        }
        self.focus_sequence = 0
        mocks = self.enterContext(ExitStack())
        mocks.enter_context(patch("host.tab_tether.time.monotonic", side_effect=lambda: self.now))
        mocks.enter_context(patch("host.tab_tether.time.monotonic_ns", side_effect=self.now_ns))
        mocks.enter_context(patch("host.tab_tether.GLib.idle_add", return_value=1))
        mocks.enter_context(patch("host.tab_tether.GLib.timeout_add", return_value=2))
        mocks.enter_context(patch("host.tab_tether.GLib.source_remove"))
        mocks.enter_context(patch("host.tab_tether.write_event", side_effect=self.record_event))
        mocks.enter_context(patch("host.tab_tether.discovery.snapshot_registrations", side_effect=self.snapshot))
        mocks.enter_context(patch("host.tab_tether.discovery.inspect_checkout_matches", side_effect=self.match_local_heads))
        self.arm_focus_reporting_mock = mocks.enter_context(patch(
            "host.tab_tether.discovery.arm_focus_reporting",
            side_effect=lambda: bool(self.registrations),
        ))
        self.accessibility = mocks.enter_context(patch("host.tab_tether.AccessibilitySession")).return_value
        self.accessibility.confirms_owner.return_value = True
        self.accessibility.can_select_tab.return_value = True
        self.accessibility.restoration_scope.return_value = None
        self.accessibility.focused_selection.side_effect = self.focused_selection
        self.accessibility.limit_automatic_queries.side_effect = nullcontext
        self.ptyxis = mocks.enter_context(patch("host.tab_tether.PtyxisSession")).return_value
        self.ptyxis.verified_owner.return_value = OWNER
        self.capture = FocusCapture(OBSERVATION, OWNER, clock=lambda: self.now, passive=True)
        self.capture.bus = Mock(spec=Gio.DBusConnection)
        self.capture.bus.is_closed.return_value = False
        self.ptyxis.capture_focus.return_value = self.capture
        self.host = NativeHost()
        self.host.pairings.clock = lambda: self.now
        self.host.natural.worker.submit = self.submit
        self.addCleanup(self.host.stop)

    def now_ns(self):
        return int(self.now * 1_000_000_000)

    def record_event(
        self, _stream, kind, pairing_id, *, visit=None, head=None, existing=None, reason=None,
        tab=None, browser_session=None, can_recheck_browser_session=False, offer=None, review_group=False,
    ):
        if kind == "learning-status":
            self.learning_statuses.append((pairing_id, visit, reason))
        elif kind == "focus-debug":
            self.events.append((kind, pairing_id, reason, tab))
        elif offer is not None:
            self.events.append((kind, pairing_id, offer))
        elif review_group:
            self.events.append((kind, pairing_id, {"reverse": True, "reviewGroup": True}))
        elif existing is not None:
            self.events.append((kind, pairing_id, existing))
        elif head is not None:
            self.events.append((kind, pairing_id, visit, head))
        elif visit is not None:
            self.events.append((kind, pairing_id, visit))
        elif can_recheck_browser_session:
            self.events.append((kind, pairing_id, {"canRecheckBrowserSession": True}))
        elif browser_session is not None:
            self.events.append((kind, pairing_id, {"browserSession": browser_session}))
        else:
            self.events.append((kind, pairing_id))

    def snapshot(self):
        return self.registrations.copy()

    def match_local_heads(self, registrations, requested_heads):
        return CheckoutMatches({
            head: registrations[instance]
            for head, instance in self.live_heads.items()
            if head in requested_heads and instance in registrations
        })

    def submit(self, work, *args):
        future = Future()
        self.jobs.append((work, args, future))
        return future

    def complete_evidence(self):
        # Return the GTK callback separately so a command can revoke the result before it applies.
        work, args, future = self.jobs.pop(0)
        future.set_result(work(*args))
        callback, *callback_args = GLib.idle_add.call_args.args
        return lambda: callback(*callback_args)

    def finish_worker(self):
        while self.jobs:
            apply = self.complete_evidence()
            apply()

    def focused_selection(self, focus_events):
        selection = self.accessibility.selection.return_value
        if selection is None:
            return None

        terminal_states = showing()
        if selection.focused:
            terminal_states[0] |= 1 << Atspi.StateType.FOCUSED

        tree = AccessibleTree(
            roles={
                TERMINAL: Atspi.Role.TERMINAL,
                OTHER_TERMINAL: Atspi.Role.TERMINAL,
            },
            children={
                selection.frame: [selection.terminal],
            },
            states={
                selection.terminal: terminal_states,
            },
        )
        tree.active_frame = lambda: selection.frame
        return tree.focused_selection(focus_events)


    def show_terminal(self, selection=FOCUSED, tab_uuid=PTYXIS_A, *, sender=OWNER.name):
        self.accessibility.selection.return_value = selection
        self.host.state_changed(selection.terminal, "focused", True)
        self.capture.filter_message(None, withdrawal(tab_uuid, sender=sender), True)

    def publish_focus(self):
        self.focus_sequence += 1
        registration = Registration(OMP_INSTANCE, 700, "421", self.now_ns(), self.focus_sequence)
        self.registrations[registration.instance] = registration
        return registration

    def settle_terminal(self):
        self.now += 0.2
        self.host.observe()
        self.finish_worker()

    def observe_passively(self):
        self.host.handle_command("observe", OBSERVATION)
        self.events.clear()
        self.host.start_passive_capture()
        self.now += 1

    def visit(self, visit_token=FIRST_VISIT, pairing_id=FIRST, head=HEAD):
        self.host.handle_command("visit", pairing_id, head, visit_token)

    def confirm(self, visit_token=SECOND_VISIT):
        self.host.handle_command("confirm", FIRST, HEAD, visit_token)
        self.finish_worker()

    def see_focus(self, selection=FOCUSED, tab_uuid=PTYXIS_A):
        self.now += 1
        registration = self.publish_focus()
        self.show_terminal(selection, tab_uuid)
        self.settle_terminal()
        return registration

    def start_second_visit(self):
        self.observe_passively()
        self.visit()
        registration = self.see_focus()
        self.host.handle_command("unwatch", FIRST)
        self.visit(SECOND_VISIT)
        return registration

    def learn_pair(self):
        self.start_second_visit()
        registration = self.see_focus()
        self.confirm()
        self.events.clear()
        return registration

    def arm_shared(self, pairing_id):
        capture = FocusCapture(pairing_id, OWNER, clock=lambda: self.now)
        capture.bus = Mock(spec=Gio.DBusConnection)
        capture.bus.is_closed.return_value = False
        self.accessibility.selection.return_value = None
        with patch.object(self.ptyxis, "capture_focus", return_value=capture):
            self.host.handle_command("arm-shared", pairing_id)

        return capture

    def capture_shared_selection(self, capture):
        self.accessibility.selection.return_value = FOCUSED
        self.host.state_changed(TERMINAL, "focused", True)
        capture.filter_message(None, withdrawal(PTYXIS_A), True)
        self.now += 0.2
        self.host.observe()

    def test_observe_advertises_learning_protocol(self):
        self.host.handle_command("observe", OBSERVATION)

        self.assertEqual(self.events, [("learning-ready", OBSERVATION)])

    def test_eligible_public_visits_rearm_focus_without_crediting_an_observation(self):
        self.observe_passively()
        self.visit()
        self.finish_worker()
        self.visit()  # Replayed visit must not request another rearm.
        self.finish_worker()
        self.arm_focus_reporting_mock.assert_called_once_with()

        self.host.handle_command("unwatch", FIRST)
        self.visit(SECOND_VISIT)
        self.finish_worker()

        self.assertEqual(self.arm_focus_reporting_mock.call_count, 2)
        self.assertEqual(self.events, [])

    def test_missing_focus_registration_is_reported_without_polling(self):
        self.observe_passively()
        self.visit()

        self.finish_worker()

        self.assertEqual(self.learning_statuses, [
            (FIRST, FIRST_VISIT, "waiting-for-focus"),
            (FIRST, FIRST_VISIT, "no-focus-registration"),
        ])
        self.arm_focus_reporting_mock.assert_called_once_with()

    def test_an_arm_result_cannot_report_for_a_replaced_visit(self):
        self.observe_passively()
        self.visit()
        apply_arm = self.complete_evidence()
        self.visit(SECOND_VISIT)
        self.learning_statuses.clear()

        apply_arm()

        self.assertEqual(self.learning_statuses, [])

    def test_focus_from_another_registered_session_does_not_count_as_a_checkout_miss(self):
        self.observe_passively()
        self.visit()
        other = Registration("b" * 32, 701, "422", 0, 0)
        self.registrations[other.instance] = other
        self.live_heads[HEAD] = other.instance

        self.see_focus()

        self.assertEqual(self.learning_statuses, [
            (FIRST, FIRST_VISIT, "waiting-for-focus"),
            (FIRST, FIRST_VISIT, "focused-session-not-matching"),
        ])

    def test_a_moved_focus_registration_is_not_reported_as_another_session(self):
        self.observe_passively()
        self.visit()
        self.finish_worker()
        self.now += 1
        self.publish_focus()
        self.show_terminal()
        self.now += 0.2
        self.host.observe()
        apply_focus = self.complete_evidence()
        apply_focus()
        self.publish_focus()

        self.finish_worker()

        self.assertEqual(self.learning_statuses[-1], (FIRST, FIRST_VISIT, "focus-registration-changed"))

    def test_a_refusal_from_old_discovery_cannot_report_for_the_replacement_visit(self):
        self.observe_passively()
        self.visit()
        self.finish_worker()
        self.live_heads.clear()
        self.now += 1
        self.publish_focus()
        self.show_terminal()
        self.now += 0.2
        self.host.observe()
        apply_focus = self.complete_evidence()
        apply_focus()
        apply_match = self.complete_evidence()
        self.visit(SECOND_VISIT)
        self.learning_statuses.clear()

        apply_match()

        self.assertEqual(self.learning_statuses, [])

    def test_focus_debug_reports_monitor_failure_instead_of_claiming_focus_is_ready(self):
        self.ptyxis.capture_focus.return_value = None
        self.host.handle_command("observe", OBSERVATION)
        self.host.handle_command("focus-debug", SECOND)
        self.events.clear()

        self.host.start_passive_capture()

        self.assertEqual(self.events, [("focus-debug", SECOND, "monitor-unavailable", None)])

    def test_focus_debug_separates_terminal_identity_from_omp_focus_without_a_pr_visit(self):
        self.observe_passively()
        self.host.handle_command("focus-debug", SECOND)

        self.see_focus()
        self.now += 1
        self.show_terminal(OTHER_FOCUSED, PTYXIS_B)
        self.settle_terminal()

        self.assertEqual([event[2] for event in self.events], [
            "monitor-ready", "tab-verified", "omp-focus-matched", "tab-verified", "no-fresh-focus-registration",
        ])
        omp_tab = self.events[1][3]
        shell_tab = self.events[3][3]
        self.assertRegex(omp_tab, r"^[0-9a-f]{8}$")
        self.assertRegex(shell_tab, r"^[0-9a-f]{8}$")
        self.assertEqual(self.events[2][3], omp_tab)
        self.assertEqual(self.events[4][3], shell_tab)
        self.assertNotEqual(omp_tab, shell_tab)
        self.assertEqual(self.host.pairings.bound, {})
        self.assertEqual(self.learning_statuses, [])

    def test_focus_debug_identifies_an_accessibility_focus_without_a_matching_gtk_notification(self):
        self.observe_passively()
        self.host.handle_command("focus-debug", SECOND)
        self.events.clear()

        self.show_terminal(sender=":1.22")
        self.settle_terminal()

        self.assertEqual(self.events, [("focus-debug", SECOND, "tab-id-unconfirmed", None)])

    def test_focus_debug_does_not_report_a_previous_logs_pending_omp_result(self):
        self.observe_passively()
        self.host.handle_command("focus-debug", SECOND)
        self.publish_focus()
        self.show_terminal()
        self.now += 0.2
        self.host.observe()
        apply_focus = self.complete_evidence()
        self.host.handle_command("focus-debug-off", SECOND)
        self.host.handle_command("focus-debug", THIRD)

        apply_focus()

        self.assertEqual([event[1:3] for event in self.events], [
            (SECOND, "monitor-ready"), (SECOND, "tab-verified"), (THIRD, "monitor-ready"),
        ])

    def test_review_suggestion_binds_only_after_an_explicit_acceptance_without_switching_tabs(self):
        self.observe_passively()
        self.host.handle_command("observe-reviews", OBSERVATION)
        registration = self.see_focus()
        with patch("host.tab_tether.discovery.unique_review_claim", return_value=(registration, "current")):
            self.host.handle_command("suggest-review", FIRST, "author/project#42")
            self.finish_worker()
            (_, _, offer), = self.events
            self.assertIsNone(self.host.pairings.binding(SECOND))

            self.host.handle_command("accept-review", SECOND, offer)
            self.finish_worker()
            self.assertIsNone(self.host.pairings.binding(SECOND))
            self.host.handle_command("commit-review", SECOND)
            self.assertEqual(self.events[-1], ("review-committed", SECOND))
            self.assertTrue(self.host.pairings.binding(SECOND).review_group)
            self.host.handle_command("finish-review", SECOND)

        self.assertTrue(self.host.pairings.binding(SECOND).review_group)
        self.ptyxis.select.assert_not_called()

    def test_review_suggestion_refuses_acceptance_after_the_session_context_changes(self):
        self.observe_passively()
        self.host.handle_command("observe-reviews", OBSERVATION)
        registration = self.see_focus()
        with patch("host.tab_tether.discovery.unique_review_claim", return_value=(registration, "old")) as claim:
            self.host.handle_command("suggest-review", FIRST, "author/project#42")
            self.finish_worker()
            (_, _, offer), = self.events

            claim.return_value = (registration, "new")
            self.host.handle_command("accept-review", SECOND, offer)
            self.finish_worker()

        self.assertIsNone(self.host.pairings.binding(SECOND))
        self.assertEqual(self.events[-1], ("review-refused", SECOND))

    def test_review_commit_is_refused_if_the_prepared_terminal_disappears(self):
        self.observe_passively()
        self.host.handle_command("observe-reviews", OBSERVATION)
        registration = self.see_focus()
        with patch("host.tab_tether.discovery.unique_review_claim", return_value=(registration, "current")):
            self.host.handle_command("suggest-review", FIRST, "author/project#42")
            self.finish_worker()
            (_, _, offer), = self.events
            self.host.handle_command("accept-review", SECOND, offer)
            self.finish_worker()
        self.assertEqual(self.events[-1], ("review-prepared", SECOND))

        self.host.terminal_removed(TERMINAL)
        self.host.handle_command("commit-review", SECOND)

        self.assertEqual(self.events[-1], ("review-refused", SECOND))
        self.assertIsNone(self.host.pairings.binding(SECOND))

    def test_cancelled_review_acceptance_keeps_the_previous_forward_only_manual_tether(self):
        self.observe_passively()
        self.host.handle_command("observe-reviews", OBSERVATION)
        manual = Pairing(FIRST, FRAME, TERMINAL, None)
        self.host.pairings.bound[TERMINAL] = manual
        registration = self.see_focus()
        with patch("host.tab_tether.discovery.unique_review_claim", return_value=(registration, "current")):
            self.host.handle_command("suggest-review", SECOND, "author/project#42")
            self.finish_worker()
            kind, request_id, offer = self.events[-1]
            self.assertEqual((kind, request_id), ("review-offer", SECOND))
            self.host.handle_command("accept-review", THIRD, offer)
            self.finish_worker()
            self.host.handle_command("commit-review", THIRD)
            self.assertEqual(self.events[-1], ("review-committed", THIRD, FIRST))
            self.assertTrue(self.host.pairings.binding(FIRST).review_group)
            self.assertEqual(self.host.pairings.binding(FIRST).reverse, ReverseTarget(OWNER, PTYXIS_A))

        self.host.handle_command("cancel-review", THIRD)

        self.assertEqual(self.host.pairings.binding(FIRST), manual)

    def test_startup_advertises_supported_commands_without_observing_or_selecting(self):
        self.host.loop = Mock()
        with (
            patch("host.tab_tether.GLib.io_add_watch"),
            patch("host.tab_tether.restoration.browser_session", return_value=None),
        ):
            self.host.run()

        self.assertEqual(self.events, [
            ("group-select-ready", GROUP_SELECT_CAPABILITY_ID),
            ("arm-shared-ready", GROUP_SELECT_CAPABILITY_ID),
            ("focus-debug-ready", GROUP_SELECT_CAPABILITY_ID),
            ("review-suggestions-ready", GROUP_SELECT_CAPABILITY_ID),
            ("restore-ready", GROUP_SELECT_CAPABILITY_ID, {"canRecheckBrowserSession": True}),
        ])
        self.assertIsNone(self.host.natural.observed_after)
        self.ptyxis.capture_focus.assert_not_called()
        self.ptyxis.select.assert_not_called()

    def test_rechecking_browser_session_after_startup_reports_proof_on_the_same_connection(self):
        self.host.loop = Mock()
        with (
            patch("host.tab_tether.GLib.io_add_watch"),
            patch("host.tab_tether.restoration.browser_session", side_effect=[None, "firefox-session"]),
        ):
            self.host.run()
            self.events.clear()

            self.host.handle_command("check-browser-session", GROUP_SELECT_CAPABILITY_ID)

        self.assertEqual(self.events, [
            ("restore-ready", GROUP_SELECT_CAPABILITY_ID, {"browserSession": "firefox-session"}),
        ])
        self.assertIsNone(self.host.natural.observed_after)
        self.ptyxis.capture_focus.assert_not_called()
        self.ptyxis.select.assert_not_called()

    def test_replayed_shared_request_cannot_restart_capture_or_occupy_another_terminal(self):
        capture = self.arm_shared(FIRST)
        self.accessibility.selection.return_value = FOCUSED

        self.host.handle_command("arm-shared", FIRST)
        self.capture_shared_selection(capture)
        self.host.handle_command("arm-shared", FIRST)
        self.show_terminal(OTHER_FOCUSED, PTYXIS_B)
        self.settle_terminal()

        self.ptyxis.capture_focus.assert_not_called()
        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("reverse-ready", FIRST),
            ("selection-cleared", GROUP_SELECT_CAPABILITY_ID),
        ])

    def test_shared_frame_activation_closes_the_repeat_capture_without_replacing_its_binding(self):
        initial_capture = self.arm_shared(FIRST)
        self.capture_shared_selection(initial_capture)
        capture = self.arm_shared(SECOND)
        capture_bus = capture.bus
        self.accessibility.selection.return_value = FOCUSED

        self.host.state_changed(FRAME, "active", True)
        self.host.observe()
        self.host.handle_command("forget", SECOND)
        self.host.handle_command("select", FIRST)

        capture_bus.close_sync.assert_called_once_with(None)
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))
        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("reverse-ready", FIRST),
            ("paired-existing", SECOND, FIRST),
        ])

    def test_cancelled_shared_request_closes_capture_and_leaves_the_canonical_route(self):
        initial_capture = self.arm_shared(FIRST)
        self.capture_shared_selection(initial_capture)
        capture = self.arm_shared(SECOND)
        capture_bus = capture.bus

        self.host.handle_command("forget", SECOND)
        self.accessibility.selection.return_value = FOCUSED
        self.host.state_changed(FRAME, "active", True)
        self.host.observe()
        self.host.handle_command("select", FIRST)

        capture_bus.close_sync.assert_called_once_with(None)
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))
        self.assertEqual(self.events, [
            ("paired", FIRST),
            ("reverse-ready", FIRST),
            ("forgotten", SECOND),
        ])

    def test_explicit_capture_preserves_learned_validation_and_keeps_the_id_when_the_head_changes(self):
        self.learn_pair()
        explicit_capture = self.arm_shared(SECOND)
        self.capture_shared_selection(explicit_capture)
        self.host.handle_command("select-group", FIRST)
        self.finish_worker()

        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))
        self.ptyxis.select.reset_mock()
        self.live_heads.clear()
        self.host.handle_command("select-group", FIRST)
        self.finish_worker()

        self.ptyxis.select.assert_not_called()
        self.assertEqual(self.events, [
            ("paired-existing", SECOND, FIRST),
            ("natural-forgotten", FIRST),
        ])

        self.host.handle_command("select-group", FIRST)
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))
        self.host.handle_command("forget", FIRST)
        self.assertEqual(self.events[-1], ("forgotten", FIRST))

    def test_stale_learned_proof_does_not_verify_a_browser_restore_on_a_shared_terminal(self):
        self.learn_pair()
        explicit_capture = self.arm_shared(SECOND)
        self.capture_shared_selection(explicit_capture)
        self.accessibility.role.return_value = Atspi.Role.TERMINAL
        self.accessibility.focused_terminal_frame.return_value = FRAME
        self.live_heads.clear()

        self.host.handle_command("verify-selection", FIRST, visit_token=17)
        self.finish_worker()
        self.host.handle_command("verify-selection", FIRST, visit_token=18)

        self.assertEqual(self.events, [
            ("paired-existing", SECOND, FIRST),
            ("natural-forgotten", FIRST),
            ("selection-verified", FIRST, 18),
        ])

    def test_natural_discovery_cannot_replace_an_explicit_binding_with_matching_evidence(self):
        self.capture_shared_selection(self.arm_shared(FIRST))
        self.observe_passively()
        self.visit(FIRST_VISIT, SECOND)
        self.see_focus()
        self.host.handle_command("unwatch", SECOND)
        self.visit(SECOND_VISIT, SECOND)
        self.see_focus()
        self.host.handle_command("confirm", SECOND, HEAD, SECOND_VISIT)
        self.finish_worker()

        self.host.handle_command("select", SECOND)
        self.ptyxis.select.assert_not_called()
        self.host.handle_command("select", FIRST)
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))
        self.assertEqual(self.events, [])

    def test_legacy_watch_can_never_establish_automatic_pair(self):
        self.observe_passively()
        self.host.handle_command("watch", FIRST, HEAD)
        self.see_focus()

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses, [])
        self.ptyxis.select.assert_not_called()

    def test_first_visit_does_not_pair_or_move_either_endpoint(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.handle_command("select", FIRST)
        self.finish_worker()

        self.assertEqual(self.events, [])
        self.ptyxis.select.assert_not_called()

    def test_two_independent_visits_over_time_pair_only_after_head_confirmation(self):
        self.start_second_visit()
        self.now += FOCUS_CREDIT_SECONDS + 1
        self.see_focus()

        self.assertEqual(self.events, [("confirm", FIRST, SECOND_VISIT, HEAD)])
        self.confirm()
        self.assertEqual(self.events[-1], ("paired", FIRST, SECOND_VISIT))
        self.ptyxis.select.assert_not_called()

    def test_terminal_focus_can_precede_second_visit_without_scanning_unrelated_widgets(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.handle_command("unwatch", FIRST)
        self.accessibility.selection.side_effect = UncertainTree
        self.now += FOCUS_CREDIT_SECONDS + 1
        self.see_focus()
        self.host.state_changed(TERMINAL, "focused", False)

        self.visit(SECOND_VISIT)
        self.finish_worker()
        self.confirm()

        self.assertEqual(self.events, [("confirm", FIRST, SECOND_VISIT, HEAD), ("paired", FIRST, SECOND_VISIT)])
        self.assertNotIn((FIRST, SECOND_VISIT, "waiting-for-focus"), self.learning_statuses)

    def test_repeated_terminal_focus_in_one_browser_visit_does_not_pair(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.see_focus()
        self.see_focus()

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses, [
            (FIRST, FIRST_VISIT, "waiting-for-focus"),
            (FIRST, FIRST_VISIT, "first-visit-credited"),
            (FIRST, FIRST_VISIT, "waiting-for-next-visit"),
        ])

    def test_replayed_browser_visit_cannot_reinforce_first_observation(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.handle_command("unwatch", FIRST)
        self.visit()
        self.see_focus()

        self.assertEqual(self.events, [])

    def test_lower_unseen_visit_cannot_reinforce_first_observation(self):
        self.observe_passively()
        self.visit(THIRD_VISIT)
        self.see_focus()
        self.host.handle_command("unwatch", FIRST)
        self.visit(SECOND_VISIT)
        self.see_focus()

        self.assertEqual(self.events, [])

    def test_learning_continues_after_more_than_16384_visits(self):
        self.observe_passively()
        for visit in range(1, 16385):
            self.visit(visit)
            self.host.handle_command("unwatch", FIRST)

        self.visit(16385)
        self.see_focus()
        self.host.handle_command("unwatch", FIRST)
        self.visit(16386)
        self.see_focus()
        self.confirm(16386)

        self.assertEqual(self.events, [("confirm", FIRST, 16386, HEAD), ("paired", FIRST, 16386)])

    def test_same_registration_timestamp_cannot_credit_a_new_visit(self):
        self.observe_passively()
        self.visit()
        self.show_terminal()
        self.now += 0.05
        registration = self.publish_focus()
        self.now += 0.15
        self.host.observe()
        self.finish_worker()
        self.host.handle_command("unwatch", FIRST)
        self.visit(SECOND_VISIT)
        self.registrations[registration.instance] = replace(registration, sequence=2)
        self.show_terminal()
        self.settle_terminal()

        self.assertEqual(self.events, [])

    def test_same_registration_sequence_cannot_credit_a_new_visit(self):
        registration = self.start_second_visit()
        self.now += 1
        self.registrations[registration.instance] = replace(registration, focus_ns=self.now_ns())
        self.show_terminal()
        self.settle_terminal()

        self.assertEqual(self.events, [])

    def test_overlapping_terminal_focus_does_not_attach_the_wrong_tab(self):
        self.start_second_visit()
        self.show_terminal()
        self.host.state_changed(TERMINAL, "focused", False)
        self.now += 0.05
        self.publish_focus()
        self.show_terminal(OTHER_FOCUSED, PTYXIS_B)
        self.settle_terminal()

        self.assertEqual(self.events, [])
        self.ptyxis.select.assert_not_called()

    def test_overlapping_omp_focus_cannot_credit_a_stock_terminal_focus(self):
        self.start_second_visit()
        self.now += 1
        registration = self.publish_focus()
        other_registration = replace(registration, instance="b" * 32, pid=701)
        self.registrations[other_registration.instance] = other_registration
        self.show_terminal()
        self.settle_terminal()

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses[-1], (FIRST, SECOND_VISIT, "ambiguous-focus-registration"))

    def test_no_producer_means_no_automatic_pair_despite_stock_terminal_focus(self):
        self.start_second_visit()
        self.now += 1
        self.registrations.clear()
        self.show_terminal()
        self.settle_terminal()

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses[-1], (FIRST, SECOND_VISIT, "no-focus-registration"))

    def test_foreign_notification_cannot_credit_genuine_omp_focus(self):
        self.start_second_visit()
        self.now += 1
        self.publish_focus()
        self.show_terminal(sender=":1.22")
        self.settle_terminal()

        self.assertEqual(self.events, [])

    def test_a_focus_timestamp_before_opt_in_cannot_pair(self):
        self.publish_focus()
        self.now += 0.02
        self.host.handle_command("observe", OBSERVATION)
        self.events.clear()
        self.host.start_passive_capture()
        self.visit()
        self.show_terminal()
        self.settle_terminal()
        self.now += 1
        self.host.handle_command("unwatch", FIRST)
        self.visit(SECOND_VISIT)
        self.see_focus()

        self.assertEqual(self.events, [])

    def test_unmatched_focus_credit_expires_before_a_browser_watch(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.handle_command("unwatch", FIRST)
        self.see_focus()
        self.now += FOCUS_CREDIT_SECONDS
        self.visit(SECOND_VISIT)
        self.finish_worker()

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses[-1], (FIRST, SECOND_VISIT, "focus-expired"))

    def test_overlapping_visits_to_same_head_veto_pending_learning(self):
        self.start_second_visit()
        self.visit(THIRD_VISIT, SECOND)
        self.see_focus()

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses[-2:], [
            (FIRST, SECOND_VISIT, "ambiguous-browser-visit"),
            (SECOND, THIRD_VISIT, "ambiguous-browser-visit"),
        ])

    def test_competing_firefox_candidate_does_not_inherit_or_reinforce_evidence(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.handle_command("unwatch", FIRST)
        self.visit(SECOND_VISIT, SECOND)
        self.see_focus()
        self.host.handle_command("unwatch", SECOND)
        self.visit(THIRD_VISIT)
        self.see_focus()

        self.assertEqual(self.events, [])

    def test_candidate_cannot_reuse_credit_from_a_different_ptyxis_tab_uuid(self):
        self.start_second_visit()
        self.see_focus(FOCUSED, PTYXIS_B)

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses[-1], (FIRST, SECOND_VISIT, "evidence-conflict"))

    def test_rotated_process_epoch_cannot_supply_a_second_matching_visit(self):
        registration = self.start_second_visit()
        self.now += 1
        rotated = replace(registration, start_ticks="422", focus_ns=self.now_ns(), sequence=2)
        self.registrations[registration.instance] = rotated
        self.show_terminal()
        self.settle_terminal()

        self.assertEqual(self.events, [])

    def test_unwatch_while_matching_cannot_be_reversed_by_the_worker(self):
        self.start_second_visit()
        self.finish_worker()
        self.now += 1
        self.publish_focus()
        self.show_terminal()
        self.now += 0.2
        self.host.observe()
        apply_focus = self.complete_evidence()
        apply_focus()
        apply_match = self.complete_evidence()
        self.learning_statuses.clear()

        self.host.handle_command("unwatch", FIRST)
        apply_match()

        self.assertEqual(self.events, [])
        self.assertEqual(self.learning_statuses, [])

    def test_stale_firefox_confirmation_does_not_complete_current_visit(self):
        self.start_second_visit()
        self.see_focus()

        self.confirm(FIRST_VISIT)

        self.assertEqual(self.events, [("confirm", FIRST, SECOND_VISIT, HEAD)])

    def test_unwatch_revokes_in_flight_confirmation(self):
        self.start_second_visit()
        self.see_focus()
        self.host.handle_command("confirm", FIRST, HEAD, SECOND_VISIT)
        apply_confirmation = self.complete_evidence()

        self.host.handle_command("unwatch", FIRST)
        apply_confirmation()

        self.assertEqual(self.events, [("confirm", FIRST, SECOND_VISIT, HEAD)])

    def test_another_terminal_focus_cancels_outstanding_confirmation(self):
        self.start_second_visit()
        self.see_focus()
        self.host.handle_command("confirm", FIRST, HEAD, SECOND_VISIT)
        apply_confirmation = self.complete_evidence()
        self.now += 1
        self.publish_focus()
        self.show_terminal(OTHER_FOCUSED, PTYXIS_B)
        self.now += 0.2
        self.host.observe()

        apply_confirmation()
        self.finish_worker()

        self.assertEqual(self.events, [("confirm", FIRST, SECOND_VISIT, HEAD)])

    def test_revalidating_changed_local_head_vetoes_binding(self):
        self.start_second_visit()
        self.see_focus()
        self.live_heads.clear()

        self.confirm()

        self.assertEqual(self.events, [("confirm", FIRST, SECOND_VISIT, HEAD)])
        self.assertEqual(self.learning_statuses[-1], (FIRST, SECOND_VISIT, "no-matching-checkout"))

    def test_opt_out_discards_provisional_evidence(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.handle_command("unwatch", OBSERVATION)
        self.capture.bus = Mock(spec=Gio.DBusConnection)
        self.capture.bus.is_closed.return_value = False
        self.observe_passively()

        self.visit(SECOND_VISIT)
        self.see_focus()

        self.assertEqual(self.events, [])

    def test_forget_discards_provisional_evidence(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.handle_command("forget", FIRST)

        self.visit(SECOND_VISIT)
        self.see_focus()

        self.assertEqual(self.events, [])

    def test_new_host_does_not_inherit_a_provisional_observation(self):
        self.observe_passively()
        self.visit()
        self.see_focus()
        self.host.stop()
        self.host = NativeHost()
        self.host.natural.worker.submit = self.submit
        self.addCleanup(self.host.stop)
        self.capture.bus = Mock(spec=Gio.DBusConnection)
        self.capture.bus.is_closed.return_value = False
        self.observe_passively()

        self.visit(SECOND_VISIT)
        self.see_focus()

        self.assertEqual(self.events, [])

    def test_new_omp_focus_sequence_keeps_the_same_live_bidirectional_pair(self):
        self.learn_pair()
        self.host.state_changed(TERMINAL, "focused", False)
        self.see_focus()

        self.host.handle_command("select", FIRST)
        self.finish_worker()

        self.assertEqual(self.events, [("selected", FIRST)])
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_reverse_activation_echo_cannot_report_terminal_focus_back_to_firefox(self):
        self.learn_pair()
        self.host.state_changed(TERMINAL, "focused", False)
        self.host.handle_command("select", FIRST)
        self.finish_worker()

        self.show_terminal()
        self.settle_terminal()

        self.assertEqual(self.events, [])
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_head_change_forgets_auto_pair_before_a_terminal_focus_report(self):
        self.learn_pair()
        self.live_heads.clear()
        self.host.state_changed(TERMINAL, "focused", False)
        self.see_focus()

        self.assertEqual(self.events, [("forgotten", FIRST)])

    def test_rotated_omp_registration_cannot_reuse_the_old_automatic_pair(self):
        registration = self.learn_pair()
        self.registrations.clear()
        new_registration = replace(registration, instance="b" * 32)
        self.registrations[new_registration.instance] = new_registration
        self.live_heads[HEAD] = new_registration.instance

        self.host.handle_command("select", FIRST)
        self.finish_worker()

        self.assertEqual(self.events, [("forgotten", FIRST)])
        self.ptyxis.select.assert_not_called()

    def test_new_ptyxis_owner_cannot_receive_an_automatic_selection(self):
        self.learn_pair()
        self.ptyxis.verified_owner.return_value = PtyxisOwner(":1.22", 413)

        self.host.handle_command("select", FIRST)
        self.finish_worker()

        self.assertEqual(self.events, [("forgotten", FIRST)])
        self.ptyxis.select.assert_not_called()

    def test_pending_duplicate_tab_cannot_disrupt_or_steal_established_pair(self):
        self.learn_pair()
        self.visit(THIRD_VISIT, SECOND)
        self.host.state_changed(TERMINAL, "focused", False)
        self.see_focus()

        self.host.handle_command("select", SECOND)
        self.host.handle_command("select", FIRST)
        self.finish_worker()

        self.assertEqual(self.events, [("selected", FIRST)])
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_unwatch_and_opt_out_retain_established_pair(self):
        self.learn_pair()
        self.host.handle_command("unwatch", FIRST)
        self.host.handle_command("unwatch", OBSERVATION)

        self.host.handle_command("select", FIRST)
        self.finish_worker()

        self.assertEqual(self.events, [])
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def bind_explicit_sibling(self):
        self.host.pairings.arm(SECOND, self.host.pairings.clock() + 30, None)
        reverse = ReverseTarget(OWNER, PTYXIS_B)
        self.host.pairings.observe(OTHER_FOCUSED, {FRAME}, {OTHER_TERMINAL}, lambda _: reverse)
        self.events.clear()

    def test_group_revalidates_automatic_preference_before_switching(self):
        self.learn_pair()
        self.bind_explicit_sibling()
        self.accessibility.can_select_group.return_value = True
        self.host.handle_command("select-group", FIRST, siblings=[SECOND])
        self.ptyxis.select.assert_not_called()

        self.finish_worker()

        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_A))

    def test_invalid_automatic_sibling_cannot_block_a_preferred_explicit_link(self):
        self.learn_pair()
        self.bind_explicit_sibling()
        self.live_heads.clear()
        self.accessibility.can_select_group.side_effect = lambda _preferred, siblings: not siblings

        self.host.handle_command("select-group", SECOND, siblings=[FIRST])
        self.finish_worker()

        self.assertEqual(self.events, [("forgotten", FIRST)])
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_B))

    def test_invalid_automatic_preference_cannot_activate_any_link(self):
        self.learn_pair()
        self.bind_explicit_sibling()
        self.live_heads.clear()

        self.host.handle_command("select-group", FIRST, siblings=[SECOND])
        self.finish_worker()

        self.assertEqual(self.events, [("forgotten", FIRST)])
        self.ptyxis.select.assert_not_called()

    def test_browser_cancellation_vetoes_a_queued_group_even_after_matching(self):
        self.learn_pair()
        self.host.handle_command("select-group", FIRST)
        apply_match = self.complete_evidence()

        self.host.handle_command("cancel-select", GROUP_SELECT_CAPABILITY_ID)
        apply_match()

        self.ptyxis.select.assert_not_called()

    def test_group_result_that_overruns_its_deadline_cannot_move_ptyxis(self):
        self.learn_pair()
        self.host.handle_command("select-group", FIRST)
        self.now += GROUP_SELECT_SECONDS

        self.finish_worker()

        self.ptyxis.select.assert_not_called()

    def test_verify_selection_revalidates_a_live_automatic_binding_before_replying(self):
        self.learn_pair()
        self.accessibility.role.return_value = Atspi.Role.TERMINAL
        self.accessibility.focused_terminal_frame.return_value = FRAME

        self.host.handle_command("verify-selection", FIRST, visit_token=17)
        self.assertEqual(self.events, [])
        self.finish_worker()

        self.assertEqual(self.events, [("selection-verified", FIRST, 17)])

    def test_verify_selection_does_not_confirm_an_automatic_binding_whose_checkout_no_longer_matches(self):
        self.learn_pair()
        self.accessibility.role.return_value = Atspi.Role.TERMINAL
        self.accessibility.focused_terminal_frame.return_value = FRAME
        self.live_heads.clear()

        self.host.handle_command("verify-selection", FIRST, visit_token=17)
        self.finish_worker()

        self.assertEqual(self.events, [("forgotten", FIRST)])

    def test_verify_selection_cannot_revive_a_binding_forgotten_while_its_checkout_was_verified(self):
        self.learn_pair()
        self.accessibility.role.return_value = Atspi.Role.TERMINAL
        self.accessibility.focused_terminal_frame.return_value = FRAME
        self.host.handle_command("verify-selection", FIRST, visit_token=17)
        apply_match = self.complete_evidence()

        self.host.handle_command("forget", FIRST)
        apply_match()

        self.assertEqual(self.events, [("forgotten", FIRST)])

    def test_manual_unlinked_selection_clears_older_browser_switches_once(self):
        self.learn_pair()
        self.show_terminal(OTHER_FOCUSED, PTYXIS_B)

        self.settle_terminal()
        self.settle_terminal()

        self.assertEqual(self.events, [("selection-cleared", GROUP_SELECT_CAPABILITY_ID)])

    def test_manual_sibling_selection_is_reported_inside_group_echo_window(self):
        self.learn_pair()
        self.bind_explicit_sibling()
        self.host.handle_command("select-group", SECOND, siblings=[FIRST])
        self.finish_worker()
        self.host.pairings.observe(None, set(), set())
        self.show_terminal()

        self.settle_terminal()

        self.assertEqual(self.events, [("selected", FIRST)])
        self.ptyxis.select.assert_called_once_with(ReverseTarget(OWNER, PTYXIS_B))

    def test_group_echo_does_not_hide_a_manual_return_to_the_same_window(self):
        self.learn_pair()
        self.host.handle_command("select-group", FIRST)
        self.finish_worker()
        self.host.pairings.observe(None, set(), set())
        self.show_terminal()
        self.host.state_changed(FRAME, "active", True)

        self.settle_terminal()

        self.assertEqual(self.events, [("selected", FIRST)])

    def test_forget_removes_only_requested_pair(self):
        self.learn_pair()
        self.host.pairings.arm(SECOND, self.host.pairings.clock() + 30, None)
        reverse = ReverseTarget(OWNER, PTYXIS_B)
        self.host.pairings.observe(OTHER_FOCUSED, {FRAME}, {OTHER_TERMINAL}, lambda _: reverse)

        self.host.handle_command("forget", FIRST)
        self.host.handle_command("select", FIRST)
        self.host.handle_command("select", SECOND)
        self.finish_worker()

        self.assertEqual(self.events, [
            ("paired", SECOND),
            ("reverse-ready", SECOND),
            ("forgotten", FIRST),
        ])
        self.ptyxis.select.assert_called_once_with(reverse)


class AccessibleTree(AccessibilitySession):
    def __init__(self, roles, children, states):
        self.tree_roles = roles
        self.tree_children = children
        self.tree_states = states

    def role(self, node):
        return self.tree_roles[node]

    def children(self, node):
        return self.tree_children[node]

    def parent(self, node):
        for parent, children in self.tree_children.items():
            if node in children:
                return parent

        raise UncertainTree

    def states(self, node):
        return self.tree_states[node]


def showing():
    return [(1 << Atspi.StateType.VISIBLE) | (1 << Atspi.StateType.SHOWING), 0]


class TreeTests(unittest.TestCase):
    def test_restore_verifies_hidden_terminal_without_requiring_focus_or_showing_state(self):
        panel = (BUS, "/hidden_panel")
        frame_states = showing()
        hidden_panel_states = [0, 0]
        hidden_terminal_states = [0, 0]
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                TERMINAL: Atspi.Role.TERMINAL,
            },
            children={
                (BUS, ACCESSIBLE_ROOT): [FRAME],
                FRAME: [panel],
                panel: [TERMINAL],
            },
            states={
                FRAME: frame_states,
                panel: hidden_panel_states,
                TERMINAL: hidden_terminal_states,
            },
        )

        self.assertTrue(tree.confirms_restored_endpoint(Pairing(FIRST, FRAME, TERMINAL, None)))

    def test_restore_rejects_frame_duplicated_in_accessibility_tree(self):
        frame_states = showing()
        terminal_states = showing()
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                TERMINAL: Atspi.Role.TERMINAL,
            },
            children={
                (BUS, ACCESSIBLE_ROOT): [FRAME, FRAME],
                FRAME: [TERMINAL],
            },
            states={
                FRAME: frame_states,
                TERMINAL: terminal_states,
            },
        )

        self.assertFalse(tree.confirms_restored_endpoint(Pairing(FIRST, FRAME, TERMINAL, None)))

    def test_focused_terminal_is_verified_in_its_showing_frame_without_scanning_siblings(self):
        panel = (BUS, "/panel")
        frame_states = showing()
        frame_states[0] |= 1 << Atspi.StateType.ACTIVE
        terminal_states = showing()
        terminal_states[0] |= 1 << Atspi.StateType.FOCUSED
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                TERMINAL: Atspi.Role.TERMINAL,
            },
            children={
                (BUS, ACCESSIBLE_ROOT): [FRAME],
                FRAME: [panel, (BUS, "/unresponsive-sibling")],
                panel: [TERMINAL],
            },
            states={
                FRAME: frame_states,
                panel: showing(),
                TERMINAL: terminal_states,
            },
        )
        tree.applications = {
            BUS: (42, []),
        }

        with patch("host.tab_tether.is_ptyxis", return_value=True):
            self.assertEqual(tree.focused_selection({
                TERMINAL: 100,
            }), FOCUSED)

    def test_a_claimed_focus_is_not_evidence_when_the_terminal_ancestor_is_hidden(self):
        panel = (BUS, "/panel")
        terminal_states = showing()
        terminal_states[0] |= 1 << Atspi.StateType.FOCUSED
        tree = AccessibleTree(
            roles={
                TERMINAL: Atspi.Role.TERMINAL,
            },
            children={
                FRAME: [panel],
                panel: [TERMINAL],
            },
            states={
                panel: [0, 0],
                TERMINAL: terminal_states,
            },
        )
        tree.active_frame = lambda: FRAME

        self.assertIsNone(tree.focused_selection({
            TERMINAL: 100,
        }))

    def test_inactive_tab_can_be_selected_even_when_absent_from_the_accessibility_tree(self):
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                OTHER_TERMINAL: Atspi.Role.TERMINAL,
            },
            children={
                FRAME: [OTHER_TERMINAL],
            },
            states={
                FRAME: showing(),
                OTHER_TERMINAL: showing(),
            },
        )
        pair = Pairing(FIRST, FRAME, TERMINAL, ReverseTarget(OWNER, PTYXIS_A))

        self.assertTrue(tree.can_select_tab(pair))

    def test_already_showing_terminal_never_needs_activation_even_in_an_inactive_frame(self):
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                TERMINAL: Atspi.Role.TERMINAL,
            },
            children={
                FRAME: [TERMINAL],
            },
            states={
                FRAME: showing(),
                TERMINAL: showing(),
            },
        )
        pair = Pairing(FIRST, FRAME, TERMINAL, ReverseTarget(OWNER, PTYXIS_A))

        self.assertFalse(tree.can_select_tab(pair))

    def test_two_active_ptyxis_frames_are_ambiguous(self):
        second_frame = (BUS, "/second-frame")
        active = showing()
        active[0] |= 1 << Atspi.StateType.ACTIVE
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                second_frame: Atspi.Role.FRAME,
            },
            children={
                (BUS, ACCESSIBLE_ROOT): [FRAME, second_frame],
            },
            states={
                FRAME: active,
                second_frame: active,
            },
        )
        tree.applications = {
            BUS: (42, []),
        }

        with patch("host.tab_tether.is_ptyxis", return_value=True):
            with self.assertRaises(UncertainTree):
                tree.active_frame()

    def test_two_showing_terminals_are_ambiguous(self):
        second_terminal = (BUS, "/second-terminal")
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                TERMINAL: Atspi.Role.TERMINAL,
                second_terminal: Atspi.Role.TERMINAL,
            },
            children={
                FRAME: [TERMINAL, second_terminal],
            },
            states={
                FRAME: showing(),
                TERMINAL: showing(),
                second_terminal: showing(),
            },
        )

        self.assertIsNone(tree.visible_terminal(FRAME))

    def test_terminal_under_hidden_ancestor_is_not_showing(self):
        hidden_panel = (BUS, "/hidden-panel")
        hidden_terminal = (BUS, "/hidden-terminal")
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
                TERMINAL: Atspi.Role.TERMINAL,
                hidden_panel: Atspi.Role.PANEL,
                hidden_terminal: Atspi.Role.TERMINAL,
            },
            children={
                FRAME: [TERMINAL, hidden_panel],
                hidden_panel: [hidden_terminal],
            },
            states={
                FRAME: showing(),
                TERMINAL: showing(),
                hidden_panel: [0, 0],
                hidden_terminal: showing(),
            },
        )

        self.assertEqual(tree.visible_terminal(FRAME), TERMINAL)

    def test_foreign_bus_reference_is_not_inspected(self):
        tree = AccessibleTree(
            roles={
                FRAME: Atspi.Role.FRAME,
            },
            children={
                FRAME: [(":1.8", "/untrusted")],
            },
            states={},
        )

        with self.assertRaises(UncertainTree):
            tree.visible_terminal(FRAME)
