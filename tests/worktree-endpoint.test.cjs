const assert = require("node:assert/strict")
const { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } = require("node:fs")
const { createConnection, createServer } = require("node:net")
const { join } = require("node:path")
const test = require("node:test")

const manifest = require("../package.json")
const extension = import(join("..", manifest.omp.extensions[0]))
const contextKey = Symbol.for("omp-worktree-status.active-worktree-context")

test("the same session socket follows changes to the active worktree and a direct return to main", async (t) => {
  const { emit, path } = await makeSession(t)
  const main = "/checkout/main"
  const firstWorktree = "/checkout/worktrees/clôture"
  const secondWorktree = '/checkout/worktrees/fix "search"\nresults'
  globalThis[contextKey] = {
    worktree: main,
  }
  await emit("session_start")

  assert.equal(await readResponse(path), JSON.stringify(main))
  globalThis[contextKey] = {
    worktree: firstWorktree,
  }
  assert.equal(await readResponse(path), JSON.stringify(firstWorktree))
  globalThis[contextKey] = {
    worktree: secondWorktree,
  }
  assert.equal(await readResponse(path), JSON.stringify(secondWorktree))
  globalThis[contextKey] = {
    worktree: main,
  }
  assert.equal(await readResponse(path), JSON.stringify(main))
})

test("a missing provider preserves launch cwd but a non-Git context reports null", async (t) => {
  const { emit, path } = await makeSession(t)
  await emit("session_start")

  assert.equal(await readResponse(path), JSON.stringify(process.cwd()))
  globalThis[contextKey] = {
    directory: "/outside/git",
  }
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

test("session switch keeps the listener serving the new context, and shutdown removes it", async (t) => {
  const { emit, path } = await makeSession(t)
  await emit("session_start")
  const socketInode = lstatSync(path).ino
  const switchedWorktree = "/checkout/switched"
  globalThis[contextKey] = {
    worktree: switchedWorktree,
  }

  await emit("session_switch")

  assert.equal(lstatSync(path).ino, socketInode)
  assert.equal(await readResponse(path), JSON.stringify(switchedWorktree))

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

test("an overlong worktree path yields no JSON instead of a truncated path", async (t) => {
  const { emit, path } = await makeSession(t)
  await emit("session_start")
  const worktree = `/${"é".repeat(2047)}`
  globalThis[contextKey] = {
    worktree,
  }

  assert.equal(await readResponse(path), JSON.stringify(worktree))
  globalThis[contextKey] = {
    worktree: `${worktree}x`,
  }
  assert.equal(await readResponse(path), "")
})

async function makeSession(t) {
  const { default: worktreeEndpoint } = await extension
  const previousRuntimeDir = process.env.XDG_RUNTIME_DIR
  const previousContext = globalThis[contextKey]
  const runtimeDir = mkdtempSync("/tmp/tab-tether-")
  const path = join(runtimeDir, `omp-tab-tether-${process.pid}.sock`)
  const handlers = new Map()
  const emit = (event, ctx) => handlers.get(event)(undefined, ctx)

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
    emit,
    path,
    runtimeDir,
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
