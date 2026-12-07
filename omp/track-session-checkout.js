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

    const command = event.input?.command ?? ""
    const cwd = event.details?.cwd
    if (LEADING_CD.test(command) && (cwd === undefined || !hasSimpleCommandAfterCd(command))) {
      currentSession.directory = null
      return
    }

    // An unqualified command does not select a checkout.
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

const LEADING_CD = /^\s*cd(?:\s|$)/
const CD_WITH_REMAINDER = /^\s*cd[ \t]+(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\[^\n]|[^\s;&|()<>'"\\])+[ \t]*(?:&&|;)[ \t]*(.+)$/s
const SIMPLE_COMMAND = /^([\w./-]+)(?:[ \t]+[^;&|()<>\r\n`$\\]*)?$/
const SHELL_DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd", "builtin", "command", "eval", "source", "."])

function hasSimpleCommandAfterCd(command) {
  // Native Bash stamps the hoisted starting directory, not where later shell
  // commands execute. This includes a prefix injected by Worktree Status on
  // resume. Accept only one plain command after that cd, not a shell program.
  const remainder = CD_WITH_REMAINDER.exec(command)?.[1]
  if (!remainder) return false

  const executable = SIMPLE_COMMAND.exec(remainder.trimEnd())?.[1]
  return executable !== undefined && !SHELL_DIRECTORY_COMMANDS.has(executable)
}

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

function isValidWorktreePath(path, maxWorktreePathBytes) {
  return typeof path === "string" &&
    path.length <= maxWorktreePathBytes &&
    isAbsolute(path) &&
    !path.includes("\0") &&
    path.isWellFormed() &&
    Buffer.byteLength(path) <= maxWorktreePathBytes
}

export default trackSessionCheckout
