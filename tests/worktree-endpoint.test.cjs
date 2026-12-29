const assert = require("node:assert/strict")
const { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync } = require("node:fs")
const { createConnection, createServer } = require("node:net")
const { join } = require("node:path")
const test = require("node:test")

const manifest = require("../package.json")
const extension = import(join("..", manifest.omp.extensions[0]))
const contextKey = Symbol.for("omp-worktree-status.active-worktree-context")

test("when the main session selects directories with Bash, child and unqualified commands leave the selection intact", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  const linked = join(runtimeDir, 'clôture "search"\nresults')
  const sibling = join(runtimeDir, "sibling")
  mkdirSync(linked)
  mkdirSync(sibling)

  const child = {
    agent: {
      kind: "sub",
    },
  }
  await emit("session_start")

  // Act / Assert
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))

  bash(`cd '${linked}' && git status`, linked)
  assert.equal(await readResponse(path), JSON.stringify(linked))

  // A child rebind can overwrite Worktree Status's process-global getter.
  globalThis[contextKey] = {
    worktree: sibling,
  }
  await emit("session_start", child)
  bash(`cd '${sibling}' && git status`, sibling, child)
  await emit("session_shutdown", child)
  bash("git status", undefined)
  assert.equal(await readResponse(path), JSON.stringify(linked))

  bash("cd . && git status", process.cwd())
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
})

test("when Bash only asserts an input cwd or fails or is still running, the endpoint keeps the launch directory", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  const call = {
    toolName: "bash",
    toolCallId: "cwd-argument",
    input: {
      cwd: runtimeDir,
    },
  }
  await emit("session_start")

  // Act / Assert
  emit("tool_call", undefined, call)
  emit("tool_result", undefined, call)
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))

  bash(`cd '${runtimeDir}' && git status`, runtimeDir, undefined, {
    isError: true,
  })
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))

  bash(`cd '${runtimeDir}' && git status`, runtimeDir, undefined, {
    details: {
      cwd: runtimeDir,
      async: {
        state: "running",
      },
    },
  })
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
})

for (const command of [
  "cd ../linked && cd ../main && git status",
  "cd ../linked && builtin cd ../main && git rev-parse --show-toplevel",
  "cd ../linked && git -C ../main status",
  "cd ../linked && bash -c 'cd ../main'",
  "cd -- '/checkout/worktree' && cd ../main && git status",
  'cd "../linked with spaces"; cd ../main; git status',
  "cd . && cd / && pwd",
  "cd / && cd . && pwd",
  "cd /; cd / && pwd",
  "cd / && cd /; pwd",
  "cd / && cd /./.. && pwd",
  "cd / && cd / && git -C / status",
  "cd / && builtin cd / && pwd",
  "cd / && cd / && GIT_WORK_TREE=/ git status",
]) {
  test(`when Bash runs the ambiguous checkout chain ${command}, the endpoint stays unpaired until a fresh selection`, async (t) => {
    // Arrange
    const { bash, emit, path, runtimeDir } = await makeSession(t)
    await emit("session_start")

    // Act / Assert
    bash(`cd '${runtimeDir}' && git rev-parse --show-toplevel`, runtimeDir)
    assert.equal(await readResponse(path), JSON.stringify(runtimeDir))

    bash(command, runtimeDir)
    assert.equal(await readResponse(path), "null")

    bash("cd . && git status", process.cwd())
    assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
  })
}

test("when a restored session checks an absolute directory, the endpoint reports the final checkout", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  const otherCheckout = join(runtimeDir, "other checkout")
  mkdirSync(otherCheckout)
  await emit("session_start")

  // Act / Assert
  for (const checkout of [runtimeDir, otherCheckout]) {
    bash(`cd '${runtimeDir}' && cd '${checkout}' && git status`, runtimeDir)
    assert.equal(await readResponse(path), JSON.stringify(checkout))
  }
})

test("when a leading cd chain has no native cwd, the endpoint clears the previous selection", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  await emit("session_start")

  // Act / Assert
  bash(`cd '${runtimeDir}' && git status`, runtimeDir)
  assert.equal(await readResponse(path), JSON.stringify(runtimeDir))

  bash('cd "$LINKED" && cd ../main && git status', undefined)
  assert.equal(await readResponse(path), "null")
})

test("when a selected checkout is renamed and replaced, the endpoint reports no selection until fresh proof", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  const linked = join(runtimeDir, "linked")
  const renamed = join(runtimeDir, "renamed")
  mkdirSync(linked)
  await emit("session_start")

  // Act / Assert
  bash(`cd '${linked}' && git status`, linked)
  assert.equal(await readResponse(path), JSON.stringify(linked))

  renameSync(linked, renamed)
  mkdirSync(linked)
  assert.equal(await readResponse(path), "null")

  bash(`cd '${renamed}' && git status`, renamed)
  assert.equal(await readResponse(path), JSON.stringify(renamed))
})

test("when the live workspace moves, the endpoint reports the new workspace without another Bash call", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir, session } = await makeSession(t)
  const linked = join(runtimeDir, "linked")
  mkdirSync(linked)
  session.cwd = runtimeDir
  await emit("session_start")

  // Act / Assert
  bash(`cd '${linked}' && git status`, linked)
  assert.equal(await readResponse(path), JSON.stringify(linked))

  session.cwd = process.cwd()
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
})

test("when Bash selects an unsupported directory, the endpoint reports no selection", async (t) => {
  // Arrange
  const { bash, emit, path } = await makeSession(t)
  await emit("session_start")

  // Act
  bash("cd skill://feature && pwd", "skill://feature")

  // Assert
  assert.equal(await readResponse(path), "null")
})

test("when a multibyte selection exceeds 4095 UTF-8 bytes, the endpoint reports null instead of a partial path", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  const nestedDirectories = Array(15).fill("é".repeat(127))
  const parent = join(runtimeDir, ...nestedDirectories)
  const remainingBytes = 4095 - Buffer.byteLength(parent) - 1
  const worktree = join(parent, "x".repeat(remainingBytes))
  mkdirSync(worktree, {
    recursive: true,
  })
  await emit("session_start")

  // Act / Assert
  bash(`cd '${worktree}' && pwd`, worktree)
  assert.equal(await readResponse(path), JSON.stringify(worktree))

  // A trailing slash names the same directory but adds one byte to the selection.
  bash(`cd '${worktree}/' && pwd`, `${worktree}/`)
  assert.equal(await readResponse(path), "null")
})

test("when two directories straddle the UTF-8 limit, the tracker reports only the shorter path", async (t) => {
  // Arrange
  const { trackSessionCheckout } = await import("../omp/track-session-checkout.js")
  const root = mkdtempSync("/tmp/tab-tether-")
  t.after(() => {
    rmSync(root, {
      recursive: true,
      force: true,
    })
  })

  // Both names have two characters. The second é adds one UTF-8 byte.
  const atLimit = join(root, "éa")
  const overLimit = join(root, "éé")
  mkdirSync(atLimit)
  mkdirSync(overLimit)

  const maxWorktreePathBytes = Buffer.byteLength(atLimit)

  let cwd = atLimit
  const context = {
    agent: {
      kind: "main",
    },
    sessionManager: {
      getCwd: () => cwd,
      getSessionId: () => "initial",
    },
  }
  const omp = {
    on() {},
  }
  const { resetDirectory, activeDirectory } = trackSessionCheckout(omp, maxWorktreePathBytes)

  // Act / Assert
  resetDirectory(undefined, context)
  assert.equal(activeDirectory(), atLimit)

  cwd = overLimit
  resetDirectory(undefined, context)
  assert.equal(activeDirectory(), null)
})

test("a headless session serves its checkout socket without registering terminal focus", async (t) => {
  const { emit, path, runtimeDir } = await makeSession(t)
  await emit("session_start", {
    mode: "rpc",
  })

  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
  assert.deepEqual(readdirSync(runtimeDir), [`omp-tab-tether-${process.pid}.sock`])
})

test("when the session switches, the listener stops claiming the old checkout and ignores late results", async (t) => {
  // Arrange
  const { bash, emit, path, runtimeDir, session } = await makeSession(t)
  const oldCheckout = join(runtimeDir, "previous")
  mkdirSync(oldCheckout)
  const pendingCall = {
    toolName: "bash",
    toolCallId: "old-pending-call",
    input: {
      command: `cd '${oldCheckout}' && git status`,
    },
  }
  await emit("session_start")
  const socketInode = lstatSync(path).ino

  // Act / Assert
  bash(`cd '${oldCheckout}' && git status`, oldCheckout)
  assert.equal(await readResponse(path), JSON.stringify(oldCheckout))
  emit("tool_call", undefined, pendingCall)

  session.id = "new-session"
  assert.equal(await readResponse(path), "null")
  await emit("session_switch")
  emit("tool_result", undefined, {
    ...pendingCall,
    details: {
      cwd: oldCheckout,
    },
  })

  assert.equal(lstatSync(path).ino, socketInode)
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))

  await emit("session_shutdown")
  await assert.rejects(readResponse(path), {
    code: "ENOENT",
  })
})

test("when the latest user turn is a GitHub handoff, OMP reports the PR from its Location only", async (t) => {
  // Arrange
  const { emit, path, user } = await makeSession(t)
  await emit("session_start")
  user(githubHandoff("https://github.com/Example/Private-Project/pull/42/files?query=private#diff-line",
    "https://github.com/example/private-project/pull/43"))

  // Act
  const { pullRequest } = JSON.parse(await readResponse(path, "P"))

  // Assert
  assert.equal(pullRequest, "example/private-project#42")
})

test("when the user starts unrelated work, OMP withdraws its previous PR claim", async (t) => {
  // Arrange
  const { emit, path, user } = await makeSession(t)
  await emit("session_start")
  user(githubHandoff("https://github.com/example/project/pull/42"))
  assert.equal(JSON.parse(await readResponse(path, "P")).pullRequest, "example/project#42")

  // Act
  user("Investigate the project configuration. See https://github.com/example/project/pull/42 for background.")

  // Assert
  assert.equal(await readResponse(path, "P"), "null")
})

test("when a conversation moves between PRs, returning to the first PR does not revive its old offer", async (t) => {
  // Arrange
  const { emit, path, user } = await makeSession(t)
  await emit("session_start")
  const firstHandoff = githubHandoff("https://github.com/example/project/pull/42")
  user(firstHandoff)
  const first = JSON.parse(await readResponse(path, "P"))

  // Act
  user(githubHandoff("https://github.com/example/project/pull/43"))
  const second = JSON.parse(await readResponse(path, "P"))
  user(firstHandoff)
  const returned = JSON.parse(await readResponse(path, "P"))

  // Assert
  assert.equal(second.pullRequest, "example/project#43")
  assert.equal(returned.pullRequest, "example/project#42")
  const revisionId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  assert.match(first.revision, revisionId)
  assert.match(returned.revision, revisionId)
  assert.notEqual(returned.revision, first.revision)
})

test("when a GitHub handoff comes from an issue, its selected PR link does not establish a claim", async (t) => {
  // Arrange
  const { emit, path, user } = await makeSession(t)
  await emit("session_start")

  // Act
  user(githubHandoff("https://github.com/example/project/issues/42",
    "https://github.com/example/project/pull/42"))

  // Assert
  assert.equal(await readResponse(path, "P"), "null")
})

function githubHandoff(location, selection = "Selected lines") {
  return `# OMP Agent Handoff\n\n## GitHub\n- Location: ${location}\n\n## Selected text\n\`\`\`\n${selection}\n\`\`\``
}

test("shutdown racing session startup leaves no socket behind", async (t) => {
  const { emit, path } = await makeSession(t)

  await Promise.all([
    emit("session_start"),
    emit("session_switch"),
    emit("session_shutdown"),
  ])

  await assert.rejects(readResponse(path), {
    code: "ENOENT",
  })
})

test("a socket pathname collision leaves the existing listener alone through shutdown", async (t) => {
  const { emit, path } = await makeSession(t)
  const otherServer = createServer((socket) => {
    socket.once("data", () => socket.end('"/checkout/other"', () => socket.destroy()))
  })
  await new Promise((resolve, reject) => {
    otherServer.once("error", reject)
    otherServer.listen(path, resolve)
  })
  t.after(() => new Promise((resolve) => otherServer.close(resolve)))

  await emit("session_start")
  await emit("session_switch")
  await emit("session_shutdown")

  assert.equal(await readResponse(path), '"/checkout/other"')
})

test("the extension does not create an endpoint in a group-readable runtime directory", async (t) => {
  const { emit, runtimeDir } = await makeSession(t)
  chmodSync(runtimeDir, 0o750)

  await emit("session_start")

  assert.deepEqual(readdirSync(runtimeDir), [])
})

test("the extension does not create an endpoint through a runtime directory symlink", async (t) => {
  const { emit, runtimeDir } = await makeSession(t)
  const alias = join(runtimeDir, "alias")
  symlinkSync(runtimeDir, alias)
  process.env.XDG_RUNTIME_DIR = `${alias}/`

  await emit("session_start")

  assert.deepEqual(readdirSync(runtimeDir), ["alias"])
})

test("an overlong Unix socket pathname is not silently truncated", async (t) => {
  const { emit, runtimeDir } = await makeSession(t)
  const longRuntimeDir = join(runtimeDir, "x".repeat(108 - runtimeDir.length))
  mkdirSync(longRuntimeDir, {
    mode: 0o700,
  })
  process.env.XDG_RUNTIME_DIR = longRuntimeDir

  await emit("session_start")

  assert.deepEqual(readdirSync(longRuntimeDir), [])
})

async function makeSession(t) {
  const { default: worktreeEndpoint } = await extension
  const previousRuntimeDir = process.env.XDG_RUNTIME_DIR
  const previousContext = globalThis[contextKey]
  const runtimeDir = mkdtempSync("/tmp/tab-tether-")
  const path = join(runtimeDir, `omp-tab-tether-${process.pid}.sock`)
  const handlers = new Map()
  const launchCwd = process.cwd()
  const entries = new Map()
  let leaf
  const session = {
    id: "initial",
    cwd: launchCwd,
  }
  const context = {
    agent: {
      kind: "main",
    },
    sessionManager: {
      getCwd: () => session.cwd,
      getSessionId: () => session.id,
      getLeafId: () => leaf,
      getEntry: (id) => entries.get(id),
    },
  }
  const emit = (event, contextOverrides, payload) => {
    const eventContext = { ...context, ...contextOverrides }
    return Promise.all(handlers.get(event).map((handler) => handler(payload, eventContext)))
  }

  function bash(command, cwd, contextOverrides, resultOverrides) {
    const call = {
      toolName: "bash",
      toolCallId: "bash-call",
      input: {
        command,
      },
    }
    emit("tool_call", contextOverrides, call)
    emit("tool_result", contextOverrides, {
      ...call,
      details: {
        cwd,
      },
      ...resultOverrides,
    })
  }

  function user(text) {
    const id = String(entries.size + 1)
    entries.set(id, {
      id,
      parentId: leaf,
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text }],
      },
    })
    leaf = id
  }

  process.env.XDG_RUNTIME_DIR = runtimeDir
  delete globalThis[contextKey]
  worktreeEndpoint({
    on(event, handler) {
      const listeners = handlers.get(event) ?? []
      listeners.push(handler)
      handlers.set(event, listeners)
    },
  })
  t.after(async () => {
    await emit("session_shutdown")
    if (previousRuntimeDir === undefined) {
      delete process.env.XDG_RUNTIME_DIR
    } else {
      process.env.XDG_RUNTIME_DIR = previousRuntimeDir
    }

    if (previousContext === undefined) {
      delete globalThis[contextKey]
    } else {
      globalThis[contextKey] = previousContext
    }

    rmSync(runtimeDir, {
      recursive: true,
      force: true,
    })
  })

  return {
    bash,
    emit,
    path,
    runtimeDir,
    session,
    user,
  }
}

function readResponse(path, request = "W") {
  return new Promise((resolve, reject) => {
    const client = createConnection(path)
    client.once("connect", () => client.write(request))
    let response = ""
    client.setEncoding("utf8")
    client.on("data", (chunk) => {
      response += chunk
    })
    client.once("end", () => resolve(response))
    client.once("error", reject)
    client.setTimeout(1_000, () => {
      client.destroy(new Error("Timed out waiting for the worktree response"))
    })
  })
}
