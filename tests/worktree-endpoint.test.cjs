const assert = require("node:assert/strict")
const { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync } = require("node:fs")
const { createConnection, createServer } = require("node:net")
const { join } = require("node:path")
const test = require("node:test")

const manifest = require("../package.json")
const extension = import(join("..", manifest.omp.extensions[0]))
const contextKey = Symbol.for("omp-worktree-status.active-worktree-context")

test("the main session follows successful explicit Bash directories, not child activity or unqualified Bash", async (t) => {
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  const linked = join(runtimeDir, 'clôture "search"\nresults')
  const sibling = join(runtimeDir, "sibling")
  mkdirSync(linked)
  mkdirSync(sibling)
  await emit("session_start")

  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
  bash(linked)
  assert.equal(await readResponse(path), JSON.stringify(linked))

  const child = {
    agent: {
      kind: "sub",
    },
  }
  // A child rebind can overwrite Worktree Status's process-global getter.
  globalThis[contextKey] = {
    worktree: sibling,
  }
  await emit("session_start", child)
  bash(sibling, child)
  await emit("session_shutdown", child)
  bash(undefined)
  assert.equal(await readResponse(path), JSON.stringify(linked))

  bash(process.cwd())
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
})

test("the endpoint ignores an asserted input cwd and failed or unfinished results", async (t) => {
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  await emit("session_start")

  const call = {
    toolName: "bash",
    toolCallId: "cwd-argument",
    input: {
      cwd: runtimeDir,
    },
  }
  emit("tool_call", undefined, call)
  emit("tool_result", undefined, call)
  bash(runtimeDir, undefined, {
    isError: true,
  })
  bash(runtimeDir, undefined, {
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
  "cd -- '/checkout/worktree' && cd ../main && git status",
  'cd "../linked with spaces"; cd ../main; git status',
]) {
  test(`an ambiguous chained checkout selection stays unpaired until fresh proof: ${command}`, async (t) => {
    const { bash, emit, path, runtimeDir } = await makeSession(t)
    await emit("session_start")
    bash(runtimeDir)
    assert.equal(await readResponse(path), JSON.stringify(runtimeDir))

    bash(runtimeDir, undefined, {
      input: {
        command,
      },
    })
    assert.equal(await readResponse(path), "null")

    bash(process.cwd())
    assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
  })
}

test("an ambiguous leading cd chain without a native cwd does not keep an old selection", async (t) => {
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  await emit("session_start")
  bash(runtimeDir)

  bash(undefined, undefined, {
    input: {
      command: 'cd "$LINKED" && cd ../main && git status',
    },
  })
  assert.equal(await readResponse(path), "null")
})

test("a renamed checkout never claims the replacement directory before fresh selection", async (t) => {
  const { bash, emit, path, runtimeDir } = await makeSession(t)
  const linked = join(runtimeDir, "linked")
  const renamed = join(runtimeDir, "renamed")
  mkdirSync(linked)
  await emit("session_start")
  bash(linked)

  renameSync(linked, renamed)
  mkdirSync(linked)
  assert.equal(await readResponse(path), "null")
  bash(renamed)
  assert.equal(await readResponse(path), JSON.stringify(renamed))
})

test("a live workspace move resets the selected directory without waiting for another Bash call", async (t) => {
  const { bash, emit, path, runtimeDir, session } = await makeSession(t)
  const linked = join(runtimeDir, "linked")
  mkdirSync(linked)
  session.cwd = runtimeDir
  await emit("session_start")
  bash(linked)

  session.cwd = process.cwd()
  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
})

test("an unsupported or unavailable shell directory cannot be paired", async (t) => {
  const { bash, emit, path } = await makeSession(t)
  await emit("session_start")
  bash("skill://feature")

  assert.equal(await readResponse(path), "null")
})

test("a headless session serves its checkout socket without registering terminal focus", async (t) => {
  const { emit, path, runtimeDir } = await makeSession(t)
  await emit("session_start", {
    mode: "rpc",
  })

  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
  assert.deepEqual(readdirSync(runtimeDir), [`omp-tab-tether-${process.pid}.sock`])
})

test("session switch keeps the listener but stops claiming the old checkout and rejects late results", async (t) => {
  const { bash, emit, path, runtimeDir, session } = await makeSession(t)
  const oldCheckout = join(runtimeDir, "previous")
  mkdirSync(oldCheckout)
  await emit("session_start")
  const socketInode = lstatSync(path).ino
  bash(oldCheckout)
  const pendingCall = {
    toolName: "bash",
    toolCallId: "old-pending-call",
  }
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
  const session = {
    id: "initial",
    cwd: process.cwd(),
  }
  const context = {
    agent: {
      kind: "main",
    },
    sessionManager: {
      getCwd: () => session.cwd,
      getSessionId: () => session.id,
    },
  }
  const emit = (event, contextOverrides, payload) => handlers.get(event)(payload, {
    ...context,
    ...contextOverrides,
  })

  function bash(cwd, contextOverrides, resultOverrides) {
    const call = {
      toolName: "bash",
      toolCallId: "bash-call",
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

  process.env.XDG_RUNTIME_DIR = runtimeDir
  delete globalThis[contextKey]
  worktreeEndpoint({
    on(event, handler) {
      handlers.set(event, handler)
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
  }
}

function readResponse(path) {
  return new Promise((resolve, reject) => {
    const client = createConnection(path)
    client.once("connect", () => client.write("W"))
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
