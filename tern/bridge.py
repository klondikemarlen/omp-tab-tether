"""One Tern window, one session-bus connection. Never resolve a pane by name."""

import os

from gi.repository import Gio, GLib


INTERFACE = "org.omp.TabTether.Tern"
PATH = "/org/omp/TabTether/Tern"


class WindowBridge:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.bus.signal_subscribe(None, INTERFACE, "PaneCommand", PATH, None, Gio.DBusSignalFlags.NONE, self.receive)
        self.loop = GLib.MainLoop()
        self.host = None
        self.watch = None
        self.panes = set()
        self.buffer = bytearray()

    def pair(self, number):
        try:
            # Pin the actual host before asking it to pair. Only armed hosts
            # own the public name; all subsequent traffic is point-to-point.
            owner, = self.bus.call_sync(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetNameOwner",
                GLib.Variant("(s)", (INTERFACE,)), GLib.VariantType.new("(s)"), Gio.DBusCallFlags.NONE, 500, None,
            ).unpack()
            if self.host is not None and owner != self.host:
                return False
            accepted, = self.bus.call_sync(
                owner, PATH, INTERFACE, "Pair", GLib.Variant("(t)", (number,)),
                GLib.VariantType.new("(b)"), Gio.DBusCallFlags.NONE, 1500, None,
            ).unpack()
        except GLib.Error:
            return False
        if not accepted:
            return False
        if self.host is None:
            self.host = owner
            self.watch = Gio.bus_watch_name_on_connection(
                self.bus, owner, Gio.BusNameWatcherFlags.NONE, None, self.host_lost,
            )
        self.panes.add(number)
        return True

    def host_lost(self, _bus, _name):
        for number in tuple(self.panes):
            self.forget(number)

    def forget(self, number):
        self.panes.remove(number)
        if not self.panes:
            Gio.bus_unwatch_name(self.watch)
            self.host = None
        print("forget", number, flush=True)

    def receive(self, _bus, sender, _path, _interface, _signal, parameters):
        if sender != self.host or parameters.get_type_string() != "(stat)":
            return
        kind, number, arguments = parameters.unpack()
        if number not in self.panes:
            return
        if kind == "forget":
            self.forget(number)
        elif kind in ("select", "verify"):
            print(kind, number, *arguments, flush=True)

    def event(self, line):
        kind, pane, *arguments = line.decode("ascii").split()
        number = int(pane)
        if kind == "pair":
            accepted = self.pair(number)
            print("paired" if accepted else "refused", number, flush=True)
            return
        if self.host is None:
            return

        visit = int(arguments[0]) if kind == "verified" else 0
        self.bus.emit_signal(self.host, PATH, INTERFACE, "PaneEvent", GLib.Variant("(stt)", (kind, number, visit)))
        if kind == "closed" and number in self.panes:
            self.forget(number)

    def read_input(self, fd, _condition):
        chunk = os.read(fd, 4096)
        if not chunk:
            self.loop.quit()
            return GLib.SOURCE_REMOVE
        self.buffer.extend(chunk)
        while b"\n" in self.buffer:
            line, _, self.buffer = self.buffer.partition(b"\n")
            self.event(line)
        return GLib.SOURCE_CONTINUE

    def run(self):
        GLib.io_add_watch(0, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP, self.read_input)
        self.loop.run()


if __name__ == "__main__":
    WindowBridge().run()
