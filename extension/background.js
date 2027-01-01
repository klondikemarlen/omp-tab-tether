"use strict"

const {
  github,
  pullRequestFromUrl,
  standaloneCommitFromUrl,
  firefoxContext,
} = globalThis.pullRequestViews

const nativeHost = "org.omp.tab_tether"
const groupSelectionCapability = "00000000-0000-4000-8000-000000000000"
const browserSelectionProofMs = 500
const pairingTimeoutSeconds = 30
const maxDebugEntries = 50
const focusDebugMessages = {
  "monitor-ready": "Ptyxis focus monitor started.",
  "monitor-unavailable": "Ptyxis focus monitor could not start. Check that Ptyxis is running and its focus signals are available.",
  "monitor-stopped": "Ptyxis focus monitor stopped. Select a Ptyxis tab to retry.",
  "terminal-unconfirmed": "Ptyxis accessibility sent focus, but the helper could not verify a focused terminal.",
  "tab-id-unconfirmed": "Ptyxis terminal focus arrived, but no unique tab ID matched its GTK notification.",
}
const terminalFocusDebugMessages = {
  "tab-verified": "focused; tab identity verified.",
  "already-linked": "focused; already linked, so no OMP focus check was needed.",
  "omp-focus-matched": "matched a fresh OMP focus report.",
  "no-focus-registration": "has no OMP focus registration. A plain shell does not report OMP focus.",
  "no-fresh-focus-registration": "did not match a fresh OMP focus report.",
  "ambiguous-focus-registration": "matched more than one OMP focus report.",
}

const pairingStates = {
  ineligible: {
    status: "Private Firefox tabs cannot be paired.",
    action: null,
  },
  ready: {
    status: "Ready to pair with a Ptyxis tab or Tern pane. Tern requires the optional Tab Tether plugin.",
    action: "pair",
    badge: "",
  },
  waiting: {
    status: `Within ${pairingTimeoutSeconds} seconds, select a Ptyxis tab or run “Pair with Firefox” from Tern’s command palette.`,
    action: "cancel",
    badge: "?",
  },
  busy: {
    status: "Another tab is waiting to pair. Cancel it or finish pairing there.",
    action: null,
    badge: "…",
  },
  paired: {
    status: "Linked. Terminal-to-Firefox switching only.",
    action: "add",
    badge: "ON",
  },
  twoWay: {
    status: "Linked in both directions.",
    action: "add",
    badge: "ON",
  },
  disabled: {
    status: "Tethering is off for this tab.",
    action: null,
    badge: "OFF",
  },
  linkedAndBusy: {
    status: "Another tab is waiting to pair. Cancel it or finish pairing there.",
    action: null,
    badge: "ON",
  },
  unavailable: {
    status: "Linux helper unavailable. Check the native host installation, then try again.",
    action: "pair",
    badge: "!",
  },
  legacyGroup: {
    status: "Update the Linux helper to switch among linked terminals.",
    action: "add",
    badge: "ON",
  },
  expired: {
    status: "Pairing expired. You can try again.",
    action: "pair",
    badge: "!",
  },
  waitingForHelper: {
    status: "Waiting for shared pairing support. Update the Linux helper if it does not respond.",
    action: "cancel",
    badge: "?",
  },
}

for (const [kind, state] of Object.entries(pairingStates)) {
  state.kind = kind
}

const trackedTabs = new Map()
const disabledTabs = new Set()
const terminalActivations = new Map()
const automaticallyActiveTabs = new Map()
const debugEntries = []
const tetherState = new globalThis.TetherState()
const nativeTerminalRestore = new globalThis.NativeTerminalRestore({
  capabilityId: groupSelectionCapability,
  hasConnection: () => Boolean(port),
  ensureConnection: () => Boolean(port) || connectHost(),
  postToHost,
})
const managedTetherUpdate = new globalThis.ManagedTetherUpdate({
  tetherState,
  nativeTerminalRestore,
  ensureHostConnection: () => {
    if (!port) connectHost()
  },
  readTetherGraph,
  addRestoreTerminalIds,
  installSavedGraph,
  onUpdateApplying: () => {
    selectionVersion += 1
  },
  onRestoreAttempt: () => {
    activationVersion += 1
  },
  onRestoreSettled: renderAllToolbars,
  recordDebugEvent,
})
const terminalLinks = new globalThis.TerminalLinks({
  forgetTerminal: (id) => sendToHost("forget", id),
  cancelTerminalSelection,
  recordDebugEvent,
  onLinksRemoved: renderAfterLinkRemoval,
})
const reviewSuggestions = new globalThis.ReviewSuggestions({
  postToHost,
  getPopupActionTarget,
  canSuggest(target) {
    return suggestionsEnabled && !pending && managedTetherUpdate.canEditTethers &&
      isCurrentView(target) && isLiveTarget(target)
  },
  canReuse(target, id) {
    return terminalLinks.findTerminal(id) && !terminalLinks.hasLink(target, id)
  },
  adopt(target, { id, label }) {
    selectionVersion += 1
    pendingBrowserRestore = null
    const terminal = terminalLinks.pairTab(target, ++selectionOrder, {
      id,
      reverseReady: true,
      label,
    })
    saveTethers()
    renderTerminalToolbars(terminal)
  },
})

let debugLog = ""
let pending = null
let port = null
let observationId = null
let isGroupSelectionReady = false
let isSharedArmingReady = false
let terminalSelectionTarget = null
let suggestionsEnabled = false
let suggestionsAvailable = true
let isHostUnavailable = false
let selectionVersion = 0
let pendingBrowserRestore = null
let activationVersion = 0
let activationWindowId
let lastTabActivationWindowId
let lastFirefoxWindowId
let viewSequence = 0
let selectionOrder = 0
let debugEnabled = false
let supportsFocusDebug = false
let focusDebugId = null
let lastDebugFirefoxTabId = null

Object.assign(globalThis, {
  refreshPopupTab,
  getPopupState,
  refreshPopupState,
  acceptSuggestion: (tabId, actionToken, offerId) => reviewSuggestions.accept(tabId, actionToken, offerId),
  setSuggestionsEnabled,
  runPairingAction,
  removeTerminalLink,
  setTerminalLinkEnabled,
  setTetherEnabled,
  enableDebugLogging,
  disableDebugLogging,
})

browser.tabs.onCreated.addListener((tab) => {
  managedTetherUpdate.noteTabChange(tab.id, "ended")
  observeTab(tab)
})
browser.tabs.onUpdated.addListener((tabId, changes, tab) => {
  managedTetherUpdate.noteTabChange(tabId, "updated")
  observeTab(tab)
}, { properties: ["url", "status"] })
browser.tabs.onActivated.addListener(handleTabActivation)
browser.tabs.onRemoved.addListener(removeTab)
browser.tabs.onDetached.addListener(detachTab)
browser.tabs.onAttached.addListener((tabId) => {
  managedTetherUpdate.noteTabChange(tabId, "attached")
  refreshTab(tabId)
})
browser.windows.onFocusChanged.addListener(handleWindowFocus)
browser.runtime.onStartup.addListener(() => managedTetherUpdate.firefoxStarted())
browser.runtime.onInstalled.addListener((event) => managedTetherUpdate.extensionInstalled(event))
browser.runtime.onUpdateAvailable.addListener((event) => managedTetherUpdate.applyAvailableUpdate(event))
const suggestionsInitialized = initializeSuggestions()
initializeToolbar()

function saveTethers() {
  if (!managedTetherUpdate.canSaveLiveGraph) return

  tetherState.save(readTetherGraph)
}

function readTetherGraph() {
  const tabs = []
  for (const target of trackedTabs.values()) {
    const isDisabled = disabledTabs.has(target.tabId)
    if (!isDisabled && !terminalLinks.hasLinks(target)) {
      continue
    }

    const manualLinks = terminalLinks.saveTabLinks(target)
    tabs.push({ target, isDisabled, manualLinks })
  }
  return { tabs, groups: [] }
}

function addRestoreTerminalIds(terminalIds, tab, record, savedGroups) {
  for (const { id } of record.manualLinks) terminalIds.add(id)
  const savedGroup = savedGroups[record.groupIndex]
  if (matchesSavedNaturalView(tab, record, savedGroup)) {
    for (const { id } of savedGroup.links) terminalIds.add(id)
  }
}

function matchesSavedNaturalView(tab, record, savedGroup) {
  if (!savedGroup || firefoxContext(tab) !== savedGroup.context) return false
  if (!record.commitSha) return pullRequestFromUrl(tab.url) === savedGroup.pullRequest

  const commit = standaloneCommitFromUrl(tab.url)
  return commit?.sha === record.commitSha &&
    commit.repository === savedGroup.pullRequest.split("#")[0]
}

function* savedTabLinks(tab, target, record, savedGroups) {
  yield* record.manualLinks

  // Before 0.15 a shared link covered every matching view. Only marked
  // tabs still showing that review can import it as a direct link.
  const savedGroup = savedGroups[record.groupIndex]
  if (!matchesSavedNaturalView(tab, record, savedGroup)) return

  for (const { id, order } of savedGroup.links) {
    const isPaused = record.pausedNaturalLinks.includes(id)
    yield {
      id,
      reviewKey: target.reviewKey,
      requiresReviewProof: true,
      isPaused,
      firefoxSelectionOrder: record.naturalViewOrder,
      terminalSelectionOrder: order,
    }
  }
}

function installSavedGraph(candidates, savedGroups, provenTerminals) {
  tetherState.installSavedTabs(candidates, (tab, record) => {
    observeTab(tab, { attached: true, fromPopup: true })
    const target = trackedTabs.get(tab.id)
    if (record.isDisabled) {
      disabledTabs.add(tab.id)
    }
    const links = savedTabLinks(tab, target, record, savedGroups)
    const order = terminalLinks.restoreTabLinks(target, links, provenTerminals)
    selectionOrder = Math.max(selectionOrder, order)
    return target
  })
}

async function initializeToolbar() {
  const tabs = await browser.tabs.query({
    url: `${github}/*`,
  })

  for (const tab of tabs) {
    if (!trackedTabs.has(tab.id)) {
      await refreshTab(tab.id)
    }
  }
}

async function refreshTab(tabId) {
  const target = trackedTabs.get(tabId)
  const revision = target?.revision
  let tab
  try {
    tab = await browser.tabs.get(tabId)
  } catch {
    // The tab may have closed before Firefox returned its metadata.
    return
  }

  if (trackedTabs.get(tabId) === target && target?.revision === revision) {
    observeTab(tab, { attached: true })
  }
}

function reviewKey(tab, pullRequest) {
  if (pullRequest) {
    return `${firefoxContext(tab)}/${pullRequest}`
  }

  // Only imported links can be scoped to a standalone commit.
  const commit = standaloneCommitFromUrl(tab.url)
  if (!commit) return null

  return `${firefoxContext(tab)}/${commit.repository}@${commit.sha}`
}

function observeTab(tab, { attached = false, fromPopup = false } = {}) {
  if (tab.incognito) return

  let target = trackedTabs.get(tab.id)
  if (target?.isDetached && !attached) {
    return
  }

  const pullRequest = pullRequestFromUrl(tab.url)
  if (!target && !pullRequest && !fromPopup) {
    return
  }

  const key = reviewKey(tab, pullRequest)
  if (!target) {
    const tabId = tab.id
    const viewId = ++viewSequence
    target = {
      tabId,
      viewId,
      revision: 0,
      didExpire: false,
      pullRequest,
      reviewKey: key,
    }
    terminalLinks.trackTab(target)
    trackedTabs.set(tabId, target)
  } else if (target.reviewKey !== key) {
    target.revision += 1
    target.pullRequest = pullRequest
    target.reviewKey = key
    terminalLinks.leaveReview(target)
  }
  target.windowId = tab.windowId
  target.isDetached = false
  renderToolbar(target)
}

function detachTab(tabId) {
  managedTetherUpdate.noteTabChange(tabId, "detached")
  terminalActivations.delete(tabId)
  const trackedTab = trackedTabs.get(tabId)
  if (trackedTab) {
    if (automaticallyActiveTabs.get(trackedTab.windowId) === tabId) {
      automaticallyActiveTabs.delete(trackedTab.windowId)
    }
    cancelTerminalSelection(trackedTab)
    trackedTab.isDetached = true
    trackedTab.revision += 1
    if (pending?.target === trackedTab) {
      cancelPending()
    }
    resetToolbar(tabId)
  }
}

function removeTab(tabId) {
  managedTetherUpdate.noteTabChange(tabId, "ended")
  terminalActivations.delete(tabId)
  const trackedTab = trackedTabs.get(tabId)
  if (trackedTab) {
    trackedTab.isDetached = true
    trackedTabs.delete(tabId)
    cancelTerminalSelection(trackedTab)
    if (pending?.target === trackedTab) {
      cancelPending()
    }
    terminalLinks.removeTabLinks(trackedTab)
  }
  if (disabledTabs.delete(tabId)) saveTethers()
}

function isLiveTarget(target) {
  return Boolean(target && !target.isDetached && !disabledTabs.has(target.tabId))
}

function popupActionToken(target) {
  if (!target) return null

  return `${target.viewId}:${target.revision}:${pending?.id ?? ""}`
}

function isPopupActionTarget(target, actionToken) {
  return Boolean(
    target &&
    trackedTabs.get(target.tabId) === target &&
    !target.isDetached &&
    popupActionToken(target) === actionToken
  )
}

function refreshPopupTab(tab) {
  managedTetherUpdate.popupOpened()
  if (suggestionsEnabled && !tab.incognito && isHostUnavailable) {
    startObservation()
  }

  observeTab(tab, {
    fromPopup: true,
  })
  return refreshPopupState(tab.id)
}

function refreshPopupState(tabId) {
  const target = trackedTabs.get(tabId)
  if (suggestionsEnabled && target?.pullRequest && !observationId && !isHostUnavailable) {
    startObservation()
  }
  reviewSuggestions.refresh(target)
  return getPopupState(tabId)
}

function getPopupState(tabId) {
  const target = trackedTabs.get(tabId)
  const { kind, status, action } = getPairingState(tabId, target)
  const isDisabled = disabledTabs.has(tabId)
  let links
  if (target && !target.isDetached) {
    links = Object.freeze(Array.from(terminalLinks.linkSnapshots(target)))
  } else {
    links = []
  }

  const canToggleTether = Boolean(links.length || isDisabled)
  const suggestions = reviewSuggestions.offersFor(target).map(({ id, label }) => ({ id, label }))
  const actionToken = popupActionToken(target)
  const debugLog = getDebugLog()
  return {
    kind,
    status,
    action,
    links,
    actionToken,
    suggestions,
    suggestionsEnabled,
    suggestionsAvailable,
    tetherEnabled: !isDisabled,
    canToggleTether,
    canEditTethers: managedTetherUpdate.canEditTethers,
    debugEnabled,
    debugLog,
  }
}

async function getPopupActionTarget(tabId, actionToken) {
  if (!managedTetherUpdate.canRouteLiveGesture) return null

  const target = trackedTabs.get(tabId)
  if (!isPopupActionTarget(target, actionToken)) return null

  const activeTab = await readLastFocusedFirefoxView()
  if (
    !managedTetherUpdate.canRouteLiveGesture ||
    activeTab?.id !== tabId ||
    !isPopupActionTarget(target, actionToken) ||
    !tabMatchesTarget(activeTab, target)
  ) {
    return null
  }

  if (!target.reviewKey && pullRequestFromUrl(activeTab.url)) {
    return null
  }

  lastFirefoxWindowId = activeTab.windowId
  return target
}

async function runPairingAction(tabId, expectedAction, actionToken) {
  if (!expectedAction) return false

  const decision = managedTetherUpdate.pairingGestureDecision
  if (decision === "blocked") return false

  if (decision === "recover-first") {
    const current = trackedTabs.get(tabId)
    if (!isPopupActionTarget(current, actionToken)) return false
    if (getPairingState(tabId, current).action !== expectedAction) return false

    // Retry the saved links before arming a replacement. The normal checks
    // below revalidate both this gesture and the active tab after recovery.
    await managedTetherUpdate.retrySavedLinks()
  }

  const target = await getPopupActionTarget(tabId, actionToken)
  if (!isPopupActionTarget(target, actionToken)) return false
  if (getPairingState(tabId, target).action !== expectedAction) return false

  pendingBrowserRestore = null
  selectionVersion += 1

  if (expectedAction === "cancel") {
    cancelPending()
  } else {
    reviewSuggestions.cancelAcceptance()
    armTarget(target)
  }
  return true
}

async function removeTerminalLink(tabId, id, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!managedTetherUpdate.canEditTethers) return false
  if (!isPopupActionTarget(target, actionToken)) return false
  if (!terminalLinks.removeTerminalLinks(target, id)) return false

  return tetherState.flush()
}

async function setTerminalLinkEnabled(tabId, id, enabled, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!managedTetherUpdate.canEditTethers) return false
  if (!isPopupActionTarget(target, actionToken)) return false

  if (!terminalLinks.setLinkEnabled(target, id, enabled)) return false

  renderToolbar(target)
  saveTethers()
  return tetherState.flush()
}

async function setTetherEnabled(tabId, enabled, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!managedTetherUpdate.canEditTethers) return false
  if (!isPopupActionTarget(target, actionToken)) return false

  const isEnabled = !disabledTabs.has(tabId)
  if (isEnabled === enabled || (!enabled && !terminalLinks.hasLinks(target))) {
    return false
  }

  target.revision += 1
  if (enabled) {
    disabledTabs.delete(tabId)
  } else {
    disabledTabs.add(tabId)
    selectionVersion += 1
    cancelTerminalSelection(target)
    if (pending?.target === target) cancelPending()
  }
  renderToolbar(target)
  saveTethers()
  return tetherState.flush()
}

async function initializeSuggestions() {
  try {
    const settings = await browser.storage.local.get("suggestionsEnabled")
    suggestionsEnabled = settings.suggestionsEnabled === true
  } catch {
    // Manual pairing remains available without stored preferences.
    return
  }
  if (suggestionsEnabled) {
    startObservation()
  }
}

async function setSuggestionsEnabled(enabled) {
  await suggestionsInitialized
  if (enabled) {
    await browser.storage.local.set({ suggestionsEnabled: true })
    suggestionsEnabled = true
    startObservation()
    reviewSuggestions.observe(observationId)
    recordDebugEvent("Suggestions enabled.")
  } else {
    suggestionsEnabled = false
    stopObservation()
    startFocusDebug()
    recordDebugEvent("Suggestions disabled.")
    await browser.storage.local.set({ suggestionsEnabled: false })
  }
  return suggestionsEnabled === enabled
}

function startObservation() {
  if (observationId) return

  if (!port && !connectHost()) {
    return
  }

  observationId = crypto.randomUUID()
  sendToHost("observe", observationId)
  if (suggestionsEnabled) {
    reviewSuggestions.observe(observationId)
  }
}

function stopObservation() {
  if (!observationId) return

  const id = observationId
  observationId = null
  reviewSuggestions.stop()
  focusDebugId = null
  sendToHost("unwatch", id)
}

function enableDebugLogging() {
  if (debugEnabled) return

  debugEnabled = true
  recordDebugEvent("Debug logging enabled.")
  recordDebugEvent(suggestionsEnabled ? "Suggestions are on." : "Suggestions are off.")

  if (!supportsFocusDebug) {
    recordDebugEvent("Waiting for Ptyxis focus diagnostics. Use a matching add-on and Linux helper.")
  }
  if (!port && !connectHost()) return
  startFocusDebug()
}

function startFocusDebug() {
  if (!debugEnabled || !supportsFocusDebug || focusDebugId) return

  startObservation()
  if (!observationId) return

  focusDebugId = crypto.randomUUID()
  sendToHost("focus-debug", focusDebugId)
}

function disableDebugLogging() {
  debugEnabled = false
  debugEntries.length = 0
  debugLog = ""
  lastDebugFirefoxTabId = null

  if (focusDebugId) {
    const id = focusDebugId
    focusDebugId = null
    sendToHost("focus-debug-off", id)
  }
  if (!suggestionsEnabled) {
    stopObservation()
  }
}

function recordFirefoxFocus(tab) {
  if (!debugEnabled || tab.incognito || tab.id === lastDebugFirefoxTabId) return

  lastDebugFirefoxTabId = tab.id
  const view = pullRequestFromUrl(tab.url) ? "pull request view" : "not a recognized pull request view"
  recordDebugEvent(`Firefox tab ${tab.id} focused (${view}).`)
}

function recordPtyxisFocus({ reason, tab }) {
  if (typeof reason !== "string") return

  if (Object.hasOwn(focusDebugMessages, reason)) {
    recordDebugEvent(focusDebugMessages[reason])
  } else if (typeof tab === "string" && /^[0-9a-f]{8}$/.test(tab) && Object.hasOwn(terminalFocusDebugMessages, reason)) {
    recordDebugEvent(`Ptyxis tab ${tab} ${terminalFocusDebugMessages[reason]}`)
  }
}

function getDebugLog() {
  debugLog ??= debugEntries.join("\n")
  return debugLog
}

function recordDebugEvent(event) {
  if (!debugEnabled) return

  if (debugEntries.length === maxDebugEntries) {
    debugEntries.shift()
  }
  // Use fixed diagnostics and session-local tab labels, never URLs, titles, paths, or errors.
  debugEntries.push(`${new Date().toISOString()} ${event}`)
  debugLog = undefined
}

function armTarget(target) {
  cancelTerminalSelection(target)
  if (!port && !connectHost()) return

  const id = crypto.randomUUID()
  const pairingTimeoutMs = pairingTimeoutSeconds * 1000
  const deadline = performance.now() + pairingTimeoutMs
  const timer = setTimeout(() => expireTarget(id), pairingTimeoutMs)
  target.didExpire = false
  pending = {
    id,
    target,
    deadline,
    timer,
  }
  sendPendingArm()
  renderAllToolbars()
}

function sendPendingArm() {
  if (!pending || pending.isArmed || !isSharedArmingReady) return
  if (performance.now() >= pending.deadline) {
    expireTarget(pending.id)
    return
  }

  pending.isArmed = true
  recordDebugEvent("Pairing started. Waiting for a terminal.")
  sendToHost("arm-shared", pending.id)
}

function cancelPending() {
  const { id, isArmed } = pending
  clearPending()
  recordDebugEvent("Pairing cancelled.")
  if (isArmed) sendToHost("forget", id)
  renderAllToolbars()
}

function clearPending() {
  if (!pending) return

  clearTimeout(pending.timer)
  pending = null
}

function expireTarget(id) {
  if (pending?.id !== id) return

  pending.target.didExpire = true
  const { isArmed } = pending
  recordDebugEvent("Pairing expired.")
  clearPending()
  if (isArmed) sendToHost("forget", id)
  renderAllToolbars()
}

function connectHost() {
  let connection
  try {
    connection = browser.runtime.connectNative(nativeHost)
  } catch {
    recordDebugEvent("Could not connect to the Linux helper. Check the native host installation, then try again.")
    isHostUnavailable = true
    renderAllToolbars()
    return false
  }

  port = connection
  isHostUnavailable = false
  recordDebugEvent("Requested a connection to the Linux helper.")
  connection.onMessage.addListener((message) => {
    if (port === connection) handleHostMessage(message)
  })
  connection.onDisconnect.addListener(() => {
    if (port !== connection) return

    recordDebugEvent("Linux helper disconnected. Check that it is installed and running before trying again.")
    resetConnection()
  })
  return true
}

function sendToHost(type, id) {
  return postToHost({
    type,
    id,
  })
}

function postToHost(message) {
  if (!port) return false

  const connection = port
  try {
    connection.postMessage(message)
    return port === connection
  } catch {
    recordDebugEvent("Could not send a message to the Linux helper.")
    resetConnection()
    connection.disconnect()
    return false
  }
}

function resetConnection() {
  port = null
  observationId = null
  focusDebugId = null
  supportsFocusDebug = false
  reviewSuggestions.resetConnection()
  suggestionsAvailable = true
  isGroupSelectionReady = false
  isSharedArmingReady = false
  terminalSelectionTarget = null
  pendingBrowserRestore = null
  nativeTerminalRestore.resetConnection()
  selectionVersion += 1
  isHostUnavailable = true
  clearPending()
  terminalLinks.reset(trackedTabs.values())
  for (const target of trackedTabs.values()) {
    target.didExpire = false
  }

  saveTethers()
  renderAllToolbars()
}

function handleHostMessage(message) {
  if (typeof message?.id !== "string") return
  const restoreEvent = nativeTerminalRestore.handleMessage(message)
  if (restoreEvent) {
    managedTetherUpdate.handleNativeRestoreEvent(restoreEvent)
    return
  }

  const { type, id } = message
  if (id === groupSelectionCapability) {
    if (type === "group-select-ready") {
      isGroupSelectionReady = true
      renderAllToolbars()
    } else if (type === "arm-shared-ready") {
      isSharedArmingReady = true
      sendPendingArm()
      renderAllToolbars()
    } else if (type === "focus-debug-ready") {
      supportsFocusDebug = true
      startFocusDebug()
    } else if (type === "review-suggestions-ready") {
      suggestionsAvailable = false
    } else if (type === "suggestions-ready") {
      reviewSuggestions.markReady()
    } else if (type === "selection-cleared" && isGroupSelectionReady) {
      terminalSelectionTarget = null
      pendingBrowserRestore = null
      selectionVersion += 1
    }
    return
  }

  if (reviewSuggestions.handleMessage(message)) return

  if (type === "selection-verified") {
    finishVerifiedBrowserRestore(message)
    return
  }

  if (type === "focus-debug" && debugEnabled && id === focusDebugId) {
    recordPtyxisFocus(message)
    return
  }

  if (pending?.id === id && pending.isArmed && !("visit" in message) &&
      (type === "paired" || type === "paired-existing")) {
    if (performance.now() >= pending.deadline) {
      expireTarget(id)
      return
    }

    if (type === "paired-existing") {
      const existing = terminalLinks.findTerminal(message.existing)
      if (!existing) {
        cancelPending()
        return
      }
      finishPairing(pending, existing)
    } else {
      finishPairing(pending)
    }
    return
  }
  if (type === "reverse-ready" && pending?.id === id && pending.isArmed) {
    pending.reverseReady = true
    return
  }
  if ((type === "expired" || type === "forgotten") && pending?.id === id) {
    pending.target.didExpire = type === "expired"
    clearPending()
    if (type === "expired") {
      recordDebugEvent("Pairing expired.")
    } else {
      recordDebugEvent("Linux helper cancelled pairing.")
    }
    renderAllToolbars()
    return
  }
  if (!managedTetherUpdate.canHandleLinkedTerminalEvents) return

  const terminal = terminalLinks.findTerminal(id)
  if (!terminal) return

  if (type === "selected" && managedTetherUpdate.canRouteLiveGesture) {
    terminalSelectionTarget = null
    showPairedTab(terminal)
  } else if (type === "reverse-ready") {
    terminalLinks.markReverseReady(terminal)
    renderTerminalToolbars(terminal)
  } else if (type === "forgotten") {
    terminalLinks.removeTerminal(terminal)
  } else if (type === "natural-forgotten") {
    const target = terminalSelectionTarget
    terminalLinks.removeReviewLinks(terminal)
    if (target && !terminalSelectionTarget) {
      retryTerminalSelection(target)
    }
  }
}

function renderTerminalToolbars(terminal) {
  for (const target of terminalLinks.linkedTargets(terminal)) {
    if (!target.isDetached) {
      renderToolbar(target)
    }
  }
}

async function finishPairing(request, existing) {
  if (request.isCheckingView) return

  request.isCheckingView = true
  terminalSelectionTarget = null
  selectionVersion += 1
  const pairingOrder = ++selectionOrder
  const { id, target } = request
  const tab = await readLiveTab(target)
  if (pending !== request || !managedTetherUpdate.canFinishManualPairing) return

  if (!tab) {
    cancelPending()
    return
  }
  if (performance.now() >= request.deadline) {
    expireTarget(id)
    return
  }
  if (existing && terminalLinks.findTerminal(existing.id) !== existing) {
    cancelPending()
    return
  }

  clearPending()
  const terminalId = existing?.id ?? id
  terminalLinks.pairTab(target, pairingOrder, {
    id: terminalId,
    reverseReady: request.reverseReady,
  })
  saveTethers()
  renderAllToolbars()
}

function tabMatchesTarget(tab, target) {
  if (tab.incognito || tab.windowId !== target.windowId) return false
  return !target.reviewKey || reviewKey(tab, pullRequestFromUrl(tab.url)) === target.reviewKey
}

async function readLiveTab(target) {
  if (!isLiveTarget(target)) return null

  const { revision, tabId } = target
  try {
    const tab = await browser.tabs.get(tabId)
    if (
      isCurrentView(target) &&
      isLiveTarget(target) &&
      revision === target.revision &&
      tabMatchesTarget(tab, target)
    ) {
      return tab
    }
  } catch {
    // A tab lookup can race removal.
  }
  return null
}

function isCurrentView(target) {
  return trackedTabs.get(target.tabId) === target
}

function cancelTerminalSelection(target = terminalSelectionTarget) {
  if (!target || terminalSelectionTarget !== target) return

  terminalSelectionTarget = null
  if (isGroupSelectionReady) sendToHost("cancel-select", groupSelectionCapability)
}

function selectTerminalForView(target) {
  if (!managedTetherUpdate.canRouteLiveGesture) return

  let preferred = null
  let preferredOrder = 0
  let candidateCount = 0
  for (const terminal of terminalLinks.linkedTerminals(target)) {
    candidateCount += 1
    if (!terminal.reverseReady) continue

    const order = terminalLinks.terminalSelectionOrder(target, terminal)
    if (!preferred || order > preferredOrder) {
      preferred = terminal
      preferredOrder = order
    }
  }

  if (!preferred || !port) return

  const sent = globalThis.requestNativeTerminalSelection(
    preferred.id,
    candidateCount,
    terminalLinks.linkedTerminals(target),
    {
      isGroupSelectionReady,
      isSharedArmingReady,
      postToHost,
      recordDebugEvent,
    },
  )
  if (sent) terminalSelectionTarget = target
}

function followFirefoxSelection(tab) {
  if (!managedTetherUpdate.canRouteLiveGesture) return

  const target = trackedTabs.get(tab.id)
  if (!isLiveTarget(target) || !terminalLinks.hasLinks(target) || !tabMatchesTarget(tab, target)) {
    return
  }

  terminalLinks.recordFirefoxSelection(target, ++selectionOrder)
  selectTerminalForView(target)
  saveTethers()
}

async function retryTerminalSelection(target) {
  const version = activationVersion
  if (activationWindowId !== target.windowId) return

  const tab = await readLiveTab(target)
  if (!tab?.active || version !== activationVersion || terminalSelectionTarget) return

  selectTerminalForView(target)
}

async function handleWindowFocus(windowId) {
  if (windowId === activationWindowId) return

  const previousWindowId = activationWindowId
  activationWindowId = windowId
  // Firefox can report its first window focus after a tab activation in that window.
  if (previousWindowId === undefined && windowId === lastTabActivationWindowId) {
    lastFirefoxWindowId = windowId
    return
  }

  const version = ++activationVersion
  if (windowId < 0) {
    lastDebugFirefoxTabId = null
    return
  }

  lastFirefoxWindowId = windowId
  selectionVersion += 1
  cancelTerminalSelection()
  // Initial window focus may be Firefox restoring its previous session.
  const canFollowFocus = previousWindowId !== undefined && managedTetherUpdate.canRouteLiveGesture
  if (!canFollowFocus && !debugEnabled) return

  let tabs
  try {
    tabs = await browser.tabs.query({
      active: true,
      windowId,
    })
  } catch {
    return
  }

  const [tab] = tabs
  if (activationVersion !== version || !tab) return
  if (automaticallyActiveTabs.get(windowId) === tab.id) return

  recordFirefoxFocus(tab)
  if (canFollowFocus) {
    followFirefoxSelection(tab)
  }
}

async function handleTabActivation({ tabId, windowId }) {
  if (!managedTetherUpdate.canRouteLiveGesture) return

  const terminalActivation = terminalActivations.get(tabId)
  if (terminalActivation?.windowId === windowId) {
    terminalActivations.delete(tabId)
    return
  }
  const target = trackedTabs.get(tabId)
  if (target && (target.isDetached || target.windowId !== windowId)) return

  automaticallyActiveTabs.delete(windowId)
  if (activationWindowId !== undefined && activationWindowId !== windowId) {
    if (windowId === lastFirefoxWindowId) selectionVersion += 1
    return
  }

  const version = ++activationVersion
  lastTabActivationWindowId = windowId
  selectionVersion += 1
  cancelTerminalSelection()
  const isTracked = terminalLinks.hasLinks(target)
  if (!isTracked && !debugEnabled) {
    return
  }

  try {
    const window = await browser.windows.get(windowId)
    if (!window.focused || activationVersion !== version) return

    lastFirefoxWindowId = windowId
    const tab = await browser.tabs.get(tabId)
    if (activationVersion !== version || !tab.active || tab.windowId !== windowId) return

    recordFirefoxFocus(tab)
    if (!isTracked || trackedTabs.get(tabId) !== target) {
      return
    }

    followFirefoxSelection(tab)
  } catch {
    // Firefox can close the window or tab during a manual selection.
  }
}

async function showPairedTab(terminal) {
  const version = ++selectionVersion
  pendingBrowserRestore = null
  const order = ++selectionOrder
  const selectedView = await readLastFocusedFirefoxView()
  if (!selectedView || selectedView.incognito || !isCurrentTerminalSelection(terminal, version)) {
    return
  }

  const visibleManualTarget = visibleLinkedTarget(selectedView, terminal)
  if (visibleManualTarget) {
    terminalLinks.recordTerminalSelection(visibleManualTarget, terminal, order)
    saveTethers()
    return
  }

  const { windowId } = selectedView
  lastFirefoxWindowId = windowId
  const candidateTargets = [...terminalLinks.linkedTargets(terminal)]
  candidateTargets.sort((left, right) =>
    terminalLinks.firefoxSelectionOrder(right, terminal) - terminalLinks.firefoxSelectionOrder(left, terminal),
  )

  for (const target of candidateTargets) {
    if (!isLinkedBrowserTarget(target, terminal)) continue

    const revision = target.revision
    let legacyWindowFocus
    if (!isGroupSelectionReady) legacyWindowFocus = isFirefoxWindowFocused(target.windowId)

    const tab = await readLiveTab(target)
    if (!isCurrentTerminalSelection(terminal, version)) return
    if (!tab || !isLinkedBrowserTarget(target, terminal) || !tabMatchesTarget(tab, target)) {
      continue
    }

    if (tab.active || terminalActivations.has(tab.id)) return

    if (isGroupSelectionReady) {
      requestVerifiedBrowserRestore(terminal, target, windowId, version, order)
      return
    }

    // Older helpers lack foreground proof; both Firefox focus checks still apply.
    const isWindowFocused = await legacyWindowFocus
    if (isWindowFocused) return

    const currentView = await readLastFocusedFirefoxView()
    if (
      isCurrentTerminalSelection(terminal, version) &&
      currentView?.windowId === windowId &&
      shouldRestoreFirefoxView(currentView, terminal) &&
      activationWindowId !== tab.windowId &&
      target.revision === revision &&
      isLinkedBrowserTarget(target, terminal) &&
      tabMatchesTarget(tab, target)
    ) {
      await activatePairedView({
        terminal,
        target,
        version,
        revision,
        order,
      })
    }
    return
  }
}

async function readLastFocusedFirefoxView(options) {
  try {
    // The browser's actual last-used window may be inaccessible. A tab query
    // with lastFocusedWindow silently falls back to an accessible window.
    const window = await browser.windows.getLastFocused({
      populate: true,
    })
    if (window.incognito || (options?.requireUnfocused && window.focused !== false)) {
      return null
    }

    return window.tabs?.find((tab) => tab.active)
  } catch {
    return null
  }
}

function isLinkedBrowserTarget(target, terminal) {
  if (!isLiveTarget(target) || !isCurrentView(target)) return false

  return terminalLinks.hasEnabledBrowserLink(target, terminal)
}

function visibleLinkedTarget(tab, terminal) {
  const target = trackedTabs.get(tab.id)
  if (!target || !isLinkedBrowserTarget(target, terminal) || !tabMatchesTarget(tab, target)) {
    return null
  }
  return target
}

function shouldRestoreFirefoxView(tab, terminal) {
  return tab && !tab.incognito && !visibleLinkedTarget(tab, terminal)
}

function isCurrentTerminalSelection(terminal, version) {
  return selectionVersion === version && terminalLinks.findTerminal(terminal.id) === terminal
}

function requestVerifiedBrowserRestore(terminal, target, windowId, version, order) {
  pendingBrowserRestore = {
    terminal,
    target,
    windowId,
    version,
    order,
    revision: target.revision,
    deadline: performance.now() + browserSelectionProofMs,
  }
  postToHost({
    type: "verify-selection",
    id: terminal.id,
    visit: version,
  })
}

function isCurrentBrowserRestore({ terminal, target, version, revision, deadline }) {
  return isCurrentTerminalSelection(terminal, version) &&
    isLinkedBrowserTarget(target, terminal) &&
    target.revision === revision &&
    !terminalActivations.has(target.tabId) &&
    performance.now() < deadline
}

async function finishVerifiedBrowserRestore({ id, visit, tern }) {
  const restore = pendingBrowserRestore
  if (!restore || restore.terminal.id !== id || restore.version !== visit) return

  pendingBrowserRestore = null
  if (!isCurrentBrowserRestore(restore)) return

  const { terminal, target, windowId } = restore
  const tab = await readLiveTab(target)
  if (!tab || tab.active || !isCurrentBrowserRestore(restore)) return

  // Tern verifies pane selection, not OS keyboard focus. Ptyxis supplies foreground proof.
  const selectedView = await readLastFocusedFirefoxView({
    requireUnfocused: tern === true,
  })
  if (
    !tabMatchesTarget(tab, target) ||
    !isCurrentBrowserRestore(restore) ||
    selectedView?.windowId !== windowId ||
    !shouldRestoreFirefoxView(selectedView, terminal)
  ) {
    return
  }

  await activatePairedView(restore)
}

async function isFirefoxWindowFocused(windowId) {
  try {
    const window = await browser.windows.get(windowId)
    return window.focused
  } catch {
    // Do not switch tabs when Firefox cannot establish which window owns the keyboard.
    return true
  }
}

async function activatePairedView({ terminal, target, version, revision, order }) {
  const { tabId, windowId } = target
  if (terminalActivations.has(tabId)) return

  const activation = {
    windowId,
  }
  terminalActivations.set(tabId, activation)
  automaticallyActiveTabs.set(windowId, tabId)
  try {
    await browser.tabs.update(tabId, {
      active: true,
    })
    recordDebugEvent("Selected the paired Firefox tab.")
  } catch {
    if (terminalActivations.get(tabId) === activation) {
      terminalActivations.delete(tabId)
      if (automaticallyActiveTabs.get(windowId) === tabId) {
        automaticallyActiveTabs.delete(windowId)
      }
    }
    recordDebugEvent("Could not select the paired Firefox tab.")
    return
  }

  if (
    isCurrentTerminalSelection(terminal, version) &&
    target.revision === revision &&
    isLinkedBrowserTarget(target, terminal)
  ) {
    terminalLinks.recordTerminalSelection(target, terminal, order)
    saveTethers()
  }
}

function renderAfterLinkRemoval(target) {
  saveTethers()
  if (!target.isDetached) {
    renderToolbar(target)
  }
}

function renderAllToolbars() {
  for (const target of trackedTabs.values()) {
    if (!target.isDetached) renderToolbar(target)
  }
}

function getPairingState(tabId, target) {
  if (disabledTabs.has(tabId)) {
    return pairingStates.disabled
  }
  if (!target || target.isDetached) return pairingStates.ineligible

  if (pending?.target === target) {
    if (pending.isArmed) return pairingStates.waiting

    return pairingStates.waitingForHelper
  }

  let linkCount = 0
  let hasReverseSelection = false
  for (const terminal of terminalLinks.linkedTerminals(target, { includePaused: true })) {
    linkCount += 1
    if (terminal.reverseReady) hasReverseSelection = true
  }
  if (pending) {
    if (linkCount) return pairingStates.linkedAndBusy

    return pairingStates.busy
  }
  if (linkCount) {
    if (linkCount > 1 && !isGroupSelectionReady) return pairingStates.legacyGroup
    if (hasReverseSelection) return pairingStates.twoWay

    return pairingStates.paired
  }
  if (isHostUnavailable) {
    return pairingStates.unavailable
  }
  if (target.didExpire) {
    return pairingStates.expired
  }

  return pairingStates.ready
}

function renderToolbar(target) {
  const { badge, status } = getPairingState(target.tabId, target)
  const { tabId } = target
  const pullRequest = target.pullRequest
  let title = `OMP Tab Tether: ${status}`
  if (pullRequest) {
    title = `OMP Tab Tether: ${pullRequest} — ${status}`
  }
  ignoreClosedTab(browser.browserAction.setTitle({
    tabId,
    title,
  }))
  ignoreClosedTab(browser.browserAction.setBadgeText({
    tabId,
    text: badge,
  }))
}

function resetToolbar(tabId) {
  ignoreClosedTab(browser.browserAction.setTitle({
    tabId,
    title: null,
  }))
  ignoreClosedTab(browser.browserAction.setBadgeText({
    tabId,
    text: null,
  }))
}

function ignoreClosedTab(operation) {
  operation.catch(() => {
    // The tab can close before Firefox applies its toolbar or selection update.
  })
}
