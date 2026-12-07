import os
import pty
import select
import shutil
import stat
import subprocess
import tempfile
import time
import tty
import unittest
from pathlib import Path
from unittest.mock import patch

from host import discovery


ENDPOINT_URL = (Path(__file__).resolve().parents[1] / "omp" / "worktree-endpoint.js").as_uri()
REGISTRY_NAME = "omp-tab-tether-focus-v1"
FOCUS_ON = b"\x1b[?1004h"
FOCUS_OFF = b"\x1b[?1004l"

SESSION_FIXTURE = """
const { default: initialize } = await import(process.argv[1])
const handlers = new Map()
initialize({
  on(event, handler) {
    handlers.set(event, handler)
  },
})
const ctx = {
  mode: "tui",
  agent: {
    kind: "main",
  },
  sessionManager: {
    getCwd: () => process.cwd(),
    getSessionId: () => "focus-test",
  },
}
process.stdin.setRawMode(true)
process.stdin.on("data", async (chunk) => {
  const command = chunk.toString()
  if (command === "switch") {
    await handlers.get("session_switch")({}, ctx)
  } else if (command === "stop") {
    await handlers.get("session_shutdown")({}, ctx)
  } else if (command === "peer-off") {
    process.stdout.write("\\x1b[?1004l")
  } else if (command === "exit") {
    process.exit(0)
  }

  // Represents a coinstalled extension's observer: it receives the original bytes.
  console.error(chunk.toString("hex"))
})
await handlers.get("session_start")({}, ctx)
console.error("ready")
"""


class FocusProducerTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory(prefix="tab-tether-focus-")
        self.addCleanup(workspace.cleanup)
        self.runtime = Path(workspace.name)
        self.registry = self.runtime / REGISTRY_NAME
        environment = patch.dict(os.environ, {
            "XDG_RUNTIME_DIR": str(self.runtime),
        })
        environment.start()
        self.addCleanup(environment.stop)

    def start_session(self, output=None):
        runtime = os.environ.get("TAB_TETHER_JS_RUNTIME") or shutil.which("node")
        self.assertIsNotNone(runtime, "Node or TAB_TETHER_JS_RUNTIME is required for the OMP producer fixture")
        self.master, slave = pty.openpty()
        self.addCleanup(os.close, self.master)
        try:
            tty.setraw(slave)
            self.session = subprocess.Popen(
                [runtime, "--input-type=module", "-e", SESSION_FIXTURE, ENDPOINT_URL],
                stdin=slave,
                stdout=slave if output is None else output,
                stderr=subprocess.PIPE,
                bufsize=0,
            )
        finally:
            os.close(slave)

        self.addCleanup(self.stop_session)
        self.assertEqual(self.read_peer_observation(), b"ready\n")

    def stop_session(self):
        if self.session.poll() is None:
            self.session.kill()
        self.session.wait(timeout=2)
        self.session.stderr.close()

    def send_input(self, data):
        os.write(self.master, data)
        self.assertEqual(self.read_peer_observation(), data.hex().encode("ascii") + b"\n")

    def read_peer_observation(self):
        self.assertTrue(select.select([self.session.stderr], [], [], 2)[0], "OMP fixture did not respond")
        return self.session.stderr.readline()

    def read_mode(self):
        self.assertTrue(select.select([self.master], [], [], 2)[0], "focus reporting was not configured")
        return os.read(self.master, 64)

    def wait_for_focus(self, instance, sequence):
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            registration = discovery.snapshot_registrations().get(instance)
            if registration is not None and registration.sequence >= sequence:
                return registration
            time.sleep(0.01)

        self.fail("No fresh Tab Tether focus registration was visible to the native host")

    def test_private_session_focus_uses_the_hosts_clock_and_leaves_peer_input_untouched(self):
        self.start_session()
        self.assertEqual(self.read_mode(), FOCUS_ON)
        (initial,) = discovery.snapshot_registrations().values()
        self.assertEqual(initial.pid, self.session.pid)
        self.assertEqual((initial.focus_ns, initial.sequence), (0, 0))
        self.assertEqual(stat.S_IMODE(self.registry.stat().st_mode), 0o700)
        record = self.registry / f"{initial.instance}.json"
        self.assertEqual(stat.S_IMODE(record.stat().st_mode), 0o600)

        self.send_input(b"not focus")
        self.send_input(b"\x1b[200~paste\x1b[I\x1b[201~")
        self.send_input(b"\x1b]0;title\x1b[I\x07")
        self.send_input(b"\x1bPtmux;\x1b\x1b\\\x1b\x1b[I\x1b\\")
        self.send_input(b"\x1b[M\x1b[I")
        self.send_input(b"\x1b[O")
        before_focus = time.monotonic_ns()
        self.send_input(b"\x1b[I")
        focused = self.wait_for_focus(initial.instance, 1)

        self.assertEqual(focused.sequence, 1)
        self.assertGreaterEqual(focused.focus_ns, before_focus)
        self.assertLessEqual(focused.focus_ns, time.monotonic_ns())
        self.assertEqual(list(self.registry.iterdir()), [record])

        self.send_input(b"peer-off")
        self.assertEqual(self.read_mode(), FOCUS_OFF)
        discovery.arm_focus_reporting()
        self.assertEqual(self.read_mode(), FOCUS_ON)
        self.assertEqual(discovery.snapshot_registrations(), {initial.instance: focused})

        self.send_input(b"switch")
        self.assertEqual(self.read_mode(), FOCUS_ON)
        self.send_input(b"\x1b[O\x1b[I")
        focused_again = self.wait_for_focus(initial.instance, 2)
        self.assertEqual(focused_again.sequence, 2)
        self.assertGreater(focused_again.focus_ns, focused.focus_ns)

        self.send_input(b"stop")
        self.assertEqual(list(self.registry.iterdir()), [])
        self.send_input(b"\x1b[I")
        self.assertEqual(list(self.registry.iterdir()), [])
        self.assertFalse(select.select([self.master], [], [], 0)[0], "shutdown reset a shared terminal mode")

        self.send_input(b"switch")
        self.assertEqual(self.read_mode(), FOCUS_ON)
        (restarted,) = discovery.snapshot_registrations().values()
        self.assertNotEqual(restarted.instance, initial.instance)
        self.assertEqual((restarted.focus_ns, restarted.sequence), (0, 0))
        self.send_input(b"stop")

        os.write(self.master, b"exit")
        self.assertEqual(self.read_mode(), FOCUS_OFF)
        self.assertEqual(self.session.wait(timeout=2), 0)

    def test_focus_reaches_input_terminal_when_omp_redirects_output_to_its_log(self):
        with tempfile.TemporaryFile() as log:
            self.start_session(output=log)
            self.assertEqual(self.read_mode(), FOCUS_ON)
            (initial,) = discovery.snapshot_registrations().values()
            self.send_input(b"\x1b[I")
            self.assertEqual(self.wait_for_focus(initial.instance, 1).sequence, 1)
            self.assertEqual(log.tell(), 0)

    def test_unsafe_registry_is_not_followed_and_does_not_enable_focus_reporting(self):
        outside_registry = self.runtime / "outside"
        outside_registry.mkdir(mode=0o700)
        self.registry.symlink_to(outside_registry, target_is_directory=True)

        self.start_session()

        self.assertEqual(list(outside_registry.iterdir()), [])
        self.assertFalse(select.select([self.master], [], [], 0)[0])
        self.assertEqual(discovery.snapshot_registrations(), {})
