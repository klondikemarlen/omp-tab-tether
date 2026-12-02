"use strict"

const github = "https://github.com"
const githubApiOriginPermission = "https://api.github.com/*"
const naturalPairingPermission = {
  origins: [githubApiOriginPermission],
  data_collection: ["browsingActivity"],
}
const nativeHost = "org.omp.tab_tether"
const pairingTimeoutSeconds = 30
const consentPromptTimeoutMs = 120_000
const maxDebugEntries = 50

const pairingStates = {
  ineligible: {
    status: "Open a GitHub pull request to pair with a Ptyxis terminal.",
    action: null,
  },
  ready: {
    status: "Ready to pair with a Ptyxis terminal.",
    action: "pair",
    badge: "",
  },
  waiting: {
    status: `Select a Ptyxis terminal within ${pairingTimeoutSeconds} seconds.`,
    action: "cancel",
    badge: "?",
  },
  busy: {
    status: "Another tab is waiting to pair. Cancel it or finish pairing there.",
    action: null,
    badge: "…",
  },
  paired: {
    status: "Paired with a Ptyxis terminal. Terminal-to-Firefox switching only.",
    action: "unpair",
    badge: "ON",
  },
  twoWay: {
    status: "Paired in both directions with a Ptyxis terminal.",
    action: "unpair",
    badge: "ON",
  },
  disabled: {
    status: "Tethering is off for this tab.",
    action: null,
    badge: "OFF",
  },
  pairedElsewhere: {
    status: "This tab is paired with a different pull request. Unpair it before pairing this pull request.",
    action: "unpair",
    badge: "",
  },
  unavailable: {
    status: "Ptyxis helper unavailable. Check the native host installation, then try again.",
    action: "pair",
    badge: "!",
  },
  expired: {
    status: "Pairing expired. You can try again.",
    action: "pair",
    badge: "!",
  },
}

const eligibleTabs = new Map()
const pairsById = new Map()
const pairsByTab = new Map()
const disabledTabs = new Set()
const unpairedPullRequestsByTab = new Map()
const terminalActivations = new Map()
const debugEntries = []
let pending = null
let port = null
let observationId = null
let isLearningReady = false
let discovery = null
let visitSequence = 0
let naturalPairingEnabled = false
let pendingNaturalPairingGrant = null
let isHostUnavailable = false
let selectionVersion = 0
let activationVersion = 0
let activationWindowId
let debugEnabled = false

Object.assign(globalThis, {
  getPopupState,
  runPairingAction,
  setTetherEnabled,
  naturalPairingPermission,
  setNaturalPairingEnabled,
  enableDebugLogging,
  disableDebugLogging,
  getDebugLog,
})

browser.tabs.onCreated.addListener(observeTab)
browser.tabs.onUpdated.addListener((_id, _changes, tab) => observeTab(tab), {
  properties: ["url", "status"],
})
browser.tabs.onActivated.addListener(handleTabActivation)
browser.tabs.onRemoved.addListener(removeTab)
browser.tabs.onDetached.addListener(detachTab)
browser.tabs.onAttached.addListener(refreshTab)
browser.windows.onFocusChanged.addListener(handleWindowFocus)
browser.permissions.onAdded.addListener((permissions) => {
  if (includesNaturalPairingPermission(permissions)) {
    pendingNaturalPairingGrant?.(true)
  }
})
browser.permissions.onRemoved.addListener((permissions) => {
  if (includesNaturalPairingPermission(permissions)) {
    setNaturalPairingEnabled(false).catch(() => {
      // Discovery is already off in memory if saving fails.
    })
  }
})
const naturalPairingInitialized = initializeNaturalPairing()
initializeToolbar()

async function initializeToolbar() {
  const tabs = await browser.tabs.query({
    url: `${github}/*`,
  })

  for (const tab of tabs) {
    if (!eligibleTabs.has(tab.id)) await refreshTab(tab.id)
  }
}

async function refreshTab(tabId) {
  let tab
  try {
    tab = await browser.tabs.get(tabId)
  } catch {
    // The tab may have closed before Firefox returned its metadata.
    return
  }

  observeTab(tab)
}

function pullRequestFromUrl(url) {
  if (!url) {
    return null
  }

  const page = new URL(url)
  if (page.origin !== github || page.username || page.password) {
    return null
  }

  const match = /^\/([A-Za-z\d-]+)\/([A-Za-z\d_.-]+)\/pull\/([1-9]\d*)(?:\/|$)/.exec(
    page.pathname
  )
  if (!match) {
    return null
  }

  const [, owner, repository, number] = match
  return `${owner.toLowerCase()}/${repository.toLowerCase()}#${number}`
}

function observeTab(tab) {
  const pullRequest = pullRequestFromUrl(tab.url)
  let target = eligibleTabs.get(tab.id)
  if (target && target.pullRequest !== pullRequest) {
    stopTrackingTab(tab.id)
    if (!pullRequest) resetToolbar(tab.id)
    target = null
  }

  if (!pullRequest) return

  if (!target) {
    target = {
      tabId: tab.id,
      windowId: tab.windowId,
      pullRequest,
      isDetached: false,
      didExpire: false,
    }
    eligibleTabs.set(tab.id, target)
  } else {
    target.windowId = tab.windowId
    target.isDetached = false
  }

  renderToolbar(target)
}

function detachTab(tabId) {
  terminalActivations.delete(tabId)
  const target = eligibleTabs.get(tabId)
  if (!target) return

  target.isDetached = true
  if (discovery?.target === target) {
    stopDiscovery()
  }
  if (pending?.target === target) {
    cancelPending()
  }
  resetToolbar(tabId)
}

function stopTrackingTab(tabId) {
  const target = eligibleTabs.get(tabId)
  if (!target) return

  eligibleTabs.delete(tabId)
  if (discovery?.target === target) {
    clearDiscovery()
  }
  forgetLearning(target)
  if (pending?.target === target) {
    cancelPending()
  }
}

function removeTab(tabId) {
  stopTrackingTab(tabId)
  terminalActivations.delete(tabId)
  disabledTabs.delete(tabId)
  unpairedPullRequestsByTab.delete(tabId)
  forgetPair(pairsByTab.get(tabId))
}

function getLivePair(target) {
  if (!target || target.isDetached || disabledTabs.has(target.tabId)) {
    return null
  }

  const pair = pairsByTab.get(target.tabId)
  if (pair?.pullRequest !== target.pullRequest) {
    return null
  }

  return pair
}

function getPopupState(tabId) {
  const target = eligibleTabs.get(tabId)
  const { status, action } = getPairingState(tabId, target)
  const isDisabled = disabledTabs.has(tabId)
  const canToggleTether = Boolean(getLivePair(target)) || isDisabled
  return {
    status,
    action,
    tetherEnabled: !isDisabled,
    canToggleTether,
    naturalPairingEnabled,
    debugEnabled,
  }
}

async function runPairingAction(tabId, expectedAction) {
  const target = eligibleTabs.get(tabId)
  if (!target || !expectedAction) {
    return false
  }

  const [activeTab] = await browser.tabs.query({
    active: true,
    lastFocusedWindow: true,
  })
  if (activeTab?.id !== tabId || eligibleTabs.get(tabId) !== target) {
    return false
  }
  if (activeTab.windowId !== target.windowId) {
    return false
  }
  if (pullRequestFromUrl(activeTab.url) !== target.pullRequest) {
    return false
  }
  if (getPairingState(tabId, target).action !== expectedAction) {
    return false
  }

  if (expectedAction === "pair") {
    armTarget(target)
  } else if (expectedAction === "cancel") {
    cancelPending()
  } else {
    const pair = pairsByTab.get(tabId)
    if (!unpairedPullRequestsByTab.has(tabId)) {
      unpairedPullRequestsByTab.set(tabId, new Set())
    }
    unpairedPullRequestsByTab.get(tabId).add(pair.pullRequest)
    forgetPair(pair)
  }
  return true
}

async function setTetherEnabled(tabId, enabled) {
  const [activeTab] = await browser.tabs.query({
    active: true,
    lastFocusedWindow: true,
  })
  const isEnabled = !disabledTabs.has(tabId)
  if (!activeTab || activeTab.id !== tabId || isEnabled === enabled) {
    return false
  }

  if (!enabled && !getLivePair(eligibleTabs.get(tabId))) {
    return false
  }

  if (enabled) {
    disabledTabs.delete(tabId)
  } else {
    disabledTabs.add(tabId)
  }
  observeTab(activeTab)
  return true
}

async function initializeNaturalPairing() {
  try {
    const settings = await browser.storage.local.get("naturalPairingEnabled")
    naturalPairingEnabled = settings.naturalPairingEnabled === true &&
      await browser.permissions.contains(naturalPairingPermission)
  } catch {
    // Manual pairing does not depend on discovery preferences or permissions.
    return
  }

  if (naturalPairingEnabled) {
    startObservation()
  }
}

function includesNaturalPairingPermission({ origins, data_collection: dataCollection }) {
  return origins?.includes(githubApiOriginPermission) || dataCollection?.includes("browsingActivity")
}

async function setNaturalPairingEnabled(enabled, permissionRequest) {
  if (enabled && !(await waitForNaturalPairingGrant(permissionRequest))) {
    return false
  }
  await naturalPairingInitialized

  if (enabled) {
    await browser.storage.local.set({
      naturalPairingEnabled: true,
    })
    // Firefox can revoke the grant independently of the popup.
    naturalPairingEnabled = await browser.permissions.contains(naturalPairingPermission)
    if (naturalPairingEnabled) {
      startObservation()
    }
  } else {
    pendingNaturalPairingGrant?.(false)
    naturalPairingEnabled = false
    stopDiscovery()
    if (observationId) {
      const id = observationId
      observationId = null
      isLearningReady = false
      sendToHost("unwatch", id)

      for (const target of eligibleTabs.values()) {
        if (!pairsById.has(target.learningId)) {
          target.hasLearning = false
        }
      }
    }
    await browser.storage.local.set({
      naturalPairingEnabled: false,
    })
  }

  return naturalPairingEnabled === enabled
}

async function waitForNaturalPairingGrant(permissionRequest) {
  // The toolbar popup can close while Firefox is asking for permission.
  // Observe the grant in the background as well as awaiting the popup's result.
  let receiveGrant
  const permissionAdded = new Promise((resolve) => {
    receiveGrant = resolve
  })
  pendingNaturalPairingGrant?.(false)
  pendingNaturalPairingGrant = receiveGrant
  const timeout = setTimeout(() => receiveGrant(false), consentPromptTimeoutMs)

  try {
    return await Promise.race([permissionRequest, permissionAdded])
  } finally {
    clearTimeout(timeout)
    if (pendingNaturalPairingGrant === receiveGrant) {
      pendingNaturalPairingGrant = null
    }
  }
}

function startObservation() {
  if (observationId) return

  if (!port && !connectHost()) {
    return
  }

  observationId = crypto.randomUUID()
  sendToHost("observe", observationId)
}

function canDiscoverTarget(target) {
  return naturalPairingEnabled &&
    eligibleTabs.get(target.tabId) === target &&
    !target.isDetached &&
    !disabledTabs.has(target.tabId) &&
    !unpairedPullRequestsByTab.get(target.tabId)?.has(target.pullRequest) &&
    !pairsByTab.has(target.tabId) &&
    !pending
}

function beginVisit(target) {
  if (discovery?.target === target || !canDiscoverTarget(target)) {
    return
  }

  const token = ++visitSequence
  const controller = new AbortController()
  discovery = {
    target,
    token,
    controller,
    head: null,
    isConfirming: false,
    isValidated: false,
  }
  startObservation()
  if (!observationId) {
    clearDiscovery()
  } else if (isLearningReady) {
    lookupVisitHead(discovery)
  }
}

async function lookupVisitHead(visit) {
  const { target, controller } = visit
  try {
    const head = await globalThis.fetchPullRequestHead(target.pullRequest, controller.signal)
    if (discovery !== visit) return

    const tab = await browser.tabs.get(target.tabId)
    if (discovery !== visit) return

    if (!head || !tab.active || tab.incognito || !tabMatchesTarget(tab, target) || !canDiscoverTarget(target)) {
      stopDiscovery()
      return
    }

    target.learningId ??= crypto.randomUUID()
    target.hasLearning = true
    visit.head = head
    postToHost({
      type: "visit",
      id: target.learningId,
      head,
      visit: visit.token,
    })
  } catch {
    if (discovery === visit) {
      stopDiscovery()
    }
  }
}

async function confirmVisit(visit, proposedHead) {
  if (!visit.head || visit.isConfirming || !sameHead(proposedHead, visit.head)) {
    return
  }

  visit.isConfirming = true
  const { target, head, controller } = visit
  try {
    // A force push between selection and terminal focus invalidates the match.
    const currentHead = await globalThis.fetchPullRequestHead(target.pullRequest, controller.signal)
    if (discovery !== visit) return

    const tab = await browser.tabs.get(target.tabId)
    if (discovery !== visit) return

    if (!sameHead(currentHead, head)) {
      clearDiscovery()
      forgetLearning(target)
      return
    }
    if (!tab.active || tab.incognito || !tabMatchesTarget(tab, target) || !canDiscoverTarget(target)) {
      stopDiscovery()
      return
    }

    visit.isValidated = true
    postToHost({
      type: "confirm",
      id: target.learningId,
      head,
      visit: visit.token,
    })
  } catch {
    if (discovery === visit) {
      stopDiscovery()
    }
  }
}

function sameHead(candidate, expected) {
  return candidate?.sha === expected.sha &&
    candidate.repository === expected.repository &&
    candidate.branch === expected.branch
}

function clearDiscovery() {
  if (!discovery) return

  const { controller } = discovery
  discovery = null
  controller.abort()
}

function stopDiscovery() {
  if (!discovery) return

  const { target, head, isValidated } = discovery
  clearDiscovery()
  if (isValidated) {
    // Confirmation may already have bound the terminal even before its reply arrives.
    forgetLearning(target)
  } else if (head) {
    sendToHost("unwatch", target.learningId)
  }
}

function forgetLearning(target) {
  if (!target.hasLearning) return

  target.hasLearning = false
  const pair = pairsById.get(target.learningId)
  if (pair) {
    removePair(pair)
  }
  sendToHost("forget", target.learningId)
}

function enableDebugLogging() {
  debugEnabled = true
}

function disableDebugLogging() {
  debugEnabled = false
  debugEntries.length = 0
}

function getDebugLog() {
  return debugEntries.join("\n")
}

function recordDebugEvent(event) {
  if (!debugEnabled) return

  if (debugEntries.length === maxDebugEntries) {
    debugEntries.shift()
  }
  debugEntries.push(`${new Date().toISOString()} ${event}`)
}

function armTarget(target) {
  stopDiscovery()
  if (!port && !connectHost()) return
  forgetLearning(target)
  if (!port) return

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
  recordDebugEvent("Pairing started. Waiting for a terminal.")
  sendToHost("arm", id)
  renderAllToolbars()
}

function cancelPending() {
  const { id } = pending
  clearPending()
  recordDebugEvent("Pairing cancelled.")
  sendToHost("forget", id)
  renderAllToolbars()
}

function forgetPair(pair) {
  if (!pair) return

  removePair(pair)
  sendToHost("forget", pair.id)
}

function clearPending() {
  if (!pending) return

  clearTimeout(pending.timer)
  pending = null
}

function expireTarget(id) {
  if (pending?.id !== id) return

  pending.target.didExpire = true
  recordDebugEvent("Pairing expired.")
  clearPending()
  sendToHost("forget", id)
  renderAllToolbars()
}

function removePair(pair) {
  pairsById.delete(pair.id)
  pairsByTab.delete(pair.tabId)
  recordDebugEvent("Tab unpaired.")

  const target = eligibleTabs.get(pair.tabId)
  if (target) {
    if (target.learningId === pair.id) {
      target.hasLearning = false
    }
    renderToolbar(target)
  }
}

function connectHost() {
  let connection
  try {
    connection = browser.runtime.connectNative(nativeHost)
  } catch {
    recordDebugEvent("Could not connect to the Ptyxis helper.")
    isHostUnavailable = true
    renderAllToolbars()
    return false
  }

  port = connection
  isHostUnavailable = false
  recordDebugEvent("Requested a connection to the Ptyxis helper.")
  connection.onMessage.addListener((message) => {
    if (port === connection) handleHostMessage(message)
  })
  connection.onDisconnect.addListener(() => {
    if (port !== connection) return

    recordDebugEvent("Ptyxis helper disconnected.")
    resetConnection()
  })
  return true
}

function sendToHost(type, id) {
  postToHost({
    type,
    id,
  })
}

function postToHost(message) {
  if (!port) return

  const connection = port
  try {
    connection.postMessage(message)
  } catch {
    recordDebugEvent("Could not send a message to the Ptyxis helper.")
    resetConnection()
    connection.disconnect()
  }
}

function resetConnection() {
  port = null
  observationId = null
  isLearningReady = false
  clearDiscovery()
  isHostUnavailable = true
  clearPending()
  pairsById.clear()
  pairsByTab.clear()

  for (const target of eligibleTabs.values()) {
    target.didExpire = false
    target.hasLearning = false
  }

  renderAllToolbars()
}

function handleHostMessage(message) {
  if (typeof message?.id !== "string") return

  const { type, id } = message
  if (type === "learning-ready" && id === observationId && !isLearningReady) {
    isLearningReady = true
    if (discovery) {
      lookupVisitHead(discovery)
    }
    return
  }

  const visit = discovery
  if (visit && id === visit.target.learningId && message.visit === visit.token) {
    if (type === "confirm") {
      confirmVisit(visit, message.head)
    } else if (type === "paired" && visit.isValidated) {
      clearDiscovery()
      registerPair(id, visit.target, true)
    }
    return
  }

  if (type === "paired" && pending?.id === id && !("visit" in message)) {
    if (performance.now() >= pending.deadline) {
      expireTarget(id)
      return
    }

    finishPairing(id)
    return
  }
  if ((type === "expired" || type === "forgotten") && pending?.id === id) {
    pending.target.didExpire = type === "expired"
    clearPending()
    if (type === "expired") {
      recordDebugEvent("Pairing expired.")
    } else {
      recordDebugEvent("Ptyxis helper cancelled pairing.")
    }
    renderAllToolbars()
    return
  }

  const pair = pairsById.get(id)
  if (!pair) return

  if (type === "selected") {
    showPairedTab(pair)
  } else if (type === "reverse-ready") {
    pair.reverseReady = true
    const target = eligibleTabs.get(pair.tabId)
    if (target) {
      renderToolbar(target)
    }
  } else if (type === "forgotten") {
    removePair(pair)
  }
}

function finishPairing(id) {
  const { target } = pending
  clearPending()
  registerPair(id, target, false)
}

function registerPair(id, target, reverseReady) {
  if (pairsByTab.has(target.tabId)) {
    sendToHost("forget", id)
    return
  }

  const unpairedPullRequests = unpairedPullRequestsByTab.get(target.tabId)
  unpairedPullRequests?.delete(target.pullRequest)

  const pair = {
    id,
    tabId: target.tabId,
    pullRequest: target.pullRequest,
    reverseReady,
  }
  pairsById.set(id, pair)
  pairsByTab.set(target.tabId, pair)

  recordDebugEvent("Tab paired with a terminal.")
  renderAllToolbars()
}

function isCurrentPair(target, pair) {
  return eligibleTabs.get(pair.tabId) === target && getLivePair(target) === pair
}

function tabMatchesTarget(tab, target) {
  return tab.windowId === target.windowId && pullRequestFromUrl(tab.url) === target.pullRequest
}

async function handleWindowFocus(windowId) {
  if (windowId === activationWindowId) return

  const previousWindowId = activationWindowId
  activationWindowId = windowId
  const version = ++activationVersion
  // Losing Firefox focus lets the terminal supply evidence for the current visit.
  if (windowId < 0) return

  stopDiscovery()
  // Initial window focus may be Firefox restoring its previous session.
  if (!naturalPairingEnabled || previousWindowId === undefined) {
    return
  }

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
  if (activationVersion !== version || !tab || tab.incognito || terminalActivations.has(tab.id)) {
    return
  }

  const target = eligibleTabs.get(tab.id)
  if (target && tabMatchesTarget(tab, target)) {
    beginVisit(target)
  }
}

async function handleTabActivation({ tabId, windowId }) {
  if (discovery?.target.windowId === windowId && discovery.target.tabId !== tabId) {
    stopDiscovery()
  }

  const terminalActivation = terminalActivations.get(tabId)
  if (terminalActivation?.windowId === windowId) {
    terminalActivations.delete(tabId)
    if (windowId === activationWindowId) {
      activationVersion += 1
    }
    return
  }
  if (activationWindowId !== undefined && activationWindowId !== windowId) {
    return
  }

  const version = ++activationVersion
  const target = eligibleTabs.get(tabId)
  const pair = getLivePair(target)
  if (!target || (!pair?.reverseReady && !naturalPairingEnabled)) {
    return
  }

  let tab
  try {
    const window = await browser.windows.get(windowId)
    if (!window.focused || activationVersion !== version) {
      return
    }

    tab = await browser.tabs.get(tabId)
  } catch {
    return
  }

  if (
    activationVersion !== version ||
    !tab.active ||
    eligibleTabs.get(tabId) !== target ||
    !tabMatchesTarget(tab, target)
  ) {
    return
  }

  if (!pair) {
    if (!tab.incognito) {
      beginVisit(target)
    }
    return
  }
  if (!pair.reverseReady || !isCurrentPair(target, pair)) {
    return
  }

  recordDebugEvent("Requested selection of the paired Ptyxis tab.")
  sendToHost("select", pair.id)
}

async function showPairedTab(pair) {
  const target = eligibleTabs.get(pair.tabId)
  // Two tab lookups may resolve out of order after a quick terminal switch.
  const version = ++selectionVersion
  if (!isCurrentPair(target, pair)) return

  let tab
  try {
    tab = await browser.tabs.get(target.tabId)
  } catch {
    if (isCurrentPair(target, pair)) {
      removeTab(target.tabId)
    }
    return
  }

  if (selectionVersion !== version || !isCurrentPair(target, pair)) {
    return
  }

  if (!tabMatchesTarget(tab, target)) {
    observeTab(tab)
    return
  }

  if (tab.active || terminalActivations.has(target.tabId)) {
    return
  }

  const activation = {
    windowId: target.windowId,
  }
  terminalActivations.set(target.tabId, activation)

  try {
    await browser.tabs.update(target.tabId, {
      active: true,
    })
    recordDebugEvent("Selected the paired Firefox tab.")
  } catch {
    if (terminalActivations.get(target.tabId) === activation) {
      terminalActivations.delete(target.tabId)
    }
    recordDebugEvent("Could not select the paired Firefox tab.")
  }
}

function renderAllToolbars() {
  for (const target of eligibleTabs.values()) {
    renderToolbar(target)
  }
}

function getPairingState(tabId, target) {
  if (disabledTabs.has(tabId)) {
    return pairingStates.disabled
  }
  if (!target) {
    return pairingStates.ineligible
  }
  const pair = getLivePair(target)
  if (pair?.reverseReady) {
    return pairingStates.twoWay
  }
  if (pair) {
    return pairingStates.paired
  }
  if (pairsByTab.has(tabId)) {
    return pairingStates.pairedElsewhere
  }
  if (pending?.target === target) {
    return pairingStates.waiting
  }
  if (pending) {
    return pairingStates.busy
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
  ignoreClosedTab(browser.browserAction.setTitle({
    tabId,
    title: `OMP Tab Tether: ${target.pullRequest} — ${status}`,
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
