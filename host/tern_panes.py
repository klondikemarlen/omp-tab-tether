"""Manual Tern links live only as long as their window's bridge connection."""

from dataclasses import dataclass

from gi.repository import Gio, GLib


INTERFACE = "org.omp.TabTether.Tern"
PATH = "/org/omp/TabTether/Tern"
PAIR_METHOD = Gio.DBusNodeInfo.new_for_xml(f"""
<node><interface name="{INTERFACE}">
  <method name="Pair">
    <arg type="t" direction="in"/>
    <arg type="b" direction="out"/>
  </method>
</interface></node>
""")


@dataclass(frozen=True)
class Pane:
    window: str
    number: int


class TernPanes:
    def __init__(self, pairings, emit, clear_selection):
        self.pairings = pairings
        self.emit = emit
        self.clear_selection = clear_selection
        self.bus = None
        self.armed = None
        self.links = {}
        self.windows = {}
        self.selected = None

    def start(self, bus):
        self.bus = bus
        bus.register_object(PATH, PAIR_METHOD.interfaces[0], self.pair_requested, None, None)
        bus.signal_subscribe(None, INTERFACE, "PaneEvent", PATH, None, Gio.DBusSignalFlags.NONE, self.receive)

    def arm(self, pairing_id):
        if self.bus is None:
            return

        # Only the waiting Firefox host is discoverable. Never queue behind a
        # different profile or inherit its request after the user has moved on.
        try:
            result = self.bus.call_sync(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "RequestName",
                GLib.Variant("(su)", (INTERFACE, 4)), GLib.VariantType.new("(u)"), Gio.DBusCallFlags.NONE, 500, None,
            )
        except GLib.Error:
            return
        if result.unpack()[0] in (1, 4):
            self.armed = pairing_id

    def disarm(self, pairing_id):
        if self.armed != pairing_id:
            return

        self.armed = None
        self.bus.call(
            "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ReleaseName",
            GLib.Variant("(s)", (INTERFACE,)), None, Gio.DBusCallFlags.NONE, 500, None, None,
        )

    def pair_requested(self, _bus, sender, _path, _interface, _method, parameters, invocation):
        number, = parameters.unpack()
        accepted = self.pair(Pane(sender, number))
        invocation.return_value(GLib.Variant("(b)", (accepted,)))

    def pair(self, pane):
        self.pairings.expire()
        pending = self.pairings.pending
        if pending is None or pending.id != self.armed or not 0 < pane.number < 2**53:
            return False

        existing = self.id_for(pane)
        if existing is not None and not pending.share_existing:
            return False

        self.pairings.pending = None
        if existing is not None:
            self.emit("paired-existing", pending.id, existing=existing)
            return True

        if pane.window not in self.windows:
            self.windows[pane.window] = Gio.bus_watch_name_on_connection(
                self.bus, pane.window, Gio.BusNameWatcherFlags.NONE, None, self.window_lost,
            )
        self.links[pending.id] = pane
        self.emit("paired", pending.id)
        self.emit("reverse-ready", pending.id)
        return True

    def id_for(self, pane):
        return next((key for key, target in self.links.items() if target == pane), None)

    def window_lost(self, _bus, window):
        for pairing_id, pane in tuple(self.links.items()):
            if pane.window == window:
                self.forget(pairing_id, closed=True)

    def forget(self, pairing_id, *, closed=False):
        pane = self.links.pop(pairing_id)
        if self.selected == pairing_id:
            self.selected = None
        if not closed:
            self.send(pane, "forget")
        if not any(target.window == pane.window for target in self.links.values()):
            Gio.bus_unwatch_name(self.windows.pop(pane.window))
        self.emit("forgotten", pairing_id)

    def receive(self, _bus, sender, _path, _interface, _signal, parameters):
        if sender not in self.windows or parameters.get_type_string() != "(stt)":
            return

        kind, number, visit = parameters.unpack()
        pairing_id = self.id_for(Pane(sender, number))
        if kind == "closed" and pairing_id is not None:
            self.forget(pairing_id, closed=True)
            return
        if self.pairings.pending is not None:
            return

        if kind == "focus":
            self.selected = pairing_id
            self.clear_selection()
            if pairing_id is not None:
                self.emit("selected", pairing_id)
        elif kind == "verified" and pairing_id is not None and pairing_id == self.selected:
            self.emit("selection-verified", pairing_id, visit=visit, tern=True)

    def verify(self, pairing_id, visit):
        if self.selected == pairing_id and self.pairings.pending is None:
            self.send(self.links[pairing_id], "verify", [visit])

    def select(self, pairing_id, siblings):
        if self.pairings.pending is not None:
            return

        pane = self.links[pairing_id]
        visible_candidates = [
            target.number for key, target in self.links.items()
            if key in siblings and target.window == pane.window
        ]
        self.selected = None
        self.send(pane, "select", visible_candidates)

    def send(self, pane, kind, arguments=()):
        self.bus.emit_signal(
            pane.window, PATH, INTERFACE, "PaneCommand", GLib.Variant("(stat)", (kind, pane.number, arguments)),
        )
