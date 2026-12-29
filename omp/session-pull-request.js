import { randomUUID } from "node:crypto"
import { URL } from "node:url"

const MAX_LOOKBACK_ENTRIES = 128
const MAX_HANDOFF_CHARS = 65_536
const HANDOFF_HEADING = /^# OMP Agent Handoff\r?\n(?:\r?\n)*## GitHub\r?\n/
const GITHUB_PULL_REQUEST = /^\/(?<repository>[a-z\d-]+\/[a-z\d_.-]+)\/pull\/(?<number>[1-9]\d{0,15})(?:\/|$)/i

export function trackSessionPullRequest(omp) {
  let manager
  let sessionId
  let lastLeaf
  let lastUserId
  let claim = null

  function reset(_event, ctx) {
    if (ctx.agent.kind !== "main") return

    manager = ctx.sessionManager
    sessionId = manager.getSessionId()
    lastLeaf = undefined
    lastUserId = undefined
    claim = null
  }

  for (const event of ["session_start", "session_switch", "session_branch", "session_clear", "session_tree"]) {
    omp.on(event, reset)
  }
  omp.on("session_shutdown", (_event, ctx) => {
    if (ctx.agent.kind === "main") {
      manager = undefined
    }
  })

  return function activePullRequest() {
    if (!manager?.getEntry || manager.getSessionId() !== sessionId) return null

    const leaf = manager.getLeafId?.()
    if (!leaf) return null
    if (leaf === lastLeaf) return claim

    const user = latestUserEntry(manager, leaf)
    lastLeaf = leaf
    if (user?.id === lastUserId) return claim

    lastUserId = user?.id
    let pullRequest = null
    if (user) {
      pullRequest = pullRequestFromHandoff(user.message.content)
    }
    if (!pullRequest) {
      claim = null
      return null
    }
    const revision = randomUUID()
    claim = { pullRequest, revision }
    return claim
  }
}

function latestUserEntry(manager, leaf) {
  let id = leaf
  for (let remaining = MAX_LOOKBACK_ENTRIES; id && remaining > 0; remaining -= 1) {
    const entry = manager.getEntry(id)
    if (entry?.type === "message" && entry.message.role === "user") return entry

    id = entry?.parentId
  }
}

function pullRequestFromHandoff(content) {
  let pullRequest = null
  let blocks = content
  if (typeof content === "string") {
    blocks = [{ type: "text", text: content }]
  }
  if (!Array.isArray(blocks)) return null

  for (const block of blocks) {
    if (block.type !== "text" || typeof block.text !== "string" || block.text.length > MAX_HANDOFF_CHARS) continue

    const heading = HANDOFF_HEADING.exec(block.text)
    if (!heading) continue

    const header = block.text.slice(heading[0].length).split(/^## /m, 1)[0]
    const locations = [...header.matchAll(/^- Location: (\S+)\r?$/gm)]
    if (locations.length !== 1 || pullRequest !== null) return null

    let url
    try {
      url = new URL(locations[0][1])
    } catch {
      return null
    }
    if (url.origin !== "https://github.com" || url.username || url.password) return null

    const match = GITHUB_PULL_REQUEST.exec(url.pathname)
    if (!match || !Number.isSafeInteger(Number(match.groups.number))) return null

    const repository = match.groups.repository.toLowerCase()
    if (repository.length > 140) return null

    pullRequest = `${repository}#${match.groups.number}`
  }
  return pullRequest
}
