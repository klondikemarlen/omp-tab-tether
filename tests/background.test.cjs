const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const test = require("node:test")
const { setImmediate } = require("node:timers/promises")
const { createContext, Script } = require("node:vm")

const extensionDirectory = join(__dirname, "../extension")
const manifest = JSON.parse(readFileSync(join(extensionDirectory, "manifest.json"), "utf8"))
const backgroundScripts = manifest.background.scripts.map((filename) => {
  const source = readFileSync(join(extensionDirectory, filename), "utf8")
  return new Script(source, {
    filename,
  })
})

const firstPr = "https://github.com/owner/project/pull/12"
const secondPr = "https://github.com/owner/other/pull/12"
const firstPrApi = "https://api.github.com/repos/owner/project/pulls/12"
const secondPrApi = "https://api.github.com/repos/owner/other/pulls/12"
const firstHeadSha = "a".repeat(40)
const secondHeadSha = "b".repeat(40)
const nonPr = "https://github.com/owner/project/issues/12"
const groupSelectionCapability = "00000000-0000-4000-8000-000000000000"
const updatedVersion = "90.0"
const laterVersion = "91.0"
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
  assert.equal(firefox.connections.length, 0)
})

test("when a PR is unpaired, the popup identifies the optional plugin needed for Tern", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])

  // Act
  const state = await firefox.getPopupState(1)

  // Assert
  assert.match(state.status, /Ready to pair with a Ptyxis tab or Tern pane/)
  assert.match(state.status, /Tern requires the optional Tab Tether plugin/)
})

test("regular tabs without URL access can pair, but private tabs cannot start pairing", async () => {
  const regularTab = prTab(1)
  const privatePullRequestTab = prTab(2, firstPr, 20)
  const privateTab = {
    ...privatePullRequestTab,
    incognito: true,
  }
  const firefox = await openFirefox([regularTab, privateTab])

  const privateState = firefox.openPopup(2)
  assert.equal(privateState.action, null)
  assert.deepEqual(linkIds(firefox, 2), [])
  assert.equal(await firefox.act(2, "pair"), false)
  assert.equal(firefox.connections.length, 0)

  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  assert.deepEqual(connection.sent, [
    {
      type: "arm-shared",
      id: terminal,
    },
  ])
  assert.deepEqual(linkIds(firefox, 1), [terminal])
  assert.deepEqual(firefox.requests, [])
})

test("when a user arms a PR in the popup, the native port receives only an opaque ID", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])

  // Act
  const accepted = await firefox.act(1, "pair")

  // Assert
  assert.equal(accepted, true)
  const [connection] = firefox.connections
  assert.equal(connection.name, "org.omp.tab_tether")
  assert.deepEqual(connection.sent, [
    {
      type: "arm-shared",
      id: "pair-1",
    },
  ])
})

test("when pairing starts, the popup offers cancel", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])

  // Act
  await firefox.act(1, "pair")
  const state = await firefox.getPopupState(1)

  // Assert
  assert.equal(state.action, "cancel")
})

test("when pairing starts, the popup explains both terminal gestures", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])

  // Act
  await firefox.act(1, "pair")
  const state = await firefox.getPopupState(1)

  // Assert
  assert.match(state.status, /Within 30 seconds, select a Ptyxis tab or run “Pair with Firefox” from Tern’s command palette/)
})

test("when pairing starts, the toolbar title describes the terminal gestures without asking for another click", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])

  // Act
  await firefox.act(1, "pair")

  // Assert
  assert.match(firefox.titles.get(1), /Within 30 seconds, select a Ptyxis tab or run “Pair with Firefox” from Tern’s command palette/)
  assert.doesNotMatch(firefox.titles.get(1), /click/i)
})

test("when pairing starts, the toolbar badge shows a pending request", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])

  // Act
  await firefox.act(1, "pair")

  // Assert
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
    connection.chooseTerminal(id)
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
  firefox.connections[0].chooseTerminal(pairId)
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
  firefox.connections[0].chooseTerminal(pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
})

test("when a preferred view leaves its natural PR before Firefox reports navigation, a live sibling is restored", async () => {
  // Arrange
  const pairedTab = prTab(1, firstPr)
  const otherTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    pairedTab,
    otherTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const pairId = await firefox.learn(1)
  const [connection] = firefox.connections
  firefox.tabs.get(1).url = secondPr

  // Act
  connection.chooseTerminal(pairId)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
  assert.equal(firefox.tabs.get(1).url, secondPr)
})

test("closing a manually linked PR tab does not transfer its link to an identical PR tab", async () => {
  // Arrange
  const pairedTab = prTab(1, firstPr)
  const identicalTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    pairedTab,
    identicalTab,
  ])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)

  // Act
  firefox.close(1)
  firefox.selectTab(2)
  connection.chooseTerminal(pairId)
  await setImmediate()
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(linkIds(firefox, 2), [])
  firefox.close(2)

  // Assert
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(connection.sent, [
    {
      type: "arm-shared",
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
  connection.chooseTerminal(pairId)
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
      type: "arm-shared",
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
    type: "arm-shared",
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
  connection.chooseTerminal(pairId)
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

test("when Firefox first reports window focus without a tab activation, it does not select the paired terminal", async () => {
  // Arrange
  const pairedTab = prTab(1, firstPr)
  pairedTab.active = true

  const firefox = await openFirefox([
    pairedTab,
  ], {
    deferInitialWindowFocus: true,
  })
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", pairId)
  const beforeFocus = connection.sent.length

  // Act
  firefox.reportInitialWindowFocus()
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.slice(beforeFocus), [])
})

test("when Firefox first reports window focus during a manual PR activation, the learned terminal is selected", async () => {
  // Arrange
  const neutralTab = prTab(1, nonPr)
  const learnedPrTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    neutralTab,
    learnedPrTab,
  ], {
    deferInitialWindowFocus: true,
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminalId = await firefox.learn(2)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminalId)
  firefox.selectTab(1)
  await setImmediate()
  const beforeActivation = connection.sent.length

  // Act
  firefox.activateTab(2)
  firefox.reportInitialWindowFocus()
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.slice(beforeActivation), [
    {
      type: "select",
      id: terminalId,
    },
  ])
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
    type: "arm-shared",
    id: pairId,
  }])
})

test("when another app has focus, activating a tab in the last-used Firefox window sends no request", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(2)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  connection.receive.emit("reverse-ready", terminal)
  firefox.selectTab(1)
  await setImmediate()
  firefox.focusWindow(-1)
  const beforeActivation = connection.sent.length

  // Act
  firefox.activateTab(2)
  await setImmediate()

  // Assert
  assert.equal(connection.sent.length, beforeActivation)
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
    prTab(1, nonPr, 10),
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
    type: "arm-shared",
    id: pairId,
  }])
})

test("a stale PR URL cannot select its natural terminal before Firefox reports navigation", async () => {
  // Arrange
  const pairedTab = prTab(1, firstPr)
  const otherTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    pairedTab,
    otherTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const pairId = await firefox.learn(1)
  const [connection] = firefox.connections
  firefox.selectTab(2)
  await setImmediate()
  const beforeCurrentSelection = connection.sent.length
  firefox.selectTab(1)
  await setImmediate()
  const currentSelections = connection.sent.slice(beforeCurrentSelection).filter(({ type }) => type.startsWith("select"))
  firefox.selectTab(2)
  await setImmediate()
  const beforeSelection = connection.sent.length
  firefox.tabs.get(1).url = secondPr

  // Act
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  assert.deepEqual(currentSelections, [
    {
      type: "select",
      id: pairId,
    },
  ])
  const staleSelections = connection.sent.slice(beforeSelection).filter(({ type }) => type.startsWith("select"))
  assert.deepEqual(staleSelections, [])
})

test("a queued Firefox activation follows the tab's direct link, not a replacement PR's links", async () => {
  const pairedTab = prTab(1, firstPr)
  const replacementPrTab = prTab(2, secondPr)
  const issueTab = prTab(3, nonPr)
  const firefox = await openFirefox([
    pairedTab,
    replacementPrTab,
    issueTab,
  ])
  const firstTerminal = await firefox.pair(1)
  const secondTerminal = await firefox.pair(2)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", firstTerminal)
  connection.receive.emit("reverse-ready", secondTerminal)
  firefox.selectTab(3)
  const resumeLookup = firefox.pauseLookup(1)
  const beforeSelection = connection.sent.length
  firefox.selectTab(1)
  await setImmediate()

  firefox.navigate(1, secondPr)
  resumeLookup()
  await setImmediate()

  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select",
      id: firstTerminal,
    },
  ])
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
  connection.chooseTerminal(firstPair)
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
  await setImmediate()

  // Assert
  assert.equal(ready.action, "pair")
  assert.equal(ready.canToggleTether, false)
  assert.equal(waiting.action, "cancel")
  assert.equal(waiting.canToggleTether, false)
  assert.equal(paused, false)
  assert.equal(firefox.getPopupState(1).action, "add")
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
  connection.chooseTerminal(id)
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
  const accepted = await firefox.runPairingAction(2, "pair", state.actionToken)
  connection.receive.emit("paired", id)
  await setImmediate()
  connection.chooseTerminal(id)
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
  connection.chooseTerminal(id)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.slice(1), [
    {
      type: "forget",
      id,
    },
    {
      type: "arm-shared",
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
  await setImmediate()

  // Assert
  assert.match(expired.status, /Pairing expired/)
  assert.equal(expired.action, "pair")
  assert.equal(retry.type, "arm-shared")
  assert.notEqual(retry.id, id)
  assert.equal(firefox.getPopupState(1).action, "add")
})

test("a helper reply naming an unknown canonical terminal cannot create a link", async () => {
  const pairedTab = prTab(1, firstPr)
  const identicalTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    pairedTab,
    identicalTab,
  ])
  const originalId = await firefox.pair(1)
  const [connection] = firefox.connections
  await firefox.act(2, "pair")
  const { id: requestId } = connection.sent.at(-1)

  connection.receive.emit("paired-existing", requestId, {
    existing: "unknown-terminal",
  })
  await setImmediate()

  assert.deepEqual(linkIds(firefox, 1), [originalId])
  assert.deepEqual(linkIds(firefox, 2), [])
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: requestId,
  })
})

test("manual links stay on the same Firefox tab across PR and unprivileged navigation", async () => {
  // Arrange
  const pullRequestTab = prTab(1, firstPr)
  const firefox = await openFirefox([pullRequestTab])
  const pairId = await firefox.pair(1)
  const [connection] = firefox.connections
  firefox.completeNavigationWithoutUrl(1)

  // Act
  const newPairId = await firefox.pair(1)
  connection.chooseTerminal(pairId)
  await setImmediate()
  assert.deepEqual(linkIds(firefox, 1), [pairId, newPairId])
  assert.deepEqual(firefox.activations, [])
  firefox.navigate(1, secondPr)

  // Assert
  assert.deepEqual(linkIds(firefox, 1), [pairId, newPairId])
  assert.deepEqual(connection.sent, [
    {
      type: "arm-shared",
      id: pairId,
    },
    {
      type: "arm-shared",
      id: newPairId,
    },
  ])
})

test("when another PR is learned, the Firefox tab keeps its enabled direct link", async () => {
  // Arrange
  const linkedTab = prTab(1, firstPr)
  const unrelatedTab = prTab(2, nonPr)
  const firefox = await openFirefox([linkedTab, unrelatedTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/other"),
  })
  const directId = await firefox.pair(1)

  // Act
  firefox.navigate(1, secondPr)
  const naturalId = await firefox.learn(1)

  // Assert
  const links = firefox.getPopupState(1).links
  assert.deepEqual(Array.from(links, ({ id, manual, natural }) => [id, manual?.isPaused, natural?.isPaused]), [
    [directId, false, undefined],
    [naturalId, undefined, false],
  ])
})

test("when another PR is learned, the Firefox tab's paused direct link stays paused", async () => {
  // Arrange
  const linkedTab = prTab(1, firstPr)
  const unrelatedTab = prTab(2, nonPr)
  const firefox = await openFirefox([linkedTab, unrelatedTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/other"),
  })
  const directId = await firefox.pair(1)
  await firefox.toggleLink(1, directId, {
    enabled: false,
    kind: "manual",
  })

  // Act
  firefox.navigate(1, secondPr)
  const naturalId = await firefox.learn(1)

  // Assert
  const links = firefox.getPopupState(1).links
  assert.deepEqual(Array.from(links, ({ id, manual, natural }) => [id, manual?.isPaused, natural?.isPaused]), [
    [directId, true, undefined],
    [naturalId, undefined, false],
  ])
})

function linkIds(firefox, tabId) {
  return Array.from(firefox.getPopupState(tabId).links, (link) => link.id)
}

test("terminal selection keeps a visible direct link and otherwise restores its last selected Firefox tab", async () => {
  const tabA = prTab(1)
  const tabB = prTab(2)
  const unlinkedTab = prTab(3)
  const firefox = await openFirefox([
    tabA,
    tabB,
    unlinkedTab,
  ])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminalX)
  connection.receive.emit("reverse-ready", terminalY)

  assert.deepEqual(linkIds(firefox, 1), [terminalX, terminalY])
  assert.deepEqual(linkIds(firefox, 2), [terminalX])
  assert.deepEqual(linkIds(firefox, 3), [])

  connection.chooseTerminal(terminalX)
  await setImmediate()
  assert.deepEqual(firefox.activations, [])

  connection.chooseTerminal(terminalY)
  await setImmediate()
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])

  connection.chooseTerminal(terminalX)
  await setImmediate()
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])

  firefox.selectTab(3)
  connection.chooseTerminal(terminalX)
  await setImmediate()
  assert.deepEqual(firefox.activations, [
    [1, activateWithoutNavigating],
    [2, activateWithoutNavigating],
  ])
})

test("the helper forgets a shared terminal only after its last direct edge disappears", async () => {
  const tabA = prTab(1)
  const tabB = prTab(2)
  const firefox = await openFirefox([tabA, tabB])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections

  assert.equal(await firefox.unpair(1, terminalX), true)
  assert.deepEqual(linkIds(firefox, 1), [terminalY])
  assert.deepEqual(linkIds(firefox, 2), [terminalX])
  assert.equal(connection.sent.some(({ type, id }) => type === "forget" && id === terminalX), false)
  firefox.close(2)
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: terminalX,
  })
  assert.deepEqual(linkIds(firefox, 1), [terminalY])
})

test("when one manual edge is paused, Firefox routes through its enabled sibling edge", async () => {
  // Arrange
  const tabA = prTab(1)
  const tabB = prTab(2)
  const unlinkedTab = prTab(3)
  const firefox = await openFirefox([tabA, tabB, unlinkedTab])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  connection.receive.emit("reverse-ready", terminalX)
  connection.receive.emit("reverse-ready", terminalY)

  // Act
  const didPause = await firefox.toggleLink(1, terminalX, {
    enabled: false,
    kind: "manual",
  })

  firefox.selectTab(3)
  await setImmediate()
  const beforeSelection = connection.sent.length
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  assert.equal(didPause, true)
  assert.equal(firefox.getPopupState(1).links[0].manual.isPaused, true)
  assert.equal(firefox.getPopupState(1).links[1].manual.isPaused, false)
  assert.equal(firefox.getPopupState(2).links[0].manual.isPaused, false)
  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select-group",
      id: terminalY,
      siblings: [],
    },
  ])
})

test("pausing a Firefox tab suppresses all its routing without disabling a shared edge on another tab", async () => {
  const tabA = prTab(1)
  const tabB = prTab(2)
  const firefox = await openFirefox([tabA, tabB])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  connection.receive.emit("reverse-ready", terminalX)
  connection.receive.emit("reverse-ready", terminalY)

  assert.equal(await firefox.toggleTether(1, false), true)
  const beforeSharedSelection = connection.sent.length
  firefox.selectTab(2)
  await setImmediate()
  assert.deepEqual(connection.sent.slice(beforeSharedSelection), [
    {
      type: "select-group",
      id: terminalX,
      siblings: [],
    },
  ])

  const beforeSelection = connection.sent.length
  firefox.selectTab(1)
  await setImmediate()
  const selections = connection.sent.slice(beforeSelection).filter(({ type }) => type.startsWith("select"))
  assert.deepEqual(selections, [])
})

test("when a tab is resumed, verified terminal selection still skips its paused edge", async () => {
  // Arrange
  const tabA = prTab(1)
  const tabB = prTab(2)
  const firefox = await openFirefox([tabA, tabB])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  connection.receive.emit("reverse-ready", terminalX)
  connection.receive.emit("reverse-ready", terminalY)

  assert.equal(await firefox.toggleLink(1, terminalX, {
    enabled: false,
    kind: "manual",
  }), true)
  assert.equal(await firefox.toggleTether(1, false), true)

  // Act / Assert
  assert.equal(await firefox.toggleTether(1, true), true)
  assert.equal(firefox.getPopupState(1).links[0].manual.isPaused, true)

  const beforeVerification = connection.sent.length
  connection.chooseTerminal(terminalX)
  await setImmediate()
  const verificationFrames = connection.sent.slice(beforeVerification)
  assert.equal(verificationFrames.length, 1)
  const [proof] = verificationFrames
  assert.equal(proof.type, "verify-selection")
  assert.equal(proof.id, terminalX)
  assert.deepEqual(firefox.activations, [])
  connection.receive.emit("selection-verified", terminalX, {
    visit: proof.visit,
  })
  await setImmediate()
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
})

test("a verified terminal restore remembers that terminal for the restored tab", async () => {
  const linkedTab = prTab(1, firstPr)
  const unlinkedTab = prTab(2, secondPr)
  const firefox = await openFirefox([linkedTab, unlinkedTab])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  connection.receive.emit("reverse-ready", terminalX)
  connection.receive.emit("reverse-ready", terminalY)

  const beforeVerification = connection.sent.length
  firefox.selectTab(2)
  connection.chooseTerminal(terminalX)
  await setImmediate()
  const verificationFrames = connection.sent.slice(beforeVerification)
  assert.equal(verificationFrames.length, 1)
  const [proof] = verificationFrames
  assert.equal(proof.type, "verify-selection")
  assert.equal(proof.id, terminalX)
  connection.receive.emit("selection-verified", terminalX, {
    visit: proof.visit,
  })
  await setImmediate()
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])

  const beforeSelection = connection.sent.length
  firefox.selectTab(2)
  firefox.selectTab(1)
  await setImmediate()
  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select-group",
      id: terminalX,
      siblings: [terminalY],
    },
  ])
})

test("a later manual terminal selection changes a tab's preference without natural discovery", async () => {
  const linkedTab = prTab(1, firstPr)
  const otherTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    linkedTab,
    otherTab,
  ])
  const firstTerminal = await firefox.pair(1)
  const secondTerminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  connection.receive.emit("reverse-ready", firstTerminal)
  connection.receive.emit("reverse-ready", secondTerminal)
  connection.chooseTerminal(firstTerminal)
  await setImmediate()

  const beforeSelection = connection.sent.length
  firefox.selectTab(2)
  firefox.selectTab(1)
  await setImmediate()
  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select-group",
      id: firstTerminal,
      siblings: [secondTerminal],
    },
  ])
  assert.equal(connection.sent.some(({ type }) => type === "observe"), false)
})

test("when one terminal is unpaired, the other keeps its label and rejects the stale remove control", async () => {
  // Arrange
  const linkedTab = prTab(1, firstPr)
  const firefox = await openFirefox([linkedTab])
  const firstTerminal = await firefox.pair(1)
  const secondTerminal = await firefox.pair(1)

  const { actionToken, links } = firefox.getPopupState(1)

  // Act / Assert
  assert.equal(await firefox.removeTerminalLink(1, links[0].label, actionToken), false)
  assert.equal(await firefox.removeTerminalLink(1, firstTerminal, actionToken), true)
  assert.deepEqual(linkIds(firefox, 1), [secondTerminal])
  assert.equal(firefox.getPopupState(1).links[0].label, links[1].label)
  assert.equal(await firefox.removeTerminalLink(1, secondTerminal, actionToken), false)
  assert.deepEqual(Array.from(firefox.getPopupState(1).links), [links[1]])
})

test("routing more than 64 siblings keeps every linked terminal eligible to remain visible", async () => {
  const linkedTab = prTab(1)
  const unlinkedTab = prTab(2)
  const firefox = await openFirefox([linkedTab, unlinkedTab])
  const terminals = []
  for (let number = 1; number <= 131; number += 1) {
    terminals.push(await firefox.pair(1))
  }
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  for (const terminal of terminals) {
    connection.receive.emit("reverse-ready", terminal)
  }
  const [preferred, ...siblings] = terminals
  connection.chooseTerminal(preferred)
  await setImmediate()

  assert.equal(firefox.getPopupState(1).action, "add")
  assert.deepEqual(linkIds(firefox, 1), terminals)

  const beforeSelection = connection.sent.length
  firefox.selectTab(2)
  firefox.selectTab(1)
  await setImmediate()

  const firstBatch = siblings.slice(0, 64)
  const secondBatch = siblings.slice(64, 128)
  const finalBatch = siblings.slice(128)
  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select-siblings",
      id: preferred,
      siblings: firstBatch,
    },
    {
      type: "select-siblings",
      id: preferred,
      siblings: secondBatch,
    },
    {
      type: "select-group",
      id: preferred,
      siblings: finalBatch,
    },
  ])
})

test("adding a shared edge on B does not replace A's last paired terminal", async () => {
  const tabA = prTab(1, firstPr)
  const tabB = prTab(2, secondPr)
  const firefox = await openFirefox([tabA, tabB])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  connection.receive.emit("reverse-ready", terminalX)
  connection.receive.emit("reverse-ready", terminalY)
  connection.chooseTerminal("unlinked-terminal")
  await setImmediate()

  const beforeSelection = connection.sent.length
  firefox.selectTab(1)
  await setImmediate()

  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select-group",
      id: terminalY,
      siblings: [terminalX],
    },
  ])
})

test("completing a different edge on A does not replace X's last manually selected tab", async () => {
  const tabA = prTab(1)
  const tabB = prTab(2)
  const unlinkedTab = prTab(3)
  const firefox = await openFirefox([tabA, tabB, unlinkedTab])
  const terminalX = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminalX)

  // A must be active to arm pairing; B is the latest manual choice when the reply arrives.
  firefox.selectTab(1)
  await setImmediate()
  assert.equal(await firefox.act(1, "add"), true)
  const { id: terminalY, type } = connection.sent.at(-1)
  assert.equal(type, "arm-shared")
  firefox.selectTab(2)
  await setImmediate()
  firefox.selectTab(3)
  connection.receive.emit("paired", terminalY)
  await setImmediate()
  assert.deepEqual(linkIds(firefox, 1), [terminalX, terminalY])

  connection.chooseTerminal(terminalX)
  await setImmediate()

  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
})

test("a legacy helper is not asked to choose between multiple linked terminals", async () => {
  const linkedTab = prTab(1, firstPr)
  const otherTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    linkedTab,
    otherTab,
  ])
  const firstTerminal = await firefox.pair(1)
  const secondTerminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", firstTerminal)
  connection.receive.emit("reverse-ready", secondTerminal)

  firefox.selectTab(2)
  firefox.selectTab(1)
  await setImmediate()

  assert.deepEqual(connection.sent.map(({ type }) => type), ["arm-shared", "arm-shared"])
})

test("a stale add or pause control cannot operate on a different PR in the same tab", async () => {
  const pullRequestTab = prTab(1, firstPr)
  const firefox = await openFirefox([pullRequestTab])
  const firstTerminal = await firefox.pair(1)
  const firstState = firefox.getPopupState(1)
  firefox.navigate(1, secondPr)
  const secondTerminal = await firefox.pair(1)

  assert.equal(await firefox.runPairingAction(1, "add", firstState.actionToken), false)
  assert.equal(await firefox.setTetherEnabled(1, false, firstState.actionToken), false)
  assert.equal(await firefox.removeTerminalLink(1, firstTerminal, firstState.actionToken), false)
  assert.deepEqual(linkIds(firefox, 1), [firstTerminal, secondTerminal])
})

test("an immediate standalone commit opening uses its exact PR opener, not a raw SHA or a blank opener", async () => {
  const openerTab = prTab(1, firstPr)
  const otherPrTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    openerTab,
    otherPrTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(1)
  const commit = `https://github.com/owner/project/commit/${firstHeadSha}`
  const matchingCommitTab = prTab(3, commit)
  const noOpenerTab = prTab(4, commit)
  const blankTab = prTab(5, "about:blank")
  const wrongOpenerTab = prTab(6, commit)
  const differentWindowTab = prTab(7, commit, 20)
  firefox.openTab(matchingCommitTab, 1)
  firefox.openTab(noOpenerTab)
  firefox.openTab(blankTab, 1)
  firefox.openTab(wrongOpenerTab, 2)
  firefox.openTab(differentWindowTab, 1)
  firefox.navigate(5, commit)
  await setImmediate()

  assert.deepEqual(linkIds(firefox, 3), [terminal])
  for (const tabId of [4, 5, 6, 7]) {
    assert.deepEqual(linkIds(firefox, tabId), [])
  }

  firefox.navigate(3, `https://github.com/owner/project/commit/${secondHeadSha}`)
  assert.deepEqual(linkIds(firefox, 3), [])
  firefox.navigate(3, commit)
  assert.deepEqual(linkIds(firefox, 3), [])
})

test("standalone commit attribution refuses an opener whose PR changed before verification", async () => {
  const openerTab = prTab(1, firstPr)
  const otherPrTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    openerTab,
    otherPrTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.learn(1)
  const resumeLookup = firefox.pauseLookup(1)
  const commitTab = prTab(3, `https://github.com/owner/project/commit/${firstHeadSha}`)
  firefox.openTab(commitTab, 1)
  firefox.tabs.get(1).url = secondPr
  resumeLookup()
  await setImmediate()

  assert.deepEqual(linkIds(firefox, 3), [])
})

test("when a blank commit tab first loads the opener's PR, selecting it follows the paired terminal", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, "about:blank")
  const commitUrl = `${firstPr}/commits/${firstHeadSha}`
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminal)
  const beforeOpening = connection.sent.length

  // Act
  firefox.openTab(commit, opener.id)
  firefox.navigate(commit.id, commitUrl)
  await setImmediate()
  firefox.selectTab(commit.id)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.slice(beforeOpening), [
    {
      type: "select",
      id: terminal,
    },
  ])
})

test("when Firefox selects a blank tab before the commit URL arrives, the pairing routes that selection once", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, "about:blank")
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminal)
  const beforeOpening = connection.sent.length

  // Act
  firefox.openTab(commit, opener.id)
  firefox.selectTab(commit.id)
  firefox.navigate(commit.id, `${firstPr}/commits/${firstHeadSha}`)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.slice(beforeOpening), [
    {
      type: "select",
      id: terminal,
    },
  ])
})

test("when a blank tab finishes an undisclosed page first, loading a PR commit later does not copy a link", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, "about:blank")
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  firefox.completeNavigationWithoutUrl(commit.id)
  firefox.navigate(commit.id, `${firstPr}/commits/${firstHeadSha}`)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when several commits open at once from the paired PR, each has its own direct link", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const firstCommit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const secondCommit = prTab(3, `${firstPr}/commits/${secondHeadSha}`)
  const commits = [firstCommit, secondCommit]
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  for (const commit of commits) {
    firefox.openTab(commit, opener.id)
  }
  await setImmediate()

  // Assert
  assert.deepEqual(commits.map(({ id }) => linkIds(firefox, id)), [[terminal], [terminal]])
})

test("when selecting an inherited commit, Firefox needs no GitHub lookup", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()
  firefox.selectTab(commit.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [terminal])
  assert.deepEqual(firefox.requests, [])
})

test("when a background commit inherits a link, Firefox sends no terminal selection", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminal)
  const beforeOpening = connection.sent.length

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [terminal])
  assert.deepEqual(connection.sent.slice(beforeOpening), [])
})

test("when PR commits open in the background, the terminal still brings back the opener", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const unrelated = prTab(2, nonPr)
  const commit = prTab(3, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener, unrelated])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminal)
  firefox.openTab(commit, opener.id)
  await setImmediate()
  const commitLinksBeforeSelection = linkIds(firefox, commit.id)

  // Act
  firefox.selectTab(unrelated.id)
  connection.chooseTerminal(terminal)
  await setImmediate()

  // Assert
  assert.deepEqual(commitLinksBeforeSelection, [terminal])
  assert.deepEqual(firefox.activations, [[opener.id, activateWithoutNavigating]])
})

test("when an inherited commit link is unpaired, reloading leaves it unpaired and keeps its siblings", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const sibling = prTab(3, `${firstPr}/commits/${secondHeadSha}`)
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.openTab(commit, opener.id)
  firefox.openTab(sibling, opener.id)
  await setImmediate()

  // Act
  const removed = await firefox.unpair(commit.id, terminal)
  firefox.navigate(commit.id, commit.url)
  await setImmediate()

  // Assert
  assert.equal(removed, true)
  assert.deepEqual([opener, commit, sibling].map(({ id }) => linkIds(firefox, id)), [[terminal], [], [terminal]])
})

test("when a commit leaves its PR, only its inherited link is dropped", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  const inheritedTerminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.openTab(commit, opener.id)
  await setImmediate()
  const manualTerminal = await firefox.pair(commit.id)
  const beforeNavigation = linkIds(firefox, commit.id)

  // Act
  firefox.navigate(commit.id, secondPr)
  await setImmediate()

  // Assert
  assert.deepEqual(beforeNavigation, [inheritedTerminal, manualTerminal])
  assert.deepEqual(linkIds(firefox, commit.id), [manualTerminal])
})

test("when an inherited commit leaves its PR, the opener keeps its own link", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.openTab(commit, opener.id)
  await setImmediate()
  const inherited = linkIds(firefox, commit.id)

  // Act
  firefox.navigate(commit.id, secondPr)

  // Assert
  assert.deepEqual(inherited, [terminal])
  assert.deepEqual(linkIds(firefox, opener.id), [terminal])
})

test("when Natural pairing is off, a commit does not inherit its opener's direct link", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when a commit opens without an opener, a paired view of the same PR cannot supply its link", async () => {
  // Arrange
  const paired = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([paired])
  await firefox.pair(paired.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when an unpaired copy of the PR opens a commit, the paired copy cannot supply its link", async () => {
  // Arrange
  const paired = prTab(1, firstPr)
  const opener = prTab(2, firstPr)
  const commit = prTab(3, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([paired, opener])
  await firefox.pair(paired.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when the paired opener shows another PR in the same repository, the commit stays unpaired", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `https://github.com/owner/project/pull/13/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when the same PR number belongs to another repository, the commit stays unpaired", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${secondPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when a PR commit opens in another window of the same container, it stays unpaired", async () => {
  // Arrange
  const opener = prTab(1, firstPr, 10)
  opener.cookieStoreId = "firefox-default"
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`, 20)
  commit.cookieStoreId = opener.cookieStoreId
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when a PR commit opens in another container in the same window, it stays unpaired", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  opener.cookieStoreId = "firefox-default"
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  commit.cookieStoreId = "firefox-container-2"
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when Firefox marks the commit private, matching opener and window IDs cannot authorize pairing", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  commit.incognito = true
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when a PR commit's opener has two enabled direct links, it stays unpaired", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when the opener's only direct link is paused, a new PR commit stays unpaired", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  const terminal = await firefox.pair(opener.id)
  await firefox.toggleLink(opener.id, terminal, {
    enabled: false,
    kind: "manual",
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when the opener's tab tether is disabled, a new PR commit stays unpaired", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.toggleTether(opener.id, false)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("when a PR already has a learned link, a commit follows it without copying the opener's manual link", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const unrelatedTab = prTab(2, nonPr)
  const commit = prTab(3, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener, unrelatedTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(opener.id)
  await firefox.pair(opener.id)

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  const links = firefox.getPopupState(commit.id).links
  assert.deepEqual(Array.from(links, ({ id, manual }) => [id, manual]), [[terminal, null]])
})

test("when the user has opted the PR out of natural discovery, a direct link does not carry over to commits", async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const unrelatedTab = prTab(2, nonPr)
  const commit = prTab(3, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener, unrelatedTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const learnedTerminal = await firefox.learn(opener.id)
  await firefox.unpair(opener.id, learnedTerminal)
  const manualTerminal = await firefox.pair(opener.id)

  // Act
  firefox.openTab(commit, opener.id)
  await setImmediate()

  // Assert
  assert.deepEqual([opener, commit].map(({ id }) => linkIds(firefox, id)), [[manualTerminal], []])
})

test("when the opener changes PR during commit verification, the commit stays unpaired", { timeout: 2000 }, async () => {
  // Arrange
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const firefox = await openFirefox([opener])
  await firefox.pair(opener.id)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const queryStarted = Promise.withResolvers()
  const resumeQuery = firefox.pauseGithubQuery(queryStarted.resolve)

  // Act
  firefox.openTab(commit, opener.id)
  await queryStarted.promise
  // The live URL changes before Firefox delivers the update event.
  opener.url = secondPr
  resumeQuery()
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(firefox, commit.id), [])
})

test("last manual PR views can span normal Firefox windows without selecting a different container or private context", async () => {
  const containerOne = {
    ...prTab(1, firstPr),
    cookieStoreId: "firefox-container-1",
  }
  const containerOneFiles = {
    ...prTab(2, `${firstPr}/files`, 20),
    cookieStoreId: "firefox-container-1",
  }
  const containerOneOther = {
    ...prTab(3, secondPr, 20),
    cookieStoreId: "firefox-container-1",
  }
  const containerTwo = {
    ...prTab(4, firstPr, 30),
    cookieStoreId: "firefox-container-2",
  }
  const privateView = {
    ...prTab(5, firstPr, 40),
    cookieStoreId: "firefox-private",
    incognito: true,
  }
  const firefox = await openFirefox([
    containerOne,
    containerOneFiles,
    containerOneOther,
    containerTwo,
    privateView,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(1)
  const [connection] = firefox.connections
  assert.deepEqual(linkIds(firefox, 2), [terminal])
  assert.deepEqual(linkIds(firefox, 4), [])
  assert.deepEqual(linkIds(firefox, 5), [])

  firefox.selectTab(2)
  await setImmediate()
  firefox.selectTab(3)
  connection.chooseTerminal("unlinked-terminal")
  await setImmediate()
  assert.deepEqual(firefox.activations, [])
  connection.chooseTerminal(terminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])

  firefox.selectTab(4)
  connection.chooseTerminal(terminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
})

test("legacy terminal selection does not redirect keyboard input from a different focused Firefox view", async () => {
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  firefox.selectTab(2)
  firefox.connections[0].receive.emit("selected", terminal)
  await setImmediate()

  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.tabs.get(2).active, true)
})

test("a freshly verified terminal selection works even when Gecko still reports Firefox focused", async () => {
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  connection.receive.emit("selected", terminal)
  await setImmediate()

  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")
  assert.equal(proof.id, terminal)
  assert.deepEqual(firefox.activations, [])

  connection.receive.emit("selection-verified", "other-terminal", {
    visit: proof.visit,
  })
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit - 1,
  })
  await setImmediate()
  assert.deepEqual(firefox.activations, [])

  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
  })
  await setImmediate()
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])
})

test("when Firefox has focus, a verified Tern selection leaves the current tab alone", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr, 10),
    prTab(2, secondPr, 10),
    prTab(3, firstPr, 20),
    prTab(4, nonPr, 20),
  ])
  const terminal = await firefox.pair(3)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(4)
  firefox.selectTab(2)
  connection.receive.emit("selected", terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")

  // Act
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
    tern: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
})

test("when Firefox is in the background, a verified Tern selection shows the paired tab", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  firefox.focusWindow(-1)
  connection.receive.emit("selected", terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")

  // Act
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
    tern: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])
})

test("when a verified Tern selection changes tabs, Firefox stays in the background", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  firefox.focusWindow(-1)
  connection.receive.emit("selected", terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")

  // Act
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
    tern: true,
  })
  await setImmediate()

  // Assert
  assert.equal(firefox.focusedWindowId, -1)
})

test("when the user returns to Firefox during lookup, a verified Tern selection does not switch tabs", { timeout: 2000 }, async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  firefox.focusWindow(-1)
  connection.receive.emit("selected", terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")
  const lookupStarted = Promise.withResolvers()
  const resumeLookup = firefox.pauseLookup(1, lookupStarted.resolve)

  // Act
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
    tern: true,
  })
  await lookupStarted.promise
  firefox.focusWindow(10)
  resumeLookup()
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
})

test("an expired foreground proof is not accepted or replaced with a Gecko focus guess", async () => {
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  connection.chooseTerminal(terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")
  assert.deepEqual(firefox.activations, [])

  firefox.advanceTime(500)
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
  })
  await setImmediate()

  assert.deepEqual(firefox.activations, [])
})

test("manual Firefox selection supersedes verified terminal motion still checking the destination", async () => {
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
    prTab(3, nonPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  connection.chooseTerminal(terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)
  const resumeLookup = firefox.pauseLookup(1)
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
  })
  await setImmediate()

  firefox.selectTab(3)
  resumeLookup()
  await setImmediate()

  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.tabs.get(3).active, true)
})

test("verified terminal selection leaves a same-PR view that became visible during confirmation", async () => {
  const pairedTab = prTab(1, firstPr)
  const otherTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    pairedTab,
    otherTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  connection.chooseTerminal(terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)

  const resumeLookup = firefox.pauseLookup(1)
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
  })
  await setImmediate()
  firefox.tabs.get(2).url = `${firstPr}/changes`
  resumeLookup()
  await setImmediate()

  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.tabs.get(2).active, true)
})

test("an inaccessible last-used private window does not retarget its remembered regular window", async () => {
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  const { action, actionToken } = firefox.getPopupState(2)
  firefox.focusPrivateWindowWithoutAccess(20)
  connection.chooseTerminal(terminal)
  await setImmediate()

  assert.equal(await firefox.runPairingAction(2, action, actionToken), false)
  assert.deepEqual(connection.sent.map(({ type }) => type), ["arm-shared"])
  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.tabs.get(2).active, true)

  firefox.selectTab(2)
  connection.chooseTerminal(terminal)
  await setImmediate()

  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
  })
  await setImmediate()
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])
})

test("verified terminal selection rechecks for an inaccessible private window before switching", async () => {
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, secondPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  connection.chooseTerminal(terminal)
  await setImmediate()
  const proof = connection.sent.at(-1)
  assert.equal(proof.type, "verify-selection")

  const resumeLookup = firefox.pauseLookup(1)
  connection.receive.emit("selection-verified", terminal, {
    visit: proof.visit,
  })
  await setImmediate()
  firefox.focusPrivateWindowWithoutAccess(20)
  firefox.focusWindow(-1)
  resumeLookup()
  await setImmediate()

  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.tabs.get(2).active, true)
})

test("a deferred automatic echo neither cancels newer Firefox intent nor updates manual history", async () => {
  const firstPrTab = prTab(1, firstPr)
  const firstPrChangesTab = prTab(2, `${firstPr}/changes`)
  const secondPrTab = prTab(3, secondPr)
  const issueTab = prTab(4, nonPr)
  const firefox = await openFirefox([
    firstPrTab,
    firstPrChangesTab,
    secondPrTab,
    issueTab,
  ])
  const firstTerminal = await firefox.pair(1)
  await firefox.pair(2, firstTerminal)
  const secondTerminal = await firefox.pair(3)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", firstTerminal)
  connection.receive.emit("reverse-ready", secondTerminal)
  firefox.selectTab(2)
  await setImmediate()
  firefox.selectTab(4)

  const beforeSelection = connection.sent.length
  const deliverEcho = firefox.pauseAutomaticActivationEvent()
  connection.chooseTerminal(secondTerminal)
  await setImmediate()
  const resumeLookup = firefox.pauseLookup(1)
  firefox.selectTab(1)
  await setImmediate()
  deliverEcho()
  resumeLookup()
  await setImmediate()
  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select",
      id: firstTerminal,
    },
  ])

  firefox.selectTab(4)
  connection.chooseTerminal(firstTerminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [
    [3, activateWithoutNavigating],
    [1, activateWithoutNavigating],
  ])
})

test("restoring a fallback Firefox view does not replace the manual preference of a paused view", async () => {
  const pullRequestTab = prTab(1, firstPr)
  const changesTab = prTab(2, `${firstPr}/changes`)
  const issueTab = prTab(3, nonPr)
  const firefox = await openFirefox([
    pullRequestTab,
    changesTab,
    issueTab,
  ])
  const terminal = await firefox.pair(1)
  await firefox.pair(2, terminal)
  const [connection] = firefox.connections
  firefox.selectTab(2)
  await setImmediate()
  await firefox.toggleTether(2, false)
  firefox.selectTab(3)
  connection.chooseTerminal(terminal)
  await setImmediate()

  firefox.selectTab(2)
  await setImmediate()
  await firefox.toggleTether(2, true)
  firefox.selectTab(3)
  connection.chooseTerminal(terminal)
  await setImmediate()

  assert.deepEqual(firefox.activations, [
    [1, activateWithoutNavigating],
    [2, activateWithoutNavigating],
  ])
})

test("a newer unlinked terminal choice cancels an in-flight Firefox restore", async () => {
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, nonPr),
  ])
  const terminal = await firefox.pair(1)
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  firefox.selectTab(2)
  const resumeLookup = firefox.pauseLookup(1)
  connection.chooseTerminal(terminal)
  await setImmediate()

  connection.receive.emit("selection-cleared", groupSelectionCapability)
  resumeLookup()
  await setImmediate()

  assert.deepEqual(firefox.activations, [])
})

test("a container change in the last Firefox window supersedes an in-flight restore", async () => {
  const differentContainer = {
    ...prTab(3, nonPr),
    cookieStoreId: "firefox-container-1",
  }
  const firefox = await openFirefox([
    prTab(1, firstPr),
    prTab(2, nonPr),
    differentContainer,
  ])
  const terminal = await firefox.pair(1)
  firefox.selectTab(2)
  const resumeLookup = firefox.pauseLookup(1)
  firefox.connections[0].chooseTerminal(terminal)
  await setImmediate()

  firefox.activateTab(3)
  resumeLookup()
  await setImmediate()

  assert.deepEqual(firefox.activations, [])
  assert.equal(firefox.tabs.get(3).active, true)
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
  const pendingPairId = oldConnection.sent.at(-1).id

  // Act
  oldConnection.onDisconnect.emit()
  oldConnection.chooseTerminal(pairId)
  oldConnection.receive.emit("paired", pendingPairId)
  await setImmediate()
  const linksAfterStaleAcknowledgment = linkIds(firefox, 2)
  await firefox.act(1, "pair")
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(linksAfterStaleAcknowledgment, [])
  assert.equal(firefox.connections.length, 2)
  const [, newConnection] = firefox.connections
  const freshPairId = newConnection.sent[0]?.id
  assert.deepEqual(newConnection.sent, [
    {
      type: "arm-shared",
      id: freshPairId,
    },
  ])
  assert.match(freshPairId, /\S/)
  assert.notEqual(pendingPairId, pairId)
  assert.notEqual(freshPairId, pairId)
  assert.notEqual(freshPairId, pendingPairId)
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
  assert.match(state.status, /Linux helper unavailable/)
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
  connection.chooseTerminal(firstPair)
  connection.chooseTerminal(secondPair)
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
  connection.chooseTerminal(pairId)
  await firefox.unpair(1, pairId)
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
  const { action, actionToken } = firefox.getPopupState(1)
  firefox.selectTab(2)

  // Act
  const accepted = await firefox.runPairingAction(1, action, actionToken)

  // Assert
  assert.equal(accepted, false)
  assert.equal(firefox.connections.length, 0)
})

test("when the active tab changes PR before its update arrives, pairing does not arm a different PR", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  const { action, actionToken } = firefox.getPopupState(1)
  firefox.tabs.get(1).url = secondPr

  // Act
  const accepted = await firefox.runPairingAction(1, action, actionToken)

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
  const { action, actionToken } = firefox.getPopupState(1)
  const [connection] = firefox.connections
  const [{ id }] = connection.sent
  connection.receive.emit("paired", id)
  await setImmediate()

  // Act
  const accepted = await firefox.runPairingAction(1, action, actionToken)

  // Assert
  assert.equal(accepted, false)
  const state = await firefox.getPopupState(1)
  assert.equal(state.action, "add")
  assert.equal(firefox.badges.get(1), "ON")
  assert.equal(connection.sent.length, 1)
})

test("enabling debug logging immediately offers guidance and makes later events available when the popup is reopened", async () => {
  // Arrange
  const firefox = await openFirefox([
    prTab(1, firstPr),
  ])
  const initialState = await firefox.getPopupState(1)
  await firefox.act(1, "pair")

  // Act
  firefox.enableDebugLogging()
  const enabledState = firefox.getPopupState(1)
  await firefox.act(1, "cancel")
  const reopenedState = firefox.getPopupState(1)

  // Assert
  assert.equal(initialState.debugEnabled, false)
  assert.equal(initialState.debugLog, "")
  assert.match(enabledState.debugLog, /^\d{4}-\d\d-\d\dT\S+Z Debug logging enabled\./)
  assert.match(enabledState.debugLog, /Natural pairing is off\. Enable it/)
  assert.equal(reopenedState.debugEnabled, true)
  assert.match(reopenedState.debugLog, /Pairing cancelled\.$/)
  assert.doesNotMatch(reopenedState.debugLog, /Pairing started/)
})

test("when natural pairing is off, debug logging traces regular Firefox and verified Ptyxis focus without pairing", async () => {
  // Arrange
  const otherTab = prTab(1, "https://example.org/preview")
  const reviewTab = prTab(2, firstPr)
  const firefox = await openFirefox([otherTab, reviewTab])
  firefox.enableDebugLogging()
  const [connection] = firefox.connections
  connection.receive.emit("focus-debug-ready", groupSelectionCapability)
  const { id: debugId } = connection.sent.find(({ type }) => type === "focus-debug")

  // Act
  firefox.selectTab(2)
  await setImmediate()
  firefox.focusWindow(-1)
  connection.receive.emit("focus-debug", debugId, { reason: "monitor-ready" })
  connection.receive.emit("focus-debug", debugId, { reason: "omp-focus-matched", tab: "c01dcafe" })
  firefox.selectTab(1)
  await setImmediate()

  // Assert
  const { debugLog } = firefox.getPopupState(1)
  assert.match(debugLog, /Firefox tab 2 focused \(pull request view\)\./)
  assert.match(debugLog, /Firefox tab 1 focused \(not a recognized pull request view\)\./)
  assert.match(debugLog, /Ptyxis focus monitor started\./)
  assert.match(debugLog, /Ptyxis tab c01dcafe matched a fresh OMP focus report\./)
  assert.deepEqual(firefox.requests, [])
  assert.deepEqual(firefox.activations, [])
  assert.deepEqual(linkIds(firefox, 2), [])
})

test("when native diagnostics supply a URL instead of a terminal label, debug logging ignores the event", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])
  firefox.enableDebugLogging()
  const [connection] = firefox.connections
  connection.receive.emit("focus-debug-ready", groupSelectionCapability)
  const { id: debugId } = connection.sent.find(({ type }) => type === "focus-debug")
  const { debugLog } = firefox.getPopupState(1)

  // Act
  connection.receive.emit("focus-debug", debugId, {
    reason: "tab-verified",
    tab: "https://example.org/private-preview",
  })

  // Assert
  assert.equal(firefox.getPopupState(1).debugLog, debugLog)
})

test("when a private Firefox tab gains focus, debug logging leaves the trace unchanged", async () => {
  // Arrange
  const regularTab = prTab(1, firstPr)
  const privateTab = {
    ...prTab(2, secondPr, 20),
    incognito: true,
  }
  const firefox = await openFirefox([regularTab, privateTab])
  firefox.enableDebugLogging()
  const { debugLog } = firefox.getPopupState(1)

  // Act
  firefox.selectTab(2)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(1).debugLog, debugLog)
})

test("when debug logging is switched off, late focus events are ignored and standalone observation stops", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])
  firefox.enableDebugLogging()
  const [connection] = firefox.connections
  connection.receive.emit("focus-debug-ready", groupSelectionCapability)
  const [observe, debug] = connection.sent.slice(-2)

  // Act
  firefox.disableDebugLogging()
  connection.receive.emit("focus-debug", debug.id, { reason: "monitor-unavailable" })

  // Assert
  assert.equal(firefox.getPopupState(1).debugLog, "")
  assert.deepEqual(connection.sent.slice(-2), [
    { type: "focus-debug-off", id: debug.id },
    { type: "unwatch", id: observe.id },
  ])
})

test("when a closing PR has a paired changes tab, accepting adds the issue to the same terminal", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, `${firstPr}/changes`), prTab(2, nonPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  const terminal = await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)

  // Act
  await firefox.acceptIssueSuggestion(2, offer)

  // Assert
  assert.deepEqual([linkIds(firefox, 1), linkIds(firefox, 2)], [[terminal], [terminal]])
})

test("when accepting an issue suggestion, Firefox leaves the selected tab alone", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)

  // Act
  const accepted = await firefox.acceptIssueSuggestion(2, offer)

  // Assert
  assert.equal(accepted, true)
  assert.deepEqual(firefox.activations, [])
})

test("when checking and accepting an issue, the helper receives neither issue data nor a selection", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const [connection] = firefox.connections
  connection.sent.length = 0

  // Act
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)
  const accepted = await firefox.acceptIssueSuggestion(2, offer)

  // Assert
  assert.equal(accepted, true)
  assert.deepEqual(connection.sent, [])
})

test("when two terminals are paired to the closing PR, the issue has no suggestion", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  await firefox.pair(1)
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)

  // Act
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)

  // Assert
  assert.equal(offer, null)
})

test("when two closing PRs have tethers, the issue has no suggestion", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr), prTab(3, secondPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr, secondPr] }],
  })
  await firefox.pair(1)
  await firefox.pair(3)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)

  // Act
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)

  // Assert
  assert.equal(offer, null)
})

test("when the paired PR is in a different Firefox container, the issue has no suggestion", async () => {
  // Arrange
  const review = prTab(1, firstPr)
  review.cookieStoreId = "firefox-container-1"
  const firefox = await openFirefox([review, prTab(2, nonPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)

  // Act
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)

  // Assert
  assert.equal(offer, null)
})

test("when the closing PR has multiple learned views, unpairing the issue keeps both review links", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr), prTab(3, `${firstPr}/files`)], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  const terminal = await firefox.learn(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)
  await firefox.acceptIssueSuggestion(2, offer)
  const issueLinksBeforeUnpair = linkIds(firefox, 2)

  // Act
  await firefox.unpair(2, terminal)

  // Assert
  assert.deepEqual(issueLinksBeforeUnpair, [terminal])
  assert.deepEqual([linkIds(firefox, 1), linkIds(firefox, 2), linkIds(firefox, 3)], [[terminal], [], [terminal]])
})

test("when the only closing PR link is paused, the issue has no suggestion", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  const terminal = await firefox.pair(1)
  await firefox.toggleLink(1, terminal, {
    enabled: false,
    kind: "manual",
  })
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)

  // Act
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)

  // Assert
  assert.equal(offer, null)
})

test("when the PR closes during the final query before its removal event, the issue stays unpaired", { timeout: 2000 }, async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr)], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)
  const queryStarted = Promise.withResolvers()
  const resumeQuery = firefox.pauseGithubQuery(queryStarted.resolve)

  // Act
  const accepting = firefox.acceptIssueSuggestion(2, offer)
  await queryStarted.promise
  firefox.close(1, { deferEvent: true })
  resumeQuery()
  await accepting

  // Assert
  assert.deepEqual(linkIds(firefox, 2), [])
})

test("when the issue loses its closing relationship before acceptance, no link is added", async () => {
  // Arrange
  const links = { issueUrl: nonPr, pullRequestUrls: [firstPr] }
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr)], {
    executeScript: async () => [links],
  })
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)
  links.pullRequestUrls = []

  // Act
  await firefox.acceptIssueSuggestion(2, offer)

  // Assert
  assert.deepEqual(linkIds(firefox, 2), [])
})

test("when navigation precedes the Firefox update event during acceptance, the new issue stays unpaired", { timeout: 2000 }, async () => {
  // Arrange
  const issueTab = prTab(2, nonPr)
  const firefox = await openFirefox([prTab(1, firstPr), issueTab], {
    executeScript: async () => [{ issueUrl: nonPr, pullRequestUrls: [firstPr] }],
  })
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)
  const queryStarted = Promise.withResolvers()
  const resumeQuery = firefox.pauseGithubQuery(queryStarted.resolve)

  // Act
  const accepting = firefox.acceptIssueSuggestion(2, offer)
  await queryStarted.promise
  issueTab.url = "https://github.com/owner/project/issues/35"
  resumeQuery()
  await accepting

  // Assert
  assert.deepEqual(linkIds(firefox, 2), [])
})

test("when another issue replaces the suggested one, acceptance cannot pair the new page", async () => {
  // Arrange
  const links = { issueUrl: nonPr, pullRequestUrls: [firstPr] }
  const firefox = await openFirefox([prTab(1, firstPr), prTab(2, nonPr)], {
    executeScript: async () => [links],
  })
  await firefox.pair(1)
  firefox.selectTab(2)
  const popup = firefox.openPopup(2)
  const offer = await firefox.checkIssueSuggestion(2, popup.actionToken)
  links.issueUrl = "https://github.com/owner/project/issues/35"
  firefox.navigate(2, links.issueUrl)

  // Act
  await firefox.acceptIssueSuggestion(2, offer)

  // Assert
  assert.deepEqual(linkIds(firefox, 2), [])
})

test("when one local PR claim matches, the popup pairs the review views only after acceptance", async () => {
  // Arrange
  const overview = prTab(2, firstPr)
  const changes = prTab(3, `${firstPr}/files`)
  const firefox = await openFirefox([prTab(1, "https://example.org/"), overview, changes], {
    storage: { naturalPairingEnabled: true },
  })
  const [connection] = firefox.connections
  const offer = "00000000-0000-4000-8000-000000000021"
  connection.receive.emit("review-suggestions-ready", groupSelectionCapability)
  firefox.selectTab(overview.id)
  await setImmediate()
  const request = connection.sent.find(({ type }) => type === "suggest-review")
  connection.receive.emit("review-offer", request.id, { offer })
  await setImmediate()
  const popup = firefox.openPopup(overview.id)

  // Act
  assert.deepEqual([linkIds(firefox, overview.id), linkIds(firefox, changes.id)], [[], []])
  const accepted = firefox.acceptReviewSuggestion(overview.id, popup.actionToken, popup.reviewOffer)
  await setImmediate()
  const pairing = connection.sent.find(({ type }) => type === "accept-review")
  connection.receive.emit("review-prepared", pairing.id)
  await setImmediate()
  assert.deepEqual(connection.sent.at(-1), { type: "commit-review", id: pairing.id })
  assert.deepEqual([linkIds(firefox, overview.id), linkIds(firefox, changes.id)], [[], []])
  connection.receive.emit("review-committed", pairing.id)

  // Assert
  assert.equal(await accepted, true)
  assert.deepEqual(connection.sent.at(-1), { type: "finish-review", id: pairing.id })
  assert.deepEqual(linkIds(firefox, overview.id), [pairing.id])
  assert.deepEqual(linkIds(firefox, changes.id), [pairing.id])
  assert.deepEqual(firefox.requests, [])
  assert.deepEqual(firefox.activations, [])
})

test("when OMP withdraws the PR claim while the popup is open, the old suggestion cannot create a link", async () => {
  // Arrange
  const overview = prTab(2, firstPr)
  const firefox = await openFirefox([prTab(1, "https://example.org/"), overview], {
    storage: { naturalPairingEnabled: true },
  })
  const [connection] = firefox.connections
  const offer = "00000000-0000-4000-8000-000000000021"
  connection.receive.emit("review-suggestions-ready", groupSelectionCapability)
  firefox.selectTab(overview.id)
  await setImmediate()
  const request = connection.sent.find(({ type }) => type === "suggest-review")
  connection.receive.emit("review-offer", request.id, { offer })
  await setImmediate()
  const popup = firefox.openPopup(overview.id)

  // Act
  const accepted = firefox.acceptReviewSuggestion(overview.id, popup.actionToken, popup.reviewOffer)
  await setImmediate()
  const pairing = connection.sent.find(({ type }) => type === "accept-review")
  connection.receive.emit("review-refused", pairing.id)

  // Assert
  assert.equal(await accepted, false)
  assert.equal(firefox.getPopupState(overview.id).reviewOffer, null)
  assert.deepEqual(linkIds(firefox, overview.id), [])
})

test("when the helper cannot commit a prepared review, Firefox does not add a tether", async () => {
  // Arrange
  const overview = prTab(2, firstPr)
  const firefox = await openFirefox([prTab(1, "https://example.org/"), overview], {
    storage: { naturalPairingEnabled: true },
  })
  const [connection] = firefox.connections
  const offer = "00000000-0000-4000-8000-000000000021"
  connection.receive.emit("review-suggestions-ready", groupSelectionCapability)
  firefox.selectTab(overview.id)
  await setImmediate()
  const request = connection.sent.find(({ type }) => type === "suggest-review")
  connection.receive.emit("review-offer", request.id, { offer })
  await setImmediate()
  const popup = firefox.openPopup(overview.id)
  const accepted = firefox.acceptReviewSuggestion(overview.id, popup.actionToken, popup.reviewOffer)
  await setImmediate()
  const pairing = connection.sent.find(({ type }) => type === "accept-review")
  connection.receive.emit("review-prepared", pairing.id)
  await setImmediate()

  // Act
  connection.receive.emit("review-refused", pairing.id)

  // Assert
  assert.equal(await accepted, false)
  assert.deepEqual(linkIds(firefox, overview.id), [])
})

test("when Firefox leaves the PR during acceptance, a late native match is cancelled", async () => {
  // Arrange
  const ordinary = prTab(1, "https://example.org/")
  const overview = prTab(2, firstPr)
  const firefox = await openFirefox([ordinary, overview], {
    storage: { naturalPairingEnabled: true },
  })
  const [connection] = firefox.connections
  const offer = "00000000-0000-4000-8000-000000000021"
  connection.receive.emit("review-suggestions-ready", groupSelectionCapability)
  firefox.selectTab(overview.id)
  await setImmediate()
  const request = connection.sent.find(({ type }) => type === "suggest-review")
  connection.receive.emit("review-offer", request.id, { offer })
  await setImmediate()
  const popup = firefox.openPopup(overview.id)
  const accepted = firefox.acceptReviewSuggestion(overview.id, popup.actionToken, popup.reviewOffer)
  await setImmediate()
  const pairing = connection.sent.find(({ type }) => type === "accept-review")
  connection.receive.emit("review-prepared", pairing.id)
  await setImmediate()

  // Act
  firefox.selectTab(ordinary.id)
  await setImmediate()
  connection.receive.emit("review-committed", pairing.id)

  // Assert
  assert.equal(await accepted, false)
  assert.deepEqual(linkIds(firefox, overview.id), [])
  assert.deepEqual(connection.sent.at(-1), { type: "cancel-review", id: pairing.id })
})

test("when natural pairing is enabled during a debug trace, discovery starts with fresh terminal evidence", async () => {
  // Arrange
  const firefox = await openFirefox([prTab(1, firstPr)])
  firefox.enableDebugLogging()
  const [connection] = firefox.connections
  connection.receive.emit("focus-debug-ready", groupSelectionCapability)
  const [originalObservation] = connection.sent

  // Act
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Assert
  const [stop, observation, diagnostics] = connection.sent.slice(-3)
  assert.deepEqual(stop, { type: "unwatch", id: originalObservation.id })
  assert.equal(observation.type, "observe")
  assert.notEqual(observation.id, originalObservation.id)
  assert.equal(diagnostics.type, "focus-debug")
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
  const { debugLog } = firefox.getPopupState(1)
  const events = debugLog.split("\n").slice(-3).map((line) => line.slice(25))
  assert.deepEqual(events, [
    "Requested a connection to the Linux helper.",
    "Pairing started. Waiting for a terminal.",
    "Could not send a message to the Linux helper.",
  ])
  assert.doesNotMatch(debugLog, /private-owner|private-repo|pair-1|secret|private helper error/)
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
  const { debugLog } = firefox.getPopupState(1)
  const events = debugLog.split("\n")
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
  await firefox.act(1, "cancel")
  firefox.enableDebugLogging()
  const reenabledState = firefox.getPopupState(1)

  // Assert
  assert.equal(disabledState.debugEnabled, false)
  assert.equal(disabledState.debugLog, "")
  assert.match(reenabledState.debugLog, /Debug logging enabled\./)
  assert.doesNotMatch(reenabledState.debugLog, /Pairing started|Pairing cancelled/)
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
  assert.equal(state.debugLog, "")
})

test("when natural pairing is off, Firefox does not look up a selected PR", async () => {
  // Arrange
  const firstPullRequestTab = prTab(1, firstPr)
  const secondPullRequestTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    firstPullRequestTab,
    secondPullRequestTab,
  ])

  // Act
  firefox.selectTab(secondPullRequestTab.id)
  await setImmediate()

  // Assert
  assert.equal(firefox.connections.length, 0)
  assert.deepEqual(firefox.requests, [])
})

test("when the user declines natural pairing consent, Firefox does not look up a selected PR", async () => {
  // Arrange
  const firstPullRequestTab = prTab(1, firstPr)
  const secondPullRequestTab = prTab(2, secondPr)
  const firefox = await openFirefox([
    firstPullRequestTab,
    secondPullRequestTab,
  ])
  firefox.enableDebugLogging()

  // Act
  const applied = await firefox.setNaturalPairingEnabled(true, Promise.resolve(false))
  firefox.selectTab(secondPullRequestTab.id)
  await setImmediate()

  // Assert
  assert.equal(applied, false)
  assert.deepEqual(firefox.connections[0].sent, [])
  assert.deepEqual(firefox.requests, [])
  assert.equal(firefox.getPopupState(secondPullRequestTab.id).naturalPairingEnabled, false)
  assert.match(firefox.getPopupState(secondPullRequestTab.id).debugLog, /Firefox did not grant permission/)
})

test("when Firefox grants consent after dismissing the popup, the opt-in still takes effect", async () => {
  // Arrange
  const pullRequestTab = prTab(1, firstPr)
  const firefox = await openFirefox([
    pullRequestTab,
  ])
  const dismissedPopup = new Promise(() => {})

  // Act
  const enablingNaturalPairing = firefox.setNaturalPairingEnabled(true, dismissedPopup)
  firefox.grantNaturalPairingPermission()
  await enablingNaturalPairing

  // Assert
  assert.equal(firefox.getPopupState(pullRequestTab.id).naturalPairingEnabled, true)
})

test("when natural pairing is enabled across a restart, Firefox observes without looking up restored tabs", async () => {
  // Arrange
  const firstPullRequestTab = prTab(1, firstPr)
  const secondPullRequestTab = prTab(2, secondPr)
  const tabs = [
    firstPullRequestTab,
    secondPullRequestTab,
  ]
  const storage = {}
  const firefox = await openFirefox(tabs, {
    storage,
  })

  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  // Act
  const reopened = await openFirefox(tabs, {
    storage,
  })

  // Assert
  assert.equal(reopened.getPopupState(firstPullRequestTab.id).naturalPairingEnabled, true)
  assert.deepEqual(reopened.connections[0].sent, [
    {
      type: "observe",
      id: "pair-1",
    },
  ])
  assert.deepEqual(reopened.requests, [])
})

test("when the user opts out of natural pairing, Firefox stays off across a restart", async () => {
  // Arrange
  const firstPullRequestTab = prTab(1, firstPr)
  const secondPullRequestTab = prTab(2, secondPr)
  const tabs = [
    firstPullRequestTab,
    secondPullRequestTab,
  ]
  const storage = {}
  const firefox = await openFirefox(tabs, {
    storage,
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const reopened = await openFirefox(tabs, {
    storage,
  })

  // Act
  await reopened.setNaturalPairingEnabled(false)
  const reopenedAfterOptOut = await openFirefox(tabs, {
    storage,
  })

  // Assert
  assert.equal(reopenedAfterOptOut.getPopupState(firstPullRequestTab.id).naturalPairingEnabled, false)
  assert.equal(reopenedAfterOptOut.connections.length, 0)
})

test("when the helper reports a visit decision, the log shows only safe messages for the current attempt", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([issueTab, pullRequestTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const [connection] = firefox.connections
  const { id, visit } = connection.sent.at(-1)

  // Act
  connection.receive.emit("learning-status", id, {
    visit,
    reason: "first-visit-credited",
  })
  firefox.enableDebugLogging()
  const initialLog = firefox.getPopupState(pullRequestTab.id).debugLog
  connection.receive.emit("learning-status", id, {
    visit: visit - 1,
    reason: "no-matching-checkout",
  })
  connection.receive.emit("learning-status", id, {
    visit,
    reason: "/private/checkout",
  })
  const logAfterIgnoredMessages = firefox.getPopupState(pullRequestTab.id).debugLog

  connection.receive.emit("learning-status", id, {
    visit,
    reason: "no-matching-checkout",
    path: "/private/checkout",
  })
  const log = firefox.getPopupState(pullRequestTab.id).debugLog

  // Assert
  assert.equal(logAfterIgnoredMessages, initialLog)
  assert.match(log, /No reported checkout matches the public PR/)
  assert.doesNotMatch(log, /private|First matching visit recorded|pair-\d/)
})

test("two separate browser visits can link an exact public fork head without moving either view", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const forkPullRequestTab = prTab(2, `${firstPr}/files?view=split#diff-one`)
  const firefox = await openFirefox([
    issueTab,
    forkPullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  firefox.enableDebugLogging()
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  firefox.selectTab(2)
  await setImmediate()
  const firstVisit = connection.sent.at(-1)
  firefox.focusWindow(-1)
  firefox.advanceTime(300_000)
  const firstVisitAction = firefox.getPopupState(forkPullRequestTab.id).action

  // Act
  firefox.focusWindow(10)
  await setImmediate()
  const secondVisit = connection.sent.at(-1)
  firefox.focusWindow(-1)
  await completeNaturalPairing(connection, secondVisit)

  // Assert
  const expectedHead = {
    repository: "contributor/fork",
    branch: "topic/Exact-Head",
    sha: firstHeadSha,
  }
  assert.equal(firstVisitAction, "pair")
  assert.deepEqual(firstVisit, {
    type: "visit",
    id: firstVisit.id,
    head: expectedHead,
    visit: 1,
  })
  assert.deepEqual(secondVisit, {
    type: "visit",
    id: firstVisit.id,
    head: expectedHead,
    visit: 2,
  })
  assert.deepEqual(connection.sent.map(({ type }) => type), [
    "observe",
    "visit",
    "unwatch",
    "visit",
    "confirm",
  ])
  assert.deepEqual(connection.sent[2], {
    type: "unwatch",
    id: firstVisit.id,
  })
  assert.deepEqual(connection.sent.at(-1), {
    type: "confirm",
    id: secondVisit.id,
    head: expectedHead,
    visit: secondVisit.visit,
  })
  assert.deepEqual(firefox.requests.map(({ url }) => url), [firstPrApi, firstPrApi, firstPrApi])
  for (const { options } of firefox.requests) {
    assert.equal(options.credentials, "omit")
    assert.equal(options.referrerPolicy, "no-referrer")
    assert.equal(options.redirect, "error")
    assert.equal(options.cache, "no-store")
    assert.equal(options.headers.Authorization, undefined)
  }
  assert.match(firefox.getPopupState(2).status, /Linked in both directions/)
  assert.deepEqual(firefox.activations, [])
  const { debugLog } = firefox.getPopupState(2)
  assert.match(debugLog, /Natural pairing attempt started/)
  assert.match(debugLog, /waiting for matching terminal evidence/)
  assert.match(debugLog, /Rechecking the pull request head/)
  assert.match(debugLog, /Natural pairing linked the pull request to a Ptyxis terminal\.$/)
  assert.doesNotMatch(debugLog, /github\.com|contributor|Exact-Head|pair-\d|a{40}/i)
})

test("when the user returns to a naturally paired PR, Firefox selects its terminal", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const forkPullRequestTab = prTab(2, `${firstPr}/files?view=split#diff-one`)
  const otherPullRequestTab = prTab(3, secondPr)
  const firefox = await openFirefox([
    issueTab,
    forkPullRequestTab,
    otherPullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  firefox.selectTab(forkPullRequestTab.id)
  await setImmediate()
  firefox.focusWindow(-1)
  const visit = connection.sent.at(-1)
  await completeNaturalPairing(connection, visit)
  firefox.selectTab(issueTab.id)

  // Act
  firefox.selectTab(forkPullRequestTab.id)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.at(-1), {
    type: "select",
    id: visit.id,
  })
  assert.equal(connection.sent.length, 4)
  assert.equal(firefox.requests.length, 2)
})

test("a foreground commit tab keeps the manual selection made before Firefox reports its URL", async () => {
  const openerTab = prTab(1, firstPr)
  const issueTab = prTab(2, nonPr)
  const firefox = await openFirefox([
    openerTab,
    issueTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(1)
  const [connection] = firefox.connections
  connection.receive.emit("reverse-ready", terminal)
  const commitUrl = `${firstPr}/commits/${firstHeadSha}`

  const beforeSelection = connection.sent.length
  const commitTab = prTab(3, "about:blank")
  firefox.openTab(commitTab, 1)
  firefox.selectTab(3)
  firefox.navigate(3, commitUrl)
  await setImmediate()
  assert.deepEqual(connection.sent.slice(beforeSelection), [
    {
      type: "select",
      id: terminal,
    },
  ])

  firefox.selectTab(2)
  connection.chooseTerminal(terminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [[3, activateWithoutNavigating]])
  assert.equal(firefox.tabs.get(3).url, commitUrl)
})

test("new commit loads grant discovery only after a current foreground selection", async () => {
  const firefox = await openFirefox([prTab(1, nonPr)], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const commitUrl = `${firstPr}/commits/${firstHeadSha}`

  firefox.openTab(prTab(2, "about:blank"))
  firefox.navigate(2, commitUrl)
  firefox.openTab(prTab(3, "about:blank"))
  firefox.selectTab(3)
  firefox.navigate(3, nonPr)
  firefox.navigate(3, commitUrl)
  firefox.openTab(prTab(4, "about:blank"))
  firefox.selectTab(4)
  firefox.focusWindow(-1)
  firefox.navigate(4, commitUrl)
  firefox.openTab(prTab(5, "about:blank"))
  firefox.selectTab(5)
  firefox.selectTab(1)
  firefox.navigate(5, commitUrl)
  firefox.openTab(prTab(7, "about:blank"))
  firefox.selectTab(7)
  firefox.completeNavigationWithoutUrl(7)
  firefox.navigate(7, commitUrl)
  firefox.openTab(prTab(8, "about:blank"))
  firefox.selectTab(8)
  firefox.navigate(8, commitUrl)
  firefox.move(8, 20)
  await setImmediate()
  assert.deepEqual(firefox.requests, [])

  firefox.openTab(prTab(6, "about:blank"))
  firefox.selectTab(6)
  firefox.navigate(6, commitUrl)
  firefox.navigate(6, `${firstPr}/changes`)
  await setImmediate()

  const [connection] = firefox.connections
  assert.deepEqual(firefox.requests.map(({ url }) => url), [firstPrApi])
  assert.deepEqual(connection.sent.map(({ type }) => type), ["observe", "visit"])
})

test("when the helper selects a naturally paired PR, Firefox activates its exact tab without echoing", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const forkPullRequestTab = prTab(2, `${firstPr}/files?view=split#diff-one`)
  const otherPullRequestTab = prTab(3, secondPr)
  const firefox = await openFirefox([
    issueTab,
    forkPullRequestTab,
    otherPullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  firefox.selectTab(forkPullRequestTab.id)
  await setImmediate()
  firefox.focusWindow(-1)
  const visit = connection.sent.at(-1)
  await completeNaturalPairing(connection, visit)
  firefox.selectTab(issueTab.id)

  // Act
  connection.chooseTerminal(visit.id)
  await setImmediate()
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [
    [2, activateWithoutNavigating],
  ])
  assert.equal(connection.sent.length, 3)
  assert.equal(firefox.requests.length, 2)
})

test("when a PR head is unavailable, the tab can still be paired explicitly", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => ({
      ok: false,
      status: 404,
    }),
  })
  firefox.enableDebugLogging()
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))

  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const [connection] = firefox.connections
  const [{ id: observationId }] = connection.sent
  const { debugLog } = firefox.getPopupState(pullRequestTab.id)

  // Act
  const pairId = await firefox.pair(pullRequestTab.id)

  // Assert
  assert.equal(firefox.getPopupState(pullRequestTab.id).action, "add")
  assert.match(debugLog, /could not verify a public pull request head\. You can still pair manually\.$/)
  assert.deepEqual(connection.sent, [
    {
      type: "observe",
      id: observationId,
    },
    {
      type: "arm-shared",
      id: pairId,
    },
  ])
})

test("when the head changes while watching, the now-stale discovery is discarded", async () => {
  // Arrange
  let sha = firstHeadSha
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project", sha),
  })
  firefox.enableDebugLogging()
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)

  // Act
  sha = secondHeadSha
  challengeVisit(connection, visit)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(pullRequestTab.id).action, "pair")
  assert.match(firefox.getPopupState(pullRequestTab.id).debugLog, /the pull request head changed/)
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: visit.id,
  })
  assert.deepEqual(firefox.activations, [])
})

test("when a different visible PR is selected, Firefox aborts the older lookup", async () => {
  // Arrange
  let completeFirstLookup
  const firstLookup = new Promise((resolve) => {
    completeFirstLookup = resolve
  })
  const issueTab = prTab(1, nonPr)
  const firstPullRequestTab = prTab(2, firstPr)
  const secondPullRequestTab = prTab(3, secondPr)
  const firefox = await openFirefox([
    issueTab,
    firstPullRequestTab,
    secondPullRequestTab,
  ], {
    fetchPullRequest(url) {
      if (url === firstPrApi) {
        return firstLookup
      }

      return publicPullRequestResponse("owner/other", secondHeadSha)
    },
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(firstPullRequestTab.id)
  await setImmediate()

  // Act
  firefox.selectTab(secondPullRequestTab.id)
  await setImmediate()
  completeFirstLookup(publicPullRequestResponse("owner/project"))
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.requests.map(({ url }) => url), [firstPrApi, secondPrApi])
  assert.equal(firefox.requests[0].options.signal.aborted, true)
  const [connection] = firefox.connections
  assert.deepEqual(connection.sent.map(({ type }) => type), ["observe", "visit"])
  assert.equal(connection.sent.at(-1).head.sha, secondHeadSha)
})

test("when a tab navigates away from its PR, a late discovery cannot pair it", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const visit = connection.sent.at(-1)

  // Act
  firefox.navigate(pullRequestTab.id, nonPr)
  challengeVisit(connection, visit)
  firefox.navigate(pullRequestTab.id, firstPr)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(pullRequestTab.id).action, "pair")
  assert.equal(firefox.requests.length, 1)
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: visit.id,
  })
})

test("when Firefox revokes natural pairing permission, a late discovery cannot pair the tab", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  const [connection] = firefox.connections
  const [{ id: observationId }] = connection.sent
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const visit = connection.sent.at(-1)

  // Act
  firefox.revokeNaturalPairingPermission()
  await setImmediate()
  challengeVisit(connection, visit)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(pullRequestTab.id).naturalPairingEnabled, false)
  assert.equal(firefox.getPopupState(pullRequestTab.id).action, "pair")
  assert.equal(firefox.requests.length, 1)
  assert.deepEqual(connection.sent.slice(-2), [
    {
      type: "unwatch",
      id: visit.id,
    },
    {
      type: "unwatch",
      id: observationId,
    },
  ])
})

test("when the user pauses a naturally paired PR, terminal selection does not activate it", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)
  await completeNaturalPairing(connection, visit)

  // Act
  await firefox.toggleTether(pullRequestTab.id, false)
  firefox.selectTab(issueTab.id)
  connection.chooseTerminal(visit.id)
  await setImmediate()

  // Assert
  assert.deepEqual(firefox.activations, [])
})

test("when the user resumes a naturally paired PR, Firefox selects its original terminal", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)
  await completeNaturalPairing(connection, visit)
  await firefox.toggleTether(pullRequestTab.id, false)

  // Act
  await firefox.toggleTether(pullRequestTab.id, true)
  firefox.selectTab(issueTab.id)
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.at(-1), {
    type: "select",
    id: visit.id,
  })
})

test("when the user unpairs a naturally paired PR, selecting it again cannot rediscover it", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)
  await completeNaturalPairing(connection, visit)

  // Act
  await firefox.unpair(pullRequestTab.id, visit.id)
  firefox.selectTab(issueTab.id)
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: visit.id,
  })
  assert.equal(firefox.requests.length, 2)
  assert.equal(firefox.getPopupState(pullRequestTab.id).action, "pair")
})

test("when one terminal is paired in both scopes, a single unpair saves both removals and keeps other direct links", async () => {
  // Arrange
  const idleTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const siblingTab = prTab(3, `${firstPr}/files`)
  const naturalOnlyTab = prTab(4, `${firstPr}/commits`)
  const storage = {}
  const firefox = await openFirefox([
    idleTab,
    pullRequestTab,
    siblingTab,
    naturalOnlyTab,
  ], {
    storage,
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const sharedTerminal = await firefox.learn(pullRequestTab.id)
  await firefox.pair(pullRequestTab.id, sharedTerminal)
  const otherTerminal = await firefox.pair(pullRequestTab.id)
  await firefox.pair(siblingTab.id, sharedTerminal)
  await firefox.toggleLink(naturalOnlyTab.id, sharedTerminal, {
    enabled: false,
    kind: "natural",
  })
  firefox.selectTab(pullRequestTab.id)
  await setImmediate()
  const [connection] = firefox.connections
  const linksBeforeUnpair = linkIds(firefox, pullRequestTab.id)
  const writesBeforeUnpair = firefox.storageWrites.length

  // Act
  const didUnpair = await firefox.unpair(pullRequestTab.id, sharedTerminal)

  // Assert
  assert.equal(didUnpair, true)
  assert.deepEqual(linksBeforeUnpair, [sharedTerminal, otherTerminal])
  assert.deepEqual(linkIds(firefox, pullRequestTab.id), [otherTerminal])
  assert.deepEqual(linkIds(firefox, naturalOnlyTab.id), [])
  const [siblingLink] = firefox.getPopupState(siblingTab.id).links
  assert.equal(siblingLink.id, sharedTerminal)
  assert.equal(siblingLink.manual.isPaused, false)
  assert.equal(siblingLink.natural, null)
  assert.deepEqual(firefox.storageWrites.slice(writesBeforeUnpair), [["liveTethersV1"]])
  const { tabs, groups: [unpairedGroup] } = storage.liveTethersV1
  assert.equal(unpairedGroup.blocksDiscovery, true)
  assert.deepEqual(unpairedGroup.links, [])
  const savedTab = tabs.find(({ tabId }) => tabId === pullRequestTab.id)
  assert.deepEqual(savedTab.manualLinks.map(({ id }) => id), [otherTerminal])
  const savedSibling = tabs.find(({ tabId }) => tabId === siblingTab.id)
  assert.deepEqual(savedSibling.manualLinks.map(({ id }) => id), [sharedTerminal])
  assert.equal(connection.sent.some(({ type, id }) => type === "forget" && id === sharedTerminal), false)
  const savedNaturalOnlyTab = tabs.find(({ tabId }) => tabId === naturalOnlyTab.id)
  assert.deepEqual(savedNaturalOnlyTab.pausedNaturalLinks, [])

  assert.equal(await firefox.unpair(siblingTab.id, sharedTerminal), true)
  assert.deepEqual(connection.sent.filter(({ type }) => type === "forget"), [
    {
      type: "forget",
      id: sharedTerminal,
    },
  ])
})

test("when a sibling removes the shared pairing, a stale row cannot remove a surviving direct link", async () => {
  // Arrange
  const idleTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const siblingTab = prTab(3, `${firstPr}/files`)
  const firefox = await openFirefox([idleTab, pullRequestTab, siblingTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(pullRequestTab.id)
  await firefox.pair(siblingTab.id, terminal)
  const { actionToken } = firefox.getPopupState(siblingTab.id)
  await firefox.unpair(pullRequestTab.id, terminal)
  firefox.selectTab(siblingTab.id)

  // Act
  const didUnpair = await firefox.removeTerminalLink(siblingTab.id, terminal, actionToken)

  // Assert
  assert.equal(didUnpair, false)
  assert.deepEqual(linkIds(firefox, siblingTab.id), [terminal])
})

test("when a terminal is unpaired on a different PR, its natural pairing stays intact", async () => {
  // Arrange
  const idleTab = prTab(1, nonPr)
  const learnedTab = prTab(2, firstPr)
  const directTab = prTab(3, secondPr)
  const firefox = await openFirefox([idleTab, learnedTab, directTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(learnedTab.id)
  await firefox.pair(directTab.id, terminal)
  const [connection] = firefox.connections

  // Act
  const didUnpair = await firefox.unpair(directTab.id, terminal)
  const didUnpairAgain = await firefox.unpair(directTab.id, terminal)

  // Assert
  assert.equal(didUnpair, true)
  assert.equal(didUnpairAgain, false)
  assert.deepEqual(linkIds(firefox, directTab.id), [])
  assert.deepEqual(linkIds(firefox, learnedTab.id), [terminal])
  assert.equal(connection.sent.some(({ type, id }) => type === "forget" && id === terminal), false)
})

test("after the helper invalidates a natural link the PR can pair naturally again", async () => {
  const home = prTab(1)
  const pullRequest = prTab(2, firstPr)
  const firefox = await openFirefox([home, pullRequest], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const original = await firefox.learn(pullRequest.id)
  const [connection] = firefox.connections
  connection.receive.emit("natural-forgotten", original)
  assert.deepEqual(linkIds(firefox, pullRequest.id), [])

  const replacement = await firefox.learn(pullRequest.id)
  assert.deepEqual(linkIds(firefox, pullRequest.id), [replacement])
})

test("when the PR head becomes stale, its shared terminal keeps the direct link", async () => {
  // Arrange
  const unlinkedTab = prTab(1)
  const pullRequestTab = prTab(2, firstPr)
  const changesTab = prTab(3, `${firstPr}/changes`)
  const firefox = await openFirefox([
    unlinkedTab,
    pullRequestTab,
    changesTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(2)
  await firefox.pair(2, terminal)
  const [connection] = firefox.connections

  // Act / Assert
  assert.deepEqual(linkIds(firefox, 2), [terminal])
  assert.deepEqual(linkIds(firefox, 3), [terminal])

  assert.equal(await firefox.toggleLink(2, terminal, {
    enabled: false,
    kind: "natural",
  }), true)
  const [link] = firefox.getPopupState(2).links
  assert.equal(link.manual.isPaused, false)
  assert.equal(link.natural.isPaused, true)
  assert.equal(firefox.getPopupState(3).links[0].natural.isPaused, false)

  connection.receive.emit("natural-forgotten", terminal)
  assert.deepEqual(linkIds(firefox, 2), [terminal])
  assert.deepEqual(linkIds(firefox, 3), [])
  assert.equal(connection.sent.some(({ type, id }) => type === "forget" && id === terminal), false)

  firefox.navigate(2, nonPr)
  firefox.selectTab(1)
  connection.chooseTerminal(terminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [[2, activateWithoutNavigating]])
})

test("selecting a natural terminal from a sibling PR view does not change another tab's direct fallback", async () => {
  const directTab = prTab(1, firstPr)
  const siblingView = prTab(2, `${firstPr}/changes`)
  const unrelatedTab = prTab(3, nonPr)
  const firefox = await openFirefox([directTab, siblingView, unrelatedTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const naturalTerminal = await firefox.learn(2)
  firefox.selectTab(1)
  await setImmediate()
  const [connection] = firefox.connections
  connection.receive.emit("group-select-ready", groupSelectionCapability)
  await firefox.pair(1, naturalTerminal)
  const directTerminal = await firefox.pair(1)
  connection.receive.emit("reverse-ready", directTerminal)

  connection.chooseTerminal(directTerminal)
  await setImmediate()
  firefox.selectTab(2)
  await setImmediate()

  const beforeVisibleSelection = connection.sent.length
  connection.chooseTerminal(naturalTerminal)
  await setImmediate()
  assert.equal(connection.sent.length, beforeVisibleSelection)
  assert.deepEqual(firefox.activations, [])

  connection.chooseTerminal("unlinked-terminal")
  firefox.selectTab(3)
  await setImmediate()
  const beforeFallback = connection.sent.length
  firefox.selectTab(1)
  await setImmediate()
  assert.deepEqual(connection.sent.slice(beforeFallback), [
    {
      type: "select-group",
      id: directTerminal,
      siblings: [naturalTerminal],
    },
  ])

  assert.equal(await firefox.toggleLink(1, naturalTerminal, {
    enabled: false,
    kind: "manual",
  }), true)
  firefox.selectTab(3)
  await setImmediate()
  const beforePausedFallback = connection.sent.length
  firefox.selectTab(1)
  await setImmediate()
  assert.deepEqual(connection.sent.slice(beforePausedFallback), [
    {
      type: "select-group",
      id: naturalTerminal,
      siblings: [directTerminal],
    },
  ])
})

test("a natural Firefox view preserves its own recency while its overlapping direct edge is paused", async () => {
  const pullRequestTab = prTab(1, firstPr)
  const directTab = prTab(2, nonPr)
  const unrelatedTab = prTab(3, secondPr)
  const firefox = await openFirefox([pullRequestTab, directTab, unrelatedTab], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const terminal = await firefox.learn(1)
  await firefox.pair(1, terminal)
  await firefox.pair(2, terminal)
  const [connection] = firefox.connections

  assert.equal(await firefox.toggleLink(1, terminal, {
    enabled: false,
    kind: "manual",
  }), true)
  firefox.selectTab(2)
  await setImmediate()
  firefox.selectTab(1)
  await setImmediate()

  connection.chooseTerminal(terminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [])

  firefox.selectTab(3)
  connection.chooseTerminal(terminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [[1, activateWithoutNavigating]])

  assert.equal(await firefox.toggleLink(1, terminal, {
    enabled: true,
    kind: "manual",
  }), true)
  firefox.selectTab(3)
  connection.chooseTerminal(terminal)
  await setImmediate()
  assert.deepEqual(firefox.activations, [
    [1, activateWithoutNavigating],
    [2, activateWithoutNavigating],
  ])
})

test("when the helper forgets a terminal, every reference to that terminal disappears but other links survive", async () => {
  const tabA = prTab(1)
  const tabB = prTab(2)
  const firefox = await openFirefox([tabA, tabB])
  const terminalX = await firefox.pair(1)
  const terminalY = await firefox.pair(1)
  await firefox.pair(2, terminalX)
  const [connection] = firefox.connections

  connection.receive.emit("forgotten", terminalX)

  assert.deepEqual(linkIds(firefox, 1), [terminalY])
  assert.deepEqual(linkIds(firefox, 2), [])
  assert.equal(connection.sent.some(({ type, id }) => type === "forget" && id === terminalX), false)
})

test("an older helper cannot arm shared pairing or receive natural visits without advertising support", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    supportsLearning: false,
    supportsSharedArming: false,
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.enableDebugLogging()
  const [connection] = firefox.connections
  const [{ id: observationId }] = connection.sent

  // Act
  firefox.selectTab(2)
  await setImmediate()
  connection.receive.emit("discovered", observationId)
  const { debugLog } = firefox.getPopupState(2)
  const accepted = await firefox.act(2, "pair")
  const waiting = firefox.getPopupState(2)
  firefox.advanceTime(30_000)

  // Assert
  assert.equal(accepted, true)
  assert.match(waiting.status, /Update the Linux helper/)
  assert.equal(firefox.getPopupState(2).action, "pair")
  assert.deepEqual(linkIds(firefox, 2), [])
  assert.match(debugLog, /Waiting for the Ptyxis helper to acknowledge natural pairing/)
  assert.doesNotMatch(debugLog, /linked the pull request/)
  assert.deepEqual(firefox.requests, [])
  assert.deepEqual(connection.sent, [
    {
      type: "observe",
      id: observationId,
    },
  ])
})

test("leaving Firefox keeps a selected public PR visit available until the terminal is focused", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)

  // Act
  firefox.focusWindow(-1)
  firefox.advanceTime(300_000)
  challengeVisit(connection, visit)
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent.at(-1), {
    type: "confirm",
    id: visit.id,
    head: visit.head,
    visit: visit.visit,
  })
  assert.equal(firefox.getPopupState(2).action, "pair")
  assert.deepEqual(firefox.activations, [])
})

test("late replies for a previous visit cannot finish even when the live tab ID is unchanged", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const issueTabInOtherWindow = prTab(3, nonPr, 20)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
    issueTabInOtherWindow,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const firstVisit = connection.sent.at(-1)
  challengeVisit(connection, firstVisit)
  await setImmediate()

  // Act
  firefox.selectTab(3)
  await setImmediate()
  firefox.focusWindow(10)
  await setImmediate()
  const secondVisit = connection.sent.at(-1)
  challengeVisit(connection, firstVisit)
  connection.receive.emit("paired", firstVisit.id, {
    visit: firstVisit.visit,
  })
  connection.receive.emit("paired", secondVisit.id, {
    visit: secondVisit.visit,
  })
  await setImmediate()

  // Assert
  assert.equal(secondVisit.id, firstVisit.id)
  assert.notEqual(secondVisit.visit, firstVisit.visit)
  assert.deepEqual(connection.sent.slice(-2), [
    {
      type: "forget",
      id: firstVisit.id,
    },
    secondVisit,
  ])
  assert.equal(firefox.requests.length, 3)
  assert.equal(firefox.getPopupState(2).action, "pair")
})

test("a reconnect does not reuse visit tokens for the same live candidate", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [firstConnection] = firefox.connections
  const firstVisit = firstConnection.sent.at(-1)

  // Act
  firstConnection.onDisconnect.emit()
  firefox.selectTab(1)
  firefox.selectTab(2)
  await setImmediate()

  // Assert
  const secondConnection = firefox.connections.at(-1)
  const secondVisit = secondConnection.sent.at(-1)
  assert.equal(secondVisit.type, "visit")
  assert.equal(secondVisit.id, firstVisit.id)
  assert.equal(secondVisit.visit, firstVisit.visit + 1)
})

test("identical PR URLs in different tabs and reopened lifecycles do not share a candidate", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const duplicatePullRequestTab = prTab(3, `${firstPr}/files`)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
    duplicatePullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const originalVisit = connection.sent.at(-1)
  firefox.selectTab(3)
  await setImmediate()
  const duplicateVisit = connection.sent.at(-1)

  // Act
  firefox.navigate(2, nonPr)
  firefox.navigate(2, firstPr)
  firefox.selectTab(2)
  await setImmediate()
  const returnedVisit = connection.sent.at(-1)

  // Assert
  assert.notEqual(duplicateVisit.id, originalVisit.id)
  assert.notEqual(returnedVisit.id, originalVisit.id)
  assert.notEqual(returnedVisit.id, duplicateVisit.id)
  assert.deepEqual(connection.sent.slice(-3), [
    {
      type: "forget",
      id: originalVisit.id,
    },
    {
      type: "unwatch",
      id: duplicateVisit.id,
    },
    returnedVisit,
  ])
})

test("navigation invalidates a learned pair but does not disturb another tab's explicit pair", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const learnedPullRequestTab = prTab(2, firstPr)
  const explicitlyPairedPullRequestTab = prTab(3, secondPr)
  const firefox = await openFirefox([
    issueTab,
    learnedPullRequestTab,
    explicitlyPairedPullRequestTab,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const explicitId = await firefox.pair(3)
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)
  await completeNaturalPairing(connection, visit)

  // Act
  firefox.navigate(2, nonPr)
  firefox.navigate(2, firstPr)
  firefox.selectTab(1)
  connection.chooseTerminal(visit.id)
  await setImmediate()
  connection.chooseTerminal(explicitId)
  await setImmediate()

  // Assert
  assert.equal(firefox.getPopupState(2).action, "pair")
  assert.equal(firefox.getPopupState(3).action, "add")
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: visit.id,
  })
  assert.deepEqual(firefox.activations, [[3, activateWithoutNavigating]])
})

test("a learned terminal remains linked to sibling PR views until the final live view closes", async () => {
  const firefox = await openFirefox([
    prTab(1, nonPr),
    prTab(2, firstPr),
    prTab(3, `${firstPr}/commits/${firstHeadSha}`),
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)
  await completeNaturalPairing(connection, visit)

  firefox.close(2)
  firefox.selectTab(1)
  connection.chooseTerminal(visit.id)
  await setImmediate()
  assert.deepEqual(linkIds(firefox, 3), [visit.id])
  assert.deepEqual(firefox.activations, [[3, activateWithoutNavigating]])

  firefox.close(3)
  firefox.openTab(prTab(4, firstPr))
  firefox.selectTab(1)
  connection.chooseTerminal(visit.id)
  await setImmediate()

  assert.deepEqual(linkIds(firefox, 4), [])
  assert.deepEqual(connection.sent.at(-1), {
    type: "forget",
    id: visit.id,
  })
  assert.deepEqual(firefox.activations, [[3, activateWithoutNavigating]])
})

test("moving a tab to another window preserves its candidate but not its active visit", async () => {
  // Arrange
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const issueTabInOtherWindow = prTab(3, nonPr, 20)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
    issueTabInOtherWindow,
  ], {
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const visitBeforeMove = connection.sent.at(-1)

  // Act
  firefox.move(2, 20)
  await setImmediate()
  firefox.focusWindow(20)
  await setImmediate()
  const visitAfterMove = connection.sent.at(-1)

  // Assert
  assert.equal(visitAfterMove.type, "visit")
  assert.equal(visitAfterMove.id, visitBeforeMove.id)
  assert.notEqual(visitAfterMove.visit, visitBeforeMove.visit)
  assert.deepEqual(connection.sent.at(-2), {
    type: "unwatch",
    id: visitBeforeMove.id,
  })
})

test("switching away aborts an outstanding revalidation before explicit pairing", async () => {
  // Arrange
  let finishRevalidation
  const revalidation = new Promise((resolve) => {
    finishRevalidation = resolve
  })
  let fetchCount = 0
  const issueTab = prTab(1, nonPr)
  const pullRequestTab = prTab(2, firstPr)
  const firefox = await openFirefox([
    issueTab,
    pullRequestTab,
  ], {
    fetchPullRequest() {
      fetchCount += 1
      if (fetchCount === 1) {
        return publicPullRequestResponse("owner/project")
      }

      return revalidation
    },
  })
  await firefox.setNaturalPairingEnabled(true, Promise.resolve(true))
  firefox.selectTab(2)
  await setImmediate()
  const [connection] = firefox.connections
  const visit = connection.sent.at(-1)
  challengeVisit(connection, visit)
  await setImmediate()

  // Act
  firefox.selectTab(1)
  const pairId = await firefox.pair(2)
  finishRevalidation(publicPullRequestResponse("owner/project"))
  await setImmediate()

  // Assert
  assert.equal(firefox.requests[1].options.signal.aborted, true)
  assert.deepEqual(connection.sent.slice(-3), [
    {
      type: "unwatch",
      id: visit.id,
    },
    {
      type: "forget",
      id: visit.id,
    },
    {
      type: "arm-shared",
      id: pairId,
    },
  ])
  assert.equal(firefox.getPopupState(2).action, "add")
})

test("when the add-on updates with shared manual links, it waits for proof and restores them without switching tabs", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const manualTab = prTab(2, "https://example.org/private-page")
  const linkedPrTab = prTab(3, firstPr)
  const pausedPrTab = prTab(4, secondPr)
  const tabs = [idleTab, manualTab, linkedPrTab, pausedPrTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const shared = await original.pair(manualTab.id)
  await original.pair(linkedPrTab.id, shared)
  await original.pair(pausedPrTab.id, shared)
  const alternate = await original.pair(manualTab.id)
  await original.pair(linkedPrTab.id, alternate)
  await original.toggleLink(linkedPrTab.id, alternate, {
    enabled: false,
  })
  await original.toggleTether(pausedPrTab.id, false)
  original.selectTab(idleTab.id)
  await setImmediate()

  // Act
  const updated = await reopenFirefoxAfterUpdate(original, tabs, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("selected", shared)
  connection.receive.emit("restored", alternate, {
    reverse: true,
  })
  await setImmediate()
  const linksBeforeVerification = linkIds(updated, manualTab.id)
  connection.receive.emit("restored", shared, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(connection.sent, [
    {
      type: "restore",
      id: shared,
    },
    {
      type: "restore",
      id: alternate,
    },
  ])
  assert.deepEqual(linksBeforeVerification, [])
  assert.deepEqual(updated.activations, [])
  assert.deepEqual(linkIds(updated, manualTab.id), [shared, alternate])
})

test("when an update restores a paused manual link shared with another tab, that link stays paused", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const manualTab = prTab(2, "https://example.org/private-page")
  const linkedPrTab = prTab(3, firstPr)
  const tabs = [idleTab, manualTab, linkedPrTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const shared = await original.pair(manualTab.id)
  await original.pair(linkedPrTab.id, shared)
  const alternate = await original.pair(manualTab.id)
  await original.pair(linkedPrTab.id, alternate)
  await original.toggleLink(linkedPrTab.id, alternate, {
    enabled: false,
  })
  original.selectTab(idleTab.id)
  await setImmediate()

  // Act
  const updated = await reopenFirefoxAfterUpdate(original, tabs, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", alternate, {
    reverse: true,
  })
  await setImmediate()
  connection.receive.emit("restored", shared, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  const { links } = updated.getPopupState(linkedPrTab.id)
  const pausedLink = links.find(({ id }) => id === alternate)
  assert.equal(pausedLink.manual.isPaused, true)
})

test("when an update restores a tab whose tether is paused, the tab keeps its shared link without resuming", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const manualTab = prTab(2, "https://example.org/private-page")
  const pausedPrTab = prTab(4, secondPr)
  const tabs = [idleTab, manualTab, pausedPrTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const shared = await original.pair(manualTab.id)
  await original.pair(pausedPrTab.id, shared)
  await original.toggleTether(pausedPrTab.id, false)
  original.selectTab(idleTab.id)
  await setImmediate()

  // Act
  const updated = await reopenFirefoxAfterUpdate(original, tabs, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", shared, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  const pausedTab = updated.getPopupState(pausedPrTab.id)
  assert.equal(pausedTab.tetherEnabled, false)
  assert.deepEqual(linkIds(updated, pausedPrTab.id), [shared])
})

test("when an update saves a manual link to a non-PR page, the handoff keeps the link without its page address", async () => {
  // Arrange
  const idleTab = prTab(1, nonPr)
  const manualTab = prTab(2, "https://example.org/private-page")
  const original = await openFirefox([idleTab, manualTab])
  const terminal = await original.pair(manualTab.id)

  // Act
  await original.requestUpdate(updatedVersion)

  // Assert
  const [handoff] = original.reloads
  const savedTabLinks = handoff.liveTethersV1.tabs.map(({ tabId, manualLinks }) => {
    const terminalIds = manualLinks.map(({ id }) => id)

    return {
      tabId,
      terminalIds,
    }
  })
  assert.deepEqual(savedTabLinks, [
    {
      tabId: manualTab.id,
      terminalIds: [terminal],
    },
  ])
  assert.doesNotMatch(JSON.stringify(handoff), /https?:|private-page/)
})

test("when a shared terminal is selected after an update, Firefox restores its preferred tab", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const otherLinkedTab = prTab(2, "https://example.org/private-page")
  const preferredTab = prTab(3, firstPr)
  const tabs = [idleTab, otherLinkedTab, preferredTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const shared = await original.pair(preferredTab.id)
  await original.pair(otherLinkedTab.id, shared)

  original.selectTab(preferredTab.id)
  await setImmediate()
  original.selectTab(idleTab.id)
  await setImmediate()

  const updated = await reopenFirefoxAfterUpdate(original, tabs, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", shared, {
    reverse: true,
  })
  await setImmediate()

  // Act
  connection.chooseTerminal(shared)
  await setImmediate()

  // Assert
  assert.deepEqual(updated.activations, [[preferredTab.id, activateWithoutNavigating]])
})

test("when a tab with two restored manual links is selected, Firefox prefers its last selected terminal", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const linkedTab = prTab(2, "https://example.org/private-page")
  const tabs = [idleTab, linkedTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const preferredTerminal = await original.pair(linkedTab.id)
  const alternateTerminal = await original.pair(linkedTab.id)
  const [originalConnection] = original.connections

  originalConnection.chooseTerminal(preferredTerminal)
  await setImmediate()
  original.selectTab(idleTab.id)
  await setImmediate()

  const updated = await reopenFirefoxAfterUpdate(original, tabs, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", alternateTerminal, {
    reverse: true,
  })
  await setImmediate()
  connection.receive.emit("restored", preferredTerminal, {
    reverse: true,
  })
  await setImmediate()
  connection.receive.emit("group-select-ready", groupSelectionCapability)

  // Act
  const beforeSelection = connection.sent.length
  updated.selectTab(linkedTab.id)
  await setImmediate()

  // Assert
  const selections = connection.sent.slice(beforeSelection).filter(({ type }) => type.startsWith("select"))
  assert.deepEqual(selections, [
    {
      type: "select-group",
      id: preferredTerminal,
      siblings: [alternateTerminal],
    },
  ])
})

async function reopenFirefoxAfterUpdate(original, tabs, tabValues) {
  await original.requestUpdate(updatedVersion)
  return openFirefox(tabs, {
    storage: original.reloads[0],
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
}

test("when Firefox updates, only a commit still on the paired PR keeps its inherited link", async () => {
  // Arrange
  const tabValues = new Map()
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const moved = prTab(3, `${firstPr}/commits/${secondHeadSha}`)
  const original = await openFirefox([opener], {
    tabValues,
  })
  const terminal = await original.pair(opener.id)
  await original.setNaturalPairingEnabled(true, Promise.resolve(true))
  original.openTab(commit, opener.id)
  original.openTab(moved, opener.id)
  await setImmediate()
  const beforeUpdate = linkIds(original, moved.id)
  const replacement = prTab(moved.id, secondPr)

  // Act
  const updated = await reopenFirefoxAfterUpdate(original, [opener, commit, replacement], tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", terminal, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(beforeUpdate, [terminal])
  assert.deepEqual(linkIds(updated, commit.id), [terminal])
  assert.deepEqual(linkIds(updated, replacement.id), [])
})

test("when a restored commit leaves its PR, Firefox drops the inherited link", async () => {
  // Arrange
  const tabValues = new Map()
  const opener = prTab(1, firstPr)
  const commit = prTab(2, `${firstPr}/commits/${firstHeadSha}`)
  const original = await openFirefox([opener], {
    tabValues,
  })
  const terminal = await original.pair(opener.id)
  await original.setNaturalPairingEnabled(true, Promise.resolve(true))
  original.openTab(commit, opener.id)
  await setImmediate()
  const updated = await reopenFirefoxAfterUpdate(original, [opener, commit], tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", terminal, {
    reverse: true,
  })
  await setImmediate()
  const restored = linkIds(updated, commit.id)

  // Act
  updated.navigate(commit.id, nonPr)

  // Assert
  assert.deepEqual(restored, [terminal])
  assert.deepEqual(linkIds(updated, commit.id), [])
})

test("when an update restores verified learned links, Firefox does not fetch PR metadata again", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const learnedPrTab = prTab(2, firstPr)
  const siblingPrTab = prTab(3, `${firstPr}/commits`)
  const tabs = [idleTab, learnedPrTab, siblingPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const learned = await original.learn(learnedPrTab.id)
  const [oldConnection] = original.connections
  const { head } = oldConnection.sent.find(({ type }) => type === "visit")
  const commitTab = prTab(4, `https://github.com/owner/project/commit/${firstHeadSha}`)
  original.openTab(commitTab, learnedPrTab.id)
  await setImmediate()
  await original.toggleLink(siblingPrTab.id, learned, {
    enabled: false,
    kind: "natural",
  })
  original.close(learnedPrTab.id)
  await original.setNaturalPairingEnabled(false)
  original.selectTab(idleTab.id)

  // Act
  const updated = await reopenFirefoxWithStoredSettings(original, storage, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", learned, {
    reverse: true,
    head,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(updated, siblingPrTab.id), [learned])
  assert.equal(updated.requests.length, 0)
})

test("when an update restores a verified learned link on a paused sibling PR view, the link stays paused", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const learnedPrTab = prTab(2, firstPr)
  const siblingPrTab = prTab(3, `${firstPr}/commits`)
  const tabs = [idleTab, learnedPrTab, siblingPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const learned = await original.learn(learnedPrTab.id)
  const [oldConnection] = original.connections
  const { head } = oldConnection.sent.find(({ type }) => type === "visit")
  await original.toggleLink(siblingPrTab.id, learned, {
    enabled: false,
    kind: "natural",
  })
  original.close(learnedPrTab.id)
  await original.setNaturalPairingEnabled(false)
  original.selectTab(idleTab.id)

  // Act
  const updated = await reopenFirefoxWithStoredSettings(original, storage, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", learned, {
    reverse: true,
    head,
  })
  await setImmediate()

  // Assert
  const sibling = updated.getPopupState(siblingPrTab.id)
  assert.equal(sibling.naturalPairingEnabled, false)
  assert.equal(sibling.links[0].id, learned)
  assert.equal(sibling.links[0].natural.isPaused, true)
})

test("when a verified learned terminal is selected after an update, Firefox activates the standalone commit", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const learnedPrTab = prTab(2, firstPr)
  const siblingPrTab = prTab(3, `${firstPr}/commits`)
  const tabs = [idleTab, learnedPrTab, siblingPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const learned = await original.learn(learnedPrTab.id)
  const [oldConnection] = original.connections
  const { head } = oldConnection.sent.find(({ type }) => type === "visit")
  const commitTab = prTab(4, `https://github.com/owner/project/commit/${firstHeadSha}`)
  original.openTab(commitTab, learnedPrTab.id)
  await setImmediate()
  await original.toggleLink(siblingPrTab.id, learned, {
    enabled: false,
    kind: "natural",
  })
  original.close(learnedPrTab.id)
  await original.setNaturalPairingEnabled(false)
  original.selectTab(idleTab.id)

  const updated = await reopenFirefoxWithStoredSettings(original, storage, tabValues)
  const [connection] = updated.connections
  connection.receive.emit("restored", learned, {
    reverse: true,
    head,
  })
  await setImmediate()
  const activationsBeforeSelection = updated.activations.length
  const commit = updated.getPopupState(commitTab.id)

  // Act
  connection.chooseTerminal(learned)
  await setImmediate()

  // Assert
  assert.equal(activationsBeforeSelection, 0)
  assert.equal(commit.links[0].id, learned)
  assert.equal(commit.links[0].manual, null)
  assert.ok(commit.links[0].natural)
  assert.deepEqual(updated.activations, [[commitTab.id, activateWithoutNavigating]])
})

async function reopenFirefoxWithStoredSettings(original, storage, tabValues) {
  await original.requestUpdate(updatedVersion)
  const liveTabs = Array.from(original.tabs.values())
  return openFirefox(liveTabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
}

test("when the add-on updates after a user opts out of a PR, returning to the PR does not rediscover it", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const optedOutPrTab = prTab(2, firstPr)
  const original = await openFirefox([idleTab, optedOutPrTab], {
    storage,
    tabValues,
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const learned = await original.learn(2)
  await original.unpair(2, learned)
  original.navigate(2, nonPr)
  await setImmediate()

  // Act
  await original.requestUpdate(updatedVersion)
  const liveTabs = Array.from(original.tabs.values())
  const updated = await openFirefox(liveTabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  updated.navigate(2, firstPr)
  updated.selectTab(2)
  await setImmediate()

  // Assert
  assert.deepEqual(updated.requests, [])
  assert.deepEqual(linkIds(updated, 2), [])
  assert.deepEqual(updated.connections[0].sent.map(({ type }) => type), ["observe"])
})

test("when a paired PR tab is replaced or reopened before an update, its direct link does not transfer", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const unlinkedPrTab = prTab(3, secondPr)
  const original = await openFirefox([idleTab, pairedPrTab, unlinkedPrTab], {
    storage,
    tabValues,
  })
  const shared = await original.pair(2)
  await original.pair(3, shared)
  await original.unpair(3, shared)
  await original.requestUpdate(updatedVersion)
  const reopenedValues = tabValues.get(2)
  tabValues.delete(2)
  tabValues.set(6, reopenedValues)

  const updatedIdleTab = prTab(1, nonPr)
  const replacementPrTab = prTab(2, firstPr)
  const updatedUnlinkedPrTab = prTab(3, secondPr)
  const reopenedPrTab = prTab(6, firstPr)
  const updatedTabs = [updatedIdleTab, replacementPrTab, updatedUnlinkedPrTab, reopenedPrTab]

  // Act
  const updated = await openFirefox(updatedTabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })

  // Assert
  assert.deepEqual(updated.connections, [])
  assert.deepEqual(updated.activations, [])
  assert.deepEqual(linkIds(updated, 2), [])
  assert.deepEqual(linkIds(updated, 3), [])
  assert.deepEqual(linkIds(updated, 6), [])
})

test("when a marked tab is private after an update, Firefox skips its link without changing its session values", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedRegularTab = prTab(5, nonPr)
  const original = await openFirefox([idleTab, pairedRegularTab], {
    storage,
    tabValues,
  })
  await original.pair(5)
  await original.requestUpdate(updatedVersion)
  const privateValues = structuredClone(tabValues.get(5))

  const updatedIdleTab = prTab(1, nonPr)
  const updatedRegularTab = prTab(5, nonPr)
  const privateTab = {
    ...updatedRegularTab,
    incognito: true,
  }

  // Act
  const updated = await openFirefox([updatedIdleTab, privateTab], {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })

  // Assert
  assert.deepEqual(updated.connections, [])
  assert.deepEqual(updated.activations, [])
  assert.deepEqual(linkIds(updated, 5), [])
  assert.deepEqual(tabValues.get(5), privateValues)
})

test("when a marked tab's terminal expires during an update, a late restore reply cannot revive the link", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const expiringTab = prTab(4, nonPr)
  const original = await openFirefox([idleTab, expiringTab], {
    storage,
    tabValues,
  })
  const expired = await original.pair(4)
  await original.requestUpdate(updatedVersion)
  const updatedIdleTab = prTab(1, nonPr)
  const updatedExpiringTab = prTab(4, nonPr)
  const updated = await openFirefox([updatedIdleTab, updatedExpiringTab], {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  const [connection] = updated.connections
  const restoreCommands = connection.sent.slice()

  // Act
  connection.receive.emit("expired", expired)
  connection.receive.emit("restored", expired, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(restoreCommands, [
    {
      type: "restore",
      id: expired,
    },
  ])
  assert.deepEqual(linkIds(updated, 4), [])
  assert.deepEqual(updated.activations, [])
})

test("when a marked tab moves to another Firefox window during restore verification, it keeps its paused link without changing focus", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const initialTab = prTab(1, nonPr, 10)
  const movingPrTab = prTab(2, firstPr, 10)
  const otherWindowTab = prTab(3, nonPr, 20)
  const tabs = [initialTab, movingPrTab, otherWindowTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const terminal = await original.pair(2)
  await original.toggleLink(2, terminal, {
    enabled: false,
  })
  await original.requestUpdate(updatedVersion)
  const updated = await openFirefox(tabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  const [connection] = updated.connections
  const resumeLookup = updated.pauseLookup(2)

  // Act
  connection.receive.emit("restored", terminal, {
    reverse: true,
  })
  await setImmediate()
  updated.move(2, 20)
  resumeLookup()
  await setImmediate()

  // Assert
  const { links } = updated.getPopupState(2)
  assert.deepEqual(linkIds(updated, 2), [terminal])
  assert.equal(links[0].manual.isPaused, true)
  assert.deepEqual(updated.activations, [])
  assert.equal(updated.focusedWindowId, 10)
})

test("when a sibling marker read fails during restore, retry waits for the moving tab's pending read", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const movingTab = prTab(2, nonPr)
  const siblingTab = prTab(3, nonPr)
  const otherWindowTab = prTab(4, nonPr, 20)
  const tabs = [idleTab, movingTab, siblingTab, otherWindowTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const movingTerminal = await original.pair(movingTab.id)
  const siblingTerminal = await original.pair(siblingTab.id)
  await original.requestUpdate(updatedVersion)

  const delayedMarkerRead = Promise.withResolvers()
  const pausedTabValueReads = new Map([[movingTab.id, delayedMarkerRead.promise]])
  const failedTabValueReads = new Set([siblingTab.id])

  // Act
  // The moving tab has already been looked up in the old window when its marker read pauses.
  const updated = await openFirefox(tabs, {
    storage,
    tabValues,
    pausedTabValueReads,
    failedTabValueReads,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  updated.move(movingTab.id, otherWindowTab.windowId)
  pausedTabValueReads.delete(movingTab.id)
  failedTabValueReads.clear()
  const earlyRetry = updated.act(siblingTab.id, "pair")
  await setImmediate()
  const connectionsBeforeDrain = updated.connections.length
  delayedMarkerRead.resolve()
  const earlyRetryAccepted = await earlyRetry

  // A fresh gesture can now verify the original claim using the current window.
  const retryAccepted = await retryRestoreWithNativeProof(updated, siblingTab.id, movingTerminal, siblingTerminal)

  // Assert
  assert.equal(connectionsBeforeDrain, 0)
  assert.equal(earlyRetryAccepted, false)
  assert.equal(retryAccepted, false)
  assert.deepEqual(updated.storageRemovals, ["liveTetherUpdateV1"])
  const [connection] = updated.connections
  assert.deepEqual(connection.sent, [
    {
      type: "restore",
      id: movingTerminal,
    },
    {
      type: "restore",
      id: siblingTerminal,
    },
  ])
  assert.deepEqual(linkIds(updated, movingTab.id), [movingTerminal])
  assert.deepEqual(linkIds(updated, siblingTab.id), [siblingTerminal])
})

test("when a marker-read retry restores a relocated tab, the next terminal selection activates that tab", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const movingTab = prTab(2, nonPr)
  const siblingTab = prTab(3, nonPr)
  const otherWindowTab = prTab(4, nonPr, 20)
  const tabs = [idleTab, movingTab, siblingTab, otherWindowTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const movingTerminal = await original.pair(movingTab.id)
  const siblingTerminal = await original.pair(siblingTab.id)
  await original.requestUpdate(updatedVersion)

  const delayedMarkerRead = Promise.withResolvers()
  const pausedTabValueReads = new Map([[movingTab.id, delayedMarkerRead.promise]])
  const failedTabValueReads = new Set([siblingTab.id])
  const updated = await openFirefox(tabs, {
    storage,
    tabValues,
    pausedTabValueReads,
    failedTabValueReads,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  updated.move(movingTab.id, otherWindowTab.windowId)
  pausedTabValueReads.delete(movingTab.id)
  failedTabValueReads.clear()
  const earlyRetry = updated.act(siblingTab.id, "pair")
  await setImmediate()
  delayedMarkerRead.resolve()
  await earlyRetry

  await retryRestoreWithNativeProof(updated, siblingTab.id, movingTerminal, siblingTerminal)
  const [connection] = updated.connections
  const activationsBeforeSelection = [...updated.activations]
  const focusedWindowBeforeSelection = updated.focusedWindowId

  // Act
  connection.chooseTerminal(movingTerminal)
  await setImmediate()

  // Assert
  assert.deepEqual(activationsBeforeSelection, [])
  assert.equal(focusedWindowBeforeSelection, 10)
  assert.deepEqual(updated.activations, [[movingTab.id, activateWithoutNavigating]])
})

async function retryRestoreWithNativeProof(updated, siblingTabId, movingTerminal, siblingTerminal) {
  const retry = updated.act(siblingTabId, "pair")
  await setImmediate()
  const [connection] = updated.connections
  connection.receive.emit("restored", movingTerminal, {
    reverse: true,
  })
  connection.receive.emit("restored", siblingTerminal, {
    reverse: true,
  })
  return retry
}

test("when a tab closes during restore verification, a delayed reply cannot restore it or link its replacement", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const closingPrTab = prTab(2, firstPr)
  const tabs = [idleTab, closingPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const terminal = await original.pair(2)

  // Act
  await original.requestUpdate(updatedVersion)
  const updated = await openFirefox(tabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  const [connection] = updated.connections
  const resumeLookup = updated.pauseLookup(2)
  connection.receive.emit("restored", terminal, {
    reverse: true,
  })
  await setImmediate()
  updated.close(2)
  const replacementPrTab = prTab(3, firstPr)
  updated.openTab(replacementPrTab)
  resumeLookup()
  await setImmediate()
  connection.chooseTerminal(terminal)
  await setImmediate()

  // Assert
  assert.deepEqual(updated.activations, [])
  assert.deepEqual(linkIds(updated, 3), [])
})

test("when Firefox starts a new process, a later add-on update cannot reuse the previous process's tab markers and IDs", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const tabs = [idleTab, pairedPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  await original.pair(2)
  await original.requestUpdate(updatedVersion)

  // Act
  const restarted = await openFirefox(tabs, {
    storage,
    tabValues,
    firefoxStartup: true,
    installReason: "browser_update",
  })
  const updated = await openFirefox(tabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })

  // Assert
  assert.deepEqual(restarted.connections, [])
  assert.deepEqual(updated.connections, [])
  assert.deepEqual(linkIds(updated, 2), [])
})

test("when startup storage removal fails, a direct replacement does not restore the previous Firefox session", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const tabs = [idleTab, pairedPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const terminal = await original.pair(2)
  await original.requestUpdate(updatedVersion)
  const savedSnapshot = structuredClone(storage)
  const originalTabValues = structuredClone(tabValues)
  const failedStorageRemovals = new Set(["liveTethersV1"])
  const restarted = await openFirefox(tabs, {
    storage,
    tabValues,
    failedStorageRemovals,
    firefoxStartup: true,
    browserSession: "restarted-browser",
  })
  const storageAfterStartup = structuredClone(storage)
  failedStorageRemovals.clear()

  // Act
  const replacement = await openFirefox(tabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
    browserSession: "restarted-browser",
  })
  for (const connection of replacement.connections) {
    connection.receive.emit("restored", terminal, {
      reverse: true,
    })
  }
  await setImmediate()

  // Assert
  assert.deepEqual(restarted.storageRemovals, [["liveTethersV1", "liveTetherUpdateV1"]])
  assert.deepEqual(storageAfterStartup, savedSnapshot)
  assert.ok(storageAfterStartup.liveTetherUpdateV1.id)
  assert.deepEqual(tabValues, originalTabValues)
  const [connection] = replacement.connections
  assert.deepEqual(connection.sent, [])
  assert.deepEqual(linkIds(replacement, 2), [])
  assert.deepEqual(replacement.activations, [])
})

test("when an update does not match the handoff's Firefox version transition, it cannot restore links", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const tabs = [idleTab, pairedPrTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  await original.pair(2)
  await original.requestUpdate(updatedVersion)

  for (const [previousVersion, version] of [
    [manifest.version, laterVersion],
    ["89.0", updatedVersion],
  ]) {
    const replacementStorage = structuredClone(original.reloads[0])

    // Act
    const replacement = await openFirefox(tabs, {
      storage: replacementStorage,
      tabValues,
      installReason: "update",
      previousVersion,
      version,
    })

    // Assert
    assert.deepEqual(replacement.connections, [])
    assert.deepEqual(linkIds(replacement, 2), [])
  }
})

test("when the same version transition loads again, it cannot replay a previously claimed graph", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const tabs = [idleTab, pairedPrTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const terminal = await original.pair(2)
  await original.requestUpdate(updatedVersion)
  const storage = original.reloads[0]
  const incoming = {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  }
  const updated = await openFirefox(tabs, incoming)
  const firstClaimRequests = updated.connections[0]?.sent.slice()

  // Act while the first claimant still has the graph and native proof is pending.
  const replay = await openFirefox(tabs, incoming)

  // Assert
  assert.deepEqual(firstClaimRequests, [
    {
      type: "restore",
      id: terminal,
    },
  ])
  assert.deepEqual(replay.connections, [])
  assert.deepEqual(linkIds(replay, 2), [])
})

test("when an update reads a different graph from the same version, the managed handoff does not authorize it", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const tabs = [idleTab, pairedPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  await original.pair(2)
  const ordinaryGraph = structuredClone(storage.liveTethersV1)
  await original.requestUpdate(updatedVersion)
  const stagedStorage = original.reloads[0]
  const otherUpdateGraph = {
    ...ordinaryGraph,
    updateId: "different-managed-update",
  }

  for (const graph of [ordinaryGraph, otherUpdateGraph]) {
    const interruptedStorage = structuredClone(stagedStorage)
    interruptedStorage.liveTethersV1 = graph

    // Act
    const updated = await openFirefox(tabs, {
      storage: interruptedStorage,
      tabValues,
      installReason: "update",
      previousVersion: manifest.version,
      version: updatedVersion,
    })

    // Assert
    assert.deepEqual(updated.connections, [])
    assert.deepEqual(linkIds(updated, 2), [])
  }
})

test("when the helper restores a terminal without learned evidence, the add-on keeps only the surviving direct link", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const siblingPrTab = prTab(3, `${firstPr}/files`)
  const tabs = [idleTab, pairedPrTab, siblingPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
    fetchPullRequest: () => publicPullRequestResponse("owner/project"),
  })
  const learned = await original.learn(2)
  await original.pair(2, learned)

  // Act
  await original.requestUpdate(updatedVersion)
  const updated = await openFirefox(tabs, {
    storage,
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  updated.connections[0].receive.emit("restored", learned, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  const directLinks = updated.getPopupState(2).links
  assert.deepEqual(Array.from(directLinks, ({ id, manual, natural }) => [id, Boolean(manual), natural]), [
    [learned, true, null],
  ])
  assert.deepEqual(linkIds(updated, 3), [])
  assert.deepEqual(updated.activations, [])
})

async function openPairedFirefoxForUpdate() {
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const tabs = [idleTab, pairedPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const terminal = await original.pair(pairedPrTab.id)
  return {
    original,
    storage,
    tabValues,
    tabs,
    idleTab,
    pairedPrTab,
    terminal,
  }
}

function openFirefoxAfterUpdate(tabs, options) {
  return openFirefox(tabs, {
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
    ...options,
  })
}

async function acknowledgeRestoredLink(connection, terminal) {
  connection.receive.emit("restored", terminal, {
    reverse: true,
  })
  await setImmediate()
}

async function openFirefoxAwaitingPausedLinkProof() {
  const { original, storage, tabValues, tabs, idleTab, pairedPrTab, terminal: savedTerminal } =
    await openPairedFirefoxForUpdate()
  await original.toggleTether(pairedPrTab.id, false)
  await original.requestUpdate(updatedVersion)
  const savedSnapshot = structuredClone(storage)
  delete savedSnapshot.liveTetherUpdateV1

  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    idPrefix: "updated",
    supportsRestore: false,
  })
  const [connection] = updated.connections
  updated.advanceTime(30_000)
  await setImmediate()
  return {
    updated,
    connection,
    storage,
    savedSnapshot,
    idleTab,
    pairedPrTab,
    savedTerminal,
  }
}

async function sendDelayedRestoreCapability(connection) {
  connection.receive.emit("restore-ready", groupSelectionCapability, {
    browserSession: "original-browser",
  })
  await setImmediate()
}

test("when the helper delays saved-link proof, the user can manually pair a different terminal", async () => {
  // Arrange
  const { updated, connection, pairedPrTab, savedTerminal } = await openFirefoxAwaitingPausedLinkProof()
  const commandsBeforePairing = connection.sent.slice()
  const linksBeforePairing = linkIds(updated, pairedPrTab.id)

  // Act
  const pairingStarted = await updated.act(pairedPrTab.id, "pair")
  const armCommand = connection.sent.at(-1)
  const manualTerminal = armCommand.id
  connection.receive.emit("paired", manualTerminal)
  await setImmediate()

  // Assert
  assert.deepEqual(commandsBeforePairing, [])
  assert.deepEqual(linksBeforePairing, [])
  assert.equal(pairingStarted, true)
  assert.equal(armCommand.type, "arm-shared")
  assert.notEqual(manualTerminal, savedTerminal)
  assert.deepEqual(linkIds(updated, pairedPrTab.id), [manualTerminal])
})

test("when saved-link proof is pending, the tab cannot be paused", async () => {
  // Arrange
  const { updated, pairedPrTab } = await openFirefoxAwaitingPausedLinkProof()
  await updated.pair(pairedPrTab.id)

  // Act
  const pauseAccepted = await updated.toggleTether(pairedPrTab.id, false)

  // Assert
  assert.equal(pauseAccepted, false)
  assert.equal(updated.getPopupState(pairedPrTab.id).tetherEnabled, true)
})

test("when saved-link proof is pending, an enable request for an already enabled tab is rejected", async () => {
  // Arrange
  const { updated, pairedPrTab } = await openFirefoxAwaitingPausedLinkProof()
  await updated.pair(pairedPrTab.id)

  // Act
  const enableAccepted = await updated.toggleTether(pairedPrTab.id, true)

  // Assert
  assert.equal(enableAccepted, false)
  assert.equal(updated.getPopupState(pairedPrTab.id).tetherEnabled, true)
})

test("when saved-link proof is pending, the manually paired link cannot be paused", async () => {
  // Arrange
  const { updated, pairedPrTab } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)

  // Act
  const pauseAccepted = await updated.toggleLink(pairedPrTab.id, manualTerminal, {
    enabled: false,
    kind: "manual",
  })

  // Assert
  const { links } = updated.getPopupState(pairedPrTab.id)
  const link = links.find(({ id }) => id === manualTerminal)
  assert.equal(pauseAccepted, false)
  assert.equal(link?.manual?.isPaused, false)
})

test("when saved-link proof is pending, an enable request for an already enabled manual link is rejected", async () => {
  // Arrange
  const { updated, pairedPrTab } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)

  // Act
  const enableAccepted = await updated.toggleLink(pairedPrTab.id, manualTerminal, {
    enabled: true,
    kind: "manual",
  })

  // Assert
  const { links } = updated.getPopupState(pairedPrTab.id)
  const link = links.find(({ id }) => id === manualTerminal)
  assert.equal(enableAccepted, false)
  assert.equal(link?.manual?.isPaused, false)
})

test("when saved-link proof is pending, the manually paired link cannot be removed", async () => {
  // Arrange
  const { updated, pairedPrTab } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)

  // Act
  const unlinkAccepted = await updated.unpair(pairedPrTab.id, manualTerminal)

  // Assert
  assert.equal(unlinkAccepted, false)
  assert.deepEqual(linkIds(updated, pairedPrTab.id), [manualTerminal])
})

test("when the user tries to edit links during delayed proof, the saved graph is unchanged", async () => {
  // Arrange
  const { updated, pairedPrTab, storage, savedSnapshot } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)
  const writesBeforeEdits = updated.storageWrites.length

  // Act
  await updated.toggleTether(pairedPrTab.id, false)
  await updated.toggleTether(pairedPrTab.id, true)
  await updated.toggleLink(pairedPrTab.id, manualTerminal, {
    enabled: false,
    kind: "manual",
  })
  await updated.toggleLink(pairedPrTab.id, manualTerminal, {
    enabled: true,
    kind: "manual",
  })
  await updated.unpair(pairedPrTab.id, manualTerminal)
  await updated.requestUpdate(laterVersion)

  // Assert
  assert.deepEqual(storage, savedSnapshot)
  const graphWrites = updated.storageWrites.slice(writesBeforeEdits)
    .filter((keys) => keys.includes("liveTethersV1"))
  assert.deepEqual(graphWrites, [])
})

test("when the helper still owes saved-link proof after manual pairing, the next update waits", async () => {
  // Arrange
  const { updated, pairedPrTab } = await openFirefoxAwaitingPausedLinkProof()
  await updated.pair(pairedPrTab.id)

  // Act
  await updated.requestUpdate(laterVersion)

  // Assert
  assert.deepEqual(updated.reloads, [])
})

test("when the helper proves the saved link, the locked popup makes both links editable", async () => {
  // Arrange
  const { updated, connection, pairedPrTab, savedTerminal } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)
  const duringDelay = updated.getPopupState(pairedPrTab.id)

  // Act
  await sendDelayedRestoreCapability(connection)
  const restoreCommand = connection.sent.at(-1)
  await acknowledgeRestoredLink(connection, savedTerminal)

  // Assert
  assert.equal(duringDelay.canEditTethers, false)
  assert.equal(duringDelay.tetherEnabled, true)
  assert.deepEqual(restoreCommand, {
    type: "restore",
    id: savedTerminal,
  })
  const afterRecovery = updated.getPopupState(pairedPrTab.id)
  assert.equal(afterRecovery.canEditTethers, true)
  assert.deepEqual(new Set(afterRecovery.links.map(({ id }) => id)), new Set([manualTerminal, savedTerminal]))
})

test("when native proof restores a tab's saved pause, choosing its new manual link does not activate it", async () => {
  // Arrange
  const { updated, connection, idleTab, pairedPrTab, savedTerminal } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)
  await sendDelayedRestoreCapability(connection)
  await acknowledgeRestoredLink(connection, savedTerminal)
  const { tetherEnabled } = updated.getPopupState(pairedPrTab.id)
  updated.selectTab(idleTab.id)

  // Act
  connection.chooseTerminal(manualTerminal)
  await setImmediate()

  // Assert
  assert.equal(tetherEnabled, false)
  assert.deepEqual(updated.activations, [])
})

test("when the recovered tab is resumed, Firefox durably clears its saved pause", async () => {
  // Arrange
  const { updated, connection, storage, pairedPrTab, savedTerminal } = await openFirefoxAwaitingPausedLinkProof()
  await updated.pair(pairedPrTab.id)
  await sendDelayedRestoreCapability(connection)
  await acknowledgeRestoredLink(connection, savedTerminal)

  // Act
  const resumeAccepted = await updated.toggleTether(pairedPrTab.id, true)

  // Assert
  const savedTab = storage.liveTethersV1.tabs.find(({ tabId }) => tabId === pairedPrTab.id)
  assert.equal(resumeAccepted, true)
  assert.equal(savedTab?.isDisabled, false)
})

test("when the recovered tab is resumed, choosing its manual terminal routes back without navigating", async () => {
  // Arrange
  const { updated, connection, idleTab, pairedPrTab, savedTerminal } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)
  await sendDelayedRestoreCapability(connection)
  await acknowledgeRestoredLink(connection, savedTerminal)
  await updated.toggleTether(pairedPrTab.id, true)
  updated.selectTab(idleTab.id)
  const deliverManualLinkActivation = updated.pauseAutomaticActivationEvent()

  // Act
  connection.chooseTerminal(manualTerminal)
  await setImmediate()
  deliverManualLinkActivation()

  // Assert
  assert.deepEqual(updated.activations, [[pairedPrTab.id, activateWithoutNavigating]])
})

test("when a resumed manual link has routed once, choosing the recovered saved terminal routes back again", async () => {
  // Arrange
  const { updated, connection, idleTab, pairedPrTab, savedTerminal } = await openFirefoxAwaitingPausedLinkProof()
  const manualTerminal = await updated.pair(pairedPrTab.id)
  await sendDelayedRestoreCapability(connection)
  await acknowledgeRestoredLink(connection, savedTerminal)
  updated.selectTab(idleTab.id)
  connection.chooseTerminal(manualTerminal)
  await setImmediate()
  await updated.toggleTether(pairedPrTab.id, true)
  updated.selectTab(idleTab.id)
  const deliverManualLinkActivation = updated.pauseAutomaticActivationEvent()

  connection.chooseTerminal(manualTerminal)
  await setImmediate()
  deliverManualLinkActivation()
  updated.selectTab(idleTab.id)

  // Act
  connection.chooseTerminal(savedTerminal)
  await setImmediate()

  // Assert
  assert.deepEqual(updated.activations, [
    [pairedPrTab.id, activateWithoutNavigating],
    [pairedPrTab.id, activateWithoutNavigating],
  ])
})

async function openFirefoxWithUnprovenUpdateSession() {
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const linkedTab = prTab(2, firstPr)
  const pausedTab = prTab(3, secondPr)
  const tabs = [idleTab, linkedTab, pausedTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
    browserSession: null,
    canRecheckBrowserSession: true,
  })
  const terminal = await original.pair(linkedTab.id)
  await original.pair(pausedTab.id, terminal)
  await original.toggleTether(pausedTab.id, false)
  const [outgoing] = original.connections

  return {
    original,
    outgoing,
    storage,
    tabValues,
    tabs,
    linkedTab,
    pausedTab,
    terminal,
  }
}

async function reportMissingBrowserSessionProof(connection) {
  connection.receive.emit("restore-ready", groupSelectionCapability, {
    canRecheckBrowserSession: true,
  })
  await setImmediate()
}

test("when Firefox session proof is delayed, the staged update saves and reloads only after proof", async () => {
  // Arrange
  const { original, outgoing, storage, linkedTab, pausedTab, terminal } =
    await openFirefoxWithUnprovenUpdateSession()
  const savedSnapshot = structuredClone(storage)

  // Act
  await original.requestUpdate(updatedVersion)
  await reportMissingBrowserSessionProof(outgoing)
  original.openPopup(linkedTab.id)
  await setImmediate()
  const reloadCountBeforeProof = original.reloads.length
  const storageBeforeProof = structuredClone(storage)
  const linksBeforeProof = linkIds(original, linkedTab.id)
  const tetherEnabledBeforeProof = original.getPopupState(pausedTab.id).tetherEnabled
  await sendDelayedRestoreCapability(outgoing)

  // Assert
  assert.equal(reloadCountBeforeProof, 0)
  assert.deepEqual(storageBeforeProof, savedSnapshot)
  assert.deepEqual(linksBeforeProof, [terminal])
  assert.equal(tetherEnabledBeforeProof, false)
  assert.equal(original.reloads.length, 1)
  assert.equal(original.reloads[0].liveTetherUpdateV1?.version, updatedVersion)
})

test("when the first Firefox session check lacks proof, two popup opens send one retry on the existing connection", async () => {
  // Arrange
  const { original, outgoing, linkedTab } = await openFirefoxWithUnprovenUpdateSession()
  const initialCheckBoundary = outgoing.sent.length
  await original.requestUpdate(updatedVersion)
  const initialCheckRequests = outgoing.sent.slice(initialCheckBoundary)
  await reportMissingBrowserSessionProof(outgoing)
  const retryBoundary = outgoing.sent.length

  // Act
  original.openPopup(linkedTab.id)
  original.openPopup(linkedTab.id)
  await setImmediate()

  // Assert
  assert.deepEqual(initialCheckRequests, [
    {
      type: "check-browser-session",
      id: groupSelectionCapability,
    },
  ])

  assert.deepEqual(original.connections, [outgoing])
  assert.deepEqual(outgoing.sent.slice(retryBoundary), [
    {
      type: "check-browser-session",
      id: groupSelectionCapability,
    },
  ])
})

test("when a popup retry proves the Firefox session, the updated add-on recovers its link and pause after restore proof", async () => {
  // Arrange
  const { original, outgoing, tabValues, tabs, linkedTab, pausedTab, terminal } =
    await openFirefoxWithUnprovenUpdateSession()
  await original.requestUpdate(updatedVersion)
  await reportMissingBrowserSessionProof(outgoing)
  original.openPopup(linkedTab.id)
  await setImmediate()
  await sendDelayedRestoreCapability(outgoing)
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage: original.reloads[0],
    tabValues,
  })
  const [incoming] = updated.connections
  const restoreRequests = incoming.sent.slice()
  const linksBeforeProof = linkIds(updated, linkedTab.id)

  // Act
  await acknowledgeRestoredLink(incoming, terminal)

  // Assert
  assert.deepEqual(restoreRequests, [
    {
      type: "restore",
      id: terminal,
    },
  ])
  assert.deepEqual(linksBeforeProof, [])
  assert.deepEqual(linkIds(updated, linkedTab.id), [terminal])
  assert.equal(updated.getPopupState(pausedTab.id).tetherEnabled, false)
})

test("when the helper cannot prove its Firefox session, a pause alone prevents reload without repeated rechecks", async () => {
  // Arrange
  const storage = {}
  const idleTab = prTab(1, nonPr)
  const pausedTab = prTab(2, firstPr)
  const tabs = [idleTab, pausedTab]
  const original = await openFirefox(tabs, {
    storage,
    browserSession: null,
    canRecheckBrowserSession: true,
  })
  await original.pair(pausedTab.id)
  await original.toggleTether(2, false)
  const [firstConnection] = original.connections
  firstConnection.onDisconnect.emit()
  await setImmediate()
  const savedSnapshot = structuredClone(storage)

  // Act
  await original.requestUpdate(updatedVersion)
  const [, outgoing] = original.connections
  outgoing.receive.emit("restore-ready", groupSelectionCapability, {
    canRecheckBrowserSession: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(outgoing.sent, [
    {
      type: "check-browser-session",
      id: groupSelectionCapability,
    },
  ])
  assert.deepEqual(original.reloads, [])
  assert.deepEqual(storage, savedSnapshot)
  assert.equal(original.getPopupState(2).tetherEnabled, false)
})

test("when there are no tethers or pauses, an update can reload without Firefox session proof", async () => {
  // Arrange
  const idleTab = prTab(1, nonPr)
  const tabs = [idleTab]
  const original = await openFirefox(tabs)

  // Act
  await original.requestUpdate(updatedVersion)

  // Assert
  assert.equal(original.reloads.length, 1)
  assert.equal(original.reloads[0].liveTetherUpdateV1.version, updatedVersion)
  assert.deepEqual(original.connections, [])
})

test("when the incoming helper initially lacks identity, later proof from the same Firefox restores the claimed link", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const linkedTab = prTab(2, firstPr)
  const tabs = [idleTab, linkedTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const terminal = await original.pair(2)
  await original.requestUpdate(updatedVersion)

  // Act
  const updated = await openFirefox(tabs, {
    storage: original.reloads[0],
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
    browserSession: null,
    canRecheckBrowserSession: true,
  })
  const [incoming] = updated.connections
  updated.advanceTime(30_000)
  await setImmediate()
  assert.deepEqual(incoming.sent, [
    {
      type: "check-browser-session",
      id: groupSelectionCapability,
    },
  ])
  incoming.receive.emit("restore-ready", groupSelectionCapability, {
    browserSession: "original-browser",
  })
  await setImmediate()
  incoming.receive.emit("restored", terminal, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(incoming.sent.slice(1), [
    {
      type: "restore",
      id: terminal,
    },
  ])
  assert.deepEqual(linkIds(updated, 2), [terminal])
})

test("when a previously unidentified incoming helper proves a different Firefox session, no link is restored", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const linkedTab = prTab(2, firstPr)
  const tabs = [idleTab, linkedTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  await original.pair(2)
  await original.requestUpdate(updatedVersion)

  // Act
  const updated = await openFirefox(tabs, {
    storage: original.reloads[0],
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
    browserSession: null,
    canRecheckBrowserSession: true,
  })
  const [incoming] = updated.connections
  updated.advanceTime(30_000)
  await setImmediate()
  incoming.receive.emit("restore-ready", groupSelectionCapability, {
    browserSession: "different-browser",
  })
  await setImmediate()

  // Assert
  assert.deepEqual(incoming.sent, [
    {
      type: "check-browser-session",
      id: groupSelectionCapability,
    },
  ])
  assert.deepEqual(linkIds(updated, 2), [])
})

async function openFirefoxWithUnavailableRestoreHost() {
  const { original, storage, tabValues, tabs, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const savedSnapshot = structuredClone(storage)
  delete savedSnapshot.liveTetherUpdateV1
  const nativeHost = {
    available: false,
  }
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    nativeHost,
  })
  return {
    updated,
    nativeHost,
    storage,
    savedSnapshot,
    tabValues,
    tabs,
    pairedPrTab,
    terminal,
  }
}

test("when the restore host is unavailable, disconnects, and then reconnects without proof, the saved graph stays intact", async () => {
  // Arrange
  const { updated, nativeHost, storage, savedSnapshot, pairedPrTab } = await openFirefoxWithUnavailableRestoreHost()

  // Act
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const storageWithHostUnavailable = structuredClone(storage)

  nativeHost.available = true
  const interruptedGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [interrupted] = updated.connections
  interrupted.onDisconnect.emit()
  await setImmediate()
  await interruptedGesture
  const storageAfterDisconnect = structuredClone(storage)

  updated.requestUpdate(laterVersion)
  await setImmediate()
  updated.advanceTime(30_000)
  await setImmediate()

  // Assert
  assert.deepEqual(storageWithHostUnavailable, savedSnapshot)
  assert.deepEqual(storageAfterDisconnect, savedSnapshot)
  assert.deepEqual(storage, savedSnapshot)
})

test("when a restore connection is interrupted, the staged update waits for proof from its replacement", async () => {
  // Arrange
  const { updated, nativeHost, pairedPrTab, terminal } = await openFirefoxWithUnavailableRestoreHost()

  // Act
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const reloadsWithHostUnavailable = updated.reloads.slice()

  nativeHost.available = true
  const interruptedGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [interrupted] = updated.connections
  interrupted.onDisconnect.emit()
  await setImmediate()
  await interruptedGesture
  const reloadsAfterDisconnect = updated.reloads.slice()

  updated.requestUpdate(laterVersion)
  await setImmediate()
  const healthy = updated.connections.at(-1)
  updated.advanceTime(30_000)
  await setImmediate()
  const reloadsWithoutProof = updated.reloads.slice()

  updated.requestUpdate(laterVersion)
  await setImmediate()
  await acknowledgeRestoredLink(healthy, terminal)

  // Assert
  assert.deepEqual(reloadsWithHostUnavailable, [])
  assert.deepEqual(reloadsAfterDisconnect, [])
  assert.deepEqual(reloadsWithoutProof, [])
  assert.equal(updated.reloads.length, 1)
})

test("when a popup retry loses its restore connection, the replacement proves the original link without pairing a duplicate", async () => {
  // Arrange
  const { updated, nativeHost, pairedPrTab, terminal } = await openFirefoxWithUnavailableRestoreHost()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const connectionsWithHostUnavailable = updated.connections.slice()

  // Act
  nativeHost.available = true
  const interruptedGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [interrupted] = updated.connections
  const commandsBeforeDisconnect = interrupted.sent.slice()
  interrupted.onDisconnect.emit()
  await setImmediate()
  const pairingAccepted = await interruptedGesture

  updated.requestUpdate(laterVersion)
  await setImmediate()
  const healthy = updated.connections.at(-1)
  updated.advanceTime(30_000)
  await setImmediate()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  await acknowledgeRestoredLink(healthy, terminal)

  // Assert
  assert.deepEqual(connectionsWithHostUnavailable, [])
  assert.deepEqual(commandsBeforeDisconnect, [
    {
      type: "restore",
      id: terminal,
    },
  ])
  assert.equal(pairingAccepted, false)
  assert.notEqual(healthy, interrupted)
  assert.deepEqual(linkIds(updated, pairedPrTab.id), [terminal])
})

test("when an interrupted restore recovers and a second update reloads, choosing the original terminal still activates its tab", async () => {
  // Arrange
  const { updated, nativeHost, tabs, tabValues, pairedPrTab, terminal } = await openFirefoxWithUnavailableRestoreHost()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  nativeHost.available = true
  const interruptedGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [interrupted] = updated.connections
  interrupted.onDisconnect.emit()
  await setImmediate()
  await interruptedGesture

  updated.requestUpdate(laterVersion)
  await setImmediate()
  const healthy = updated.connections.at(-1)
  updated.advanceTime(30_000)
  await setImmediate()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  await acknowledgeRestoredLink(healthy, terminal)
  const [reloadSnapshot] = updated.reloads
  const reloaded = await openFirefoxAfterUpdate(tabs, {
    storage: reloadSnapshot,
    tabValues,
    previousVersion: updatedVersion,
    version: laterVersion,
  })
  const [reconnected] = reloaded.connections
  await acknowledgeRestoredLink(reconnected, terminal)

  // Act
  reconnected.chooseTerminal(terminal)
  await setImmediate()

  // Assert
  assert.deepEqual(reloaded.activations, [[pairedPrTab.id, activateWithoutNavigating]])
})

test("when an update arrives during an unlink, the add-on waits to reload and does not restore the removed link", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const unlinkingPrTab = prTab(2, firstPr)
  const survivingPrTab = prTab(3, secondPr)
  const tabs = [idleTab, unlinkingPrTab, survivingPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const shared = await original.pair(2)
  await original.pair(3, shared)
  const finishWrite = original.pauseStorageWrite()
  const unlink = original.unpair(2, shared)
  await setImmediate()

  // Act
  original.requestUpdate(updatedVersion)
  await setImmediate()
  const reloadsBeforeUnlink = original.reloads.length
  finishWrite()
  await unlink
  await setImmediate()
  const reloadsAfterUnlink = original.reloads.length

  const updated = await openFirefox(tabs, {
    storage: original.reloads[0],
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  updated.connections[0].receive.emit("restored", shared, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  assert.equal(reloadsBeforeUnlink, 0)
  assert.equal(reloadsAfterUnlink, 1)
  assert.deepEqual(linkIds(updated, 2), [])
  assert.deepEqual(linkIds(updated, 3), [shared])
})

async function openFirefoxWithSharedLinkForUpdate() {
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const unlinkingPrTab = prTab(2, firstPr)
  const survivingPrTab = prTab(3, secondPr)
  const tabs = [idleTab, unlinkingPrTab, survivingPrTab]
  const original = await openFirefox(tabs, {
    tabValues,
  })
  const shared = await original.pair(unlinkingPrTab.id)
  await original.pair(survivingPrTab.id, shared)
  return {
    original,
    tabs,
    tabValues,
    unlinkingPrTab,
    survivingPrTab,
    shared,
  }
}

test("when saving a shared unlink fails, Firefox delays the update until storage recovers", async () => {
  // Arrange
  const { original, unlinkingPrTab, shared } = await openFirefoxWithSharedLinkForUpdate()
  const restoreStorageWrites = original.rejectStorageWrites()

  // Act: retry the update after storage recovers, without unlinking again.
  const unlinkResult = await original.unpair(unlinkingPrTab.id, shared)
  await original.requestUpdate(updatedVersion)
  const reloadsDuringFailure = original.reloads.length
  restoreStorageWrites()
  await original.requestUpdate(updatedVersion)

  // Assert
  assert.equal(unlinkResult, false)
  assert.equal(reloadsDuringFailure, 0)
  assert.equal(original.reloads.length, 1)
})

test("when an update retries saving a shared unlink, only the surviving PR tab keeps the link", async () => {
  // Arrange
  const { original, tabs, tabValues, unlinkingPrTab, survivingPrTab, shared } =
    await openFirefoxWithSharedLinkForUpdate()
  const restoreStorageWrites = original.rejectStorageWrites()
  await original.unpair(unlinkingPrTab.id, shared)
  await original.requestUpdate(updatedVersion)
  restoreStorageWrites()

  // Act
  await original.requestUpdate(updatedVersion)
  const [reloadSnapshot] = original.reloads
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage: reloadSnapshot,
    tabValues,
  })
  const [connection] = updated.connections
  await acknowledgeRestoredLink(connection, shared)

  // Assert
  assert.deepEqual(linkIds(updated, unlinkingPrTab.id), [])
  assert.deepEqual(linkIds(updated, survivingPrTab.id), [shared])
})

test("when an update retries saving a shared unlink, choosing the terminal activates the surviving PR tab", async () => {
  // Arrange
  const { original, tabs, tabValues, unlinkingPrTab, survivingPrTab, shared } =
    await openFirefoxWithSharedLinkForUpdate()
  const restoreStorageWrites = original.rejectStorageWrites()
  await original.unpair(unlinkingPrTab.id, shared)
  await original.requestUpdate(updatedVersion)
  restoreStorageWrites()
  await original.requestUpdate(updatedVersion)
  const [reloadSnapshot] = original.reloads
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage: reloadSnapshot,
    tabValues,
  })
  const [connection] = updated.connections
  await acknowledgeRestoredLink(connection, shared)

  // Act
  connection.chooseTerminal(shared)
  await setImmediate()

  // Assert
  assert.deepEqual(updated.activations, [[survivingPrTab.id, activateWithoutNavigating]])
})

test("when saving a live tab marker fails, the add-on waits to update until it can preserve both links", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const pairedPrTab = prTab(2, firstPr)
  const unmarkedPrTab = prTab(3, secondPr)
  const tabs = [idleTab, pairedPrTab, unmarkedPrTab]
  const original = await openFirefox(tabs, {
    storage,
    tabValues,
  })
  const shared = await original.pair(2)
  const savedSnapshot = structuredClone(storage)
  const allowTabValueWrites = original.rejectTabValueWrites(3)

  // Act while Firefox cannot save the marker.
  await original.pair(3, shared)
  original.requestUpdate(updatedVersion)
  await setImmediate()

  // Assert that the failure preserves the live link and previously saved graph.
  assert.deepEqual(linkIds(original, 3), [shared])
  assert.deepEqual(storage, savedSnapshot)
  assert.deepEqual(original.reloads, [])

  // Act after Firefox can save the marker again, without pairing again.
  allowTabValueWrites()
  original.requestUpdate(updatedVersion)
  await setImmediate()
  assert.equal(original.reloads.length, 1)
  const updated = await openFirefox(tabs, {
    storage: original.reloads[0],
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  const [connection] = updated.connections
  connection.receive.emit("restored", shared, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(linkIds(updated, 2), [shared])
  assert.deepEqual(linkIds(updated, 3), [shared])
})

test("when a tab closes before its marker is saved, the add-on updates with the surviving link", async () => {
  // Arrange
  const tabValues = new Map()
  const idleTab = prTab(1, nonPr)
  const survivingPrTab = prTab(2, firstPr)
  const survivingTabs = [idleTab, survivingPrTab]
  const closingPrTab = prTab(3, secondPr)
  const original = await openFirefox([...survivingTabs, closingPrTab], {
    tabValues,
  })
  const survivingTerminal = await original.pair(2)
  const finishTabValueWrite = original.pauseTabValueWrite(3)
  await original.pair(3)
  original.selectTab(1)

  // Act before Firefox delivers the removal event.
  const reportTabRemoval = original.close(3, {
    deferEvent: true,
  })
  finishTabValueWrite()
  original.requestUpdate(updatedVersion)
  await setImmediate()

  // Assert that an actually closed tab does not block the update.
  assert.equal(original.reloads.length, 1)

  // Act on the snapshot from before the removal event.
  reportTabRemoval()
  const updated = await openFirefox(survivingTabs, {
    storage: original.reloads[0],
    tabValues,
    installReason: "update",
    previousVersion: manifest.version,
    version: updatedVersion,
  })
  const [connection] = updated.connections
  const restoreCommands = connection.sent.slice()
  connection.receive.emit("restored", survivingTerminal, {
    reverse: true,
  })
  await setImmediate()

  // Assert
  assert.deepEqual(restoreCommands, [
    {
      type: "restore",
      id: survivingTerminal,
    },
  ])
  assert.deepEqual(linkIds(updated, 2), [survivingTerminal])
})

test("when a paused tab closes during reload, the add-on restores only the surviving link", async () => {
  // Arrange
  const storage = {}
  const tabValues = new Map()
  const reloadEntered = Promise.withResolvers()
  const heldReload = Promise.withResolvers()
  const idleTab = prTab(1, nonPr)
  const survivingPrTab = prTab(2, firstPr)
  const closingPrTab = prTab(3, secondPr)
  const survivingTabs = [idleTab, survivingPrTab]
  const original = await openFirefox([...survivingTabs, closingPrTab], {
    storage,
    tabValues,
    pauseReload(preparedStorage) {
      reloadEntered.resolve(preparedStorage)
      return heldReload.promise
    },
  })
  const survivingTerminal = await original.pair(survivingPrTab.id)
  const closingTerminal = await original.pair(closingPrTab.id)
  await original.toggleTether(closingPrTab.id, false)
  original.selectTab(idleTab.id)

  // Act
  const preparedStorage = await Promise.race([
    reloadEntered.promise,
    original.requestUpdate(updatedVersion),
  ])
  assert.ok(preparedStorage, "runtime.reload must start before the paused tab closes")
  const { liveTetherUpdateV1: ticket, liveTethersV1: graph } = preparedStorage
  assert.ok(ticket?.id, "the handoff ticket must be durable at reload entry")
  assert.equal(ticket.previousVersion, manifest.version)
  assert.equal(ticket.version, updatedVersion)
  assert.equal(ticket.id, graph.updateId)
  const closingRecord = graph.tabs.find(({ tabId }) => tabId === closingPrTab.id)
  assert.equal(closingRecord?.isDisabled, true)
  assert.deepEqual(closingRecord.manualLinks.map(({ id }) => id), [closingTerminal])

  original.close(closingPrTab.id)
  await setImmediate()
  heldReload.resolve()
  await setImmediate()
  const updated = await openFirefoxAfterUpdate(survivingTabs, {
    storage: original.reloads[0],
    tabValues,
  })
  const [connection] = updated.connections
  assert.ok(connection, "the incoming add-on should connect to restore the surviving link")

  const restoreCommands = connection.sent.slice()
  await acknowledgeRestoredLink(connection, survivingTerminal)

  // Assert
  assert.deepEqual(restoreCommands, [
    {
      type: "restore",
      id: survivingTerminal,
    },
  ])
  assert.deepEqual(linkIds(updated, survivingPrTab.id), [survivingTerminal])
})

test("when Firefox rejects a staged update's handoff write, the add-on waits to reload until a retry succeeds", async () => {
  // Arrange
  const { original } = await openPairedFirefoxForUpdate()
  const allowHandoffWrite = original.rejectStorageWrites("liveTetherUpdateV1")

  // Act
  await original.requestUpdate(updatedVersion)
  const reloadsDuringFailure = original.reloads.slice()
  allowHandoffWrite()
  await original.requestUpdate(updatedVersion)

  // Assert
  assert.deepEqual(reloadsDuringFailure, [])
  assert.equal(original.reloads.length, 1)
})

test("when Firefox rejects a staged update's handoff write, it leaves the saved graph untouched", async () => {
  // Arrange
  const { original, storage } = await openPairedFirefoxForUpdate()
  const savedSnapshot = structuredClone(storage)
  original.rejectStorageWrites("liveTetherUpdateV1")

  // Act
  await original.requestUpdate(updatedVersion)

  // Assert
  assert.deepEqual(storage, savedSnapshot)
})

test("when Firefox rejects a staged update's handoff write, the active link stays visible", async () => {
  // Arrange
  const { original, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  original.rejectStorageWrites("liveTetherUpdateV1")

  // Act
  await original.requestUpdate(updatedVersion)

  // Assert
  assert.deepEqual(linkIds(original, pairedPrTab.id), [terminal])
})

test("when the rejected handoff write succeeds on retry, Firefox restores the original terminal without re-pairing", async () => {
  // Arrange
  const { original, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  const allowHandoffWrite = original.rejectStorageWrites("liveTetherUpdateV1")
  await original.requestUpdate(updatedVersion)
  allowHandoffWrite()
  await original.requestUpdate(updatedVersion)
  const [reloadSnapshot] = original.reloads
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage: reloadSnapshot,
    tabValues,
  })
  const [connection] = updated.connections
  const restoreCommands = connection.sent.slice()

  // Act
  await acknowledgeRestoredLink(connection, terminal)

  // Assert
  assert.deepEqual(restoreCommands, [
    {
      type: "restore",
      id: terminal,
    },
  ])
  assert.deepEqual(linkIds(updated, pairedPrTab.id), [terminal])
})

test("when Firefox restores the link after retrying a rejected handoff write, it does not activate the tab", async () => {
  // Arrange
  const { original, tabs, tabValues, terminal } = await openPairedFirefoxForUpdate()
  const allowHandoffWrite = original.rejectStorageWrites("liveTetherUpdateV1")
  await original.requestUpdate(updatedVersion)
  allowHandoffWrite()
  await original.requestUpdate(updatedVersion)
  const [reloadSnapshot] = original.reloads
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage: reloadSnapshot,
    tabValues,
  })
  const [connection] = updated.connections

  // Act
  await acknowledgeRestoredLink(connection, terminal)

  // Assert
  assert.deepEqual(updated.activations, [])
})

test("when Firefox retries a rejected handoff claim, the handoff remains intact until its removal completes", async () => {
  // Arrange
  const { original, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const [storage] = original.reloads
  const savedSnapshot = structuredClone(storage)
  const failedStorageRemovals = new Set(["liveTetherUpdateV1"])
  const delayedHandoffRemoval = Promise.withResolvers()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageRemovals,
    pausedStorageRemoval: delayedHandoffRemoval.promise,
  })
  const rejectedRemovals = updated.storageRemovals.slice()
  const storageAfterRejection = structuredClone(storage)

  // Act
  failedStorageRemovals.clear()
  const retryGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const pendingRemovals = updated.storageRemovals.slice()
  const storageWhilePending = structuredClone(storage)
  delayedHandoffRemoval.resolve()
  await setImmediate()
  const handoffStillStored = Object.hasOwn(storage, "liveTetherUpdateV1")
  const [connection] = updated.connections
  await acknowledgeRestoredLink(connection, terminal)
  await retryGesture

  // Assert
  assert.deepEqual(rejectedRemovals, ["liveTetherUpdateV1"])
  assert.deepEqual(storageAfterRejection, savedSnapshot)
  assert.deepEqual(pendingRemovals, ["liveTetherUpdateV1", "liveTetherUpdateV1"])
  assert.deepEqual(storageWhilePending, savedSnapshot)
  assert.equal(handoffStillStored, false)
})

test("when the handoff removal fails and then stays pending, Firefox waits before asking the helper for proof", async () => {
  // Arrange
  const { original, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const [storage] = original.reloads
  const failedStorageRemovals = new Set(["liveTetherUpdateV1"])
  const delayedHandoffRemoval = Promise.withResolvers()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageRemovals,
    pausedStorageRemoval: delayedHandoffRemoval.promise,
  })
  const connectionsAfterRejection = updated.connections.slice()

  // Act
  failedStorageRemovals.clear()
  const retryGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const connectionsWhilePending = updated.connections.slice()
  delayedHandoffRemoval.resolve()
  await setImmediate()
  const [connection] = updated.connections
  const restoreCommands = connection.sent.slice()
  await acknowledgeRestoredLink(connection, terminal)
  await retryGesture

  // Assert
  assert.deepEqual(connectionsAfterRejection, [])
  assert.deepEqual(connectionsWhilePending, [])
  assert.deepEqual(restoreCommands, [
    {
      type: "restore",
      id: terminal,
    },
  ])
})

test("when Firefox finally claims a rejected handoff, the popup shows the original link only after native proof", async () => {
  // Arrange
  const { original, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const [storage] = original.reloads
  const failedStorageRemovals = new Set(["liveTetherUpdateV1"])
  const delayedHandoffRemoval = Promise.withResolvers()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageRemovals,
    pausedStorageRemoval: delayedHandoffRemoval.promise,
  })
  const linksAfterRejection = linkIds(updated, pairedPrTab.id)
  failedStorageRemovals.clear()
  const retryGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  delayedHandoffRemoval.resolve()
  await setImmediate()
  const [connection] = updated.connections
  const linksBeforeProof = linkIds(updated, pairedPrTab.id)

  // Act
  connection.receive.emit("restored", terminal, {
    reverse: true,
  })
  const pairingAccepted = await retryGesture

  // Assert
  assert.deepEqual(linksAfterRejection, [])
  assert.deepEqual(linksBeforeProof, [])
  assert.equal(pairingAccepted, false)
  assert.deepEqual(linkIds(updated, pairedPrTab.id), [terminal])
})

test("when the graph read fails and then the tab marker read fails, Firefox does not overwrite the saved graph", async () => {
  // Arrange
  const { original, storage, tabs, tabValues, pairedPrTab } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const savedSnapshot = structuredClone(storage)
  const failedStorageReads = new Set(["liveTethersV1"])
  const failedTabValueReads = new Set()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageReads,
    failedTabValueReads,
  })
  const snapshotAfterFailedRestore = structuredClone(storage)
  const claimedSnapshot = structuredClone(savedSnapshot)
  delete claimedSnapshot.liveTetherUpdateV1

  // Act
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const snapshotAfterFailedUpdate = structuredClone(storage)
  failedTabValueReads.add(pairedPrTab.id)
  failedStorageReads.clear()
  updated.requestUpdate(laterVersion)
  await setImmediate()

  // Assert
  assert.deepEqual(snapshotAfterFailedRestore, savedSnapshot)
  assert.deepEqual(snapshotAfterFailedUpdate, savedSnapshot)
  assert.deepEqual(storage, claimedSnapshot)
})

test("when graph and marker reads fail, the staged update waits for a new request after native proof", async () => {
  // Arrange
  const { original, storage, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const failedStorageReads = new Set(["liveTethersV1"])
  const failedTabValueReads = new Set()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageReads,
    failedTabValueReads,
  })

  // Act
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const reloadsWithUnreadableGraph = updated.reloads.slice()
  failedTabValueReads.add(pairedPrTab.id)
  failedStorageReads.clear()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const reloadsWithUnreadableMarker = updated.reloads.slice()

  failedStorageReads.add("liveTethersV1")
  storage.liveTethersV1 = {
    tabs: [],
    groups: [],
  }
  failedTabValueReads.clear()
  const retryGesture = updated.act(pairedPrTab.id, "pair")
  const concurrentGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [connection] = updated.connections
  const reloadsBeforeProof = updated.reloads.length
  await acknowledgeRestoredLink(connection, terminal)
  await retryGesture
  await concurrentGesture
  const reloadsAfterProof = updated.reloads.slice()

  updated.requestUpdate(laterVersion)
  await setImmediate()

  // Assert
  assert.deepEqual(reloadsWithUnreadableGraph, [])
  assert.deepEqual(reloadsWithUnreadableMarker, [])
  assert.equal(reloadsBeforeProof, 0)
  assert.deepEqual(reloadsAfterProof, [])
  assert.equal(updated.reloads.length, 1)
})

test("when concurrent popup gestures retry failed graph and marker reads, only one native proof request is sent", async () => {
  // Arrange
  const { original, storage, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const failedStorageReads = new Set(["liveTethersV1"])
  const failedTabValueReads = new Set()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageReads,
    failedTabValueReads,
  })
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const connectionsWithUnreadableGraph = updated.connections.slice()
  failedTabValueReads.add(pairedPrTab.id)
  failedStorageReads.clear()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const connectionsWithUnreadableMarker = updated.connections.slice()
  failedStorageReads.add("liveTethersV1")
  storage.liveTethersV1 = {
    tabs: [],
    groups: [],
  }
  failedTabValueReads.clear()

  // Act
  const retryGesture = updated.act(pairedPrTab.id, "pair")
  const concurrentGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [connection] = updated.connections
  await acknowledgeRestoredLink(connection, terminal)

  // Assert
  assert.deepEqual(connectionsWithUnreadableGraph, [])
  assert.deepEqual(connectionsWithUnreadableMarker, [])
  assert.equal(await retryGesture, false)
  assert.equal(await concurrentGesture, false)
  assert.equal(updated.connections.length, 1)
  assert.deepEqual(connection.sent, [
    {
      type: "restore",
      id: terminal,
    },
  ])
})

test("when native proof completes recovery from failed graph and marker reads, the popup shows the original link", async () => {
  // Arrange
  const { original, storage, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const failedStorageReads = new Set(["liveTethersV1"])
  const failedTabValueReads = new Set()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageReads,
    failedTabValueReads,
  })
  updated.requestUpdate(laterVersion)
  await setImmediate()
  failedTabValueReads.add(pairedPrTab.id)
  failedStorageReads.clear()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  failedStorageReads.add("liveTethersV1")
  storage.liveTethersV1 = {
    tabs: [],
    groups: [],
  }
  failedTabValueReads.clear()
  const retryGesture = updated.act(pairedPrTab.id, "pair")
  const concurrentGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [connection] = updated.connections
  const linksBeforeProof = linkIds(updated, pairedPrTab.id)

  // Act
  await acknowledgeRestoredLink(connection, terminal)
  await retryGesture
  await concurrentGesture

  // Assert
  assert.deepEqual(linksBeforeProof, [])
  assert.deepEqual(linkIds(updated, pairedPrTab.id), [terminal])
})

test("when a second update reloads after failed graph and marker reads recover, the original terminal still routes to its tab", async () => {
  // Arrange
  const { original, storage, tabs, tabValues, pairedPrTab, terminal } = await openPairedFirefoxForUpdate()
  await original.requestUpdate(updatedVersion)
  const failedStorageReads = new Set(["liveTethersV1"])
  const failedTabValueReads = new Set()
  const updated = await openFirefoxAfterUpdate(tabs, {
    storage,
    tabValues,
    failedStorageReads,
    failedTabValueReads,
  })
  updated.requestUpdate(laterVersion)
  await setImmediate()
  failedTabValueReads.add(pairedPrTab.id)
  failedStorageReads.clear()
  updated.requestUpdate(laterVersion)
  await setImmediate()
  failedStorageReads.add("liveTethersV1")
  storage.liveTethersV1 = {
    tabs: [],
    groups: [],
  }
  failedTabValueReads.clear()
  const retryGesture = updated.act(pairedPrTab.id, "pair")
  const concurrentGesture = updated.act(pairedPrTab.id, "pair")
  await setImmediate()
  const [connection] = updated.connections
  await acknowledgeRestoredLink(connection, terminal)
  await retryGesture
  await concurrentGesture
  updated.requestUpdate(laterVersion)
  await setImmediate()
  const [reloadSnapshot] = updated.reloads
  const reloaded = await openFirefoxAfterUpdate(tabs, {
    storage: reloadSnapshot,
    tabValues,
    previousVersion: updatedVersion,
    version: laterVersion,
  })
  const [reconnected] = reloaded.connections
  await acknowledgeRestoredLink(reconnected, terminal)

  // Act
  reconnected.chooseTerminal(terminal)
  await setImmediate()

  // Assert
  assert.deepEqual(reloaded.activations, [[pairedPrTab.id, activateWithoutNavigating]])
})

function challengeVisit(connection, { id, head, visit }) {
  connection.receive.emit("confirm", id, {
    head,
    visit,
  })
}

async function completeNaturalPairing(connection, visit) {
  challengeVisit(connection, visit)
  await setImmediate()
  connection.receive.emit("paired", visit.id, {
    visit: visit.visit,
  })
  await setImmediate()
}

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
  executeScript,
  sendError,
  nativeHost,
  idPrefix = "pair",
  storage = {},
  failedStorageReads = new Set(),
  failedStorageRemovals = new Set(),
  pausedStorageRemoval,
  pauseReload,
  failedTabValueReads,
  pausedTabValueReads,
  fetchPullRequest,
  supportsLearning = true,
  supportsSharedArming = true,
  supportsRestore = true,
  browserSession = "original-browser",
  canRecheckBrowserSession = false,
  tabValues = new Map(),
  firefoxStartup = false,
  deferInitialWindowFocus = false,
  installReason,
  previousVersion,
  version = manifest.version,
} = {}) {
  const tabs = new Map(tabList.map((tab) => [tab.id, tab]))
  const titles = new Map()
  const badges = new Map()
  const activations = []
  const connections = []
  const pausedLookups = new Map()
  let pausedGithubQuery
  const inaccessiblePrivateWindows = new Set()
  const pendingTimers = new Map()
  const reloads = []
  const storageWrites = []
  const storageRemovals = []
  const failedStorageWrites = new Set()
  let pausedStorageWrite
  let rejectAllStorageWrites = false
  const pausedTabValueWrites = new Map()
  const failedTabValueWrites = new Set()
  const requests = []
  const onPermissionAdded = extensionEvent()
  const onPermissionRemoved = extensionEvent()
  let hasNaturalPairingPermission = true
  let elapsedMs = 0
  let uuidCount = 0
  let focusedWindowId
  let lastFocusedWindowId
  let pendingAutomaticEvents = null

  const onCreated = extensionEvent()
  const onUpdated = extensionEvent()
  const onDetached = extensionEvent()
  const onRemoved = extensionEvent()
  const onAttached = extensionEvent()
  const onActivated = extensionEvent()
  const onFocusChanged = extensionEvent()
  const onStartup = extensionEvent()
  const onInstalled = extensionEvent()
  const onUpdateAvailable = extensionEvent()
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
      onStartup,
      onInstalled,
      onUpdateAvailable,
      getManifest() {
        return {
          version,
        }
      },
      async reload() {
        if (pauseReload) await pauseReload(structuredClone(storage))
        reloads.push(structuredClone(storage))
      },
      connectNative(name) {
        if (nativeHost?.available === false) throw new Error("Native host unavailable")

        const onMessage = extensionEvent()
        const onDisconnect = extensionEvent()
        const sent = []
        connections.push({
          name,
          sent,
          onDisconnect,
          chooseTerminal(id) {
            focusWindow(-1)
            onMessage.emit({
              type: "selected",
              id,
            })
          },
          receive: {
            emit(type, id, fields = {}) {
              onMessage.emit({
                type,
                id,
                ...fields,
              })
            },
          },
        })
        if (supportsSharedArming) {
          queueMicrotask(() => onMessage.emit({
            type: "arm-shared-ready",
            id: groupSelectionCapability,
          }))
        }
        if (supportsRestore) {
          queueMicrotask(() => onMessage.emit({
            type: "restore-ready",
            id: groupSelectionCapability,
            browserSession,
            canRecheckBrowserSession,
          }))
        }
        return {
          onMessage,
          onDisconnect,
          postMessage(message) {
            if (sendError) throw sendError

            sent.push(structuredClone(message))
            if (supportsLearning && message.type === "observe") {
              Promise.resolve().then(() => {
                onMessage.emit({
                  type: "learning-ready",
                  id: message.id,
                })
              })
            }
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
        async get(keys) {
          const results = {}
          for (const key of [keys].flat()) {
            if (failedStorageReads.has(key)) throw new Error("Storage read failed")

            results[key] = structuredClone(storage[key])
          }
          return results
        },
        async set(values) {
          const keys = Object.keys(values)
          storageWrites.push(keys)
          await pausedStorageWrite
          if (rejectAllStorageWrites || keys.some((key) => failedStorageWrites.has(key))) {
            throw new Error("Storage write failed")
          }

          Object.assign(storage, structuredClone(values))
        },
        async remove(keys) {
          storageRemovals.push(structuredClone(keys))
          const storageKeys = [keys].flat()
          if (storageKeys.some((key) => failedStorageRemovals.has(key))) {
            throw new Error("Storage removal failed")
          }

          if (pausedStorageRemoval) await pausedStorageRemoval

          for (const key of storageKeys) delete storage[key]
        },
      },
    },
    sessions: {
      async setTabValue(tabId, key, value) {
        await pausedTabValueWrites.get(tabId)
        if (failedTabValueWrites.has(tabId)) throw new Error("Tab value write failed")

        const tab = tabs.get(tabId)
        if (!tab || tab.incognito) throw new Error("Invalid tab")

        let values = tabValues.get(tabId)
        if (!values) {
          values = new Map()
          tabValues.set(tabId, values)
        }
        values.set(key, structuredClone(value))
      },
      async getTabValue(tabId, key) {
        const pausedRead = pausedTabValueReads?.get(tabId)
        if (pausedRead) await pausedRead

        if (failedTabValueReads?.has(tabId)) throw new Error("Tab value read failed")
        return tabValues.get(tabId)?.get(key)
      },
    },
    windows: {
      onFocusChanged,
      async get(windowId) {
        return {
          focused: windowId === focusedWindowId,
        }
      },
      async getLastFocused({ populate }) {
        if (inaccessiblePrivateWindows.has(lastFocusedWindowId)) {
          throw new Error("Invalid window")
        }

        const window = {
          id: lastFocusedWindowId,
          focused: lastFocusedWindowId === focusedWindowId,
        }
        if (populate) {
          window.tabs = [...tabs.values()]
            .filter((tab) => tab.windowId === lastFocusedWindowId)
            .map((tab) => ({
              ...tab,
            }))
        }
        return window
      },
    },
    tabs: {
      executeScript,
      onUpdated,
      onDetached,
      onAttached,
      onCreated,
      onActivated,
      onRemoved,
      async query({ url, active, lastFocusedWindow, windowId }) {
        if (url) {
          if (pausedGithubQuery) {
            pausedGithubQuery.onStart()
            await pausedGithubQuery.promise
          }
          const prefix = url.slice(0, -1)
          return [...tabs.values()].filter((tab) => tab.url?.startsWith(prefix)).map((tab) => ({ ...tab }))
        }

        return [...tabs.values()].filter((tab) => {
          if (active && !tab.active) return false
          if (lastFocusedWindow && tab.windowId !== focusedWindowId) return false
          if (windowId !== undefined && tab.windowId !== windowId) {
            return false
          }

          return true
        }).map((tab) => ({
          ...tab,
        }))
      },
      async get(tabId) {
        const pause = pausedLookups.get(tabId)
        pause?.onStart?.()
        await pause?.promise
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
      randomUUID: () => `${idPrefix}-${++uuidCount}`,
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
  createContext(background)

  for (const script of backgroundScripts) {
    script.runInContext(background)
  }

  if (firefoxStartup) onStartup.emit()
  if (installReason) {
    onInstalled.emit({
      reason: installReason,
      previousVersion,
    })
  }
  const [initialTab] = tabList
  if (deferInitialWindowFocus) {
    focusedWindowId = initialTab.windowId
    lastFocusedWindowId = initialTab.windowId
    activateTab(initialTab.id)
  } else {
    selectTab(initialTab.id)
  }
  await setImmediate()

  function focusWindow(windowId) {
    if (focusedWindowId !== windowId) {
      focusedWindowId = windowId
      if (windowId >= 0) lastFocusedWindowId = windowId
      if (inaccessiblePrivateWindows.has(windowId)) {
        onFocusChanged.emit(-1)
      } else {
        onFocusChanged.emit(windowId)
      }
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
      if (pendingAutomaticEvents) {
        pendingAutomaticEvents.push(activation)
        return
      }
      setImmediate().then(() => onActivated.emit(activation))
    } else {
      onActivated.emit(activation)
    }
  }

  function act(tabId, expectedAction) {
    selectTab(tabId)
    const { actionToken } = openPopup(tabId)
    return background.runPairingAction(tabId, expectedAction, actionToken)
  }

  function openPopup(tabId) {
    return background.refreshPopupTab(tabs.get(tabId))
  }

  return {
    tabs,
    titles,
    badges,
    activations,
    get focusedWindowId() {
      return focusedWindowId
    },
    connections,
    requests,
    reloads,
    storageWrites,
    storageRemovals,
    requestUpdate(version) {
      onUpdateAvailable.emit({
        version,
      })
      return setImmediate()
    },
    pauseStorageWrite() {
      let resolve
      pausedStorageWrite = new Promise((done) => {
        resolve = done
      })
      return () => {
        pausedStorageWrite = null
        resolve()
      }
    },
    rejectStorageWrites(key) {
      if (key) {
        failedStorageWrites.add(key)
        return () => failedStorageWrites.delete(key)
      }

      rejectAllStorageWrites = true
      return () => {
        rejectAllStorageWrites = false
      }
    },
    pauseTabValueWrite(tabId) {
      let resolve
      pausedTabValueWrites.set(tabId, new Promise((done) => {
        resolve = done
      }))
      return () => {
        pausedTabValueWrites.delete(tabId)
        resolve()
      }
    },
    rejectTabValueWrites(tabId) {
      failedTabValueWrites.add(tabId)
      return () => {
        failedTabValueWrites.delete(tabId)
      }
    },
    focusWindow,
    reportInitialWindowFocus() {
      onFocusChanged.emit(initialTab.windowId)
    },
    focusPrivateWindowWithoutAccess(windowId) {
      inaccessiblePrivateWindows.add(windowId)
      focusWindow(windowId)
    },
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
    acceptReviewSuggestion: background.acceptReviewSuggestion,
    checkIssueSuggestion: background.checkIssueSuggestion,
    acceptIssueSuggestion: background.acceptIssueSuggestion,
    openPopup,
    runPairingAction: background.runPairingAction,
    removeTerminalLink: background.removeTerminalLink,
    setTetherEnabled: background.setTetherEnabled,
    enableDebugLogging: background.enableDebugLogging,
    disableDebugLogging: background.disableDebugLogging,
    selectTab,
    activateTab,
    toggleTether(tabId, enabled) {
      selectTab(tabId)
      const { actionToken } = background.getPopupState(tabId)
      return background.setTetherEnabled(tabId, enabled, actionToken)
    },
    toggleLink(tabId, id, options) {
      selectTab(tabId)
      const { actionToken } = background.getPopupState(tabId)
      return background.setTerminalLinkEnabled(tabId, id, actionToken, options)
    },
    act,
    async pair(tabId, existing) {
      const { action } = openPopup(tabId)
      const previousConnection = connections.at(-1)
      const previousMessageCount = previousConnection?.sent.length ?? 0
      const accepted = await act(tabId, action)
      if (!accepted) throw new Error(`Pairing action was rejected for test tab ${tabId}`)
      const connection = connections.at(-1)
      let firstNewMessage = 0
      if (connection === previousConnection) firstNewMessage = previousMessageCount

      const arm = connection.sent.findLast(({ type }, index) => index >= firstNewMessage && type === "arm-shared")
      if (!arm) throw new Error(`No arm-shared request sent for test tab ${tabId}`)

      const { id } = arm
      if (existing) {
        connection.receive.emit("paired-existing", id, {
          existing,
        })
      } else {
        connection.receive.emit("paired", id)
      }
      await setImmediate()
      return existing ?? id
    },
    async learn(tabId) {
      await background.setNaturalPairingEnabled(true, Promise.resolve(true))
      // Select a different tab first so even an initially active PR emits a fresh activation.
      const otherTab = [...tabs.values()].find((tab) => tab.id !== tabId)
      selectTab(otherTab.id)
      await setImmediate()
      selectTab(tabId)
      await setImmediate()
      const connection = connections.at(-1)
      const visit = connection.sent.at(-1)
      await completeNaturalPairing(connection, visit)
      return visit.id
    },
    unpair(tabId, id) {
      selectTab(tabId)
      const { actionToken } = background.getPopupState(tabId)
      return background.removeTerminalLink(tabId, id, actionToken)
    },
    openTab(tab, openerTabId) {
      tab.openerTabId = openerTabId
      tabs.set(tab.id, tab)
      onCreated.emit(tab)
    },
    pauseAutomaticActivationEvent() {
      pendingAutomaticEvents = []
      return () => {
        const events = pendingAutomaticEvents
        pendingAutomaticEvents = null
        for (const activation of events) {
          onActivated.emit(activation)
        }
      }
    },
    navigate(tabId, url) {
      const tab = tabs.get(tabId)
      tab.url = url
      onUpdated.emit(tabId, {
        url,
      }, tab)
    },
    completeNavigationWithoutUrl(tabId) {
      const tab = tabs.get(tabId)
      tab.url = undefined
      onUpdated.emit(tabId, {
        status: "complete",
      }, tab)
    },
    close(tabId, { deferEvent = false } = {}) {
      tabs.delete(tabId)
      if (deferEvent) return () => onRemoved.emit(tabId)

      onRemoved.emit(tabId)
    },
    move(tabId, windowId) {
      onDetached.emit(tabId)
      tabs.get(tabId).windowId = windowId
      onAttached.emit(tabId)
    },
    pauseGithubQuery(onStart) {
      const { promise, resolve } = Promise.withResolvers()
      pausedGithubQuery = { promise, onStart }
      return () => {
        pausedGithubQuery = undefined
        resolve()
      }
    },
    pauseLookup(tabId, onStart) {
      const { promise, resolve } = Promise.withResolvers()
      pausedLookups.set(tabId, { promise, onStart })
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
