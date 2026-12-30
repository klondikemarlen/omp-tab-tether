#!/usr/bin/python3
import hashlib
import json
import os
import re
import struct
import sys
import time
import uuid
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field, replace
from importlib import import_module
from itertools import islice
from threading import Lock

import gi
from gi.repository import Gio, GLib

if __package__:
    from . import discovery, restoration, tern_panes
else:
    import discovery
    import restoration
    import tern_panes

gi.require_version("Atspi", "2.0")
Atspi = import_module("gi.repository.Atspi")


HEADER = struct.Struct("=I")
MAX_MESSAGE_BYTES = 4096
PAIRING_SECONDS = 30
FOCUS_SETTLE_MS = 200
ECHO_SECONDS = 1
FOCUS_CREDIT_SECONDS = 30
AUTOMATIC_QUERY_SECONDS = 0.25
AUTOMATIC_BUS_TIMEOUT_MS = 75
MAX_LEARNING_CANDIDATES = 64
MAX_SIBLINGS_PER_COMMAND = 64
GROUP_SELECT_SECONDS = discovery.MAX_MATCH_SECONDS + ECHO_SECONDS
VERIFY_SELECTION_SECONDS = discovery.MAX_MATCH_SECONDS + AUTOMATIC_QUERY_SECONDS
GROUP_SELECT_CAPABILITY_ID = "00000000-0000-4000-8000-000000000000"
MAX_SAFE_JSON_INTEGER = 2**53 - 1
HEAD_REPOSITORY = re.compile(r"[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+")
HEAD_SHA = re.compile(r"[0-9a-f]{40}")
PTYXIS_EXECUTABLE = "/usr/bin/ptyxis"
MAX_TREE_NODES = 512
BUS_SERVICE = "org.a11y.Bus"
BUS_PATH = "/org/a11y/bus"
DBUS = "org.freedesktop.DBus"
DBUS_PATH = "/org/freedesktop/DBus"
PTYXIS_APP = "org.gnome.Ptyxis"
PTYXIS_PATH = "/org/gnome/Ptyxis"
GTK_ACTIONS = "org.gtk.Actions"
FOCUS_TAB_ACTION = "focus-tab-by-uuid"
GTK_NOTIFICATIONS = "org.gtk.Notifications"
NOTIFICATIONS_PATH = "/org/gtk/Notifications"
REMOVE_NOTIFICATION = "RemoveNotification"
REGISTRY = "org.a11y.atspi.Registry"
REGISTRY_PATH = "/org/a11y/atspi/registry"
ACCESSIBLE_ROOT = "/org/a11y/atspi/accessible/root"
ACCESSIBLE = "org.a11y.atspi.Accessible"
OBJECT_EVENTS = "org.a11y.atspi.Event.Object"
CACHE = "org.a11y.atspi.Cache"


class InvalidMessage(Exception):
    pass


class UncertainTree(Exception):
    pass


def is_uuid(value):
    if len(value) != 36:
        return False

    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


def is_restorable_id(value):
    return value != GROUP_SELECT_CAPABILITY_ID and uuid.UUID(value).version == 4


def decode_head(head):
    if type(head) is not dict or head.keys() != {"repository", "branch", "sha"}:
        raise InvalidMessage

    repository = head["repository"]
    branch = head["branch"]
    sha = head["sha"]
    if not all(isinstance(value, str) for value in (repository, branch, sha)):
        raise InvalidMessage
    if not HEAD_REPOSITORY.fullmatch(repository) or not HEAD_SHA.fullmatch(sha):
        raise InvalidMessage
    if not branch or any(ord(character) < 32 or ord(character) == 127 for character in branch):
        raise InvalidMessage

    return repository.lower(), branch, sha


def decode_visit_token(token):
    if type(token) is not int or not 0 < token <= MAX_SAFE_JSON_INTEGER:
        raise InvalidMessage

    return token


class CommandDecoder:
    def __init__(self):
        self.buffer = bytearray()

    def feed(self, data):
        self.buffer.extend(data)
        while len(self.buffer) >= HEADER.size:
            (size,) = HEADER.unpack_from(self.buffer)
            if not 0 < size <= MAX_MESSAGE_BYTES:
                raise InvalidMessage

            end = HEADER.size + size
            if len(self.buffer) < end:
                return

            payload = self.buffer[HEADER.size:end]
            del self.buffer[:end]
            yield self.decode(payload)

    def decode(self, payload):
        try:
            message = json.loads(payload.decode("utf-8"))
            if type(message) is not dict or not {"type", "id"} <= message.keys():
                raise InvalidMessage

            kind = message["type"]
            pairing_id = message["id"]
            if not isinstance(pairing_id, str) or not is_uuid(pairing_id):
                raise InvalidMessage
            if kind == "watch" and message.keys() == {"type", "id", "head"}:
                return kind, pairing_id, decode_head(message["head"])
            if kind in ("visit", "confirm") and message.keys() == {"type", "id", "head", "visit"}:
                return kind, pairing_id, decode_head(message["head"]), decode_visit_token(message["visit"])
            if kind == "verify-selection" and message.keys() == {"type", "id", "visit"}:
                return kind, pairing_id, None, decode_visit_token(message["visit"])
            if kind in ("observe-reviews", "commit-review", "finish-review", "cancel-review", "drop-review-group"):
                if message.keys() != {"type", "id"}:
                    raise InvalidMessage
                return kind, pairing_id
            if kind == "suggest-review" and message.keys() == {"type", "id", "pullRequest"}:
                pull_request = message["pullRequest"]
                if not discovery.is_pull_request_id(pull_request):
                    raise InvalidMessage
                return kind, pairing_id, pull_request
            if kind == "accept-review" and message.keys() == {"type", "id", "offer"}:
                if type(message["offer"]) is not str or not is_restorable_id(message["offer"]):
                    raise InvalidMessage
                return kind, pairing_id, message["offer"]
            if kind in ("select-siblings", "select-group") and message.keys() == {"type", "id", "siblings"}:
                siblings = message["siblings"]
                if type(siblings) is not list or len(siblings) > MAX_SIBLINGS_PER_COMMAND:
                    raise InvalidMessage
                if any(not isinstance(sibling, str) or not is_uuid(sibling) for sibling in siblings):
                    raise InvalidMessage
                if pairing_id in siblings or len(set(siblings)) != len(siblings):
                    raise InvalidMessage

                return kind, pairing_id, None, None, tuple(siblings)
            if (
                kind in ("arm-shared", "focus-debug", "focus-debug-off")
                and message.keys() == {"type", "id"}
                and pairing_id != GROUP_SELECT_CAPABILITY_ID
            ):
                return kind, pairing_id
            if (
                kind in ("cancel-select", "check-browser-session")
                and message.keys() == {"type", "id"}
                and pairing_id == GROUP_SELECT_CAPABILITY_ID
            ):
                return kind, pairing_id
            if kind == "restore" and message.keys() == {"type", "id"} and is_restorable_id(pairing_id):
                return kind, pairing_id
            if kind not in ("arm", "forget", "select", "observe", "unwatch") or message.keys() != {"type", "id"}:
                raise InvalidMessage
        except (ValueError, RecursionError) as error:
            raise InvalidMessage from error

        return kind, pairing_id


def write_event(
    stream,
    kind,
    pairing_id,
    *,
    visit=None,
    head=None,
    existing=None,
    reason=None,
    tab=None,
    reverse=None,
    browser_session=None,
    can_recheck_browser_session=False,
    offer=None,
    review_group=False,
    tern=False,
):
    event = {
        "type": kind,
        "id": pairing_id,
    }
    if existing is not None:
        event["existing"] = existing
    if offer is not None:
        event["offer"] = offer
    if review_group:
        event["reviewGroup"] = True
    if tern:
        event["tern"] = True
    if visit is not None:
        event["visit"] = visit
    if reverse is not None:
        event["reverse"] = reverse
    if reason is not None:
        event["reason"] = reason
    if tab is not None:
        event["tab"] = tab
    if head is not None:
        repository, branch, sha = head
        event["head"] = {
            "repository": repository,
            "branch": branch,
            "sha": sha,
        }
    if browser_session is not None:
        event["browserSession"] = browser_session
    if can_recheck_browser_session:
        event["canRecheckBrowserSession"] = True

    payload = json.dumps(event).encode("utf-8")
    stream.write(HEADER.pack(len(payload)) + payload)
    stream.flush()


@dataclass(frozen=True)
class Selection:
    frame: tuple[str, str]
    terminal: tuple[str, str]
    focused: bool


@dataclass
class PendingPairing:
    id: str
    deadline: float
    previous_focus: Selection | None
    needs_focus_baseline: bool
    share_existing: bool


@dataclass(frozen=True)
class PtyxisOwner:
    name: str
    pid: int


@dataclass(frozen=True)
class ReverseTarget:
    owner: PtyxisOwner
    tab_uuid: str


@dataclass(frozen=True)
class AutomaticBinding:
    head: tuple[str, str, str]
    registration: discovery.Registration


@dataclass(frozen=True)
class Pairing:
    id: str
    frame: tuple[str, str]
    terminal: tuple[str, str]
    reverse: ReverseTarget | None
    automatic: AutomaticBinding | None = None
    has_manual_link: bool = False
    review_group: bool = False


@dataclass(frozen=True)
class PairingEvidence:
    owner: PtyxisOwner
    pair: Pairing

    def encode(self):
        pair = self.pair
        automatic = None
        if pair.automatic is not None:
            registration = pair.automatic.registration
            repository, branch, sha = pair.automatic.head
            automatic = {
                "head": {
                    "repository": repository,
                    "branch": branch,
                    "sha": sha,
                },
                "instance": registration.instance,
                "pid": registration.pid,
                "startTicks": registration.start_ticks,
            }

        tab_uuid = None
        if pair.reverse is not None:
            tab_uuid = pair.reverse.tab_uuid

        return {
            "owner": [self.owner.name, self.owner.pid],
            "frame": list(pair.frame),
            "terminal": list(pair.terminal),
            "reverse": tab_uuid,
            "automatic": automatic,
            "manual": pair.has_manual_link,
            **({"reviewGroup": True} if pair.review_group else {}),
        }

    @classmethod
    def decode(cls, pairing_id, record):
        if type(record) is not dict:
            return None

        owner = record.get("owner")
        frame = record.get("frame")
        terminal = record.get("terminal")
        reverse = record.get("reverse")
        automatic = record.get("automatic")
        manual = record.get("manual")
        review_group = record.get("reviewGroup", False)
        if (
            type(owner) is not list
            or len(owner) != 2
            or not is_unique_bus_name(owner[0])
            or type(owner[1]) is not int
            or not 0 < owner[1] < 2**31
            or not is_accessible_reference(frame)
            or not is_accessible_reference(terminal)
            or frame[0] != terminal[0]
            or type(manual) is not bool
        ):
            return None
        if reverse is not None and (type(reverse) is not str or not is_uuid(reverse)):
            return None
        if type(review_group) is not bool or (review_group and (reverse is None or automatic is not None)):
            return None

        owner = PtyxisOwner(*owner)
        if reverse is not None:
            reverse = ReverseTarget(owner, reverse)
        if automatic is not None:
            if reverse is None:
                return None
            automatic = decode_automatic_binding(automatic)
            if automatic is None:
                return None

        return cls(owner, Pairing(pairing_id, tuple(frame), tuple(terminal), reverse, automatic, manual, review_group))


def is_unique_bus_name(value):
    return isinstance(value, str) and re.fullmatch(r":[0-9]+\.[0-9]+", value) is not None


def is_accessible_reference(value):
    return (
        type(value) is list
        and len(value) == 2
        and is_unique_bus_name(value[0])
        and isinstance(value[1], str)
        and re.fullmatch(r"(?:/[a-zA-Z0-9_]+)+", value[1]) is not None
    )


def decode_automatic_binding(value):
    if type(value) is not dict:
        return None

    instance = value.get("instance")
    pid = value.get("pid")
    start_ticks = value.get("startTicks")
    if (
        not isinstance(instance, str)
        or re.fullmatch(r"[0-9a-f]{32}", instance) is None
        or type(pid) is not int
        or not 0 < pid < 2**31
        or not isinstance(start_ticks, str)
        or not discovery.DECIMAL.fullmatch(start_ticks)
    ):
        return None

    try:
        head = decode_head(value.get("head"))
    except InvalidMessage:
        return None

    # Only the process identity is retained; startup never reuses focus credit.
    registration = discovery.Registration(instance, pid, start_ticks, 0, 0)
    return AutomaticBinding(head, registration)


class Pairings:
    def __init__(self, emit, clock=time.monotonic):
        self.emit = emit
        self.clock = clock
        self.pending = None
        self.bound = {}
        self.last_terminal = None
        self.reverse_echo = None
        self.restored_without_focus = set()

    def arm(self, pairing_id, deadline, selection, *, needs_focus_baseline=False, share_existing=False):
        if self.pending is not None:
            self.forget(self.pending.id)

        previous_focus = None
        if selection is not None and selection.focused:
            previous_focus = selection

        self.pending = PendingPairing(pairing_id, deadline, previous_focus, needs_focus_baseline, share_existing)
        self.expire()

    def has_id(self, pairing_id):
        if self.pending is not None and self.pending.id == pairing_id:
            return True

        return self.binding(pairing_id) is not None

    def binding(self, pairing_id):
        return next((pair for pair in self.bound.values() if pair.id == pairing_id), None)

    def restore(self, pair):
        current = self.bound.get(pair.terminal)
        if current is not None and current.id != pair.id:
            return False
        existing = self.binding(pair.id)
        if existing is not None and existing.terminal != pair.terminal:
            return False
        if pair.automatic is not None and self.conflicts_with_automatic(pair.id, pair.automatic):
            return False
        if pair.reverse is not None and self.validate_reverse(pair.terminal, pair.reverse) is None:
            return False

        self.restored_without_focus.add(pair.terminal)
        self.bound[pair.terminal] = pair
        return True

    def forget(self, pairing_id):
        if self.pending is not None and self.pending.id == pairing_id:
            self.pending = None
            self.emit("forgotten", pairing_id)
            return

        pair = self.binding(pairing_id)
        if pair is not None:
            self.remove_terminal(pair.terminal)

    def remove_terminal(self, terminal, *, notify=True):
        pair = self.bound.pop(terminal, None)
        self.restored_without_focus.discard(terminal)
        if self.last_terminal == terminal:
            self.last_terminal = None
        if self.reverse_echo is not None and self.reverse_echo[0] == terminal:
            self.reverse_echo = None
        if pair is not None and notify:
            self.emit("forgotten", pair.id)

    def remove_accessible(self, reference):
        self.remove_terminal(reference)
        for pair in tuple(self.bound.values()):
            if pair.frame == reference:
                self.remove_terminal(pair.terminal)

    def remove_owner(self, owner_name):
        for pair in tuple(self.bound.values()):
            if pair.reverse is not None and pair.reverse.owner.name == owner_name:
                self.remove_terminal(pair.terminal)

    def remove_application(self, bus_name):
        for terminal in tuple(self.bound):
            if terminal[0] == bus_name:
                self.remove_terminal(terminal)

    def expire(self):
        if self.pending is None or self.clock() < self.pending.deadline:
            return

        pairing_id = self.pending.id
        self.pending = None
        self.emit("expired", pairing_id)

    def expect_reverse_echo(self, terminal, *, background_only=False):
        self.reverse_echo = (terminal, self.clock() + ECHO_SECONDS, background_only)

    def is_reverse_echo(self, terminal, previous_terminal, *, frame_activated):
        if self.reverse_echo is None:
            return False

        expected_terminal, deadline, background_only = self.reverse_echo
        if self.clock() >= deadline:
            self.reverse_echo = None
            return False
        if terminal == expected_terminal:
            self.reverse_echo = None
            # A grouped action ran only with Ptyxis inactive. A new frame
            # activation is a manual return, even inside the echo window.
            return not (background_only and frame_activated)
        if terminal != previous_terminal:
            self.reverse_echo = None

        return False

    def observe(self, selection, active_frames, focused_terminals, reverse_for=None):
        self.expire()
        if self.pending is not None and self.pending.needs_focus_baseline:
            self.pending.needs_focus_baseline = False
            self.pending.previous_focus = selection

        if selection is None:
            self.last_terminal = None
            if self.pending is not None:
                self.pending.previous_focus = None
            return

        terminal = selection.terminal
        previous_terminal = self.last_terminal
        self.last_terminal = terminal
        if self.is_reverse_echo(terminal, previous_terminal, frame_activated=selection.frame in active_frames):
            return
        if self.pair_if_fresh(selection, active_frames, focused_terminals, reverse_for):
            return

        pair = self.bound.get(terminal)
        if pair is None or pair.frame != selection.frame:
            return
        if terminal in self.restored_without_focus:
            if not selection.focused or (terminal not in focused_terminals and selection.frame not in active_frames):
                return
            self.restored_without_focus.remove(terminal)
        elif terminal == previous_terminal:
            return
        if pair.automatic is not None:
            fresh_focus = terminal in focused_terminals or selection.frame in active_frames
            if selection.focused and fresh_focus:
                return pair

            # GTK can expose the new terminal before delivering its focus event.
            self.last_terminal = None
            return

        self.emit("selected", pair.id)

    def pair_if_fresh(self, selection, active_frames, focused_terminals, reverse_for):
        if self.pending is None or self.pending.previous_focus == selection:
            return False

        self.pending.previous_focus = None
        fresh_focus = selection.terminal in focused_terminals
        fresh_activation = selection.frame in active_frames
        if not selection.focused or not (fresh_focus or fresh_activation):
            return False

        reverse = None
        if fresh_focus and reverse_for is not None:
            reverse = reverse_for(selection)
        self.expire()
        if self.pending is None:
            return False

        pairing_id = self.pending.id
        existing = self.bound.get(selection.terminal)
        validated_reverse = self.validate_reverse(selection.terminal, reverse)
        if self.pending.share_existing:
            if reverse is not None and validated_reverse is None:
                self.forget(pairing_id)
                return True
            if existing is not None:
                return self.share_pairing(selection, validated_reverse, existing)

        self.pending = None
        if existing is not None:
            self.emit("forgotten", existing.id)

        self.restored_without_focus.discard(selection.terminal)
        self.bound[selection.terminal] = Pairing(pairing_id, selection.frame, selection.terminal, validated_reverse)
        self.emit("paired", pairing_id)
        if validated_reverse is not None:
            self.emit("reverse-ready", pairing_id)

        return True

    def share_pairing(self, selection, reverse, existing):
        same_frame = selection.frame == existing.frame
        conflicting_reverse = reverse is not None and existing.reverse is not None and reverse != existing.reverse
        if not same_frame or conflicting_reverse:
            self.forget(self.pending.id)
            return True

        pairing_id = self.pending.id
        self.pending = None
        gains_reverse = existing.reverse is None and reverse is not None
        if gains_reverse:
            self.bound[selection.terminal] = replace(existing, reverse=reverse)
        elif existing.automatic is not None and not existing.has_manual_link:
            self.bound[selection.terminal] = replace(existing, has_manual_link=True)

        self.emit("paired-existing", pairing_id, existing=existing.id)
        if gains_reverse:
            self.emit("reverse-ready", existing.id)

        return True

    def discard_automatic_provenance(self, pair):
        manual = replace(pair, automatic=None)
        self.bound[pair.terminal] = manual
        self.emit("natural-forgotten", manual.id)
        return manual

    def permits_automatic(self, pairing_id, selection, reverse, automatic):
        if self.pending is not None or self.binding(pairing_id) is not None:
            return False
        if selection.terminal in self.bound or self.validate_reverse(selection.terminal, reverse) is None:
            return False

        return not self.conflicts_with_automatic(pairing_id, automatic)

    def conflicts_with_automatic(self, pairing_id, automatic):
        return any(
            pair.id != pairing_id
            and pair.automatic is not None
            and (
                pair.automatic.head == automatic.head
                or pair.automatic.registration.instance == automatic.registration.instance
            )
            for pair in self.bound.values()
        )

    def bind_automatically(self, pairing_id, selection, reverse, automatic, visit_token):
        if not self.permits_automatic(pairing_id, selection, reverse, automatic):
            return False

        self.bound[selection.terminal] = Pairing(pairing_id, selection.frame, selection.terminal, reverse, automatic)
        self.emit("paired", pairing_id, visit=visit_token)
        return True

    def can_bind_review_group(self, focus):
        if self.pending is not None or self.validate_reverse(focus.selection.terminal, focus.reverse) is None:
            return False

        existing = self.bound.get(focus.selection.terminal)
        return existing is None or (
            existing.automatic is None
            and not existing.review_group
            and existing.frame == focus.selection.frame
            and existing.reverse in (None, focus.reverse)
        )

    def bind_review_group(self, pairing_id, focus):
        if self.has_id(pairing_id) or not self.can_bind_review_group(focus):
            return None

        selection = focus.selection
        existing = self.bound.get(selection.terminal)
        if existing is None:
            pair = Pairing(pairing_id, selection.frame, selection.terminal, focus.reverse, review_group=True)
        else:
            pair = replace(existing, reverse=focus.reverse, review_group=True)
        self.bound[selection.terminal] = pair
        return pair

    def drop_review_group(self, pairing_id):
        pair = self.binding(pairing_id)
        if pair is None or not pair.review_group:
            return

        self.bound[pair.terminal] = replace(pair, review_group=False)
        self.emit("review-group-dropped", pairing_id)

    def validate_reverse(self, terminal, reverse):
        if reverse is None:
            return None

        for pair in self.bound.values():
            if pair.reverse is None or pair.reverse.owner != reverse.owner:
                continue
            same_terminal = terminal == pair.terminal
            same_tab_uuid = reverse.tab_uuid == pair.reverse.tab_uuid
            if same_terminal != same_tab_uuid:
                return None

        return reverse


def call(bus, destination, path, interface, method, reply_type, arguments=None, *, timeout_ms=500):
    return bus.call_sync(
        destination,
        path,
        interface,
        method,
        arguments,
        GLib.VariantType.new(reply_type),
        Gio.DBusCallFlags.NONE,
        timeout_ms,
        None,
    )


def bus_lookup(bus, method, name, reply_type, *, timeout_ms=500):
    (value,) = call(
        bus, DBUS, DBUS_PATH, DBUS, method, reply_type, GLib.Variant("(s)", (name,)), timeout_ms=timeout_ms,
    ).unpack()
    return value


def has_state(states, state):
    word, bit = divmod(int(state), 32)
    return bool(states[word] & (1 << bit))


def is_showing(states):
    return (
        has_state(states, Atspi.StateType.VISIBLE)
        and has_state(states, Atspi.StateType.SHOWING)
        and not has_state(states, Atspi.StateType.DEFUNCT)
    )


def is_ptyxis(pid):
    try:
        return os.path.samefile(f"/proc/{pid}/exe", PTYXIS_EXECUTABLE)
    except OSError:
        return False


class FocusCapture:
    """Stock Ptyxis notification withdrawals and matching AT-SPI focus, never content."""

    def __init__(self, pairing_id, owner, clock=time.monotonic, *, passive=False):
        self.pairing_id = pairing_id
        self.owner = owner
        self.clock = clock
        self.focused = {}
        self.withdrawals = []
        self.passive = passive
        if passive:
            self.withdrawals = deque(maxlen=3)
        self.withdrawal_lock = Lock()
        self.focus_overflow = False
        self.bus = None

    def start(self):
        address = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION)
        flags = Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION
        self.bus = Gio.DBusConnection.new_for_address_sync(address, flags, None, None)
        self.bus.set_exit_on_close(False)
        self.bus.add_filter(self.filter_message)
        rule = (
            f"type='method_call',sender='{self.owner.name}',destination='{GTK_NOTIFICATIONS}',"
            f"path='{NOTIFICATIONS_PATH}',interface='{GTK_NOTIFICATIONS}',"
            f"member='{REMOVE_NOTIFICATION}',arg0='{PTYXIS_APP}'"
        )
        arguments = GLib.Variant("(asu)", ([rule], 0))
        call(self.bus, DBUS, DBUS_PATH, DBUS + ".Monitoring", "BecomeMonitor", "()", arguments)

    def filter_message(self, _bus, message, incoming, _data=None):
        if not incoming or message.get_message_type() != Gio.DBusMessageType.METHOD_CALL:
            return message

        tab_uuid = self.parse_withdrawal(message)
        # Gio invokes filters on its worker thread.
        if tab_uuid is not None:
            with self.withdrawal_lock:
                if self.passive or len(self.withdrawals) < 2:
                    self.withdrawals.append((tab_uuid, self.clock()))

        # Dispatch would make the monitor reply to a call it doesn't own.
        return None

    def parse_withdrawal(self, message):
        if (
            message.get_sender() != self.owner.name
            or message.get_destination() != GTK_NOTIFICATIONS
            or message.get_path() != NOTIFICATIONS_PATH
            or message.get_interface() != GTK_NOTIFICATIONS
            or message.get_member() != REMOVE_NOTIFICATION
            or message.get_signature() != "ss"
        ):
            return None

        app, tab_uuid = message.get_body().unpack()
        if app == PTYXIS_APP and is_uuid(tab_uuid):
            return tab_uuid

        return None

    def record_focus(self, reference, enabled):
        if not enabled:
            if reference in self.focused:
                self.focused[reference] = None
            return

        if len(self.focused) >= MAX_TREE_NODES:
            self.focus_overflow = True
            return

        if self.passive and reference in self.focused and self.focused[reference] is None:
            self.focus_overflow = True

        self.focused.setdefault(reference, self.clock())

    def reverse_for(self, selection, role):
        focus_time = self.focused.get(selection.terminal)
        if self.focus_overflow or len(self.withdrawals) != 1 or focus_time is None:
            return None

        ((tab_uuid, withdrawal_time),) = self.withdrawals
        if abs(withdrawal_time - focus_time) > FOCUS_SETTLE_MS / 1000:
            return None

        for reference in self.focused:
            if reference != selection.terminal and role(reference) == Atspi.Role.TERMINAL:
                return None

        return ReverseTarget(self.owner, tab_uuid)

    def discard(self):
        self.focused.clear()
        self.focus_overflow = False
        with self.withdrawal_lock:
            self.withdrawals.clear()

    def take_passive_focus(self, selection):
        focus_time = self.focused.get(selection.terminal)
        settle_seconds = FOCUS_SETTLE_MS / 1000
        if not selection.focused or focus_time is None or self.clock() - focus_time > ECHO_SECONDS:
            return None
        if self.focus_overflow:
            return None

        # Old withdrawals without corresponding focus cannot poison a new gesture.
        with self.withdrawal_lock:
            recent = [event for event in self.withdrawals if event[1] >= focus_time - settle_seconds]
            self.withdrawals.clear()

        if len(recent) != 1:
            return None

        ((tab_uuid, withdrawal_time),) = recent
        if abs(withdrawal_time - focus_time) > settle_seconds:
            return None

        return NaturalFocus(selection, ReverseTarget(self.owner, tab_uuid), focus_time)


    def close(self):
        bus = self.bus
        self.bus = None
        if bus is not None and not bus.is_closed():
            try:
                if self.passive:
                    bus.close(None, None, None)
                else:
                    bus.close_sync(None)
            except GLib.Error:
                pass


class PtyxisSession:
    def __init__(self, bus, owner_lost, owner_available):
        self.bus = bus
        self.owner_lost = owner_lost
        self.owner_available = owner_available
        bus.signal_subscribe(
            DBUS, DBUS, "NameOwnerChanged", DBUS_PATH, PTYXIS_APP,
            Gio.DBusSignalFlags.NONE, self.owner_changed,
        )

    def owner_changed(self, _bus, _sender, _path, _interface, _signal, parameters):
        _name, old_owner, new_owner = parameters.unpack()
        if old_owner:
            self.owner_lost(old_owner)
        if new_owner:
            self.owner_available()

    def verified_owner(self, *, timeout_ms=500):
        name = bus_lookup(self.bus, "GetNameOwner", PTYXIS_APP, "(s)", timeout_ms=timeout_ms)
        uid = bus_lookup(self.bus, "GetConnectionUnixUser", name, "(u)", timeout_ms=timeout_ms)
        pid = bus_lookup(self.bus, "GetConnectionUnixProcessID", name, "(u)", timeout_ms=timeout_ms)
        if not name.startswith(":") or uid != os.getuid() or not is_ptyxis(pid):
            return None

        return PtyxisOwner(name, pid)

    def capture_focus(self, pairing_id, *, passive=False):
        timeout_ms = 500
        if passive:
            timeout_ms = AUTOMATIC_BUS_TIMEOUT_MS

        owner = self.verified_owner(timeout_ms=timeout_ms)
        if owner is None:
            return None

        arguments = GLib.Variant("(s)", (FOCUS_TAB_ACTION,))
        ((enabled, signature, _state),) = call(
            self.bus, owner.name, PTYXIS_PATH, GTK_ACTIONS, "Describe", "((bgav))", arguments,
            timeout_ms=timeout_ms,
        ).unpack()
        if not enabled or signature != "s":
            return None

        capture = FocusCapture(pairing_id, owner, passive=passive)
        try:
            capture.start()
        except GLib.Error:
            capture.close()
            raise

        return capture

    def select(self, reverse):
        arguments = GLib.Variant("(sava{sv})", (
            FOCUS_TAB_ACTION,
            [GLib.Variant("s", reverse.tab_uuid)],
            {},
        ))
        call(self.bus, reverse.owner.name, PTYXIS_PATH, GTK_ACTIONS, "Activate", "()", arguments)


class AccessibilitySession:
    def __init__(self, host):
        self.query_deadline = None
        self.host = host
        self.applications = {}
        self.session_bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        (address,) = call(self.session_bus, BUS_SERVICE, BUS_PATH, BUS_SERVICE, "GetAddress", "(s)").unpack()
        flags = Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION
        self.bus = Gio.DBusConnection.new_for_address_sync(address, flags, None, None)
        self.bus.set_exit_on_close(False)
        self.bus.connect("closed", self.bus_closed)
        arguments = GLib.Variant("(su)", (REGISTRY, 0))
        call(self.bus, DBUS, DBUS_PATH, DBUS, "StartServiceByName", "(u)", arguments)
        self.registry_owner = self.watch_service(self.bus, REGISTRY)
        self.watch_service(self.session_bus, BUS_SERVICE)
        registry_root = (self.registry_owner, ACCESSIBLE_ROOT)
        self.subscribe(self.registry_owner, OBJECT_EVENTS, "ChildrenChanged", self.desktop_changed, path=ACCESSIBLE_ROOT)
        for bus_name, path in self.children(registry_root):
            self.add_application(bus_name, path)

    def watch_service(self, bus, name):
        bus.signal_subscribe(
            DBUS, DBUS, "NameOwnerChanged", DBUS_PATH, name,
            Gio.DBusSignalFlags.NONE, self.service_changed,
        )
        return bus_lookup(bus, "GetNameOwner", name, "(s)")

    def service_changed(self, _bus, _sender, _path, _interface, _signal, parameters):
        _name, old_owner, _new_owner = parameters.unpack()
        if old_owner:
            self.host.stop()

    def bus_closed(self, *_args):
        self.host.stop()

    def restoration_scope(self):
        # Unique connection names are only durable within their original bus.
        try:
            buses = [
                call(bus, DBUS, DBUS_PATH, DBUS, "GetId", "(s)").unpack()[0]
                for bus in (self.session_bus, self.bus)
            ]
        except GLib.Error:
            return None

        desktop = [os.environ.get(key, "") for key in ("XDG_SESSION_ID", "WAYLAND_DISPLAY", "DISPLAY")]
        return hashlib.sha256(json.dumps([*buses, *desktop]).encode()).hexdigest()

    def confirms_owner(self, owner, reference, *, timeout_ms=500):
        application = self.applications.get(reference[0])
        if application is None or application[0] != owner.pid:
            return False

        pid = bus_lookup(self.bus, "GetConnectionUnixProcessID", reference[0], "(u)", timeout_ms=timeout_ms)
        return pid == owner.pid

    def subscribe(self, sender, interface, signal, callback, path=None, detail=None):
        return self.bus.signal_subscribe(
            sender, interface, signal, path, detail, Gio.DBusSignalFlags.NONE, callback,
        )

    def desktop_changed(self, _bus, _sender, _path, _interface, _signal, parameters):
        if parameters.get_type_string() != "(siiva{sv})":
            return

        operation = parameters.get_child_value(0).get_string()
        reference = parameters.get_child_value(3).get_variant()
        if reference.get_type_string() != "(so)":
            return

        bus_name, path = reference.unpack()
        if operation == "add":
            self.add_application(bus_name, path)
        elif operation == "remove":
            self.remove_application(bus_name)

    def add_application(self, bus_name, path):
        if not bus_name.startswith(":") or path != ACCESSIBLE_ROOT or bus_name in self.applications:
            return

        try:
            pid = bus_lookup(self.bus, "GetConnectionUnixProcessID", bus_name, "(u)")
            if not is_ptyxis(pid):
                return

            # GTK emits state and hierarchy events only while an AT is listening.
            for event_type in ("object:state-changed", "object:children-changed"):
                args = GLib.Variant("(sass)", (event_type, [], bus_name))
                call(self.bus, self.registry_owner, REGISTRY_PATH, REGISTRY, "RegisterEvent", "()", args)
        except GLib.Error:
            return

        subscriptions = [
            self.subscribe(DBUS, DBUS, "NameOwnerChanged", self.application_owner_changed, path=DBUS_PATH, detail=bus_name),
            self.subscribe(bus_name, OBJECT_EVENTS, "ChildrenChanged", self.application_activity),
            self.subscribe(bus_name, CACHE, "RemoveAccessible", self.accessible_removed),
        ]
        for state in ("active", "focused", "visible", "showing", "selected", "defunct"):
            subscriptions.append(self.subscribe(bus_name, OBJECT_EVENTS, "StateChanged", self.state_changed, detail=state))

        self.applications[bus_name] = (pid, subscriptions)

    def application_owner_changed(self, _bus, _sender, _path, _interface, _signal, parameters):
        name, _old_owner, new_owner = parameters.unpack()
        if not new_owner:
            self.remove_application(name)

    def remove_application(self, bus_name):
        application = self.applications.pop(bus_name, None)
        if application is None:
            return

        pid, subscriptions = application
        for subscription in subscriptions:
            self.bus.signal_unsubscribe(subscription)

        self.host.application_removed(bus_name, pid)

    def application_activity(self, _bus, sender, _path, _interface, _signal, _parameters):
        if sender in self.applications:
            self.host.schedule_observation()

    def state_changed(self, _bus, sender, path, _interface, _signal, parameters):
        if sender not in self.applications or parameters.get_type_string() != "(siiva{sv})":
            return

        state = parameters.get_child_value(0).get_string()
        enabled = parameters.get_child_value(1).get_int32() == 1
        self.host.state_changed((sender, path), state, enabled)

    def accessible_removed(self, _bus, sender, _path, _interface, _signal, parameters):
        if sender not in self.applications or parameters.get_type_string() != "((so))":
            return

        (reference,) = parameters.unpack()
        if reference[0] == sender:
            self.host.terminal_removed(reference)

    @contextmanager
    def limit_automatic_queries(self):
        self.query_deadline = time.monotonic() + AUTOMATIC_QUERY_SECONDS
        try:
            yield
        finally:
            self.query_deadline = None


    def query_accessible(self, reference, method, reply_type, arguments=None, *, interface=ACCESSIBLE):
        bus_name, path = reference
        timeout_ms = 500
        if self.query_deadline is not None:
            timeout_ms = int((self.query_deadline - time.monotonic()) * 1000)
            if timeout_ms <= 0:
                raise UncertainTree

        (value,) = call(self.bus, bus_name, path, interface, method, reply_type, arguments, timeout_ms=timeout_ms).unpack()
        return value

    def parent(self, reference):
        property_name = GLib.Variant("(ss)", (ACCESSIBLE, "Parent"))
        parent = self.query_accessible(reference, "Get", "(v)", property_name, interface=DBUS + ".Properties")
        if not isinstance(parent, tuple) or len(parent) != 2:
            raise UncertainTree

        return parent


    def children(self, reference):
        return self.query_accessible(reference, "GetChildren", "(a(so))")

    def role(self, reference):
        return self.query_accessible(reference, "GetRole", "(u)")

    def states(self, reference):
        states = self.query_accessible(reference, "GetState", "(au)")
        if len(states) != 2:
            raise UncertainTree

        return states

    def can_select_tab(self, pair):
        # GTK may hide inactive terminals from the tree. The authenticated
        # Ptyxis action itself will ignore a UUID that no longer exists.
        visible = self.visible_terminal(pair.frame)
        return visible is not None and visible != pair.terminal

    def can_select_group(self, preferred, siblings):
        linked_terminals = {
            preferred.frame: {preferred.terminal},
        }
        for sibling in siblings:
            linked_terminals.setdefault(sibling.frame, set()).add(sibling.terminal)

        for frame, terminals in linked_terminals.items():
            states = self.states(frame)
            if self.role(frame) != Atspi.Role.FRAME or has_state(states, Atspi.StateType.DEFUNCT):
                return False
            if not is_showing(states):
                if frame == preferred.frame:
                    return False
                continue

            visible = self.visible_terminal(frame)
            if visible is None or visible in terminals:
                return False

        # Hidden tabs can move between windows. Do not rely on the pair's old
        # frame alone to prove this cannot redirect terminal input.
        return self.active_frame() is None

    def confirms_restored_endpoint(self, pair):
        frame, terminal = pair.frame, pair.terminal
        root = (frame[0], ACCESSIBLE_ROOT)
        if self.application_children(root).count(frame) != 1:
            return False
        if self.role(frame) != Atspi.Role.FRAME or self.role(terminal) != Atspi.Role.TERMINAL:
            return False
        if has_state(self.states(frame), Atspi.StateType.DEFUNCT):
            return False

        # Hidden terminals need not be showing or focused. Follow the exact
        # object reference back to its original frame without activating it.
        visited = set()
        node = terminal
        while node != frame:
            if node[0] != frame[0] or node == root or node in visited or len(visited) >= MAX_TREE_NODES:
                raise UncertainTree
            if has_state(self.states(node), Atspi.StateType.DEFUNCT):
                return False

            visited.add(node)
            node = self.parent(node)

        return True

    def application_children(self, reference):
        children = self.children(reference)
        if any(child[0] != reference[0] for child in children):
            raise UncertainTree

        return children

    def active_frame(self):
        active = None
        for bus_name, (pid, _subscriptions) in self.applications.items():
            if not is_ptyxis(pid):
                raise UncertainTree

            for frame in self.application_children((bus_name, ACCESSIBLE_ROOT)):
                states = self.states(frame)
                if not has_state(states, Atspi.StateType.ACTIVE):
                    continue
                if active is not None or self.role(frame) != Atspi.Role.FRAME or not is_showing(states):
                    raise UncertainTree

                active = frame

        return active

    def showing_ancestors(self, node, parents):
        while node is not None:
            if not is_showing(self.states(node)):
                return False

            node = parents[node]

        return True

    def visible_terminal(self, frame):
        frontier = [frame]
        parents = {frame: None}
        visible = None
        while frontier:
            node = frontier.pop()
            if self.role(node) == Atspi.Role.TERMINAL:
                if self.showing_ancestors(node, parents):
                    if visible is not None:
                        return None

                    visible = node
                continue

            for child in self.application_children(node):
                if child in parents or len(parents) >= MAX_TREE_NODES:
                    raise UncertainTree

                parents[child] = node
                frontier.append(child)

        return visible

    def in_showing_frame(self, terminal, frame):
        visited = {terminal}
        ancestor = self.parent(terminal)
        while ancestor != frame:
            if ancestor[0] != frame[0] or ancestor in visited or len(visited) >= MAX_TREE_NODES:
                raise UncertainTree
            if not is_showing(self.states(ancestor)):
                return False

            visited.add(ancestor)
            ancestor = self.parent(ancestor)

        return True

    def focused_selection(self, focus_events):
        # AT-SPI already named the changing objects. Verify a single focused terminal
        # and its path to the active frame without enumerating unrelated widgets.
        terminal = None
        for reference, focused_at in focus_events.items():
            if self.role(reference) != Atspi.Role.TERMINAL:
                continue
            if terminal is not None or focused_at is None:
                return None

            terminal = reference

        if terminal is None:
            return None

        frame = self.focused_terminal_frame(terminal)
        if frame is None:
            return None

        return Selection(frame, terminal, True)

    def focused_terminal_frame(self, terminal):
        frame = self.active_frame()
        if frame is None or terminal[0] != frame[0]:
            return None
        if not self.in_showing_frame(terminal, frame) or self.active_frame() != frame:
            return None

        terminal_states = self.states(terminal)
        if not is_showing(terminal_states) or not has_state(terminal_states, Atspi.StateType.FOCUSED):
            return None

        return frame


    def selection(self):
        frame = self.active_frame()
        if frame is None:
            return None

        terminal = self.visible_terminal(frame)
        if terminal is None or self.active_frame() != frame:
            return None

        terminal_states = self.states(terminal)
        if not is_showing(terminal_states):
            return None

        return Selection(frame, terminal, has_state(terminal_states, Atspi.StateType.FOCUSED))


@dataclass(frozen=True)
class NaturalFocus:
    selection: Selection
    reverse: ReverseTarget
    at: float


def registration_for_focus(focus, observed_after):
    focus_ns = int(focus.at * 1_000_000_000)
    window_ns = FOCUS_SETTLE_MS * 1_000_000
    registration = None

    registrations = discovery.snapshot_registrations()
    if not registrations:
        return None, "no-focus-registration"

    for candidate in registrations.values():
        if candidate.focus_ns <= observed_after or abs(candidate.focus_ns - focus_ns) > window_ns:
            continue
        if registration is not None:
            return None, "ambiguous-focus-registration"

        registration = candidate

    if registration is None:
        return None, "no-fresh-focus-registration"

    return registration, None


def matching_heads(heads):
    return discovery.matching_registrations(discovery.snapshot_registrations(), heads)


def inspect_heads(heads):
    return discovery.inspect_checkout_matches(discovery.snapshot_registrations(), heads)


def same_registration(current, previous):
    return (
        current is not None
        and current.instance == previous.instance
        and current.pid == previous.pid
        and current.start_ticks == previous.start_ticks
    )


@dataclass(frozen=True)
class ReviewOffer:
    id: str
    pull_request: str
    registration_instance: str
    revision: str
    focus: NaturalFocus


@dataclass
class ReviewAcceptance:
    id: str
    offer: ReviewOffer
    prepared: bool = False
    before: Pairing | None = None
    binding: Pairing | None = None


@dataclass
class BrowserVisit:
    pairing_id: str
    head: discovery.Head
    token: int
    credited: bool = False
    reported_reasons: set[str] = field(default_factory=set, compare=False, repr=False)


@dataclass(frozen=True)
class LearningEvidence:
    visit: BrowserVisit
    focus: NaturalFocus
    registration: discovery.Registration

    def agrees_with(self, other):
        return (
            self.visit.pairing_id == other.visit.pairing_id
            and self.visit.head == other.visit.head
            and self.focus.selection == other.focus.selection
            and self.focus.reverse == other.focus.reverse
            and same_registration(self.registration, other.registration)
        )

    def overlaps(self, other):
        return (
            self.visit.pairing_id == other.visit.pairing_id
            or self.visit.head == other.visit.head
            or self.focus.selection.terminal == other.focus.selection.terminal
            or self.focus.reverse == other.focus.reverse
            or self.registration.instance == other.registration.instance
        )


@dataclass(frozen=True)
class Motion:
    pair: Pairing
    direction: str
    siblings: tuple[Pairing, ...] | None
    deadline: float | None
    verification_token: int | None

    def is_expired(self):
        return self.deadline is not None and time.monotonic() >= self.deadline

    def candidates(self):
        if self.siblings is None:
            return (self.pair,)

        return (self.pair, *self.siblings)


class NaturalPairing:
    """Own discovery credits and serialize bounded local evidence checks off the GTK thread."""

    def __init__(self, pairings, confirms_target, complete_motion, report_focus_debug):
        self.pairings = pairings
        self.confirms_target = confirms_target
        self.complete_motion = complete_motion
        self.report_focus_debug = report_focus_debug
        self.visits = {}
        self.first_observations = {}
        self.last_visit_token = 0
        self.challenge = None
        self.confirmation_pending = False
        self.last_focus_at = 0
        self.last_focus_ns = 0
        self.observed_after = None
        self.observation_id = None
        self.focus = None
        self.registration = None
        self.review_focus = OrderedDict()
        self.review_offer = None
        self.review_acceptance = None
        self.observe_reviews = False
        self.discovery_pending = False
        self.focus_arm_pending = False
        self.motion = None
        self.motion_pending = False
        self.worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="tab-tether-evidence")
        self.busy = False
        self.stopped = False

    def start_observing(self, observation_id):
        if self.observed_after is not None and self.observation_id == observation_id:
            return

        if self.observation_id is not None:
            self.stop_observing()

        self.observed_after = time.monotonic_ns()
        self.observation_id = observation_id
        self.clear_focus()

    def stop_observing(self):
        self.observed_after = None
        self.observation_id = None
        self.observe_reviews = False
        self.review_focus.clear()
        self.review_offer = None
        if self.review_acceptance is not None:
            self.cancel_review(self.review_acceptance.id)
        self.focus_arm_pending = False
        self.clear_focus()
        self.cancel_confirmation()
        self.visits.clear()
        self.first_observations.clear()

    def stop(self):
        self.stopped = True
        self.worker.shutdown(wait=False, cancel_futures=True)

    def start_visit(self, pairing_id, head, visit_token):
        if visit_token <= self.last_visit_token:
            return

        self.last_visit_token = visit_token
        if self.observed_after is None:
            return
        if self.pairings.has_id(pairing_id):
            self.pairings.emit("learning-status", pairing_id, visit=visit_token, reason="pairing-conflict")
            return
        if any(pair.automatic is not None and pair.automatic.head == head for pair in self.pairings.bound.values()):
            self.pairings.emit("learning-status", pairing_id, visit=visit_token, reason="pairing-conflict")
            return
        if pairing_id not in self.visits and len(self.visits) >= MAX_LEARNING_CANDIDATES:
            self.pairings.emit("learning-status", pairing_id, visit=visit_token, reason="learning-capacity-reached")
            return

        self.unwatch(pairing_id)
        first = self.first_observations.get(pairing_id)
        if first is not None and first.visit.head != head:
            self.first_observations.pop(pairing_id)

        visit = BrowserVisit(pairing_id, head, visit_token)
        self.visits[pairing_id] = visit
        if self.sole_visit(head) is None:
            self.discard_evidence(lambda evidence: evidence.visit.head == head)
            self.clear_focus()
            for candidate in self.visits.values():
                if candidate.head == head:
                    self.report_status(candidate, "ambiguous-browser-visit")
            return

        if self.focus is None:
            self.report_status(visit, "waiting-for-focus")
        self.focus_arm_pending = True
        self.discovery_pending = True
        self.advance()

    def report_status(self, visit, reason):
        if self.stopped or self.visits.get(visit.pairing_id) is not visit or reason in visit.reported_reasons:
            return

        visit.reported_reasons.add(reason)
        self.pairings.emit("learning-status", visit.pairing_id, visit=visit.token, reason=reason)

    def report_unique_visit_statuses(self, visits, reason):
        for visit in visits:
            if self.sole_visit(visit.head) is visit:
                self.report_status(visit, reason)

    def finish_focus_arm(self, visits, has_registrations):
        if not has_registrations and self.focus is None:
            self.report_unique_visit_statuses(visits, "no-focus-registration")

    def unwatch(self, pairing_id):
        if self.visits.pop(pairing_id, None) is not None:
            self.clear_focus()
        if self.challenge is not None and self.challenge.visit.pairing_id == pairing_id:
            self.cancel_confirmation()

    def discard_candidate(self, pairing_id):
        self.unwatch(pairing_id)
        self.first_observations.pop(pairing_id, None)

    def discard_evidence(self, predicate):
        for pairing_id, evidence in tuple(self.first_observations.items()):
            if predicate(evidence):
                self.first_observations.pop(pairing_id)

        if self.challenge is not None and predicate(self.challenge):
            self.cancel_confirmation()

    def cancel_confirmation(self):
        self.challenge = None
        self.confirmation_pending = False

    def clear_focus(self):
        self.focus = None
        self.registration = None
        self.discovery_pending = False

    def offer_focus(self, focus):
        if (
            self.observed_after is None
            or self.pairings.pending is not None
            or focus.at <= self.last_focus_at
            or int(focus.at * 1_000_000_000) <= self.observed_after
            or (not self.observe_reviews and focus.selection.terminal in self.pairings.bound)
        ):
            return

        if self.challenge is not None and (
            focus.selection != self.challenge.focus.selection or focus.reverse != self.challenge.focus.reverse
        ):
            self.cancel_confirmation()

        self.focus = focus
        self.registration = None
        self.discovery_pending = True
        self.advance()

    def request_motion(self, pair, direction, *, siblings=None, verification_token=None):
        deadline = None
        if siblings is not None:
            deadline = time.monotonic() + GROUP_SELECT_SECONDS
        elif verification_token is not None:
            deadline = time.monotonic() + VERIFY_SELECTION_SECONDS

        self.motion = Motion(pair, direction, siblings, deadline, verification_token)
        self.motion_pending = True
        self.advance()

    def cancel_motion(self, *, direction=None):
        if direction is not None and (self.motion is None or self.motion.direction != direction):
            return

        self.motion = None
        self.motion_pending = False

    def advance(self):
        if self.busy or self.stopped:
            return
        if self.challenge is not None and not self.challenge_is_current(self.challenge):
            self.report_unique_visit_statuses((self.challenge.visit,), "focus-expired")
            self.cancel_confirmation()
            if self.stopped:
                return

        if self.motion_pending and self.motion.is_expired():
            self.cancel_motion()
        if self.motion_pending:
            self.motion_pending = False
            motion = self.motion
            heads = tuple({pair.automatic.head for pair in motion.candidates() if pair.automatic is not None})
            self.submit(matching_heads, (heads,), lambda matches: self.finish_motion(motion, matches))
            return
        if self.confirmation_pending:
            self.confirmation_pending = False
            evidence = self.challenge
            self.submit(inspect_heads, ((evidence.visit.head,),), lambda matches: self.finish_confirmation(evidence, matches))
            return
        if self.focus_arm_pending:
            self.focus_arm_pending = False
            if self.visits:
                arm_visits = tuple(self.unbound_unique_visits().values())
                self.submit(
                    discovery.arm_focus_reporting,
                    (),
                    lambda has_registrations: self.finish_focus_arm(arm_visits, has_registrations),
                )
                return
        if not self.discovery_pending or self.focus is None:
            return

        self.discovery_pending = False
        focus = self.focus
        visits = self.unbound_unique_visits()
        if time.monotonic() - focus.at >= FOCUS_CREDIT_SECONDS:
            self.clear_focus()
            self.report_unique_visit_statuses(visits.values(), "focus-expired")
            return
        if self.registration is None:
            self.submit(
                registration_for_focus,
                (focus, self.observed_after),
                lambda result: self.remember_focus(focus, visits, result),
            )
            return

        if visits and focus.selection.terminal not in self.pairings.bound:
            self.submit(inspect_heads, (tuple(visits),), lambda matches: self.finish_discovery(focus, visits, matches))

    def submit(self, work, args, apply=None):
        self.busy = True
        future = self.worker.submit(work, *args)
        future.add_done_callback(lambda done: GLib.idle_add(self.finish, apply, done, time.monotonic()))

    def finish(self, apply, future, finished_at):
        self.busy = False
        if not self.stopped:
            if time.monotonic() - finished_at < ECHO_SECONDS:
                result = future.result()
                if apply is not None:
                    apply(result)

            self.advance()

        return GLib.SOURCE_REMOVE

    def remember_focus(self, focus, visits, result):
        if self.focus is not focus:
            return
        registration, refusal = result
        if registration is None:
            self.report_focus_debug(refusal, focus.reverse, observed_at=focus.at)
            self.clear_focus()
            self.report_unique_visit_statuses(visits.values(), refusal)
            return
        if registration.focus_ns <= self.last_focus_ns:
            self.report_focus_debug("no-fresh-focus-registration", focus.reverse, observed_at=focus.at)
            self.clear_focus()
            self.report_unique_visit_statuses(visits.values(), "no-fresh-focus-registration")
            return

        self.report_focus_debug("omp-focus-matched", focus.reverse, observed_at=focus.at)
        self.last_focus_at = focus.at
        self.last_focus_ns = registration.focus_ns

        self.registration = registration
        self.discovery_pending = True
        if self.observe_reviews:
            self.discard_review_focus(
                lambda previous: previous.selection.terminal == focus.selection.terminal or previous.reverse == focus.reverse
            )
            self.review_focus[registration.instance] = focus
            if len(self.review_focus) > MAX_LEARNING_CANDIDATES:
                self.review_focus.popitem(last=False)

    def suggest_review(self, request_id, pull_request):
        if not self.observe_reviews or self.busy or self.stopped or not self.review_focus:
            self.pairings.emit("review-offer", request_id)
            return

        self.submit(
            discovery.unique_review_claim, (pull_request,),
            lambda claim: self.finish_review_suggestion(request_id, pull_request, claim),
        )

    def finish_review_suggestion(self, request_id, pull_request, claim):
        match = self.review_match(claim)
        if match is None:
            self.review_offer = None
            self.pairings.emit("review-offer", request_id)
            return

        registration, revision, focus = match
        offer = self.review_offer
        if not (
            offer is not None
            and offer.pull_request == pull_request
            and offer.registration_instance == registration.instance
            and offer.revision == revision
            and offer.focus == focus
        ):
            offer = ReviewOffer(str(uuid.uuid4()), pull_request, registration.instance, revision, focus)
            self.review_offer = offer
        self.pairings.emit("review-offer", request_id, offer=offer.id)

    def accept_review(self, pairing_id, offer_id):
        offer = self.review_offer
        if (
            offer is None or offer.id != offer_id or self.stopped or self.busy
            or self.review_acceptance is not None
        ):
            self.pairings.emit("review-refused", pairing_id)
            return

        self.review_offer = None
        acceptance = ReviewAcceptance(pairing_id, offer)
        self.review_acceptance = acceptance
        self.submit(
            discovery.unique_review_claim, (offer.pull_request,),
            lambda claim: self.prepare_review(acceptance, claim),
        )

    def prepare_review(self, acceptance, claim):
        if self.review_acceptance is not acceptance:
            return

        offer = acceptance.offer
        match = self.review_match(claim)
        if match is not None:
            registration, revision, focus = match
            if (
                registration.instance == offer.registration_instance
                and revision == offer.revision
                and focus == offer.focus
            ):
                acceptance.before = self.pairings.bound.get(focus.selection.terminal)
                acceptance.prepared = True
                existing = acceptance.before
                self.pairings.emit("review-prepared", acceptance.id, existing=existing.id if existing else None)
                return

        self.review_acceptance = None
        self.pairings.emit("review-refused", acceptance.id)

    def commit_review(self, pairing_id):
        acceptance = self.review_acceptance
        if acceptance is None or acceptance.id != pairing_id or not acceptance.prepared:
            return
        if acceptance.binding is not None:
            return

        offer = acceptance.offer
        focus = offer.focus
        terminal = focus.selection.terminal
        if (
            self.review_focus.get(offer.registration_instance) == focus
            and self.pairings.bound.get(terminal) is acceptance.before
            and self.confirms_target(focus.reverse.owner, terminal)
        ):
            binding = self.pairings.bind_review_group(pairing_id, focus)
            if binding is not None:
                # Keep rollback evidence until Firefox adopts the confirmed binding.
                acceptance.binding = binding
                existing = acceptance.before
                self.pairings.emit("review-committed", pairing_id, existing=existing.id if existing else None)
                return

        self.review_acceptance = None
        self.pairings.emit("review-refused", pairing_id)

    def finish_review(self, pairing_id):
        acceptance = self.review_acceptance
        if acceptance is None or acceptance.id != pairing_id or acceptance.binding is None:
            return None

        self.review_acceptance = None
        binding = acceptance.binding
        if self.pairings.binding(binding.id) is binding:
            return binding
        return None

    def cancel_review(self, pairing_id):
        acceptance = self.review_acceptance
        if acceptance is None or acceptance.id != pairing_id:
            return

        self.review_acceptance = None
        binding = acceptance.binding
        if binding is None or self.pairings.bound.get(binding.terminal) is not binding:
            return
        if acceptance.before is None:
            self.pairings.forget(binding.id)
        else:
            self.pairings.bound[binding.terminal] = acceptance.before

    def discard_review_focus(self, matches):
        for instance, focus in tuple(self.review_focus.items()):
            if matches(focus):
                self.review_focus.pop(instance)

    def review_match(self, claim):
        if not self.observe_reviews or claim is None:
            return None

        registration, revision = claim
        focus = self.review_focus.get(registration.instance)
        if focus is None or not self.pairings.can_bind_review_group(focus):
            return None
        if not self.confirms_target(focus.reverse.owner, focus.selection.terminal):
            return None

        return registration, revision, focus

    def unbound_unique_visits(self):
        visits = {}
        for visit in self.visits.values():
            if visit.head in visits:
                visits[visit.head] = None
            else:
                visits[visit.head] = visit

        return {head: visit for head, visit in visits.items() if visit is not None}

    def sole_visit(self, head):
        visit = None
        for candidate in self.visits.values():
            if candidate.head != head:
                continue
            if visit is not None:
                return None

            visit = candidate

        return visit

    def finish_discovery(self, focus, visits, matches):
        if self.focus is not focus:
            return
        if time.monotonic() - focus.at >= FOCUS_CREDIT_SECONDS:
            self.report_unique_visit_statuses(visits.values(), "focus-expired")
            return

        registration = self.registration
        self.clear_focus()
        matching_visits = []
        for head, visit in visits.items():
            matching_registration = matches.registrations.get(head)
            if matching_registration == registration:
                matching_visits.append(visit)
                continue
            if self.sole_visit(head) is not visit:
                continue

            if matching_registration is None:
                self.report_status(visit, matches.no_match_reason(head))
            elif same_registration(matching_registration, registration):
                self.report_status(visit, "focus-registration-changed")
            else:
                self.report_status(visit, "focused-session-not-matching")

        if len(matching_visits) != 1:
            self.report_unique_visit_statuses(matching_visits, "ambiguous-browser-visit")
            return

        (visit,) = matching_visits
        if self.sole_visit(visit.head) is not visit:
            return

        automatic = AutomaticBinding(visit.head, registration)
        if not self.pairings.permits_automatic(visit.pairing_id, focus.selection, focus.reverse, automatic):
            self.report_status(visit, "pairing-conflict")
            return
        if not self.confirms_target(focus.reverse.owner, focus.selection.terminal):
            self.report_status(visit, "terminal-unconfirmed")
            return

        self.record_evidence(LearningEvidence(visit, focus, registration))

    def record_evidence(self, evidence):
        visit = evidence.visit
        conflicts = False
        for pairing_id, previous in tuple(self.first_observations.items()):
            if previous.overlaps(evidence) and not previous.agrees_with(evidence):
                self.first_observations.pop(pairing_id)
                conflicts = True

        if self.challenge is not None and self.challenge.overlaps(evidence):
            if not self.challenge.agrees_with(evidence):
                self.discard_candidate(self.challenge.visit.pairing_id)
                conflicts = True
        if conflicts:
            visit.credited = True
            self.report_status(visit, "evidence-conflict")
            return

        first = self.first_observations.get(visit.pairing_id)
        if visit.credited:
            if first is not None and first.visit is visit:
                self.report_status(visit, "waiting-for-next-visit")
            return

        visit.credited = True

        if first is None:
            if len(self.first_observations) < MAX_LEARNING_CANDIDATES:
                self.first_observations[visit.pairing_id] = evidence
                self.report_status(visit, "first-visit-credited")
            else:
                self.report_status(visit, "learning-capacity-reached")
            return
        if evidence.registration.sequence <= first.registration.sequence:
            self.report_status(visit, "no-fresh-focus-registration")
            return
        if self.challenge is not None:
            self.report_status(visit, "confirmation-busy")
            return

        self.challenge = evidence
        self.pairings.emit("confirm", visit.pairing_id, visit=visit.token, head=visit.head)

    def confirm(self, pairing_id, head, visit_token):
        evidence = self.challenge
        if evidence is None:
            return
        visit = evidence.visit
        if (visit.pairing_id, visit.head, visit.token) != (pairing_id, head, visit_token):
            return
        if not self.challenge_is_current(evidence):
            self.report_unique_visit_statuses((visit,), "focus-expired")
            return

        self.confirmation_pending = True
        self.advance()

    def challenge_is_current(self, evidence):
        return (
            self.sole_visit(evidence.visit.head) is evidence.visit
            and time.monotonic() - evidence.focus.at < FOCUS_CREDIT_SECONDS
        )

    def finish_confirmation(self, evidence, matches):
        if self.challenge is not evidence:
            return

        self.cancel_confirmation()
        visit = evidence.visit
        if not self.challenge_is_current(evidence):
            self.report_unique_visit_statuses((visit,), "focus-expired")
            return

        self.first_observations.pop(visit.pairing_id, None)
        registration = matches.registrations.get(visit.head)
        if not same_registration(registration, evidence.registration):
            if registration is None:
                self.report_status(visit, matches.no_match_reason(visit.head))
            else:
                self.report_status(visit, "matching-session-changed")
            return

        focus = evidence.focus
        if not self.confirms_target(focus.reverse.owner, focus.selection.terminal):
            self.report_status(visit, "terminal-unconfirmed")
            return

        automatic = AutomaticBinding(visit.head, registration)
        if not self.pairings.bind_automatically(visit.pairing_id, focus.selection, focus.reverse, automatic, visit.token):
            self.report_status(visit, "pairing-conflict")
        self.visits.pop(visit.pairing_id, None)

    def finish_motion(self, motion, matches):
        if self.motion is not motion:
            return

        self.motion = None
        if motion.is_expired() or self.pairings.pending is not None:
            return
        candidates = motion.candidates()
        if any(self.pairings.bound.get(pair.terminal) is not pair for pair in candidates):
            return

        eligible_siblings = []
        for pair in candidates:
            automatic = pair.automatic
            if automatic is not None and not same_registration(matches.get(automatic.head), automatic.registration):
                if pair.has_manual_link and self.confirms_target(pair.reverse.owner, pair.terminal):
                    manual = self.pairings.discard_automatic_provenance(pair)
                    if motion.direction == "browser" and motion.verification_token is None:
                        self.complete_motion(manual, motion.direction)
                    # A browser request used the old link set. The browser
                    # must reevaluate it before moving either endpoint.
                    return
            elif self.confirms_motion_target(pair, motion):
                if pair is not motion.pair:
                    eligible_siblings.append(pair)
                continue

            self.pairings.forget(pair.id)
            if pair is motion.pair:
                return

        if motion.siblings is not None:
            self.complete_motion(motion.pair, motion.direction, siblings=eligible_siblings)
        elif motion.verification_token is not None:
            self.complete_motion(motion.pair, motion.direction, verification_token=motion.verification_token)
        else:
            self.complete_motion(motion.pair, motion.direction)

    def confirms_motion_target(self, pair, motion):
        if pair.automatic is None:
            return True
        if motion.siblings is not None:
            # Group completion authenticates the preferred owner before
            # reading its live AT-SPI windows or sending the action.
            return pair.reverse.owner == motion.pair.reverse.owner

        return self.confirms_target(pair.reverse.owner, pair.terminal)


class NativeHost:
    def __init__(self):
        self.loop = GLib.MainLoop()
        self.decoder = CommandDecoder()
        self.pairings = Pairings(self.emit)
        self.tern = tern_panes.TernPanes(self.pairings, self.emit, self.clear_terminal_selection)
        self.staged_group = None
        self.active_frames = set()
        self.focused_terminals = set()
        self.observation_source = None
        self.expiry_source = None
        self.capture = None
        self.passive_capture = None
        self.passive_start = None
        self.passive_retry_at = 0
        self.automatic_echo_until = 0
        self.focus_debug_id = None
        self.focus_debug_since = 0
        self.natural = NaturalPairing(
            self.pairings, self.confirms_target, self.complete_motion, self.report_focus_debug,
        )
        self.accessibility = AccessibilitySession(self)
        self.ptyxis = PtyxisSession(self.accessibility.session_bus, self.owner_lost, self.owner_available)
        self.pairing_store = restoration.PairingStore(self.accessibility.restoration_scope())
        self.restore_queue = OrderedDict()
        self.restore_check_pending = False

    def stop(self):
        self.close_capture()
        self.close_passive_capture()
        self.natural.stop()
        self.loop.quit()

    def clear_terminal_selection(self):
        self.natural.cancel_motion()
        self.emit("selection-cleared", GROUP_SELECT_CAPABILITY_ID)

    def emit(self, kind, pairing_id, **fields):
        if kind in ("paired", "paired-existing", "forgotten", "expired"):
            self.tern.disarm(pairing_id)
            if self.capture is not None and self.capture.pairing_id == pairing_id:
                self.close_capture()

        if kind == "forgotten":
            self.pairing_store.forget(pairing_id)
            self.discard_staged_link(pairing_id)
            self.natural.discard_candidate(pairing_id)
        if kind in ("paired", "paired-existing", "natural-forgotten", "review-group-dropped"):
            pair = self.pairings.binding(fields.get("existing") or pairing_id)
            # Only Ptyxis links have checkout evidence or survive a host restart.
            if pair is not None:
                if kind == "paired-existing" or (kind == "paired" and not fields):
                    self.natural.discard_evidence(
                        lambda evidence: (
                            evidence.focus.selection.terminal == pair.terminal or evidence.focus.reverse == pair.reverse
                        )
                    )
                self.remember_pairing(pair)

        try:
            write_event(sys.stdout.buffer, kind, pairing_id, **fields)
        except OSError:
            self.stop()

    def run(self):
        self.tern.start(self.accessibility.session_bus)
        fd = sys.stdin.fileno()
        watch = GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR
        GLib.io_add_watch(fd, GLib.PRIORITY_DEFAULT, watch, self.read_input, fd)
        self.emit("group-select-ready", GROUP_SELECT_CAPABILITY_ID)
        self.emit("arm-shared-ready", GROUP_SELECT_CAPABILITY_ID)
        self.emit("focus-debug-ready", GROUP_SELECT_CAPABILITY_ID)
        self.emit("review-suggestions-ready", GROUP_SELECT_CAPABILITY_ID)
        self.report_browser_session()
        self.loop.run()

    def report_browser_session(self):
        browser_session = restoration.browser_session(sys.stdin.fileno(), sys.stdout.fileno())
        if browser_session is None:
            self.emit("restore-ready", GROUP_SELECT_CAPABILITY_ID, can_recheck_browser_session=True)
        else:
            self.emit("restore-ready", GROUP_SELECT_CAPABILITY_ID, browser_session=browser_session)

    def read_input(self, _source, _condition, fd):
        try:
            data = os.read(fd, MAX_MESSAGE_BYTES)
            if data:
                for command in self.decoder.feed(data):
                    self.handle_command(*command)
                return GLib.SOURCE_CONTINUE
        except (InvalidMessage, OSError):
            print("tab-tether: invalid or unreadable native message", file=sys.stderr)

        self.stop()
        return GLib.SOURCE_REMOVE

    def handle_command(self, kind, pairing_id, head=None, visit_token=None, siblings=()):
        if kind == "check-browser-session":
            self.report_browser_session()
            return

        if kind == "restore":
            self.restore_pairing(pairing_id)
            return

        if kind == "observe-reviews":
            if pairing_id == self.natural.observation_id:
                self.natural.observe_reviews = True
            return
        if kind == "suggest-review":
            self.natural.suggest_review(pairing_id, head)
            return
        if kind == "accept-review":
            self.natural.accept_review(pairing_id, head)
            return
        if kind == "commit-review":
            self.natural.commit_review(pairing_id)
            return
        if kind == "finish-review":
            pair = self.natural.finish_review(pairing_id)
            if pair is not None:
                self.remember_pairing(pair)
            return
        if kind == "cancel-review":
            self.natural.cancel_review(pairing_id)
            return
        if kind == "drop-review-group":
            self.pairings.drop_review_group(pairing_id)
            return

        if kind == "focus-debug" and self.natural.observation_id is not None:
            self.focus_debug_id = pairing_id
            self.focus_debug_since = time.monotonic()
            if self.passive_capture is not None:
                self.report_focus_debug("monitor-ready")
            else:
                self.passive_retry_at = 0
                self.schedule_passive_start()
            return
        if kind == "focus-debug-off":
            if self.focus_debug_id == pairing_id:
                self.focus_debug_id = None
            return

        self.pairings.expire()
        if kind == "select-siblings":
            self.natural.cancel_motion(direction="terminal")
            self.stage_group_siblings(pairing_id, siblings)
            return

        staged_group = self.staged_group
        self.staged_group = None
        if kind == "observe":
            self.start_observing(pairing_id)
            self.emit("learning-ready", pairing_id)
            return
        if kind == "watch":
            # Older clients cannot distinguish two visits to one live browser tab.
            return
        if kind == "visit":
            self.natural.start_visit(pairing_id, head, visit_token)
            return
        if kind == "confirm":
            self.natural.confirm(pairing_id, head, visit_token)
            return
        if kind == "unwatch":
            self.unwatch(pairing_id)
            return
        if kind == "forget":
            if pairing_id in self.tern.links:
                self.tern.forget(pairing_id)
                return
            if not self.pairings.has_id(pairing_id):
                self.pairing_store.forget(pairing_id)
            self.natural.discard_candidate(pairing_id)
            self.pairings.forget(pairing_id)
            return
        if kind == "select":
            self.natural.cancel_motion()
            if pairing_id in self.tern.links:
                self.tern.select(pairing_id, ())
            else:
                self.select_terminal(pairing_id)
            return
        if kind == "select-group":
            self.natural.cancel_motion()
            if staged_group is not None and staged_group[0] == pairing_id:
                _, sibling_ids = staged_group
                sibling_ids.update(siblings)
            else:
                sibling_ids = set(siblings)

            if pairing_id in self.tern.links:
                self.tern.select(pairing_id, sibling_ids)
            else:
                self.select_group(pairing_id, sibling_ids)
            return
        if kind == "cancel-select":
            self.natural.cancel_motion(direction="terminal")
            return
        if kind == "verify-selection":
            if pairing_id in self.tern.links:
                self.tern.verify(pairing_id, visit_token)
            else:
                self.verify_selection(pairing_id, visit_token)
            return
        if pairing_id in self.tern.links or self.pairings.has_id(pairing_id):
            return

        self.natural.discard_candidate(pairing_id)
        self.natural.cancel_confirmation()
        self.natural.cancel_motion()
        self.discard_passive_focus()
        self.close_capture()
        self.active_frames.clear()
        self.focused_terminals.clear()
        deadline = time.monotonic() + PAIRING_SECONDS
        needs_focus_baseline = False
        try:
            # Do not consume focus that was already present when Firefox armed.
            selection = self.accessibility.selection()
        except (GLib.Error, UncertainTree):
            selection = None
            needs_focus_baseline = True

        self.pairings.arm(
            pairing_id,
            deadline,
            selection,
            needs_focus_baseline=needs_focus_baseline,
            share_existing=kind == "arm-shared",
        )
        if self.pairings.pending is not None:
            self.tern.arm(pairing_id)
            self.start_capture(pairing_id)
            self.pairings.expire()

        if self.expiry_source is not None:
            GLib.source_remove(self.expiry_source)

        remaining_ms = max(1, int((deadline - time.monotonic()) * 1000) + 1)
        self.expiry_source = GLib.timeout_add(remaining_ms, self.expire)

    def remember_pairing(self, pair):
        if not is_restorable_id(pair.id) or not self.pairing_store.scope:
            return

        if pair.reverse is None:
            try:
                owner = self.ptyxis.verified_owner(timeout_ms=AUTOMATIC_BUS_TIMEOUT_MS)
                if owner is None or not self.accessibility.confirms_owner(
                    owner, pair.terminal, timeout_ms=AUTOMATIC_BUS_TIMEOUT_MS,
                ):
                    return
            except GLib.Error:
                return
        else:
            owner = pair.reverse.owner

        self.pairing_store.remember(pair.id, PairingEvidence(owner, pair).encode())

    def restore_pairing(self, pairing_id):
        if pairing_id in self.restore_queue:
            return

        record = self.pairing_store.get(pairing_id)
        evidence = PairingEvidence.decode(pairing_id, record)
        if evidence is None:
            self.expire_restoration(pairing_id, record)
            return
        if evidence.pair.automatic is None:
            self.finish_restoration(evidence, record, {})
            return

        self.restore_queue[pairing_id] = (evidence, record)
        if not self.restore_check_pending:
            self.restore_check_pending = True
            GLib.idle_add(self.check_restoration_heads)

    def check_restoration_heads(self, retry_size=None):
        if self.natural.stopped:
            return GLib.SOURCE_REMOVE

        batch_size = len(self.restore_queue)
        if retry_size is not None:
            batch_size = retry_size

        heads = {
            evidence.pair.automatic.head
            for evidence, _record in islice(self.restore_queue.values(), batch_size)
        }
        future = self.natural.worker.submit(inspect_heads, heads)
        future.add_done_callback(
            lambda result: GLib.idle_add(
                self.finish_restoration_batch, result, batch_size, retry_size is not None, time.monotonic()
            )
        )
        return GLib.SOURCE_REMOVE

    def finish_restoration_batch(self, result, batch_size, is_retry, finished_at):
        if self.natural.stopped:
            return GLib.SOURCE_REMOVE

        inspection = result.result()
        incomplete = inspection.inspection_failure == "incomplete-checkout-inspection"

        for remaining in range(batch_size, 0, -1):
            if incomplete or time.monotonic() - finished_at >= ECHO_SECONDS:
                if remaining < batch_size:
                    self.check_restoration_heads()
                    return GLib.SOURCE_REMOVE

                if not is_retry:
                    self.check_restoration_heads(retry_size=remaining)
                    return GLib.SOURCE_REMOVE

                # Two callbacks without fresh proof leave the exchange incomplete, not expired.
                for _ in range(remaining):
                    self.restore_queue.popitem(last=False)
                break

            _, (evidence, record) = self.restore_queue.popitem(last=False)
            self.finish_restoration(evidence, record, inspection.registrations)
            if self.natural.stopped:
                return GLib.SOURCE_REMOVE

        if self.restore_queue:
            self.check_restoration_heads()
        else:
            self.restore_check_pending = False

        return GLib.SOURCE_REMOVE

    def finish_restoration(self, evidence, record, matches):
        pair = evidence.pair
        if self.pairing_store.get(pair.id) != record:
            self.emit("expired", pair.id)
            return
        if not self.confirms_restoration(evidence):
            self.expire_restoration(pair.id, record)
            return

        head = None
        if pair.automatic is not None:
            head = pair.automatic.head
            registration = matches.get(head)
            if same_registration(registration, pair.automatic.registration):
                pair = replace(pair, automatic=AutomaticBinding(head, registration))
            elif pair.has_manual_link:
                pair = replace(pair, automatic=None)
                head = None
                if not self.pairing_store.replace(pair.id, record, PairingEvidence(evidence.owner, pair).encode()):
                    self.emit("expired", pair.id)
                    return
            else:
                self.expire_restoration(pair.id, record)
                return

        if not self.pairings.restore(pair):
            self.emit("expired", pair.id)
            return

        self.active_frames.discard(pair.frame)
        self.focused_terminals.discard(pair.terminal)
        self.emit(
            "restored", pair.id, head=head, reverse=pair.reverse is not None,
            **({"review_group": True} if pair.review_group else {}),
        )

    def confirms_restoration(self, evidence):
        pair = evidence.pair
        try:
            with self.accessibility.limit_automatic_queries():
                return (
                    self.accessibility.confirms_owner(evidence.owner, pair.terminal, timeout_ms=AUTOMATIC_BUS_TIMEOUT_MS)
                    and self.accessibility.confirms_restored_endpoint(pair)
                    and self.ptyxis.verified_owner(timeout_ms=AUTOMATIC_BUS_TIMEOUT_MS) == evidence.owner
                )
        except (GLib.Error, UncertainTree):
            return False

    def expire_restoration(self, pairing_id, record):
        if record is not None:
            self.pairing_store.replace(pairing_id, record, None)

        pair = self.pairings.binding(pairing_id)
        if pair is not None:
            self.pairings.remove_terminal(pair.terminal, notify=False)

        self.emit("expired", pairing_id)


    def unwatch(self, pairing_id):
        self.natural.unwatch(pairing_id)
        if pairing_id == self.natural.observation_id:
            self.focus_debug_id = None
            self.natural.stop_observing()
            self.close_passive_capture()


    def start_observing(self, observation_id):
        if self.natural.observed_after is None or observation_id != self.natural.observation_id:
            self.discard_passive_focus()
            self.natural.start_observing(observation_id)
            self.passive_retry_at = 0

        self.schedule_passive_start()

    def schedule_passive_start(self):
        if (
            self.natural.observed_after is not None
            and self.passive_start is None
            and self.passive_capture is None
            and time.monotonic() >= self.passive_retry_at
        ):
            self.passive_start = GLib.idle_add(self.start_passive_capture)

    def start_passive_capture(self):
        self.passive_start = None
        self.passive_retry_at = time.monotonic() + ECHO_SECONDS
        try:
            self.passive_capture = self.ptyxis.capture_focus(self.natural.observation_id, passive=True)
        except GLib.Error:
            # A missing owner or monitoring capability does not inhibit explicit pairing.
            self.passive_capture = None

        if self.passive_capture is None:
            self.report_focus_debug("monitor-unavailable")
        else:
            self.report_focus_debug("monitor-ready")

        return GLib.SOURCE_REMOVE

    def report_focus_debug(self, reason, reverse=None, *, observed_at=None):
        if self.focus_debug_id is None or (observed_at is not None and observed_at < self.focus_debug_since):
            return

        tab = None
        if reverse is not None:
            # Correlate selections within this debug log without exposing the terminal UUID.
            debug_key = uuid.UUID(self.focus_debug_id).bytes
            tab = hashlib.blake2s(reverse.tab_uuid.encode("ascii"), key=debug_key, digest_size=4).hexdigest()
        self.emit("focus-debug", self.focus_debug_id, reason=reason, tab=tab)

    def close_passive_capture(self):
        if self.passive_start is not None:
            GLib.source_remove(self.passive_start)
            self.passive_start = None
        if self.passive_capture is not None:
            self.passive_capture.close()
            self.passive_capture = None

    def discard_passive_focus(self):
        self.natural.clear_focus()
        if self.passive_capture is not None:
            self.passive_capture.discard()


    def start_capture(self, pairing_id):
        # Do not correlate focus resulting from an outstanding tether action.
        echo = self.pairings.reverse_echo
        if echo is not None and time.monotonic() < echo[1]:
            return

        try:
            self.capture = self.ptyxis.capture_focus(pairing_id)
        except GLib.Error:
            # Bus monitoring and the focus-tab action are optional capabilities.
            pass

    def close_capture(self):
        if self.capture is not None:
            self.capture.close()
            self.capture = None

    def owner_available(self):
        self.passive_retry_at = 0
        self.schedule_passive_start()


    def owner_lost(self, owner_name):
        self.pairing_store.forget_matching(
            lambda _pairing_id, record: (
                type(owner := record.get("owner")) is list and owner[:1] == [owner_name]
            )
        )
        if self.capture is not None and self.capture.owner.name == owner_name:
            self.close_capture()
        if self.passive_capture is not None and self.passive_capture.owner.name == owner_name:
            self.discard_passive_focus()
            self.close_passive_capture()

        self.natural.discard_evidence(lambda evidence: evidence.focus.reverse.owner.name == owner_name)
        self.pairings.remove_owner(owner_name)
        self.natural.discard_review_focus(lambda focus: focus.reverse.owner.name == owner_name)

    def reverse_for(self, selection):
        capture = self.capture
        if capture is None:
            return None

        self.capture = None
        try:
            if len(capture.withdrawals) != 1 or capture.bus.is_closed():
                return None
            if not self.accessibility.confirms_owner(capture.owner, selection.terminal):
                return None
            if self.ptyxis.verified_owner() != capture.owner:
                return None

            if self.accessibility.selection() != selection:
                raise UncertainTree
            if capture.bus.is_closed():
                return None

            capture.close()
            return capture.reverse_for(selection, self.accessibility.role)
        except GLib.Error:
            return None
        finally:
            capture.close()

    def confirms_target(self, owner, terminal):
        try:
            return (
                self.accessibility.confirms_owner(owner, terminal, timeout_ms=AUTOMATIC_BUS_TIMEOUT_MS)
                and self.ptyxis.verified_owner(timeout_ms=AUTOMATIC_BUS_TIMEOUT_MS) == owner
            )
        except GLib.Error:
            return False

    def complete_motion(self, pair, direction, *, siblings=None, verification_token=None):
        if siblings is not None:
            self.complete_group_selection(pair, siblings)
            return
        if verification_token is not None:
            self.acknowledge_selection(pair, verification_token)
            return

        try:
            with self.accessibility.limit_automatic_queries():
                if direction == "terminal":
                    if self.accessibility.can_select_tab(pair):
                        self.activate_terminal(pair)
                    return

                selection = self.accessibility.selection()
                if selection == Selection(pair.frame, pair.terminal, True):
                    self.emit("selected", pair.id)
        except (GLib.Error, UncertainTree):
            # The validated endpoints can still change before the effect.
            return

    def verify_selection(self, pairing_id, verification_token):
        pair = self.pairings.binding(pairing_id)
        if pair is None or self.pairings.pending is not None:
            return
        if pair.automatic is not None:
            self.natural.request_motion(pair, "browser", verification_token=verification_token)
            return

        self.acknowledge_selection(pair, verification_token)

    def acknowledge_selection(self, pair, verification_token):
        try:
            with self.accessibility.limit_automatic_queries():
                if self.accessibility.role(pair.terminal) != Atspi.Role.TERMINAL:
                    return
                if self.accessibility.focused_terminal_frame(pair.terminal) != pair.frame:
                    return
        except (GLib.Error, UncertainTree):
            return

        self.emit("selection-verified", pair.id, visit=verification_token)

    def complete_group_selection(self, preferred, siblings):
        if not self.confirms_target(preferred.reverse.owner, preferred.terminal):
            return

        try:
            with self.accessibility.limit_automatic_queries():
                if self.accessibility.can_select_group(preferred, siblings):
                    self.activate_terminal(preferred, background_only=True)
        except (GLib.Error, UncertainTree):
            # A live set that cannot be established is not permission to switch.
            return

    def stage_group_siblings(self, pairing_id, sibling_ids):
        if self.staged_group is not None and self.staged_group[0] != pairing_id:
            self.staged_group = None
        if self.pairings.pending is not None:
            return
        if pairing_id not in self.tern.links and self.pairings.binding(pairing_id) is None:
            return
        if self.staged_group is None:
            self.staged_group = (pairing_id, set())

        _, staged_ids = self.staged_group
        requested_ids = set(sibling_ids)
        if pairing_id in self.tern.links:
            staged_ids.update(requested_ids.intersection(self.tern.links))
        else:
            staged_ids.update(pair.id for pair in self.pairings.bound.values() if pair.id in requested_ids)

    def discard_staged_link(self, pairing_id):
        if self.staged_group is None:
            return

        preferred_id, sibling_ids = self.staged_group
        if pairing_id == preferred_id:
            self.staged_group = None
        else:
            sibling_ids.discard(pairing_id)

    def select_group(self, pairing_id, sibling_ids):
        preferred = self.pairings.binding(pairing_id)
        if self.pairings.pending is not None or preferred is None or preferred.reverse is None:
            return

        siblings = ()
        if sibling_ids:
            siblings = tuple(pair for pair in self.pairings.bound.values() if pair.id in sibling_ids)
        if preferred.automatic is not None or any(pair.automatic is not None for pair in siblings):
            self.natural.request_motion(preferred, "terminal", siblings=siblings)
            return

        self.complete_group_selection(preferred, siblings)

    def activate_terminal(self, pair, *, background_only=False):
        self.automatic_echo_until = time.monotonic() + ECHO_SECONDS
        self.discard_passive_focus()
        self.pairings.expect_reverse_echo(pair.terminal, background_only=background_only)
        self.ptyxis.select(pair.reverse)


    def select_terminal(self, pairing_id):
        pair = self.pairings.binding(pairing_id)
        if self.pairings.pending is not None or pair is None or pair.reverse is None:
            return

        if pair.automatic is not None:
            self.natural.request_motion(pair, "terminal")
            return

        try:
            if not self.accessibility.confirms_owner(pair.reverse.owner, pair.terminal):
                self.pairings.remove_terminal(pair.terminal)
                return
            if not self.accessibility.can_select_tab(pair):
                return
            if self.ptyxis.verified_owner() != pair.reverse.owner:
                self.owner_lost(pair.reverse.owner.name)
                return

            self.activate_terminal(pair)
        except (GLib.Error, UncertainTree):
            # An object can disappear between the liveness check and activation.
            return

    def expire(self):
        self.expiry_source = None
        self.pairings.expire()
        return GLib.SOURCE_REMOVE

    def schedule_observation(self, *, settle_focus=False):
        if self.pairings.pending is None and not self.pairings.bound:
            if self.passive_capture is None or not self.passive_capture.focused:
                return
        if settle_focus:
            if self.observation_source is not None:
                GLib.source_remove(self.observation_source)

            self.observation_source = GLib.timeout_add(FOCUS_SETTLE_MS, self.observe)
        elif self.observation_source is None:
            # GTK focus, activation, and tree changes arrive as separate signals.
            self.observation_source = GLib.timeout_add(50, self.observe)

    def state_changed(self, reference, state, enabled):
        if state == "defunct" and enabled:
            self.terminal_removed(reference)
            return
        if not enabled and state in ("focused", "active"):
            pair = self.pairings.bound.get(self.pairings.last_terminal)
            lost_frame = pair is not None and state == "active" and reference == pair.frame
            lost_terminal_focus = (
                state == "focused"
                and reference == self.pairings.last_terminal
                and (pair is None or pair.automatic is not None)
            )
            if lost_frame or lost_terminal_focus:
                self.pairings.last_terminal = None
        if state == "active" and (self.pairings.pending is not None or self.pairings.bound):
            self.record_state(self.active_frames, reference, enabled)

        if state == "focused":
            if self.pairings.pending is not None or self.pairings.bound:
                self.record_state(self.focused_terminals, reference, enabled)
            if self.capture is not None:
                self.capture.record_focus(reference, enabled)
            if self.pairings.pending is None and time.monotonic() >= self.automatic_echo_until:
                self.record_passive_focus(reference, enabled)

        passive_focus = self.passive_capture is not None and self.passive_capture.focused
        settle_focus = (self.capture is not None or passive_focus) and enabled and state in ("active", "focused")
        self.schedule_observation(settle_focus=settle_focus)

    def record_passive_focus(self, reference, enabled):
        capture = self.passive_capture
        if capture is None:
            if enabled:
                self.schedule_passive_start()
            return
        if capture.bus.is_closed():
            self.discard_passive_focus()
            self.close_passive_capture()
            self.report_focus_debug("monitor-stopped")
            self.schedule_passive_start()
            return
        if enabled:
            self.natural.clear_focus()

        capture.record_focus(reference, enabled)


    def record_state(self, references, reference, enabled):
        if enabled:
            references.add(reference)
        else:
            references.discard(reference)

    def terminal_removed(self, reference):
        self.pairing_store.forget_matching(
            lambda _pairing_id, record: list(reference) in (record.get("frame"), record.get("terminal"))
        )
        self.active_frames.discard(reference)
        self.focused_terminals.discard(reference)
        if self.capture is not None:
            self.capture.record_focus(reference, False)
        if self.passive_capture is not None:
            self.passive_capture.record_focus(reference, False)

        focus = self.natural.focus
        if focus is not None and reference in (focus.selection.frame, focus.selection.terminal):
            self.natural.clear_focus()

        self.natural.discard_evidence(
            lambda evidence: reference in (evidence.focus.selection.frame, evidence.focus.selection.terminal)
        )
        self.natural.discard_review_focus(
            lambda candidate: reference in (candidate.selection.frame, candidate.selection.terminal)
        )
        self.pairings.remove_accessible(reference)
        self.schedule_observation()

    def application_removed(self, bus_name, pid):
        self.pairing_store.forget_matching(
            lambda _pairing_id, record: (
                type(terminal := record.get("terminal")) is list and terminal[:1] == [bus_name]
            )
        )
        if self.capture is not None and pid == self.capture.owner.pid:
            self.close_capture()
        if self.passive_capture is not None and pid == self.passive_capture.owner.pid:
            self.discard_passive_focus()
            self.close_passive_capture()

        self.natural.discard_evidence(lambda evidence: evidence.focus.selection.terminal[0] == bus_name)
        self.natural.discard_review_focus(lambda focus: focus.selection.terminal[0] == bus_name)
        self.pairings.remove_application(bus_name)
        self.active_frames.clear()
        self.focused_terminals.clear()
        self.schedule_observation()

    def observe(self):
        self.observation_source = None
        self.pairings.expire()
        capture = self.passive_capture
        has_passive_focus = capture is not None and bool(capture.focused)
        has_pairings = self.pairings.pending is not None or self.pairings.bound
        if not has_pairings and not has_passive_focus:
            return GLib.SOURCE_REMOVE

        try:
            if has_passive_focus and self.pairings.pending is None and time.monotonic() >= self.automatic_echo_until:
                self.capture_natural_focus(capture)
            if not has_pairings:
                return GLib.SOURCE_REMOVE

            queries = nullcontext()
            if self.pairings.pending is None and all(pair.automatic for pair in self.pairings.bound.values()):
                queries = self.accessibility.limit_automatic_queries()

            with queries:
                selection = self.accessibility.selection()
                previous_terminal = self.pairings.last_terminal
                selected = self.pairings.observe(selection, self.active_frames, self.focused_terminals, self.reverse_for)
                if selection is not None and selection.terminal != previous_terminal:
                    self.natural.cancel_motion()
                    if selection.terminal not in self.pairings.bound:
                        self.emit("selection-cleared", GROUP_SELECT_CAPABILITY_ID)
                if selected is not None:
                    self.natural.request_motion(selected, "browser")
        except (GLib.Error, UncertainTree):
            # A disappearing or changing object is not evidence of a selection.
            pass
        finally:
            self.active_frames.clear()
            self.focused_terminals.clear()
            if has_passive_focus:
                capture.discard()

        return GLib.SOURCE_REMOVE

    def capture_natural_focus(self, capture):
        if capture.focus_overflow or capture.bus.is_closed():
            return

        try:
            with self.accessibility.limit_automatic_queries():
                selection = self.accessibility.focused_selection(capture.focused)
            if selection is None:
                self.report_focus_debug("terminal-unconfirmed")
                return
            is_bound = selection.terminal in self.pairings.bound
            if is_bound and self.focus_debug_id is None and not self.natural.observe_reviews:
                return
            if not self.confirms_target(capture.owner, selection.terminal):
                self.report_focus_debug("terminal-unconfirmed")
                visits = self.natural.unbound_unique_visits()
                self.natural.report_unique_visit_statuses(visits.values(), "terminal-unconfirmed")
                return

            focus = capture.take_passive_focus(selection)
        except (GLib.Error, UncertainTree):
            self.report_focus_debug("terminal-unconfirmed")
            return

        if focus is None:
            self.report_focus_debug("tab-id-unconfirmed")
        elif not capture.bus.is_closed():
            if is_bound:
                self.report_focus_debug("already-linked", focus.reverse)
            else:
                self.report_focus_debug("tab-verified", focus.reverse)
            if not is_bound or self.natural.observe_reviews:
                self.natural.offer_focus(focus)


def main():
    try:
        NativeHost().run()
    except GLib.Error:
        print("tab-tether: cannot connect to the accessibility session", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
