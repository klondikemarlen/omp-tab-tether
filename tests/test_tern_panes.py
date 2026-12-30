import unittest
from unittest.mock import Mock, patch

from gi.repository import Gio, GLib

from host.tab_tether import NativeHost
from host.tern_panes import INTERFACE, PATH, Pane


FIRST = "00000000-0000-4000-8000-000000000001"
SECOND = "00000000-0000-4000-8000-000000000002"
THIRD = "00000000-0000-4000-8000-000000000003"
WINDOW = ":1.17"
OTHER_WINDOW = ":1.18"


class TernPaneTests(unittest.TestCase):
    def setUp(self):
        accessibility = self.enterContext(patch("host.tab_tether.AccessibilitySession")).return_value
        accessibility.restoration_scope.return_value = None
        accessibility.selection.return_value = None
        self.ptyxis = self.enterContext(patch("host.tab_tether.PtyxisSession")).return_value
        self.ptyxis.capture_focus.return_value = None
        self.enterContext(patch("host.tab_tether.GLib.timeout_add", return_value=1))
        self.enterContext(patch("host.tab_tether.GLib.source_remove"))
        self.enterContext(patch("host.tern_panes.Gio.bus_watch_name_on_connection", return_value=2))
        self.enterContext(patch("host.tern_panes.Gio.bus_unwatch_name"))
        self.events = []
        self.enterContext(patch("host.tab_tether.write_event", side_effect=self.observe))
        self.bus = Mock(spec=Gio.DBusConnection)
        self.bus.call_sync.return_value = GLib.Variant("(u)", (1,))
        self.host = NativeHost()
        self.addCleanup(self.host.stop)
        self.host.tern.start(self.bus)

    def observe(self, _stream, kind, pairing_id, **fields):
        self.events.append((kind, pairing_id, fields))

    def pair(self, pairing_id, window, number):
        self.host.handle_command("arm-shared", pairing_id)
        return self.host.tern.pair(Pane(window, number))

    def event(self, window, kind, number, visit=0):
        parameters = GLib.Variant("(stt)", (kind, number, visit))
        self.host.tern.receive(self.bus, window, PATH, INTERFACE, "PaneEvent", parameters)

    def test_equal_pane_numbers_in_different_windows_are_not_interchangeable(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.assertTrue(self.pair(SECOND, OTHER_WINDOW, 7))
        self.assertTrue(self.pair(THIRD, WINDOW, 8))

        self.host.handle_command("select-siblings", FIRST, siblings=[SECOND, THIRD])
        self.host.handle_command("select-group", FIRST)

        self.bus.emit_signal.assert_called_once_with(
            WINDOW, PATH, INTERFACE, "PaneCommand", GLib.Variant("(stat)", ("select", 7, [8])),
        )

    def test_selecting_a_tern_pane_does_not_select_a_ptyxis_tab(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))

        self.host.handle_command("select-group", FIRST)

        self.ptyxis.select.assert_not_called()

    def test_losing_a_window_reports_only_its_pairing_to_firefox(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.assertTrue(self.pair(SECOND, OTHER_WINDOW, 7))
        self.events.clear()

        self.host.tern.window_lost(self.bus, WINDOW)

        self.assertEqual(self.events, [("forgotten", FIRST, {})])

    def test_lost_window_never_routes_to_a_surviving_pane_with_the_same_number(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.assertTrue(self.pair(SECOND, OTHER_WINDOW, 7))

        self.host.tern.window_lost(self.bus, WINDOW)
        self.host.handle_command("select-group", FIRST)
        self.host.handle_command("select-group", SECOND)

        self.bus.emit_signal.assert_called_once_with(
            OTHER_WINDOW, PATH, INTERFACE, "PaneCommand", GLib.Variant("(stat)", ("select", 7, [])),
        )

    def test_a_closed_pane_cannot_confirm_a_pending_browser_switch(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.assertTrue(self.pair(SECOND, WINDOW, 8))
        self.event(WINDOW, "focus", 7)
        self.host.handle_command("verify-selection", FIRST, visit_token=25)
        self.bus.emit_signal.assert_called_once_with(
            WINDOW, PATH, INTERFACE, "PaneCommand", GLib.Variant("(stat)", ("verify", 7, [25])),
        )
        self.events.clear()

        self.event(WINDOW, "closed", 7)
        self.event(WINDOW, "verified", 7, 25)

        self.assertEqual(self.events, [("forgotten", FIRST, {})])

    def test_selecting_a_closed_pane_does_not_switch_to_its_neighbor(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.assertTrue(self.pair(SECOND, WINDOW, 8))
        self.event(WINDOW, "focus", 7)
        self.host.handle_command("verify-selection", FIRST, visit_token=25)

        self.event(WINDOW, "closed", 7)
        self.event(WINDOW, "verified", 7, 25)
        self.host.handle_command("select-group", FIRST)

        self.bus.emit_signal.assert_called_once_with(
            WINDOW, PATH, INTERFACE, "PaneCommand", GLib.Variant("(stat)", ("verify", 7, [25])),
        )

    def test_only_the_selected_window_can_confirm_the_firefox_switch(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.assertTrue(self.pair(SECOND, OTHER_WINDOW, 7))
        self.events.clear()

        self.event(WINDOW, "focus", 7)
        self.host.handle_command("verify-selection", FIRST, visit_token=25)
        self.assertEqual(self.events[-1], ("selected", FIRST, {}))
        self.events.clear()

        self.event(OTHER_WINDOW, "verified", 7, 25)
        self.assertEqual(self.events, [])

        self.event(WINDOW, "verified", 7, 25)
        self.assertEqual(self.events, [
            ("selection-verified", FIRST, {"visit": 25, "tern": True}),
        ])

    def test_pairing_the_same_pane_again_is_accepted(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))

        accepted = self.pair(SECOND, WINDOW, 7)

        self.assertTrue(accepted)

    def test_pairing_the_same_pane_again_reports_the_existing_link(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.events.clear()

        self.pair(SECOND, WINDOW, 7)

        self.assertEqual(self.events, [("paired-existing", SECOND, {"existing": FIRST})])

    def test_pairing_the_same_pane_again_does_not_switch_panes(self):
        self.assertTrue(self.pair(FIRST, WINDOW, 7))
        self.bus.emit_signal.reset_mock()

        self.pair(SECOND, WINDOW, 7)

        self.bus.emit_signal.assert_not_called()

    def test_expired_request_does_not_accept_a_late_pair_command(self):
        self.host.handle_command("arm-shared", FIRST)
        self.host.pairings.clock = lambda: self.host.pairings.pending.deadline

        accepted = self.host.tern.pair(Pane(WINDOW, 7))

        self.assertFalse(accepted)

    def test_late_pair_command_reports_expiration_to_firefox(self):
        self.host.handle_command("arm-shared", FIRST)
        self.host.pairings.clock = lambda: self.host.pairings.pending.deadline

        self.host.tern.pair(Pane(WINDOW, 7))

        self.assertEqual(self.events, [("expired", FIRST, {})])
