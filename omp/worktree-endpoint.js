import { Buffer } from "node:buffer"
import { lstatSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, isAbsolute } from "node:path"
import process from "node:process"

import { openFocusRegistration } from "./focus-registration.js"
import { trackSessionPullRequest } from "./session-pull-request.js"
import { watchTerminalFocus } from "./terminal-focus.js"
import { trackSessionCheckout } from "./track-session-checkout.js"

// The wire format and bounds are shared with host/discovery.py.
const WORKTREE_REQUEST = 0x57 // W
const ARM_FOCUS_REQUEST = 0x46 // F
const PULL_REQUEST = 0x50 // P
const MAX_SOCKET_PATH_BYTES = 107
const MAX_WORKTREE_PATH_BYTES = 4095
const MAX_CONNECTIONS = 16
const CONNECTION_TIMEOUT_MS = 1_000

function worktreeEndpointExtension(omp) {
  let endpoint
  let registration
  let focus
  let transition = Promise.resolve()
  const { resetDirectory, clearDirectory, activeDirectory } = trackSessionCheckout(omp, MAX_WORKTREE_PATH_BYTES)
  const activePullRequest = trackSessionPullRequest(omp)

  function start(_event, ctx) {
    if (ctx.agent.kind !== "main") return

    resetDirectory(_event, ctx)
    transition = transition.then(async () => {
      endpoint ??= await openEndpoint({ activeDirectory, activePullRequest, armFocus: () => focus?.arm() })
      if (!endpoint || ctx.mode !== "tui" || !process.stdin.isTTY) return

      if (!focus) {
        registration = await openFocusRegistration(endpoint.path)
        if (!registration) return

        focus = watchTerminalFocus(registration.recordFocus)
      }
      focus.arm()
    })
    return transition
  }

  function shutdown(_event, ctx) {
    if (ctx.agent.kind !== "main") return

    clearDirectory()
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

async function openEndpoint({ activeDirectory, activePullRequest, armFocus }) {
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
        sendSessionValue(socket, activeDirectory)
      } else if (request[0] === PULL_REQUEST) {
        sendSessionValue(socket, activePullRequest)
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

function sendSessionValue(socket, readValue) {
  let value
  try {
    value = readValue()
  } catch {
    socket.destroy()
    return
  }

  socket.end(JSON.stringify(value), () => socket.destroy())
}

export default worktreeEndpointExtension
