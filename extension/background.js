"use strict"

const github = "https://github.com"
const nativeHost = "org.omp.tab_tether"
const pairingTimeoutMs = 30 * 1000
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
    status: "Select a Ptyxis terminal within 30 seconds.",
    action: "cancel",
    badge: "?",
  },
  busy: {
    status: "Another tab is waiting to pair. Cancel it or finish pairing there.",
    action: null,
    badge: "…",
  },
  paired: {
    status: "Paired with a Ptyxis terminal.",
    action: "unpair",
    badge: "ON",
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
const pairedTabs = new Map()
const debugEntries = []
let pending = null
let port = null
let isHostUnavailable = false
let selectionVersion = 0
let debugEnabled = false

Object.assign(globalThis, {
  getPopupState,
  runPairingAction,
  enableDebugLogging,
  disableDebugLogging,
  getDebugLog,
})

browser.tabs.onCreated.addListener(observeTab)
browser.tabs.onUpdated.addListener((_id, _changes, tab) => observeTab(tab), {
  properties: ["url", "status"],
})
browser.tabs.onRemoved.addListener(stopTrackingTab)
browser.tabs.onDetached.addListener((tabId) => {
  stopTrackingTab(tabId)
  resetToolbar(tabId)
})
browser.tabs.onAttached.addListener(refreshTab)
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
      pairId: null,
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
  forgetTarget(target)
}

function getPopupState(tabId) {
  const target = eligibleTabs.get(tabId)
  const { status, action } = getPairingState(target)
  return {
    status,
    action,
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
  if (getPairingState(target).action !== expectedAction) {
    return false
  }

  if (expectedAction === "pair") {
    armTarget(target)
  } else {
    forgetTarget(target)
  }
  return true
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
  if (!port && !connectHost()) return

  const id = crypto.randomUUID()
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

function forgetTarget(target) {
  if (pending?.target === target) {
    const { id } = pending
    clearPending()
    recordDebugEvent("Pairing cancelled.")
    sendToHost("forget", id)
    renderAllToolbars()
  } else if (target.pairId) {
    const { pairId } = target
    removePair(target)
    sendToHost("forget", pairId)
  }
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

function removePair(target) {
  pairedTabs.delete(target.pairId)
  target.pairId = null
  recordDebugEvent("Tab unpaired.")
  if (eligibleTabs.has(target.tabId)) {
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
  if (!port) return

  const connection = port
  try {
    connection.postMessage({
      type,
      id,
    })
  } catch {
    recordDebugEvent("Could not send a message to the Ptyxis helper.")
    resetConnection()
    connection.disconnect()
  }
}

function resetConnection() {
  port = null
  isHostUnavailable = true
  clearPending()
  pairedTabs.clear()

  for (const target of eligibleTabs.values()) {
    target.pairId = null
    target.didExpire = false
  }

  renderAllToolbars()
}

function handleHostMessage(message) {
  if (typeof message?.id !== "string") return

  const { type, id } = message
  if (type === "paired" && pending?.id === id) {
    if (performance.now() >= pending.deadline) {
      expireTarget(id)
      return
    }

    const { target } = pending
    clearPending()
    target.pairId = id
    pairedTabs.set(id, target)
    recordDebugEvent("Tab paired with a terminal.")
    renderAllToolbars()
  } else if (type === "selected" && pairedTabs.has(id)) {
    showPairedTab(id)
  } else if ((type === "expired" || type === "forgotten") && pending?.id === id) {
    pending.target.didExpire = type === "expired"
    clearPending()
    if (type === "expired") {
      recordDebugEvent("Pairing expired.")
    } else {
      recordDebugEvent("Ptyxis helper cancelled pairing.")
    }
    renderAllToolbars()
  } else if (type === "forgotten" && pairedTabs.has(id)) {
    removePair(pairedTabs.get(id))
  }
}

async function showPairedTab(id) {
  const target = pairedTabs.get(id)
  // Two tab lookups may resolve out of order after a quick terminal switch.
  const version = ++selectionVersion
  let tab
  try {
    tab = await browser.tabs.get(target.tabId)
  } catch {
    if (pairedTabs.get(id) === target) stopTrackingTab(target.tabId)
    return
  }

  if (pairedTabs.get(id) !== target || selectionVersion !== version) return

  if (tab.windowId !== target.windowId || pullRequestFromUrl(tab.url) !== target.pullRequest) {
    observeTab(tab)
    return
  }

  if (tab.active) return

  try {
    await browser.tabs.update(target.tabId, {
      active: true,
    })
    recordDebugEvent("Selected the paired Firefox tab.")
  } catch {
    recordDebugEvent("Could not select the paired Firefox tab.")
  }
}

function renderAllToolbars() {
  for (const target of eligibleTabs.values()) {
    renderToolbar(target)
  }
}

function getPairingState(target) {
  if (!target) {
    return pairingStates.ineligible
  }
  if (target.pairId) {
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
  const { badge, status } = getPairingState(target)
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
