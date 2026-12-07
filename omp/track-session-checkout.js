import { Buffer } from "node:buffer"
import { statSync } from "node:fs"
import { isAbsolute } from "node:path"

export function trackSessionCheckout(omp, maxWorktreePathBytes) {
  let session
  const pendingBashCalls = new Set()

  function resetDirectory(_event, ctx) {
    if (ctx.agent.kind !== "main") return

    const { sessionManager } = ctx
    const cwd = sessionManager.getCwd()
    const id = sessionManager.getSessionId()
    const directory = captureDirectory(cwd, maxWorktreePathBytes)
    session = {
      sessionManager,
      id,
      cwd,
      directory,
    }
    pendingBashCalls.clear()
  }

  function clearDirectory() {
    session = undefined
    pendingBashCalls.clear()
  }

  function refreshDirectory() {
    if (!session || session.sessionManager.getSessionId() !== session.id) return

    const cwd = session.sessionManager.getCwd()
    if (cwd !== session.cwd) {
      session.cwd = cwd
      session.directory = captureDirectory(cwd, maxWorktreePathBytes)
      pendingBashCalls.clear()
    }
    return session
  }

  function observeBashCall(event, ctx) {
    if (event.toolName !== "bash" || ctx.agent.kind !== "main") return

    const currentSession = refreshDirectory()
    if (!currentSession) return
    if (ctx.sessionManager.getSessionId() !== currentSession.id) return

    pendingBashCalls.add(event.toolCallId)
  }

  function observeBashResult(event, ctx) {
    if (event.toolName !== "bash" || ctx.agent.kind !== "main") return

    const currentSession = refreshDirectory()
    if (!currentSession) return
    if (ctx.sessionManager.getSessionId() !== currentSession.id) return
    if (!pendingBashCalls.delete(event.toolCallId)) return
    if (event.isError || event.details?.timedOut || event.details?.async || event.details?.service) return
    if (event.details?.exitCode !== undefined && event.details.exitCode !== 0) return

    if (MULTIPLE_LEADING_DIRECTORIES.test(event.input?.command ?? "")) {
      currentSession.directory = null
      return
    }

    // Native Bash stamps the resolved execution directory when it hoists an
    // explicit leading cd. An unqualified command does not select a checkout.
    const cwd = event.details?.cwd
    if (cwd === undefined) return

    currentSession.directory = captureDirectory(cwd, maxWorktreePathBytes)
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

  omp.on("session_branch", resetDirectory)
  omp.on("session_clear", resetDirectory)
  omp.on("tool_call", observeBashCall)
  omp.on("tool_result", observeBashResult)
  omp.on("turn_end", finishTurn)

  return {
    resetDirectory,
    clearDirectory,
    activeDirectory,
  }
}

// Worktree Status can prepend its restored directory to a second explicit cd.
// In that case Bash only reports the initial directory, not the second target.
const MULTIPLE_LEADING_DIRECTORIES = /^\s*cd[ \t]+(?:--[ \t]+)?(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\[^\n]|[^\s;&|()<>'"\\])+\s*(?:&&|;)\s*cd(?:\s|$)/

function captureDirectory(path, maxWorktreePathBytes) {
  if (!isValidWorktreePath(path, maxWorktreePathBytes)) return null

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

export function isValidWorktreePath(path, maxWorktreePathBytes) {
  return typeof path === "string" &&
    path.length <= maxWorktreePathBytes &&
    isAbsolute(path) &&
    !path.includes("\0") &&
    path.isWellFormed() &&
    Buffer.byteLength(path) <= maxWorktreePathBytes
}

export default trackSessionCheckout
