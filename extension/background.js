"use strict"

const github = "https://github.com"
const githubApi = "https://api.github.com"
const githubRepositoryPattern = /^[A-Za-z\d-]+\/[A-Za-z\d_.-]+$/
const naturalPairingPermission = {
  origins: [`${githubApi}/*`],
  data_collection: ["browsingActivity"],
}
const nativeHost = "org.omp.tab_tether"
const pairingTimeoutSeconds = 30
const discoveryLookupTimeoutMs = 5_000
const discoveryWatchTimeoutMs = 30_000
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
let discovery = null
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
browser.tabs.onDetached.addListener((tabId) => {
  terminalActivations.delete(tabId)
  stopTrackingTab(tabId)
  resetToolbar(tabId)
})
browser.tabs.onAttached.addListener(refreshTab)
browser.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== activationWindowId) {
    activationVersion += 1
  }
  if (windowId >= 0 && discovery && discovery.target.windowId !== windowId) {
    stopDiscovery()
  }
})
browser.permissions.onAdded.addListener((permissions) => {
  if (includesNaturalPairingPermission(permissions)) pendingNaturalPairingGrant?.(true)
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
  if (target && (target.windowId !== tab.windowId || target.pullRequest !== pullRequest)) {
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
      didExpire: false,
    }
    eligibleTabs.set(tab.id, target)
  }

  renderToolbar(target)
}

function stopTrackingTab(tabId) {
  const target = eligibleTabs.get(tabId)
  if (!target) return

  eligibleTabs.delete(tabId)
  if (discovery?.target === target) {
    stopDiscovery()
  }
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
  if (!target || disabledTabs.has(target.tabId)) {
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
  return {
    status,
    action,
    tetherEnabled: !isDisabled,
    canToggleTether: action === "unpair" || isDisabled,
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
    if (!unpairedPullRequestsByTab.has(tabId)) {
      unpairedPullRequestsByTab.set(tabId, new Set())
    }
    unpairedPullRequestsByTab.get(tabId).add(target.pullRequest)
    forgetPair(getLivePair(target))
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
  stopTrackingTab(tabId)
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

  if (naturalPairingEnabled) startObservation()
}

function includesNaturalPairingPermission({ origins, data_collection: dataCollection }) {
  return origins?.includes(`${githubApi}/*`) || dataCollection?.includes("browsingActivity")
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
    if (naturalPairingEnabled) startObservation()
  } else {
    pendingNaturalPairingGrant?.(false)
    naturalPairingEnabled = false
    stopDiscovery()
    if (observationId) {
      const id = observationId
      observationId = null
      sendToHost("unwatch", id)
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
    if (pendingNaturalPairingGrant === receiveGrant) pendingNaturalPairingGrant = null
  }
}

function startObservation() {
  if (observationId || (!port && !connectHost())) return

  observationId = crypto.randomUUID()
  sendToHost("observe", observationId)
}

function canDiscoverTarget(target) {
  return naturalPairingEnabled &&
    eligibleTabs.get(target.tabId) === target &&
    !disabledTabs.has(target.tabId) &&
    !unpairedPullRequestsByTab.get(target.tabId)?.has(target.pullRequest) &&
    !pairsByTab.has(target.tabId) &&
    !pending
}

async function discoverSelectedTab(target) {
  if (discovery?.target === target || !canDiscoverTarget(target)) {
    return
  }

  startObservation()
  if (!observationId) return

  const candidate = {
    target,
    controller: new AbortController(),
    id: null,
    head: null,
    isConfirming: false,
    timer: setTimeout(stopDiscovery, discoveryLookupTimeoutMs),
  }
  discovery = candidate

  try {
    const head = await fetchPullRequestHead(target.pullRequest, candidate.controller.signal)
    if (discovery !== candidate) return

    const tab = await browser.tabs.get(target.tabId)
    if (discovery !== candidate) return

    if (!head || !tab.active || !tabMatchesTarget(tab, target) || !canDiscoverTarget(target)) {
      stopDiscovery()
      return
    }

    clearTimeout(candidate.timer)
    candidate.timer = setTimeout(stopDiscovery, discoveryWatchTimeoutMs)
    candidate.id = crypto.randomUUID()
    candidate.head = head
    postToHost({
      type: "watch",
      id: candidate.id,
      head,
    })
  } catch {
    if (discovery === candidate) stopDiscovery()
  }
}

async function fetchPullRequestHead(pullRequest, signal) {
  const [repository, number] = pullRequest.split("#")
  const response = await fetch(`${githubApi}/repos/${repository}/pulls/${number}`, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    cache: "no-store",
    signal,
    headers: {
      Accept: "application/vnd.github+json",
    },
  })
  if (!response.ok) return null

  const data = await response.json()
  const baseRepository = data?.base?.repo
  if (
    !Number.isSafeInteger(data?.number) ||
    String(data.number) !== number ||
    baseRepository?.private !== false ||
    typeof baseRepository.full_name !== "string" ||
    baseRepository.full_name.toLowerCase() !== repository
  ) {
    return null
  }

  const { head } = data
  if (
    head?.repo?.private !== false ||
    typeof head.repo.full_name !== "string" ||
    !githubRepositoryPattern.test(head.repo.full_name) ||
    typeof head.ref !== "string" ||
    !head.ref ||
    typeof head.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(head.sha)
  ) {
    return null
  }

  return {
    repository: head.repo.full_name.toLowerCase(),
    branch: head.ref,
    sha: head.sha,
  }
}

async function confirmDiscovery(candidate) {
  if (candidate.isConfirming) return
  candidate.isConfirming = true

  const { target, head } = candidate
  try {
    // A force push between selection and terminal focus invalidates the match.
    const currentHead = await fetchPullRequestHead(target.pullRequest, candidate.controller.signal)
    if (discovery !== candidate) return

    const tab = await browser.tabs.get(target.tabId)
    if (discovery !== candidate) return

    if (
      currentHead?.sha !== head.sha ||
      currentHead.repository !== head.repository ||
      currentHead.branch !== head.branch ||
      !tab.active ||
      !tabMatchesTarget(tab, target) ||
      !canDiscoverTarget(target)
    ) {
      stopDiscovery()
      return
    }

    clearDiscovery()
    registerPair(candidate.id, target, true)
  } catch {
    if (discovery === candidate) stopDiscovery()
  }
}

function clearDiscovery() {
  if (!discovery) return

  const { timer, controller } = discovery
  discovery = null
  clearTimeout(timer)
  controller.abort()
}

function stopDiscovery() {
  const id = discovery?.id
  clearDiscovery()
  if (id) sendToHost("unwatch", id)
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
  clearDiscovery()
  isHostUnavailable = true
  clearPending()
  pairsById.clear()
  pairsByTab.clear()

  for (const target of eligibleTabs.values()) {
    target.didExpire = false
  }

  renderAllToolbars()
}

function handleHostMessage(message) {
  if (typeof message?.id !== "string") return

  const { type, id } = message
  if (id === discovery?.id) {
    if (type === "discovered") confirmDiscovery(discovery)
    if (type === "forgotten") clearDiscovery()
    return
  }

  if (type === "paired" && pending?.id === id) {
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
  const unpairedPullRequests = unpairedPullRequestsByTab.get(target.tabId)
  unpairedPullRequests?.delete(target.pullRequest)

  const previousPair = pairsByTab.get(target.tabId)
  if (previousPair) {
    pairsById.delete(previousPair.id)
  }

  const pair = {
    id,
    tabId: target.tabId,
    pullRequest: target.pullRequest,
    reverseReady,
  }
  pairsById.set(id, pair)
  pairsByTab.set(target.tabId, pair)
  if (previousPair) {
    sendToHost("forget", previousPair.id)
  }

  recordDebugEvent("Tab paired with a terminal.")
  renderAllToolbars()
}

function isCurrentPair(target, pair) {
  return eligibleTabs.get(pair.tabId) === target && getLivePair(target) === pair
}

function tabMatchesTarget(tab, target) {
  return tab.windowId === target.windowId && pullRequestFromUrl(tab.url) === target.pullRequest
}

async function handleTabActivation({ tabId, windowId }) {
  const terminalActivation = terminalActivations.get(tabId)
  if (terminalActivation?.windowId === windowId) {
    terminalActivations.delete(tabId)
    if (windowId === activationWindowId) {
      activationVersion += 1
    }
    if (discovery?.target.windowId === windowId && discovery.target.tabId !== tabId) {
      stopDiscovery()
    }
    return
  }

  const version = ++activationVersion
  activationWindowId = windowId
  const target = eligibleTabs.get(tabId)
  const pair = getLivePair(target)
  if (!pair?.reverseReady && !naturalPairingEnabled) {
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

  if (activationVersion !== version || !tab.active) {
    return
  }
  if (discovery && discovery.target !== target) stopDiscovery()
  if (!target || eligibleTabs.get(tabId) !== target || !tabMatchesTarget(tab, target)) {
    return
  }

  if (!pair) {
    if (!tab.incognito) await discoverSelectedTab(target)
    return
  }
  if (!pair.reverseReady || !isCurrentPair(target, pair)) return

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
