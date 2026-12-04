import { closeSync, constants, openSync, writeSync } from "node:fs"
import { performance } from "node:perf_hooks"
import process from "node:process"
import { isatty } from "node:tty"

const ENABLE_FOCUS_REPORTS = "\x1b[?1004h"
const DISABLE_FOCUS_REPORTS = "\x1b[?1004l"
const ESCAPE = "\x1b"
const PASTE_START = "200~"
const PASTE_END = "\x1b[201~"
const TMUX_PREFIX = "tmux;"
const FRAME_TIMEOUT_MS = {
  escape: 20,
  csi: 20,
  mouse: 100,
  "paste-start": 100,
  paste: 500,
  string: 5_000,
}

let isExitRestoreRegistered = false

export function watchTerminalFocus(recordFocus) {
  const observe = createFocusObserver(recordFocus)
  // OMP 19.4's onTerminalInput forwards keys and pastes, but not decoded focus
  // events. Observe the same stream without consuming, replacing or storing input.
  process.stdin.prependListener("data", observe)

  return {
    arm() {
      if (!writeMode(ENABLE_FOCUS_REPORTS) || isExitRestoreRegistered) return

      // DECSET 1004 is shared by OMP and other extensions. Do not reset it while
      // their TUI is still running, including during an extension reload.
      isExitRestoreRegistered = true
      process.once("exit", () => writeMode(DISABLE_FOCUS_REPORTS))
    },
    close() {
      process.stdin.removeListener("data", observe)
    },
  }
}

function writeMode(sequence) {
  // Stock OMP can redirect fd 1 to its log while the TUI owns the terminal on fd 0.
  if (!isatty(process.stdin.fd)) return false

  let terminal
  try {
    terminal = openSync(`/proc/self/fd/${process.stdin.fd}`, constants.O_WRONLY | constants.O_NOCTTY)
    writeSync(terminal, sequence)
    return true
  } catch {
    return false
  } finally {
    if (terminal !== undefined) closeSync(terminal)
  }
}

// Framing patterns adapted from omp-send-context; this observer owns no text or payloads.
function createFocusObserver(recordFocus) {
  let frame = "text"
  let deadline = 0
  let markerOffset = 0
  let mouseBytes = 0
  let isOsc = false
  let isStringEscape = false
  let tmuxOffset = -1

  return function observe(chunk) {
    if (deadline && performance.now() >= deadline) frame = "text"

    const isString = typeof chunk === "string"
    if (frame === "text" && !chunk.includes(isString ? ESCAPE : 0x1b)) return

    for (let index = 0; index < chunk.length; index++) {
      const character = isString ? chunk[index] : String.fromCharCode(chunk[index])
      if (frame === "paste") {
        inspectPasteEnd(character)
      } else if (frame === "string") {
        inspectStringEnd(character)
      } else if (frame === "mouse") {
        if (--mouseBytes === 0) frame = "text"
      } else if (character === ESCAPE) {
        frame = "escape"
      } else if (frame === "escape") {
        beginFrame(character)
      } else if (frame === "csi") {
        inspectCsi(character)
      } else if (frame === "paste-start") {
        inspectPasteStart(character)
      }
    }

    // Mirror OMP's framing deadlines. Incomplete frames cannot swallow later
    // focus indefinitely, and paste/control payloads remain opaque.
    const timeout = FRAME_TIMEOUT_MS[frame]
    deadline = timeout === undefined ? 0 : performance.now() + timeout
  }

  function beginFrame(character) {
    frame = "text"
    if (character === "[") {
      frame = "csi"
    } else if ("]P_^X".includes(character)) {
      frame = "string"
      isOsc = character === "]"
      isStringEscape = false
      tmuxOffset = -1
      if (character === "P") tmuxOffset = 0
    }
  }

  function inspectCsi(character) {
    frame = "text"
    if (character === "I") {
      recordFocus()
    } else if (character === "M") {
      frame = "mouse"
      mouseBytes = 3
    } else if (character === PASTE_START[0]) {
      frame = "paste-start"
      markerOffset = 1
    }
  }

  function inspectPasteStart(character) {
    if (character !== PASTE_START[markerOffset]) {
      frame = "text"
    } else if (++markerOffset === PASTE_START.length) {
      markerOffset = 0
      frame = "paste"
    }
  }

  function inspectPasteEnd(character) {
    if (character === PASTE_END[markerOffset]) {
      if (++markerOffset === PASTE_END.length) frame = "text"
    } else if (character === ESCAPE) {
      markerOffset = 1
    } else {
      markerOffset = 0
    }
  }

  function inspectStringEnd(character) {
    if (tmuxOffset >= 0 && tmuxOffset < TMUX_PREFIX.length) {
      if (character === TMUX_PREFIX[tmuxOffset]) {
        tmuxOffset++
      } else {
        tmuxOffset = -1
      }
    }

    if ((isStringEscape && character === "\\") || (isOsc && character === "\x07")) {
      frame = "text"
      return
    }

    // A tmux passthrough doubles its payload escapes, including those of an embedded ST.
    if (tmuxOffset === TMUX_PREFIX.length && isStringEscape && character === ESCAPE) {
      isStringEscape = false
      return
    }

    isStringEscape = character === ESCAPE
  }
}
