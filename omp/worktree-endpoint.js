import { Buffer } from "node:buffer"
import { lstatSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { dirname, isAbsolute } from "node:path"
import process from "node:process"

import { openFocusRegistration } from "./focus-registration.js"
import { watchTerminalFocus } from "./terminal-focus.js"

// The wire format and bounds are shared with host/discovery.py.
const WORKTREE_REQUEST = 0x57 // W
const ARM_FOCUS_REQUEST = 0x46 // F
const MAX_SOCKET_PATH_BYTES = 107
const MAX_WORKTREE_BYTES = 4095
const MAX_CONNECTIONS = 16
const CONNECTION_TIMEOUT_MS = 1_000
// Worktree Status can prepend its restored directory to a second explicit cd.
// In that case Bash only reports the initial directory, not the second target.
const MULTIPLE_LEADING_DIRECTORIES = /^\s*cd[ \t]+(?:--[ \t]+)?(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\[^\n]|[^\s;&|()<>'"\\])+\s*(?:&&|;)\s*cd(?:\s|$)/

function worktreeEndpointExtension(omp) {
  let endpoint
  let registration
  let focus
  let transition = Promise.resolve()
  let session
  const pendingBashCalls = new Set()

  function resetDirectory(_event, ctx) {
    if (ctx.agent.kind !== "main") return

    const { sessionManager } = ctx
    const cwd = sessionManager.getCwd()
    session = {
      sessionManager,
      id: sessionManager.getSessionId(),
      cwd,
      directory: captureDirectory(cwd),
    }
    pendingBashCalls.clear()
  }

  function refreshDirectory() {
    if (!session || session.sessionManager.getSessionId() !== session.id) return

    const cwd = session.sessionManager.getCwd()
    if (cwd !== session.cwd) {
      session.cwd = cwd
      session.directory = captureDirectory(cwd)
      pendingBashCalls.clear()
    }
    return session
  }

  function observeBashCall(event, ctx) {
    if (event.toolName !== "bash" || ctx.agent.kind !== "main") return
    if (!refreshDirectory() || ctx.sessionManager.getSessionId() !== session.id) return

    pendingBashCalls.add(event.toolCallId)
  }

  function observeBashResult(event, ctx) {
    if (event.toolName !== "bash" || ctx.agent.kind !== "main") return
    if (!refreshDirectory() || ctx.sessionManager.getSessionId() !== session.id) return
    if (!pendingBashCalls.delete(event.toolCallId)) return
    if (event.isError || event.details?.timedOut || event.details?.async || event.details?.service) return
    if (event.details?.exitCode !== undefined && event.details.exitCode !== 0) return

    if (MULTIPLE_LEADING_DIRECTORIES.test(event.input?.command ?? "")) {
      session.directory = null
      return
    }

    // Native Bash stamps the resolved execution directory when it hoists an
    // explicit leading cd. An unqualified command does not select a checkout.
    const cwd = event.details?.cwd
    if (cwd === undefined) return

    session.directory = captureDirectory(cwd)
  }

  function activeDirectory() {
    const currentSession = refreshDirectory()
    const directory = currentSession?.directory
    if (!directory) return null

    const current = statDirectory(directory.path)
    if (!current || current.dev !== directory.dev || current.ino !== directory.ino) {
      currentSession.directory = null
      return null
    }

    return directory.path
  }

  function finishTurn(_event, ctx) {
    if (ctx.agent.kind === "main") pendingBashCalls.clear()
  }

  function start(_event, ctx) {
    if (ctx.agent.kind !== "main") return

    resetDirectory(_event, ctx)
    transition = transition.then(async () => {
      endpoint ??= await openEndpoint(activeDirectory, () => focus?.arm())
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

    session = undefined
    pendingBashCalls.clear()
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
  omp.on("session_branch", resetDirectory)
  omp.on("session_clear", resetDirectory)
  omp.on("tool_call", observeBashCall)
  omp.on("tool_result", observeBashResult)
  omp.on("turn_end", finishTurn)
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

async function openEndpoint(activeDirectory, armFocus) {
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
        sendActiveWorktree(socket, activeDirectory)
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

function sendActiveWorktree(socket, activeDirectory) {
  let worktree
  try {
    worktree = activeDirectory()
  } catch {
    socket.destroy()
    return
  }

  socket.end(JSON.stringify(worktree), () => socket.destroy())
}

function captureDirectory(path) {
  if (!isValidPath(path)) return null

  const stat = statDirectory(path)
  if (!stat) return null

  return {
    path,
    dev: stat.dev,
    ino: stat.ino,
  }
}

function statDirectory(path) {
  try {
    const stat = statSync(path, {
      bigint: true,
    })
    if (stat.isDirectory()) return stat
  } catch {
    return
  }
}

function isValidPath(worktree) {
  return typeof worktree === "string" &&
    worktree.length <= MAX_WORKTREE_BYTES &&
    isAbsolute(worktree) &&
    !worktree.includes("\0") &&
    worktree.isWellFormed() &&
    Buffer.byteLength(worktree) <= MAX_WORKTREE_BYTES
}

export default worktreeEndpointExtension
