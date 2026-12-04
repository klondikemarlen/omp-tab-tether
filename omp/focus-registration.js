import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import process from "node:process"

// The registration format and ownership checks are shared with host/discovery.py.
const REGISTRY_NAME = "omp-tab-tether-focus-v1"
const OPEN_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const CLOCK_MONOTONIC = 1

export async function openFocusRegistration(socketPath) {
  let directory
  try {
    const readMonotonicNs = getMonotonicClock()
    const startTicks = await readStartTicks()
    if (!startTicks) return

    directory = await openRegistry(dirname(socketPath))
    if (!directory) return

    const instance = randomBytes(16).toString("hex")
    const path = `/proc/self/fd/${directory.fd}/${instance}.json`
    await publishRecord(path, startTicks, 0n, 0)
    return trackFocus(directory, path, startTicks, readMonotonicNs)
  } catch {
    // Discovery is optional; a local filesystem or clock failure must not break OMP.
    await directory?.close().catch(() => {})
    return undefined
  }
}

function trackFocus(directory, path, startTicks, readMonotonicNs) {
  let focusNs = 0n
  let sequence = 0
  let pendingWrite
  let retirement
  let isRetired = false

  return {
    recordFocus() {
      if (isRetired) return

      const observedAt = readMonotonicNs()
      if (observedAt === undefined) return

      focusNs = observedAt
      sequence++
      pendingWrite ??= publishLatestFocus()
    },
    retire() {
      isRetired = true
      retirement ??= retireAfterWrite()
      return retirement
    },
  }

  async function publishLatestFocus() {
    try {
      while (!isRetired) {
        const writingSequence = sequence
        await publishRecord(path, startTicks, focusNs, writingSequence)
        if (writingSequence === sequence) break
      }
    } catch {
      // Fail closed rather than keeping a record with stale focus evidence.
      isRetired = true
      await removeRegistration()
    } finally {
      pendingWrite = undefined
    }
  }

  async function retireAfterWrite() {
    await pendingWrite
    await removeRegistration()
  }

  async function removeRegistration() {
    if (directory.fd === -1) return

    await unlink(path).catch(() => {})
    await directory.close().catch(() => {})
  }
}

async function publishRecord(path, startTicks, focusNs, sequence) {
  const contents = JSON.stringify({
    pid: process.pid,
    startTicks,
    focusNs: focusNs.toString(),
    sequence,
  })
  const temporaryPath = `${path}.tmp`
  const temporaryFile = await open(temporaryPath, "wx", 0o600)
  try {
    await temporaryFile.chmod(0o600)
    await temporaryFile.writeFile(contents, "utf8")
    await rename(temporaryPath, path)
  } catch (error) {
    await unlink(temporaryPath).catch(() => {})
    throw error
  } finally {
    await temporaryFile.close().catch(() => {})
  }
}

let readBunMonotonicNs

function getMonotonicClock() {
  if (!process.versions.bun) return process.hrtime.bigint
  if (readBunMonotonicNs !== undefined) return readBunMonotonicNs

  // Bun's hrtime is relative to process startup. The host uses Linux CLOCK_MONOTONIC.
  const { dlopen } = process.getBuiltinModule("bun:ffi")
  const libc = dlopen("libc.so.6", {
    clock_gettime: {
      args: ["i32", "ptr"],
      returns: "i32",
    },
  })
  const timespec = new BigInt64Array(2)
  readBunMonotonicNs = () => {
    if (libc.symbols.clock_gettime(CLOCK_MONOTONIC, timespec) !== 0) return

    return timespec[0] * 1_000_000_000n + timespec[1]
  }
  return readBunMonotonicNs
}

async function readStartTicks() {
  const stat = await readFile("/proc/self/stat", "utf8")
  // The process name can contain spaces and parentheses. Field 3 follows the final ") ".
  const nameEnd = stat.lastIndexOf(") ")
  if (nameEnd === -1) return

  const startTicks = stat.slice(nameEnd + 2).split(" ")[19]
  if (/^(?:0|[1-9][0-9]{0,19})$/.test(startTicks)) return startTicks
}

async function openRegistry(runtimePath) {
  const runtime = await openPrivateDirectory(runtimePath)
  if (!runtime) return

  // Resolve writes through the checked directory descriptors, not through a replaceable path.
  try {
    const registryPath = join(`/proc/self/fd/${runtime.fd}`, REGISTRY_NAME)
    try {
      await mkdir(registryPath, {
        mode: 0o700,
      })
    } catch (error) {
      if (error.code !== "EEXIST") throw error
    }
    return await openPrivateDirectory(registryPath)
  } finally {
    await runtime.close().catch(() => {})
  }
}

async function openPrivateDirectory(path) {
  const directory = await open(path, OPEN_DIRECTORY)
  const stats = await directory.stat().catch(() => undefined)
  if (stats?.uid === process.getuid() && (stats.mode & 0o7777) === 0o700) {
    return directory
  }

  await directory.close()
}
