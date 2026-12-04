import { Buffer } from "node:buffer"
import { lstatSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, isAbsolute } from "node:path"
import process from "node:process"

import { openFocusRegistration } from "./focus-registration.js"
import { watchTerminalFocus } from "./terminal-focus.js"

const ACTIVE_WORKTREE_CONTEXT = Symbol.for("omp-worktree-status.active-worktree-context")
// The wire format and bounds are shared with host/discovery.py.
const WORKTREE_REQUEST = 0x57 // W
const ARM_FOCUS_REQUEST = 0x46 // F
const MAX_SOCKET_PATH_BYTES = 107
const MAX_WORKTREE_BYTES = 4095
const MAX_CONNECTIONS = 16
const CONNECTION_TIMEOUT_MS = 1_000

function worktreeEndpointExtension(omp) {
  let endpoint
  let registration
  let focus
  let transition = Promise.resolve()

  function start(_event, ctx) {
    transition = transition.then(async () => {
      endpoint ??= await openEndpoint(() => focus?.arm())
      if (!endpoint || ctx?.mode !== "tui" || !process.stdin.isTTY || !process.stdout.isTTY) return

      if (!focus) {
        registration = await openFocusRegistration(endpoint.path)
        if (!registration) return

        focus = watchTerminalFocus(registration.recordFocus)
      }
      focus.arm()
    })
    return transition
  }

  function shutdown() {
    transition = transition.then(async () => {
      focus?.close()
      focus = undefined
      await registration?.retire()
      registration = undefined
      await endpoint?.close()
      endpoint = undefined
    })
    return transition
  }

  omp.on("session_start", start)
  omp.on("session_switch", start)
  omp.on("session_shutdown", shutdown)
}

function privateSocketPath() {
  const runtimeDir = process.env.XDG_RUNTIME_DIR
  if (process.platform !== "linux" || !runtimeDir || !isAbsolute(runtimeDir) || runtimeDir.split("/").includes("..")) {
    return
  }

  const socketPath = `${runtimeDir.replace(/\/+$/, "")}/omp-tab-tether-${process.pid}.sock`
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) return

  try {
    const directory = lstatSync(dirname(socketPath))
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o7777) !== 0o700) return
  } catch {
    return
  }

  return socketPath
}

async function openEndpoint(armFocus) {
  const path = privateSocketPath()
  if (!path) return

  const clients = new Set()
  const server = createServer({
    pauseOnConnect: true,
  }, (socket) => {
    if (clients.size >= MAX_CONNECTIONS) {
      socket.destroy()
      return
    }

    clients.add(socket)
    socket.once("close", () => clients.delete(socket))
    socket.once("error", () => socket.destroy())
    socket.unref()
    socket.setTimeout(CONNECTION_TIMEOUT_MS, () => socket.destroy())
    socket.once("data", (request) => {
      if (request.length !== 1) {
        socket.destroy()
      } else if (request[0] === WORKTREE_REQUEST) {
        sendActiveWorktree(socket)
      } else if (request[0] === ARM_FOCUS_REQUEST) {
        armFocus()
        socket.end(() => socket.destroy())
      } else {
        socket.destroy()
      }
    })
    socket.resume()
  })

  try {
    await new Promise((resolve, reject) => {
      server.on("error", (error) => {
        // A bind failure never takes ownership of the socket pathname.
        // An accept failure must not take down the OMP process or its listener.
        if (!server.listening) reject(error)
      })
      server.listen({
        path,
        backlog: MAX_CONNECTIONS,
      }, resolve)
    })
  } catch {
    return
  }

  server.unref()
  return {
    path,
    close() {
      return new Promise((resolve) => {
        server.close(resolve)

        for (const socket of clients) {
          socket.destroy()
        }
      })
    },
  }
}

function sendActiveWorktree(socket) {
  let worktree
  try {
    const context = globalThis[ACTIVE_WORKTREE_CONTEXT]
    if (context === undefined) {
      worktree = process.cwd()
    } else {
      worktree = context?.worktree ?? null
    }
  } catch {
    socket.destroy()
    return
  }

  if (worktree !== null && !isValidWorktree(worktree)) {
    socket.destroy()
    return
  }

  socket.end(JSON.stringify(worktree), () => socket.destroy())
}

function isValidWorktree(worktree) {
  return typeof worktree === "string" &&
    worktree.length <= MAX_WORKTREE_BYTES &&
    isAbsolute(worktree) &&
    !worktree.includes("\0") &&
    worktree.isWellFormed() &&
    Buffer.byteLength(worktree) <= MAX_WORKTREE_BYTES
}

export default worktreeEndpointExtension
