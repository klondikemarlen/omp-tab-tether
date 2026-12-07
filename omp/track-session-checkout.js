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
    if (!LEADING_CD.test(command)) return

    const cwd = selectedDirectory(command, event.details?.cwd)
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
const CD_WITH_REMAINDER = /^(?<leadingWhitespace>\s*)cd[ \t]+(?<pathWord>(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\[^\n]|[^\s;&|()<>'"\\])+)[ \t]*(?<separator>&&|;)[ \t]*(?<remainder>.+)$/s
const LITERAL_PATH_WORD = /^(?:'[^']*'|"[^"$`\\!]*"|\\[^\n]|[^\s;&|()<>'"\\$`*?[\]{}!])+$/u
const LITERAL_PATH_QUOTING = /'([^']*)'|"([^"]*)"|\\(.)/gs
const CHECKOUT_PROBES = new Set([
  "pwd",
  "git status",
  "git status --short",
  "git status --short --branch",
  "git status -sb",
  "git rev-parse HEAD",
  "git rev-parse --show-toplevel",
])

function selectedDirectory(command, cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return null

  const outerCd = CD_WITH_REMAINDER.exec(command)?.groups
  if (!outerCd) return null
  if (isCheckoutProbe(outerCd.remainder.trimEnd())) return cwd

  // Native Bash can hoist the first cd and report its starting directory.
  // Only a literal cd on the probe's success path can supersede that proof.
  if (!absoluteAndThenDirectory(outerCd)) return null

  const innerCd = CD_WITH_REMAINDER.exec(outerCd.remainder)?.groups
  if (!innerCd || !isCheckoutProbe(innerCd.remainder.replace(/[ \t\n]+$/, ""))) return null

  return absoluteAndThenDirectory(innerCd)
}

function isCheckoutProbe(command) {
  return CHECKOUT_PROBES.has(command.replace(/[ \t]+/g, " "))
}

function absoluteAndThenDirectory({ leadingWhitespace, pathWord, separator }) {
  if (separator !== "&&" || /[^ \t\n]/.test(leadingWhitespace)) return null
  if (!LITERAL_PATH_WORD.test(pathWord)) return null

  const path = pathWord.replace(LITERAL_PATH_QUOTING, (_, singleQuoted, doubleQuoted, escaped) => {
    return singleQuoted ?? doubleQuoted ?? escaped
  })
  if (!isAbsolute(path) || path.includes("\0") || /(?:^|\/)\.\.(?:\/|$)/.test(path)) return null

  return path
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
