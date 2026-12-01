import io
import json
import unittest
from unittest.mock import Mock, patch

from gi.repository import Gio, GLib

from host.tab_tether import (
    ACCESSIBLE_ROOT,
    FOCUS_TAB_ACTION,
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
    CommandDecoder,
    FocusCapture,
    InvalidMessage,
    NativeHost,
    Pairing,
    Pairings,
    PtyxisOwner,
    PtyxisSession,
    ReverseTarget,
    Selection,
    UncertainTree,
    write_event,
)


FIRST = "00000000-0000-4000-8000-000000000001"
SECOND = "00000000-0000-4000-8000-000000000002"
PTYXIS_A = "10000000-0000-4000-8000-000000000001"
PTYXIS_B = "10000000-0000-4000-8000-000000000002"
OWNER = PtyxisOwner(":1.21", 412)
BUS = ":1.7"
FRAME = (BUS, "/frame")
TERMINAL = (BUS, "/terminal")
OTHER_TERMINAL = (BUS, "/other-terminal")
FOCUSED = Selection(FRAME, TERMINAL, True)
OTHER_FOCUSED = Selection(FRAME, OTHER_TERMINAL, True)


def native_frame(kind, pairing_id):
    payload = json.dumps({
        "type": kind,
        "id": pairing_id,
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

    def test_select_uses_the_existing_opaque_pairing_id(self):
        self.assertEqual(list(CommandDecoder().feed(native_frame("select", FIRST))), [
            ("select", FIRST),
        ])

    def test_non_uuid_command_is_rejected(self):
        with self.assertRaises(InvalidMessage):
            list(CommandDecoder().feed(native_frame("arm", "not-an-id")))

    def test_events_use_byte_length_and_only_send_the_type_and_id(self):
        stream = io.BytesIO()

        write_event(stream, "selected", FIRST)

        frame = stream.getvalue()
        self.assertEqual(HEADER.unpack_from(frame), (len(frame) - HEADER.size,))
        self.assertEqual(json.loads(frame[HEADER.size:]), {
            "type": "selected",
            "id": FIRST,
        })


class PairingTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.now = 0
        self.pairings = Pairings(self.emit, clock=lambda: self.now)

    def emit(self, kind, pairing_id):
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
        self.host.pairings = Pairings(lambda *event: self.events.append(event), clock=lambda: 0)
        self.host.capture = None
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

    def test_activation_uses_the_unique_owner_and_no_platform_data(self):
        session = PtyxisSession(Mock(), lambda _: None)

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


class AccessibleTree(AccessibilitySession):
    def __init__(self, roles, children, states):
        self.tree_roles = roles
        self.tree_children = children
        self.tree_states = states

    def role(self, node):
        return self.tree_roles[node]

    def children(self, node):
        return self.tree_children[node]

    def states(self, node):
        return self.tree_states[node]


def showing():
    return [(1 << Atspi.StateType.VISIBLE) | (1 << Atspi.StateType.SHOWING), 0]


class TreeTests(unittest.TestCase):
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
            self.assertIsNone(tree.active_frame())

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
