const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const test = require("node:test")
const { setImmediate } = require("node:timers/promises")
const { runInNewContext } = require("node:vm")

const backgroundScript = readFileSync(join(__dirname, "../extension/background.js"), "utf8")
const firstPr = "https://github.com/owner/project/pull/12"
const secondPr = "https://github.com/owner/other/pull/12"
const firstPrApi = "https://api.github.com/repos/owner/project/pulls/12"
const secondPrApi = "https://api.github.com/repos/owner/other/pulls/12"
const firstHeadSha = "a".repeat(40)
const secondHeadSha = "b".repeat(40)
const nonPr = "https://github.com/owner/project/issues/12"
const activateWithoutNavigating = {
  active: true,
}

test("when the popup opens on an existing PR, reading its status does not connect to the helper", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])

  // Act
  const state = await firefox.getPopupState(1)

  // Assert
  assert.equal(state.action, "pair")
  assert.match(state.status, /Ready to pair/)
  assert.equal(firefox.connections.length, 0)
})

test("when the popup opens off a PR, pairing is unavailable but debugging is still accessible", async () => {
  // Arrange
  const tabs = [
    prTab(1, firstPr),
    prTab(2, "https://github.com/owner/project/issues/12"),
    prTab(3, "https://github.com/owner/project/pulls"),
    prTab(4, "https://github.com.example/owner/project/pull/12"),
  ]

  const firefox = await openFirefox(tabs)

  // Act
  const states = await Promise.all([
    firefox.getPopupState(2),
    firefox.getPopupState(3),
    firefox.getPopupState(4),
  ])
  firefox.enableDebugLogging()
  const debugState = await firefox.getPopupState(4)

  // Assert
  for (const state of states) {
    assert.equal(state.action, null)
    assert.match(state.status, /Open a GitHub pull request/)
  }
  assert.equal(debugState.debugEnabled, true)
  assert.equal(firefox.connections.length, 0)
})

test("when a user arms a PR in the popup, the native port receives only an opaque ID and the popup offers cancel", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])

  // Act
  await firefox.act(1, "pair")

  // Assert
  const [connection] = firefox.connections
  assert.equal(connection.name, "org.omp.tab_tether")
  assert.deepEqual(connection.sent, [{
    type: "arm",
    id: "pair-1",
  }])
  const state = await firefox.getPopupState(1)
  assert.equal(state.action, "cancel")
  assert.match(state.status, /Select a Ptyxis terminal within 30 seconds/)
  assert.match(firefox.titles.get(1), /Select a Ptyxis terminal within 30 seconds/)
  assert.doesNotMatch(firefox.titles.get(1), /click/i)
  assert.equal(firefox.badges.get(1), "?")
})

test("when two pairs use the same PR number, selecting A → B → A activates only their exact Firefox tabs", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr, 10),
    prTab(2, firstPr, 10),
    prTab(3, secondPr, 10),
    prTab(4, secondPr, 20),
  ])
  const firstPair = await firefox.pair(2)
  const secondPair = await firefox.pair(3)
  const connection = firefox.connections[0]

  // Act
  for (const id of [firstPair, secondPair, firstPair]) {
    connection.receive.emit("selected", id)
    await setImmediate()
  }

  // Assert
  assert.equal(firefox.connections.length, 1)
  assert.deepEqual(firefox.activations, [
    [2, activateWithoutNavigating],
    [3, activateWithoutNavigating],
    [2, activateWithoutNavigating],
  ])
})

test("when a paired tab goes to a subpath of the same PR, activation preserves the current URL", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const pairId = await firefox.pair(1)
  firefox.selectTab(2)
  const filesUrl = "https://github.com/Owner/PROJECT/pull/12/files/abcdef?view=split#diff-abc"

  // Act
  firefox.navigate(1, filesUrl)
  firefox.connections[0].receive.emit("selected", pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])
  assert.equal(firefox.tabs.get(1).url, filesUrl)
})

test("when the paired tab is already active, a terminal selection does not update it", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  const pairId = await firefox.pair(1)

  // Act
  firefox.connections[0].receive.emit("selected", pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
})

test("when a paired tab leaves its PR before the update event arrives, the live URL disqualifies it", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, firstPr),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  firefox.tabs.get(1).url = secondPr

  // Act
  connection.receive.emit("selected", pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.getPopupState(1).action, "pair")
})

test("when the bound tab closes, an identical PR tab is not substituted", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, firstPr),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)

  // Act
  firefox.close(1)
  firefox.selectTab(2)
  connection.receive.emit("selected", pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(connection.sent, [
    {
      type: "arm",
      id: pairId,
    },
    {
      type: "forget",
      id: pairId,
    },
  ])
})

test("when a tab moves to another window, its live pairing follows the same tab", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr, 10),
    prTab(2, secondPr, 20),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections

  // Act
  firefox.move(1, 20)
  await setImmediate()
  firefox.selectTab(2)
  connection.receive.emit("selected", pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])
})

test("when the original tab returns to its PR, it can select the terminal without pairing again", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, firstPr),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)
  firefox.navigate(1, secondPr)
  firefox.selectTab(2)

  // Act
  firefox.navigate(1, `${firstPr}/commits`)
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent, [
    {
      type: "arm",
      id: pairId,
    },
    {
      type: "select",
      id: pairId,
    },
  ])
})

test("selecting A → B → A in Firefox sends only the matched opaque pair IDs", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, `${secondPr}/files`),
    prTab(3, firstPr),
  ])
  const firstPair = await firefox.pair(1)
  const secondPair = await firefox.pair(2)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", firstPair)
  connection.receive.emit("reverse-ready", secondPair)

  // Act
  for (const tabId of [1, 2, 1]) {
    firefox.selectTab(tabId)
    await setImmediate()
  }

  // Assert
  assert.deepEqual(connection.sent.slice(2), [
    {
      type: "select",
      id: firstPair,
    },
    {
      type: "select",
      id: secondPair,
    },
    {
      type: "select",
      id: firstPair,
    },
  ])
})

test("a host that has not advertised reverse selection receives no request", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", "different-pair")
  firefox.selectTab(2)

  // Act
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent, [{
    type: "arm",
    id: pairId,
  }])
})

test("the activation from a terminal selection does not echo and a later user selection still works", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)
  firefox.selectTab(2)

  // Act
  connection.receive.emit("selected", pairId)
  await setImmediate()
  await setImmediate()
  firefox.selectTab(2)
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])
  assert.deepEqual(connection.sent.slice(1), [{
    type: "select",
    id: pairId,
  }])
})

test("activating a paired tab in a Firefox window without keyboard focus sends no request", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr, 10),
    prTab(2, secondPr, 20),
    prTab(3, firstPr, 20),
  ])
  const pairId = await firefox.pair(2)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)
  firefox.selectTab(3)
  firefox.selectTab(1)

  // Act
  firefox.activateTab(2)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent, [{
    type: "arm",
    id: pairId,
  }])
})

test("an older Firefox activation cannot select its terminal after a newer activation", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const firstPair = await firefox.pair(1)
  const secondPair = await firefox.pair(2)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", firstPair)
  connection.receive.emit("reverse-ready", secondPair)
  const resumeLookup = firefox.pauseLookup(1)

  // Act
  firefox.selectTab(1)
  await setImmediate()
  firefox.selectTab(2)
  resumeLookup()
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.slice(2), [{
    type: "select",
    id: secondPair,
  }])
})

test("a queued Firefox activation cannot select its terminal after that window loses focus", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr, 10),
    prTab(2, firstPr, 20),
    prTab(3, secondPr, 20),
  ])
  const pairId = await firefox.pair(2)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)
  firefox.selectTab(3)
  const resumeLookup = firefox.pauseLookup(2)

  // Act
  firefox.selectTab(2)
  await setImmediate()
  firefox.selectTab(1)
  resumeLookup()
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent, [{
    type: "arm",
    id: pairId,
  }])
})

test("a stale PR URL cannot select its terminal even before Firefox reports navigation", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)
  firefox.selectTab(2)
  firefox.tabs.get(1).url = secondPr

  // Act
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent, [{
    type: "arm",
    id: pairId,
  }])
})

test("a tab's opt-out survives navigation and restores the same pair only when re-enabled", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const firstPair = await firefox.pair(1)
  const secondPair = await firefox.pair(2)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", firstPair)
  connection.receive.emit("reverse-ready", secondPair)

  // Act
  await firefox.toggleTether(1, false)
  firefox.navigate(1, "https://example.org/")
  firefox.navigate(1, `${firstPr}/files`)
  firefox.selectTab(2)
  await setImmediate()
  connection.receive.emit("selected", firstPair)
  await setImmediate()
  firefox.selectTab(1)
  await setImmediate()
  await firefox.toggleTether(1, true)
  firefox.selectTab(2)
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(connection.sent.slice(2), [
    {
      type: "select",
      id: secondPair,
    },
    {
      type: "select",
      id: firstPair,
    },
  ])
})

test("an unpaired tab offers pairing, not pausing, and ignores a stale pause during pairing", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  const ready = firefox.getPopupState(1)
  await firefox.act(1, "pair")
  const [connection] = firefox.connections
  const { id } = connection.sent[0]

  // Act
  const waiting = firefox.getPopupState(1)
  const paused = await firefox.toggleTether(1, false)
  connection.receive.emit("paired", id)

  // Assert
  assert.equal(ready.action, "pair")
  assert.equal(ready.canToggleTether, false)
  assert.equal(waiting.action, "cancel")
  assert.equal(waiting.canToggleTether, false)
  assert.equal(paused, false)
  assert.equal(firefox.getPopupState(1).action, "unpair")
  assert.equal(firefox.getPopupState(1).canToggleTether, true)
})

test("an opt-out is unchanged when the host disconnects", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  await firefox.pair(1)
  await firefox.toggleTether(1, false)
  const [connection] = firefox.connections

  // Act
  connection.onDisconnect.emit()

  // Assert
  assert.equal(firefox.getPopupState(1).tetherEnabled, false)
  assert.equal(firefox.getPopupState(1).action, null)
})

test("when the user cancels pending pairing, a queued paired reply cannot undo it", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  await firefox.act(1, "pair")
  const [connection] = firefox.connections
  const [{ id }] = connection.sent

  // Act
  await firefox.act(1, "cancel")
  connection.receive.emit("paired", id)
  connection.receive.emit("selected", id)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id,
  })
  assert.deepEqual(firefox.activations, [])
})

test("when another unpaired tab opens the popup while pairing is pending, the original request stays armed", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  await firefox.act(1, "pair")
  const [connection] = firefox.connections
  const [{ id }] = connection.sent

  // Act
  firefox.selectTab(2)
  const state = await firefox.getPopupState(2)
  const accepted = await firefox.runPairingAction(2, "pair")
  connection.receive.emit("paired", id)
  connection.receive.emit("selected", id)
  await setImmediate()

  // Assert
  assert.equal(state.action, null)
  assert.match(state.status, /Another tab is waiting to pair/)
  assert.equal(accepted, false)
  assert.equal(connection.sent.length, 1)
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])
})

test("when the native helper does not answer within 30 seconds, the browser forgets the arm and allows a new gesture", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  await firefox.act(1, "pair")
  const [connection] = firefox.connections
  const [{ id }] = connection.sent

  // Act
  firefox.advanceTime(30_000)
  await firefox.act(2, "pair")
  connection.receive.emit("paired", id)
  connection.receive.emit("selected", id)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.slice(1), [
    {
      type: "forget",
      id,
    },
    {
      type: "arm",
      id: "pair-2",
    },
  ])
  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.badges.get(2), "?")
})

test("the popup can pair the same tab again after the host expires the first request", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  await firefox.act(1, "pair")
  const [connection] = firefox.connections
  const [{ id }] = connection.sent

  // Act
  connection.receive.emit("expired", id)
  const expired = firefox.getPopupState(1)
  await firefox.act(1, expired.action)
  const retry = connection.sent.at(-1)
  connection.receive.emit("paired", retry.id)

  // Assert
  assert.match(expired.status, /Pairing expired/)
  assert.equal(expired.action, "pair")
  assert.equal(retry.type, "arm")
  assert.notEqual(retry.id, id)
  assert.equal(firefox.getPopupState(1).action, "unpair")
})

test("when the host rebinds a terminal to a new exact tab, the old ID no longer activates anything", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, firstPr),
  ])
  const originalId = await firefox.pair(1)
  const [connection] = firefox.connections
  await firefox.act(2, "pair")
  const { id: replacementId } = connection.sent.at(-1)
  firefox.selectTab(1)

  // Act
  connection.receive.emit("forgotten", originalId)
  connection.receive.emit("paired", replacementId)
  connection.receive.emit("selected", originalId)
  await setImmediate()
  connection.receive.emit("selected", replacementId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
})

test("when a disconnect invalidates live and pending pairs, the next gesture starts a new connection", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const pairId = await firefox.pair(1)
  const [oldConnection] = firefox.connections
  await firefox.act(2, "pair")

  // Act
  oldConnection.onDisconnect.emit()
  oldConnection.receive.emit("selected", pairId)
  await firefox.act(1, "pair")
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(firefox.connections[1].sent, [{
    type: "arm",
    id: "pair-3",
  }])
})

test("when native startup fails, the popup offers a retry instead of leaving the tab armed", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])

  // Act
  await firefox.act(1, "pair")
  firefox.connections[0].onDisconnect.emit()

  // Assert
  const state = await firefox.getPopupState(1)
  assert.match(state.status, /Ptyxis helper unavailable/)
  assert.equal(state.action, "pair")
  assert.equal(firefox.badges.get(1), "!")
})

test("when an older selection lookup finishes last, it cannot overturn the newer terminal selection", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const firstPair = await firefox.pair(1)
  const secondPair = await firefox.pair(2)
  firefox.selectTab(1)
  const [connection] = firefox.connections
  const resumeLookup = firefox.pauseLookup(1)

  // Act
  connection.receive.emit("selected", firstPair)
  connection.receive.emit("selected", secondPair)
  await setImmediate()
  resumeLookup()
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
})

test("when the user unpairs while terminal selection is in flight, that selection does not switch tabs", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  const resumeLookup = firefox.pauseLookup(1)

  // Act
  connection.receive.emit("selected", pairId)
  await firefox.act(1, "unpair")
  firefox.selectTab(2)
  resumeLookup()
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: pairId,
  })
})

test("when a different Firefox window becomes active, a stale popup cannot pair its previous tab", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr, 10),
    prTab(2, secondPr, 20),
  ])
  const { action } = await firefox.getPopupState(1)
  firefox.selectTab(2)

  // Act
  const accepted = await firefox.runPairingAction(1, action)

  // Assert
  assert.equal(accepted, false)
  assert.equal(firefox.connections.length, 0)
})

test("when the active tab changes PR before its update arrives, pairing does not arm a different PR", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  const { action } = await firefox.getPopupState(1)
  firefox.tabs.get(1).url = secondPr

  // Act
  const accepted = await firefox.runPairingAction(1, action)

  // Assert
  assert.equal(accepted, false)
  assert.equal(firefox.connections.length, 0)
})

test("when the helper finishes pairing before a stale cancel, the new pair is not removed", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  await firefox.act(1, "pair")
  const { action } = await firefox.getPopupState(1)
  const [connection] = firefox.connections
  const [{ id }] = connection.sent
  connection.receive.emit("paired", id)

  // Act
  const accepted = await firefox.runPairingAction(1, action)

  // Assert
  assert.equal(accepted, false)
  const state = await firefox.getPopupState(1)
  assert.equal(state.action, "unpair")
  assert.equal(firefox.badges.get(1), "ON")
  assert.equal(connection.sent.length, 1)
})

test("when debugging is enabled, it records subsequent lifecycle events but not earlier ones", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  const initialState = await firefox.getPopupState(1)
  await firefox.act(1, "pair")

  // Act
  firefox.enableDebugLogging()
  await firefox.act(1, "cancel")

  // Assert
  assert.equal(initialState.debugEnabled, false)
  assert.match(firefox.getDebugLog(), /^\d{4}-\d\d-\d\dT\S+Z Pairing cancelled\.$/)
})

test("when the native helper fails, debug logging omits URLs, opaque IDs, and error contents", async () => {
  // Arrange
  const privateUrl = "https://github.com/private-owner/private-repo/pull/123?secret=contents"
  const firefox = await openFirefox([
    prTab(1, privateUrl),
  ], {
    sendError: new Error(`private helper error: ${privateUrl} pair-1`),
  })
  firefox.enableDebugLogging()

  // Act
  await firefox.act(1, "pair")

  // Assert
  const events = firefox.getDebugLog().split("\n").map((line) => line.slice(25))
  assert.deepEqual(events, [
    "Requested a connection to the Ptyxis helper.",
    "Pairing started. Waiting for a terminal.",
    "Could not send a message to the Ptyxis helper.",
  ])
})

test("when debug activity exceeds its limit, only the newest 50 events are kept", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  firefox.enableDebugLogging()

  // Act
  for (let attempt = 0; attempt < 30; attempt++) {
    await firefox.act(1, "pair")
    await firefox.act(1, "cancel")
  }

  // Assert
  const events = firefox.getDebugLog().split("\n")
  assert.equal(events.length, 50)
  assert.match(events[0], /Pairing started\./)
  assert.match(events.at(-1), /Pairing cancelled\./)
})

test("when debugging is disabled, its history clears and stays empty until another opt-in", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  firefox.enableDebugLogging()
  await firefox.act(1, "pair")

  // Act
  firefox.disableDebugLogging()
  const disabledState = await firefox.getPopupState(1)
  const clearedLog = firefox.getDebugLog()
  await firefox.act(1, "cancel")
  firefox.enableDebugLogging()

  // Assert
  assert.equal(disabledState.debugEnabled, false)
  assert.equal(clearedLog, "")
  assert.equal(firefox.getDebugLog(), "")
})

test("when the background restarts, it starts with debug logging off and no retained history", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  firefox.enableDebugLogging()
  await firefox.act(1, "pair")

  // Act
  const restartedFirefox = await openFirefox([
    prTab(1, firstPr),
  ])

  // Assert
  const state = await restartedFirefox.getPopupState(1)
  assert.equal(state.debugEnabled, false)
  assert.equal(restartedFirefox.getDebugLog(), "")
})

test("when natural pairing is off or declined, Firefox does not look up selected PRs", async () => {
  // Arrange
  const tabs = [
    prTab(1, firstPr),
    prTab(2, secondPr),
  ]
  const firefox = await openFirefox(tabs)

  // Act
  firefox.selectTab(2)
  await setImmediate()
  const applied = await firefox.setNaturalPairingEnabled(true, Promise.resolve(false))

  // Assert
  assert.equal(applied, false)
  assert.equal(firefox.connections.length, 0)
  assert.deepEqual(firefox.requests, [])
  assert.equal(firefox.getPopupState(2).naturalPairingEnabled, false)
})

test("when Firefox grants consent after dismissing the popup, the opt-in still takes effect", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  const dismissedPopup = new Promise(() => {})

  // Act
  const enablingNaturalPairing = firefox.setNaturalPairingEnabled(true, dismissedPopup)
  firefox.grantNaturalPairingPermission()
  await enablingNaturalPairing

  // Assert
  assert.equal(firefox.getPopupState(1).naturalPairingEnabled, true)
})

test("when natural pairing is enabled across a restart, Firefox observes without looking up restored tabs", async () => {
  // Arrange
  const tabs = [
    prTab(1, firstPr),
    prTab(2, secondPr),
  ]
  const storage = {}
  const firefox = await openFirefox(tabs, {
    storage,
  })

  // Act
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const reopened = await openFirefox(tabs, {
    storage,
  })

  // Assert
  assert.equal(reopened.getPopupState(1).naturalPairingEnabled, true)
  assert.deepEqual(reopened.connections[0].sent, [{
    type: "observe",
    id: "pair-1",
  }])
  assert.deepEqual(reopened.requests, [])

  await reopened.setNaturalPairingEnabled(false)
  const reopenedAfterOptOut = await openFirefox(tabs, {
    storage,
  })
  assert.equal(reopenedAfterOptOut.getPopupState(1).naturalPairingEnabled, false)
  assert.equal(reopenedAfterOptOut.connections.length, 0)
})

test("when a public PR is selected, its fork head pairs with the terminal without moving either view", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, `${firstPr}/files?view=split#diff-one`),
    prTab(3, secondPr),
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  const [{ id: observationId }] = connection.sent

  // Act
  firefox.selectTab(2)
  await setImmediate()
  firefox.focusWindow(-1)
  const { id: pairId } = connection.sent.at(-1)
  connection.receive.emit("discovered", pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent, [
    {
      type: "observe",
      id: observationId,
    },
    {
      type: "watch",
      id: pairId,
      head: {
        repository: "contributor/fork",
        branch: "topic/Exact-Head",
        sha: firstHeadSha,
      },
    },
  ])
  assert.deepEqual(firefox.requests.map(({ url }) => url), [firstPrApi, firstPrApi])
  for (const { options } of firefox.requests) {
    assert.equal(options.credentials, "omit")
    assert.equal(options.referrerPolicy, "no-referrer")
    assert.equal(options.redirect, "error")
    assert.equal(options.cache, "no-store")
    assert.equal(options.headers.Authorization, undefined)
  }
  assert.match(firefox.getPopupState(2).status, /Paired in both directions/)
  assert.deepEqual(firefox.activations, [])

  firefox.selectTab(1)
  firefox.selectTab(2)
  await setImmediate()
  assert.deepEqual(connection.sent.at(-1), {
    type: "select",
    id: pairId,
  })

  firefox.selectTab(1)
  connection.receive.emit("selected", pairId)
  await setImmediate()
  await setImmediate()
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
  assert.equal(connection.sent.length, 3)
  assert.equal(firefox.requests.length, 2)
})

test("when a PR head is unavailable, the tab can still be paired explicitly", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, firstPr),
  ], {
    fetchPullRequest: () => ({
      ok: false,
      status: 404,
    }),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  assert.deepEqual(connection.sent.map(({ type }) => type), ["observe"])

  const pairId = await firefox.pair(2)

  // Assert
  assert.equal(firefox.getPopupState(2).action, "unpair")
  assert.deepEqual(connection.sent.at(-1), {
    type: "arm",
    id: pairId,
  })
})

test("when the head changes while watching, the now-stale discovery is discarded", async () => {
  // Arrange
  let sha = firstHeadSha
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, firstPr),
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project", sha),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const { id: watchId } = connection.sent.at(-1)

  // Act
  sha = secondHeadSha
  connection.receive.emit("discovered", watchId)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(2).action, "pair")
  assert.deepEqual(connection.sent.at(-1), {
    type: "unwatch",
    id: watchId,
  })
  assert.deepEqual(firefox.activations, [])
})

test("when a different visible PR is selected, Firefox aborts the older lookup", async () => {
  // Arrange
  let completeFirstLookup
  const firstLookup = new Promise((resolve) => {
    completeFirstLookup = resolve
  })
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, firstPr),
    prTab(3, secondPr),
  ], {
    fetchPullRequest(url) {
      if (url === firstPrApi) return firstLookup

      return publicPullRequestResponse("owner/other", secondHeadSha)
    },
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()

  // Act
  firefox.selectTab(3)
  await setImmediate()
  completeFirstLookup(publicPullRequestResponse("owner/project"))
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.requests.map(({ url }) => url), [firstPrApi, secondPrApi])
  assert.equal(firefox.requests[0].options.signal.aborted, true)
  const [connection] = firefox.connections
  assert.deepEqual(connection.sent.map(({ type }) => type), ["observe", "watch"])
  assert.equal(connection.sent.at(-1).head.sha, secondHeadSha)
})

test("when a tab navigates or Firefox permission is revoked, late discoveries cannot pair it", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, firstPr),
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  const [{ id: observationId }] = connection.sent
  firefox.selectTab(2)
  await setImmediate()
  const { id: firstWatch } = connection.sent.at(-1)

  // Act
  firefox.navigate(2, nonPr)
  connection.receive.emit("discovered", firstWatch)
  firefox.navigate(2, firstPr)
  await setImmediate()
  assert.equal(firefox.requests.length, 1)
  assert.deepEqual(connection.sent.at(-1), {
    type: "unwatch",
    id: firstWatch,
  })

  firefox.selectTab(1)
  firefox.selectTab(2)
  await setImmediate()
  const { id: secondWatch } = connection.sent.at(-1)
  firefox.revokeNaturalPairingPermission()
  await setImmediate()
  connection.receive.emit("discovered", secondWatch)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(2).naturalPairingEnabled, false)
  assert.equal(firefox.getPopupState(2).action, "pair")
  assert.equal(firefox.requests.length, 2)
  assert.deepEqual(connection.sent.slice(-2), [
    {
      type: "unwatch",
      id: secondWatch,
    },
    {
      type: "unwatch",
      id: observationId,
    },
  ])
})

test("when a discovered pair is paused then unpaired, it is restored only until explicitly removed", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, firstPr),
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const { id: pairId } = connection.sent.at(-1)
  connection.receive.emit("discovered", pairId)
  await setImmediate()

  // Act
  await firefox.toggleTether(2, false)
  firefox.selectTab(1)
  connection.receive.emit("selected", pairId)
  await setImmediate()
  assert.deepEqual(firefox.activations, [])

  await firefox.toggleTether(2, true)
  firefox.selectTab(1)
  firefox.selectTab(2)
  await setImmediate()
  assert.deepEqual(connection.sent.at(-1), {
    type: "select",
    id: pairId,
  })

  await firefox.act(2, "unpair")
  firefox.selectTab(1)
  firefox.selectTab(2)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: pairId,
  })
  assert.equal(firefox.requests.length, 2)
  assert.equal(firefox.getPopupState(2).action, "pair")
})

test("when the watch expires, a late discovery cannot pair the selected tab", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, firstPr),
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const { id: watchId } = connection.sent.at(-1)

  // Act
  firefox.advanceTime(30_000)
  connection.receive.emit("discovered", watchId)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(2).action, "pair")
  assert.deepEqual(connection.sent.at(-1), {
    type: "unwatch",
    id: watchId,
  })
  assert.equal(firefox.requests.length, 1)
})

function publicPullRequestResponse(repository, sha = firstHeadSha) {
  return {
    ok: true,
    async json() {
      return {
        number: 12,
        base: {
          repo: {
            full_name: repository,
            private: false,
          },
        },
        head: {
          repo: {
            full_name: "Contributor/Fork",
            private: false,
          },
          ref: "topic/Exact-Head",
          sha,
        },
      }
    },
  }
}

function prTab(id, url, windowId = 10) {
  return {
    id,
    windowId,
    url,
    active: false,
  }
}

async function openFirefox(tabList, {
  sendError,
  storage = {},
  fetchPullRequest,
} = {}) {
  const tabs = new Map(tabList.map((tab) => [tab.id, tab]))
  const titles = new Map()
  const badges = new Map()
  const activations = []
  const connections = []
  const pausedLookups = new Map()
  const pendingTimers = new Map()
  const requests = []
  const onPermissionAdded = extensionEvent()
  const onPermissionRemoved = extensionEvent()
  let hasNaturalPairingPermission = true
  let elapsedMs = 0
  let uuidCount = 0
  let focusedWindowId

  const onUpdated = extensionEvent()
  const onDetached = extensionEvent()
  const onRemoved = extensionEvent()
  const onAttached = extensionEvent()
  const onActivated = extensionEvent()
  const onFocusChanged = extensionEvent()
  const browser = {
    browserAction: {
      async setTitle({ tabId, title }) {
        titles.set(tabId, title)
      },
      async setBadgeText({ tabId, text }) {
        badges.set(tabId, text)
      },
    },
    runtime: {
      connectNative(name) {
        const onMessage = extensionEvent()
        const onDisconnect = extensionEvent()
        const sent = []
        connections.push({
          name,
          sent,
          onDisconnect,
          receive: {
            emit(type, id) {
              onMessage.emit({
                type,
                id,
              })
            },
          },
        })
        return {
          onMessage,
          onDisconnect,
          postMessage(message) {
            if (sendError) throw sendError

            sent.push(structuredClone(message))
          },
          disconnect() {
            onDisconnect.emit()
          },
        }
      },
    },
    permissions: {
      onAdded: onPermissionAdded,
      onRemoved: onPermissionRemoved,
      async contains() {
        return hasNaturalPairingPermission
      },
    },
    storage: {
      local: {
        async get(key) {
          return {
            [key]: storage[key],
          }
        },
        async set(values) {
          Object.assign(storage, values)
        },
      },
    },
    windows: {
      onFocusChanged,
      async get(windowId) {
        return {
          focused: windowId === focusedWindowId,
        }
      },
    },
    tabs: {
      onUpdated,
      onDetached,
      onAttached,
      onCreated: extensionEvent(),
      onActivated,
      onRemoved,
      async query({ url, active, lastFocusedWindow }) {
        if (url) {
          const prefix = url.slice(0, -1)
          return tabList.filter((tab) => tab.url.startsWith(prefix))
        }

        return [...tabs.values()].filter((tab) => {
          if (active && !tab.active) return false
          if (lastFocusedWindow && tab.windowId !== focusedWindowId) return false

          return true
        })
      },
      async get(tabId) {
        await pausedLookups.get(tabId)
        const tab = tabs.get(tabId)
        if (!tab) {
          throw new Error("Tab closed")
        }

        return {
          ...tab,
        }
      },
      async update(tabId, properties) {
        activations.push([tabId, structuredClone(properties)])
        activateTab(tabId, true)
      },
    },
  }

  const background = {
    browser,
    URL,
    AbortController,
    async fetch(url, options) {
      requests.push({
        url,
        options,
      })
      return fetchPullRequest(url, options)
    },
    crypto: {
      randomUUID: () => `pair-${++uuidCount}`,
    },
    performance: {
      now: () => elapsedMs,
    },
    setTimeout(callback, delay) {
      pendingTimers.set(callback, elapsedMs + delay)
      return callback
    },
    clearTimeout(callback) {
      pendingTimers.delete(callback)
    },
  }
  runInNewContext(backgroundScript, background)
  selectTab(tabList[0].id)
  await setImmediate()

  function focusWindow(windowId) {
    if (focusedWindowId !== windowId) {
      focusedWindowId = windowId
      onFocusChanged.emit(windowId)
    }
  }

  function selectTab(tabId) {
    focusWindow(tabs.get(tabId).windowId)
    activateTab(tabId)
  }

  function activateTab(tabId, deferEvent = false) {
    const { windowId, active } = tabs.get(tabId)
    if (active) return

    for (const tab of tabs.values()) {
      if (tab.windowId === windowId) {
        tab.active = tab.id === tabId
      }
    }
    const activation = {
      tabId,
      windowId,
    }
    if (deferEvent) {
      setImmediate().then(() => onActivated.emit(activation))
    } else {
      onActivated.emit(activation)
    }
  }

  function act(tabId, expectedAction) {
    selectTab(tabId)
    return background.runPairingAction(tabId, expectedAction)
  }

  return {
    tabs,
    titles,
    badges,
    activations,
    connections,
    requests,
    focusWindow,
    setNaturalPairingEnabled: background.setNaturalPairingEnabled,
    grantNaturalPairingPermission() {
      hasNaturalPairingPermission = true
      onPermissionAdded.emit({
        data_collection: ["browsingActivity"],
      })
    },
    revokeNaturalPairingPermission() {
      hasNaturalPairingPermission = false
      onPermissionRemoved.emit({
        data_collection: ["browsingActivity"],
      })
    },
    getPopupState: background.getPopupState,
    runPairingAction: background.runPairingAction,
    enableDebugLogging: background.enableDebugLogging,
    disableDebugLogging: background.disableDebugLogging,
    getDebugLog: background.getDebugLog,
    selectTab,
    activateTab,
    toggleTether(tabId, enabled) {
      selectTab(tabId)
      return background.setTetherEnabled(tabId, enabled)
    },
    act,
    async pair(tabId) {
      await act(tabId, "pair")
      const connection = connections.at(-1)
      const { id } = connection.sent.at(-1)
      connection.receive.emit("paired", id)
      return id
    },
    navigate(tabId, url) {
      const tab = tabs.get(tabId)
      tab.url = url
      onUpdated.emit(tabId, {
        url,
      }, tab)
    },
    close(tabId) {
      tabs.delete(tabId)
      onRemoved.emit(tabId)
    },
    move(tabId, windowId) {
      onDetached.emit(tabId)
      tabs.get(tabId).windowId = windowId
      onAttached.emit(tabId)
    },
    pauseLookup(tabId) {
      let resolve
      pausedLookups.set(tabId, new Promise((done) => {
        resolve = done
      }))
      return () => {
        pausedLookups.delete(tabId)
        resolve()
      }
    },
    advanceTime(ms) {
      elapsedMs += ms

      for (const [callback, deadline] of pendingTimers) {
        if (deadline <= elapsedMs) callback()
      }
    },
  }
}

function extensionEvent() {
  const listeners = []
  return {
    addListener(listener) {
      listeners.push(listener)
    },
    emit(...args) {
      for (const listener of listeners) {
        listener(...args)
      }
    },
  }
}
