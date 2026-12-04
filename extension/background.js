"use strict"

const {
  github,
  pullRequestFromUrl,
  standaloneCommitFromUrl,
  firefoxContext,
  PullRequestGroups,
} = globalThis.pullRequestViews

const githubApiOriginPermission = "https://api.github.com/*"
const naturalPairingPermission = {
  origins: [githubApiOriginPermission],
  data_collection: ["browsingActivity"],
}
const nativeHost = "org.omp.tab_tether"
const groupSelectionCapability = "00000000-0000-4000-8000-000000000000"
const maxTerminalSiblings = 64
const browserSelectionProofMs = 500
const pairingTimeoutSeconds = 30
const consentPromptTimeoutMs = 120_000
const maxDebugEntries = 50
const waitingForNaturalPairing = "Waiting for the Ptyxis helper to report that natural pairing is ready. If it stays here, check the helper version or pair manually."
const waitingForTerminalEvidence = "Natural pairing is waiting for matching terminal evidence. Switch to the corresponding Ptyxis terminal, or pair manually if needed."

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
    status: "Paired with this pull request. Terminal-to-Firefox switching only.",
    action: "add",
    badge: "ON",
  },
  twoWay: {
    status: "Paired in both directions with this pull request.",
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
    status: "Ptyxis helper unavailable. Check the native host installation, then try again.",
    action: "pair",
    badge: "!",
  },
  legacyGroup: {
    status: "This pull request has multiple terminals. Update the Ptyxis helper for Firefox-to-terminal switching.",
    action: "add",
    badge: "ON",
  },
  fullGroup: {
    status: "This pull request has reached its terminal-link limit.",
    action: null,
    badge: "ON",
  },
  expired: {
    status: "Pairing expired. You can try again.",
    action: "pair",
    badge: "!",
  },
}

const eligibleTabs = new Map()
const groups = new PullRequestGroups()
const pairsById = new Map()
const commitOpenings = new Map()
const newTabLoads = new Map()
const disabledTabs = new Set()
const terminalActivations = new Map()
const automaticallyActiveTabs = new Map()
const debugEntries = []
let debugLog = ""
let pending = null
let port = null
let observationId = null
let isLearningReady = false
let isGroupSelectionReady = false
let terminalSelectionTarget = null
let discovery = null
let visitSequence = 0
let naturalPairingEnabled = false
let pendingNaturalPairingGrant = null
let isHostUnavailable = false
let selectionVersion = 0
let pendingBrowserRestore = null
let activationVersion = 0
let pendingNewTabSelection = null
let activationWindowId
let lastFirefoxWindowId
let viewSequence = 0
let manualSequence = 0
let debugEnabled = false

Object.assign(globalThis, {
  getPopupState,
  runPairingAction,
  removeTerminalLink,
  setTetherEnabled,
  naturalPairingPermission,
  setNaturalPairingEnabled,
  enableDebugLogging,
  disableDebugLogging,
})

browser.tabs.onCreated.addListener(observeCreatedTab)
browser.tabs.onUpdated.addListener(observeUpdatedTab, {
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
    recordDebugEvent("Firefox revoked a permission required for natural pairing.")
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
  const target = eligibleTabs.get(tabId)
  const revision = target?.revision
  let tab
  try {
    tab = await browser.tabs.get(tabId)
  } catch {
    // The tab may have closed before Firefox returned its metadata.
    return
  }

  if (eligibleTabs.get(tabId) === target && target?.revision === revision) {
    observeTab(tab, {
      attached: true,
    })
  }
}

function observeCreatedTab(tab) {
  if (!tab.discarded && isBlankNewTab(tab.url)) {
    newTabLoads.set(tab.id, {
      windowId: tab.windowId,
      context: firefoxContext(tab),
    })
  }

  const opener = eligibleTabs.get(tab.openerTabId)
  const commit = standaloneCommitFromUrl(tab.url)
  if (
    commit &&
    opener &&
    !opener.isDetached &&
    opener.windowId === tab.windowId &&
    opener.group.context === firefoxContext(tab) &&
    commit.repository === opener.pullRequest.split("#")[0]
  ) {
    // Never retain a blank tab's opener as proof for a later navigation.
    const opening = {
      commit,
      pullRequest: opener.pullRequest,
      context: opener.group.context,
      isVerified: false,
    }
    commitOpenings.set(tab.id, opening)
    confirmCommitOpening(tab.id, opening, opener)
  }
  observeTab(tab)
}

function observeUpdatedTab(tabId, changes, tab) {
  // Firefox still exposes completion when it cannot disclose the loaded URL.
  if (changes.status === "complete" && !tab.url) forgetNewTab(tabId)
  observeTab(tab)
}

function isBlankNewTab(url) {
  return !url || url === "about:blank" || url === "about:newtab"
}

function forgetNewTab(tabId) {
  newTabLoads.delete(tabId)
  if (pendingNewTabSelection?.tabId === tabId) pendingNewTabSelection = null
}

function takeNewTabSelection(tab, context) {
  if (!newTabLoads.has(tab.id) || isBlankNewTab(tab.url)) return null

  const selection = pendingNewTabSelection
  forgetNewTab(tab.id)
  if (
    selection?.tabId === tab.id &&
    selection.windowId === tab.windowId &&
    selection.context === context &&
    selection.version === activationVersion &&
    tab.active
  ) {
    return selection
  }
  return null
}

async function followNewTabSelection(target, selection) {
  const { revision } = target
  try {
    const window = await browser.windows.get(selection.windowId)
    if (!window.focused || selection.version !== activationVersion) return

    const tab = await readLiveTab(target)
    if (
      !tab?.active ||
      tab.windowId !== selection.windowId ||
      target.revision !== revision ||
      selection.version !== activationVersion ||
      eligibleTabs.get(tab.id) !== target
    ) {
      return
    }
    followManualFirefoxView(tab)
  } catch {
    // The new tab or its window may close before its first load is observed.
  }
}

function resolvePullRequest(tab) {
  const pullRequest = pullRequestFromUrl(tab.url)
  if (pullRequest) return pullRequest

  const opening = commitOpenings.get(tab.id)
  if (!opening?.isVerified || opening.context !== firefoxContext(tab)) return null

  const commit = standaloneCommitFromUrl(tab.url)
  if (commit?.repository === opening.commit.repository && commit.sha === opening.commit.sha) {
    return opening.pullRequest
  }
  return null
}

function observeCommitOpening(tab) {
  const opening = commitOpenings.get(tab.id)
  if (!opening) return

  const commit = standaloneCommitFromUrl(tab.url)
  if (commit?.repository !== opening.commit.repository || commit.sha !== opening.commit.sha) {
    commitOpenings.delete(tab.id)
  }
}

async function confirmCommitOpening(tabId, opening, opener) {
  const { revision, windowId } = opener
  const { context, commit } = opening
  try {
    const [openerTab, tab] = await Promise.all([
      browser.tabs.get(opener.tabId),
      browser.tabs.get(tabId),
    ])
    if (commitOpenings.get(tabId) !== opening) return

    const currentCommit = standaloneCommitFromUrl(tab.url)
    if (
      eligibleTabs.get(opener.tabId) !== opener ||
      opener.revision !== revision ||
      !tabMatchesTarget(openerTab, opener) ||
      pullRequestFromUrl(openerTab.url) !== opener.pullRequest ||
      tab.windowId !== windowId ||
      firefoxContext(tab) !== context ||
      currentCommit?.repository !== commit.repository ||
      currentCommit.sha !== commit.sha
    ) {
      commitOpenings.delete(tabId)
      return
    }

    opening.isVerified = true
    observeTab(tab)
    if (opening.manualVersion === activationVersion && tab.active && activationWindowId === windowId) {
      followManualFirefoxView(tab)
    }
  } catch {
    if (commitOpenings.get(tabId) === opening) commitOpenings.delete(tabId)
  }
}

function observeTab(tab, { attached = false } = {}) {
  let target = eligibleTabs.get(tab.id)
  if (target?.isDetached && !attached) return

  observeCommitOpening(tab)
  const pullRequest = resolvePullRequest(tab)
  const context = firefoxContext(tab)
  const newTabSelection = takeNewTabSelection(tab, context)
  if (target && (target.pullRequest !== pullRequest || target.group.context !== context)) {
    stopTrackingTab(target)
    if (!pullRequest) resetToolbar(tab.id)
    target = null
  }

  if (!pullRequest) return

  if (!target) {
    const group = groups.forView(pullRequest, context)
    group.returningTabId = null
    target = {
      tabId: tab.id,
      windowId: tab.windowId,
      pullRequest,
      group,
      viewId: ++viewSequence,
      revision: 0,
      manualOrder: 0,
      isPrivate: Boolean(tab.incognito),
      isDetached: false,
      didExpire: false,
    }
    group.views.add(target)
    eligibleTabs.set(tab.id, target)
  } else {
    target.windowId = tab.windowId
    target.isDetached = false
  }

  renderToolbar(target)
  if (newTabSelection) followNewTabSelection(target, newTabSelection)
}

function detachTab(tabId) {
  forgetNewTab(tabId)
  terminalActivations.delete(tabId)
  const opening = commitOpenings.get(tabId)
  if (!opening?.isVerified) commitOpenings.delete(tabId)

  const target = eligibleTabs.get(tabId)
  if (!target) return
  if (automaticallyActiveTabs.get(target.windowId) === tabId) {
    automaticallyActiveTabs.delete(target.windowId)
  }
  cancelTerminalSelection(target)

  target.isDetached = true
  target.revision += 1
  if (discovery?.target === target) {
    stopDiscovery()
  }
  if (pending?.target === target) {
    cancelPending()
  }
  resetToolbar(tabId)
}

function stopTrackingTab(target) {
  const { group, tabId } = target
  if (automaticallyActiveTabs.get(target.windowId) === tabId) {
    automaticallyActiveTabs.delete(target.windowId)
  }
  eligibleTabs.delete(tabId)
  group.views.delete(target)
  cancelTerminalSelection(target)
  if (discovery?.target === target) {
    recordDebugEvent("Natural pairing stopped because the pull request view closed or changed.")
    clearDiscovery()
  }
  forgetLearning(target)
  if (pending?.target === target) {
    cancelPending()
  }

  forgetUnattendedLearnedLinks(group)

  if (group.views.size > 0) return

  if (group.links.size > 0 || group.blocksDiscovery) {
    // An explicit link can resume if the last view navigates back in this session.
    group.returningTabId = tabId
  } else {
    groups.delete(group)
  }
}

function forgetUnattendedLearnedLinks(group) {
  if (!group.links.size) return

  for (const view of group.views) {
    if (!view.isDetached) return
  }

  // A confirmed natural link belongs to the group, not to the visit that proved it.
  for (const pair of group.links.values()) {
    if (pair.isLearned) forgetPair(pair)
  }
}

function removeTab(tabId) {
  forgetNewTab(tabId)
  const target = eligibleTabs.get(tabId)
  if (target) stopTrackingTab(target)

  terminalActivations.delete(tabId)
  commitOpenings.delete(tabId)
  disabledTabs.delete(tabId)
  for (const group of groups.values()) {
    if (group.returningTabId !== tabId) continue

    for (const pair of group.links.values()) {
      forgetPair(pair)
    }
    groups.delete(group)
  }
}

function isLiveTarget(target) {
  return Boolean(target && !target.isDetached && !disabledTabs.has(target.tabId))
}

function popupActionToken(target) {
  if (!target) return null

  return `${target.viewId}:${target.revision}:${target.group.linkRevision}:${pending?.id ?? ""}`
}

function isPopupActionTarget(target, actionToken) {
  return Boolean(
    target &&
    eligibleTabs.get(target.tabId) === target &&
    !target.isDetached &&
    popupActionToken(target) === actionToken
  )
}

function getPopupState(tabId) {
  const target = eligibleTabs.get(tabId)
  const { status, action } = getPairingState(tabId, target)
  const isDisabled = disabledTabs.has(tabId)
  const canToggleTether = Boolean(target && !target.isDetached && (target.group.links.size || isDisabled))
  const links = []
  if (target && !target.isDetached) {
    for (const pair of target.group.links.values()) {
      links.push({
        id: pair.id,
        label: `Terminal ${pair.number}`,
      })
    }
  }
  return {
    status,
    action,
    links,
    actionToken: popupActionToken(target),
    tetherEnabled: !isDisabled,
    canToggleTether,
    naturalPairingEnabled,
    debugEnabled,
    debugLog: getDebugLog(),
  }
}

async function getPopupActionTarget(tabId, actionToken) {
  const target = eligibleTabs.get(tabId)
  if (!isPopupActionTarget(target, actionToken)) return null

  const activeTab = await readLastFocusedFirefoxView()
  if (
    activeTab?.id !== tabId ||
    !isPopupActionTarget(target, actionToken) ||
    !tabMatchesTarget(activeTab, target)
  ) {
    return null
  }
  lastFirefoxWindowId = activeTab.windowId
  return target
}

async function runPairingAction(tabId, expectedAction, actionToken) {
  if (!expectedAction) return false

  const target = await getPopupActionTarget(tabId, actionToken)
  if (!isPopupActionTarget(target, actionToken)) return false
  if (getPairingState(tabId, target).action !== expectedAction) return false

  pendingBrowserRestore = null
  selectionVersion += 1

  if (expectedAction === "cancel") {
    cancelPending()
  } else {
    armTarget(target)
  }
  return true
}

async function removeTerminalLink(tabId, id, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!isPopupActionTarget(target, actionToken)) return false

  const pair = target.group.links.get(id)
  if (!pair) return false

  target.group.blocksDiscovery = true
  forgetPair(pair)
  return true
}

async function setTetherEnabled(tabId, enabled, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!isPopupActionTarget(target, actionToken)) return false

  const isEnabled = !disabledTabs.has(tabId)
  if (isEnabled === enabled || (!enabled && !target.group.links.size)) return false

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
    recordDebugEvent("Natural pairing was not enabled because Firefox did not grant permission.")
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
      recordDebugEvent("Natural pairing enabled. Select a public pull request tab to start an attempt.")
      startObservation()
    } else {
      recordDebugEvent("Natural pairing was not enabled because its Firefox permissions are no longer granted.")
    }
  } else {
    pendingNaturalPairingGrant?.(false)
    naturalPairingEnabled = false
    stopDiscovery()
    recordDebugEvent("Natural pairing disabled.")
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
    isLiveTarget(target) &&
    !target.isPrivate &&
    !target.group.blocksDiscovery &&
    !target.group.links.size &&
    !pending
}

function beginVisit(target) {
  if (discovery?.target === target) return

  if (!canDiscoverTarget(target)) {
    if (!naturalPairingEnabled || target.isPrivate) return

    if (target.group.blocksDiscovery) {
      recordDebugEvent("Natural pairing skipped a previously unpaired pull request. Pair manually to link it again.")
    } else if (pending) {
      recordDebugEvent("Natural pairing skipped while a manual pairing request was pending.")
    }
    return
  }

  recordDebugEvent("Natural pairing attempt started for the selected pull request.")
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
  } else {
    recordDebugEvent(waitingForNaturalPairing)
  }
}

async function lookupVisitHead(visit) {
  const { target, controller } = visit
  try {
    const head = await globalThis.fetchPullRequestHead(target.pullRequest, controller.signal)
    if (discovery !== visit) return

    const tab = await browser.tabs.get(target.tabId)
    if (discovery !== visit) return

    if (!head) {
      stopDiscovery("Natural pairing could not verify a public pull request head. You can still pair manually.")
      return
    }
    if (!tab.active || tab.incognito || !tabMatchesTarget(tab, target) || !canDiscoverTarget(target)) {
      stopDiscovery("Natural pairing stopped because the pull request view was no longer eligible.")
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
    if (discovery === visit) recordDebugEvent(waitingForTerminalEvidence)
  } catch {
    if (discovery === visit) {
      stopDiscovery("Natural pairing could not check the pull request or its Firefox tab. Try again or pair manually.")
    }
  }
}

async function confirmVisit(visit, proposedHead) {
  if (!visit.head || visit.isConfirming) return

  if (!sameHead(proposedHead, visit.head)) {
    recordDebugEvent("Natural pairing ignored a helper confirmation that did not match the selected pull request head.")
    return
  }

  recordDebugEvent("The Ptyxis helper found matching terminal evidence. Rechecking the pull request head.")
  visit.isConfirming = true
  const { target, head, controller } = visit
  try {
    // A force push between selection and terminal focus invalidates the match.
    const currentHead = await globalThis.fetchPullRequestHead(target.pullRequest, controller.signal)
    if (discovery !== visit) return

    const tab = await browser.tabs.get(target.tabId)
    if (discovery !== visit) return

    if (!sameHead(currentHead, head)) {
      if (currentHead) {
        recordDebugEvent("Natural pairing stopped because the pull request head changed. Select the pull request again or pair manually.")
      } else {
        recordDebugEvent("Natural pairing could no longer verify a public pull request head. You can still pair manually.")
      }
      clearDiscovery()
      forgetLearning(target)
      return
    }
    if (!tab.active || tab.incognito || !tabMatchesTarget(tab, target) || !canDiscoverTarget(target)) {
      stopDiscovery("Natural pairing stopped because the pull request view was no longer eligible.")
      return
    }

    visit.isValidated = true
    postToHost({
      type: "confirm",
      id: target.learningId,
      head,
      visit: visit.token,
    })
    if (discovery === visit) {
      recordDebugEvent("Firefox confirmed the pull request head. Waiting for the Ptyxis helper to finish natural pairing.")
    }
  } catch {
    if (discovery === visit) {
      stopDiscovery("Natural pairing could not recheck the pull request or its Firefox tab. Try again or pair manually.")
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

function stopDiscovery(reason = "Natural pairing attempt ended without linking a terminal.") {
  if (!discovery) return

  const { target, head, isValidated } = discovery
  recordDebugEvent(reason)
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
  sendToHost("forget", target.learningId)
}

function enableDebugLogging() {
  if (debugEnabled) return

  debugEnabled = true
  recordDebugEvent("Debug logging enabled.")
  if (!naturalPairingEnabled) {
    recordDebugEvent("Natural pairing is off. Enable it in the Tab Tether popup to try automatic pairing.")
  } else if (isHostUnavailable) {
    recordDebugEvent("The Ptyxis helper was unavailable. Check the native host installation, then select a pull request again.")
  } else if (!isLearningReady) {
    recordDebugEvent(waitingForNaturalPairing)
  } else if (discovery?.isValidated) {
    recordDebugEvent("Waiting for the Ptyxis helper to finish natural pairing.")
  } else if (discovery?.head) {
    recordDebugEvent(waitingForTerminalEvidence)
  } else if (discovery) {
    recordDebugEvent("Natural pairing is checking the selected pull request.")
  } else {
    recordDebugEvent("Natural pairing is ready. Select a public pull request tab to start an attempt.")
  }
}

function disableDebugLogging() {
  debugEnabled = false
  debugEntries.length = 0
  debugLog = ""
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
  // Only fixed diagnostic messages belong here, never browser, helper, or error payloads.
  debugEntries.push(`${new Date().toISOString()} ${event}`)
  debugLog = undefined
}

function armTarget(target) {
  stopDiscovery("Natural pairing stopped because manual pairing started.")
  cancelTerminalSelection(target)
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
  const { group } = pair
  group.links.delete(pair.id)
  group.linkRevision += 1
  if (terminalSelectionTarget?.group === group) cancelTerminalSelection()

  recordDebugEvent("Tab unpaired.")
  renderGroupToolbars(group)
}

function connectHost() {
  let connection
  try {
    connection = browser.runtime.connectNative(nativeHost)
  } catch {
    recordDebugEvent("Could not connect to the Ptyxis helper. Check the native host installation, then try again.")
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

    recordDebugEvent("Ptyxis helper disconnected. Check that it is installed and running before trying again.")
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
  isGroupSelectionReady = false
  terminalSelectionTarget = null
  pendingBrowserRestore = null
  pendingNewTabSelection = null
  selectionVersion += 1
  clearDiscovery()
  isHostUnavailable = true
  clearPending()
  pairsById.clear()
  for (const group of groups.values()) {
    if (!group.links.size) continue

    group.links.clear()
    group.linkRevision += 1
    if (!group.views.size && !group.blocksDiscovery) groups.delete(group)
  }

  for (const target of eligibleTabs.values()) {
    target.didExpire = false
    target.hasLearning = false
  }

  renderAllToolbars()
}

function handleHostMessage(message) {
  if (typeof message?.id !== "string") return

  const { type, id } = message
  if (id === groupSelectionCapability) {
    if (type === "group-select-ready") {
      isGroupSelectionReady = true
      renderAllToolbars()
    } else if (type === "selection-cleared" && isGroupSelectionReady) {
      terminalSelectionTarget = null
      pendingBrowserRestore = null
      selectionVersion += 1
    }
    return
  }

  if (type === "selection-verified") {
    finishVerifiedBrowserRestore(id, message.visit)
    return
  }

  if (type === "learning-ready" && id === observationId && !isLearningReady) {
    isLearningReady = true
    recordDebugEvent("The Ptyxis helper is ready for natural pairing.")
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
      finishLearnedPair(visit)
    }
    return
  }

  if (type === "paired" && pending?.id === id && !("visit" in message)) {
    if (performance.now() >= pending.deadline) {
      expireTarget(id)
      return
    }

    finishPairing(pending)
    return
  }
  if (type === "reverse-ready" && pending?.id === id) {
    pending.reverseReady = true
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
    terminalSelectionTarget = null
    pair.manualOrder = ++manualSequence
    showPairedTab(pair)
  } else if (type === "reverse-ready") {
    pair.reverseReady = true
    renderGroupToolbars(pair.group)
  } else if (type === "forgotten") {
    removePair(pair)
  }
}

async function finishPairing(request) {
  if (request.isCheckingView) return

  request.isCheckingView = true
  terminalSelectionTarget = null
  selectionVersion += 1
  const manualOrder = ++manualSequence
  const { id, target } = request
  const tab = await readLiveTab(target)
  if (pending !== request) return

  if (!tab) {
    cancelPending()
    return
  }
  if (performance.now() >= request.deadline) {
    expireTarget(id)
    return
  }

  clearPending()
  registerPair(id, target, {
    reverseReady: Boolean(request.reverseReady),
    manualOrder,
  })
  renderAllToolbars()
}

async function finishLearnedPair(visit) {
  const { target } = visit
  const tab = await readLiveTab(target)
  if (discovery !== visit) return

  if (!tab?.active || !canDiscoverTarget(target)) {
    stopDiscovery("Natural pairing could not finish because the pull request view was no longer eligible.")
    return
  }

  clearDiscovery()
  target.hasLearning = false
  registerPair(target.learningId, target, {
    reverseReady: true,
    isLearned: true,
  })
}

function registerPair(id, target, { reverseReady, isLearned = false, manualOrder = 0 }) {
  const { group } = target
  group.blocksDiscovery = false
  const pair = {
    id,
    group,
    isLearned,
    reverseReady,
    number: group.nextTerminalNumber++,
    manualOrder,
  }
  group.links.set(id, pair)
  group.linkRevision += 1
  pairsById.set(id, pair)

  if (isLearned) {
    recordDebugEvent("Natural pairing linked the pull request to a Ptyxis terminal.")
  } else {
    recordDebugEvent("Tab paired with a terminal.")
  }
  renderGroupToolbars(group)
}

function tabMatchesTarget(tab, target) {
  return tab.windowId === target.windowId &&
    firefoxContext(tab) === target.group.context &&
    resolvePullRequest(tab) === target.pullRequest
}

async function readLiveTab(target) {
  if (!isLiveTarget(target)) return null

  const { revision, tabId } = target
  try {
    const tab = await browser.tabs.get(tabId)
    if (
      eligibleTabs.get(tabId) === target &&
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

function cancelTerminalSelection(target = terminalSelectionTarget) {
  if (!target || terminalSelectionTarget !== target) return

  terminalSelectionTarget = null
  if (isGroupSelectionReady) sendToHost("cancel-select", groupSelectionCapability)
}

function selectTerminalForView(target) {
  const { links } = target.group
  let preferred = null
  for (const pair of links.values()) {
    if (pair.reverseReady && (!preferred || pair.manualOrder > preferred.manualOrder)) {
      preferred = pair
    }
  }

  if (!preferred) return
  if (!isGroupSelectionReady && links.size !== 1) return

  terminalSelectionTarget = target
  recordDebugEvent("Requested selection of the paired Ptyxis tab.")
  if (!isGroupSelectionReady) {
    sendToHost("select", preferred.id)
    return
  }

  const siblings = []
  for (const id of links.keys()) {
    if (id !== preferred.id) siblings.push(id)
  }
  postToHost({
    type: "select-group",
    id: preferred.id,
    siblings,
  })
}

function followManualFirefoxView(tab) {
  const target = eligibleTabs.get(tab.id)
  if (!isLiveTarget(target) || !tabMatchesTarget(tab, target)) return

  target.manualOrder = ++manualSequence
  if (target.group.links.size) {
    selectTerminalForView(target)
  } else {
    beginVisit(target)
  }
}

async function handleWindowFocus(windowId) {
  if (windowId === activationWindowId) return

  const previousWindowId = activationWindowId
  activationWindowId = windowId
  const version = ++activationVersion
  pendingNewTabSelection = null
  // Losing Firefox focus lets the terminal supply evidence for the current visit.
  if (windowId < 0) return

  lastFirefoxWindowId = windowId
  selectionVersion += 1
  cancelTerminalSelection()
  stopDiscovery()
  // Initial window focus may be Firefox restoring its previous session.
  if (previousWindowId === undefined) return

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

  followManualFirefoxView(tab)
}

async function handleTabActivation({ tabId, windowId }) {
  const terminalActivation = terminalActivations.get(tabId)
  if (terminalActivation?.windowId === windowId) {
    terminalActivations.delete(tabId)
    return
  }
  const target = eligibleTabs.get(tabId)
  if (target && (target.isDetached || target.windowId !== windowId)) return

  automaticallyActiveTabs.delete(windowId)
  if (discovery?.target.windowId === windowId && discovery.target.tabId !== tabId) {
    stopDiscovery()
  }
  if (activationWindowId !== undefined && activationWindowId !== windowId) {
    if (windowId === lastFirefoxWindowId) selectionVersion += 1
    return
  }

  const version = ++activationVersion
  selectionVersion += 1
  cancelTerminalSelection()
  const opening = commitOpenings.get(tabId)
  pendingNewTabSelection = null
  if (!target && !opening) {
    const loadingTab = newTabLoads.get(tabId)
    if (loadingTab?.windowId === windowId) {
      pendingNewTabSelection = {
        tabId,
        windowId,
        context: loadingTab.context,
        version,
      }
    }
    return
  }

  try {
    const window = await browser.windows.get(windowId)
    if (!window.focused || activationVersion !== version) return

    lastFirefoxWindowId = windowId
    const currentTarget = eligibleTabs.get(tabId)
    if (target && currentTarget !== target) return
    if (!target && commitOpenings.get(tabId) !== opening) return
    if (!currentTarget) {
      opening.manualVersion = version
      return
    }
    const tab = await browser.tabs.get(tabId)
    if (activationVersion !== version || !tab.active || tab.windowId !== windowId) return
    if (eligibleTabs.get(tabId) !== currentTarget) return

    followManualFirefoxView(tab)
  } catch {
    // Firefox can close the window or tab during a manual selection.
  }
}

async function showPairedTab(pair) {
  const version = ++selectionVersion
  pendingBrowserRestore = null
  const { group } = pair
  if (!group.views.size) return

  const selectedView = await readLastFocusedFirefoxView()
  if (!isCurrentTerminalSelection(pair, version)) return
  if (!shouldRestoreFirefoxView(selectedView, group)) return

  const { windowId } = selectedView
  lastFirefoxWindowId = windowId

  const preferredViews = [...group.views].sort((left, right) => right.manualOrder - left.manualOrder)
  for (const target of preferredViews) {
    if (!isLiveTarget(target)) continue

    const revision = target.revision
    let legacyWindowFocus
    if (!isGroupSelectionReady) legacyWindowFocus = isFirefoxWindowFocused(target.windowId)

    const tab = await readLiveTab(target)
    if (!isCurrentTerminalSelection(pair, version)) return
    if (!tab || !isLiveTarget(target) || !tabMatchesTarget(tab, target)) continue

    if (tab.active || terminalActivations.has(tab.id)) return

    if (isGroupSelectionReady) {
      requestVerifiedBrowserRestore(pair, target, windowId, version)
      return
    }

    // Older helpers lack foreground proof; both Firefox focus checks still apply.
    const isWindowFocused = await legacyWindowFocus
    if (isWindowFocused) return

    const currentView = await readLastFocusedFirefoxView()
    if (
      isCurrentTerminalSelection(pair, version) &&
      currentView?.windowId === windowId &&
      shouldRestoreFirefoxView(currentView, group) &&
      activationWindowId !== tab.windowId &&
      eligibleTabs.get(tab.id) === target &&
      target.revision === revision &&
      isLiveTarget(target) &&
      tabMatchesTarget(tab, target)
    ) {
      await activatePairedView(target)
    }
    return
  }
}

async function readLastFocusedFirefoxView() {
  try {
    // The browser's actual last-used window may be inaccessible. A tab query
    // with lastFocusedWindow silently falls back to an accessible window.
    const window = await browser.windows.getLastFocused({
      populate: true,
    })
    return window.tabs?.find((tab) => tab.active)
  } catch {
    return null
  }
}

function shouldRestoreFirefoxView(tab, group) {
  return Boolean(
    tab &&
    firefoxContext(tab) === group.context &&
    (disabledTabs.has(tab.id) || resolvePullRequest(tab) !== group.pullRequest)
  )
}

function isCurrentTerminalSelection(pair, version) {
  return selectionVersion === version && pairsById.get(pair.id) === pair
}

function requestVerifiedBrowserRestore(pair, target, windowId, version) {
  pendingBrowserRestore = {
    pair,
    target,
    windowId,
    version,
    revision: target.revision,
    deadline: performance.now() + browserSelectionProofMs,
  }
  postToHost({
    type: "verify-selection",
    id: pair.id,
    visit: version,
  })
}

function isCurrentBrowserRestore({ pair, target, version, revision, deadline }) {
  return isCurrentTerminalSelection(pair, version) &&
    eligibleTabs.get(target.tabId) === target &&
    target.revision === revision &&
    isLiveTarget(target) &&
    !terminalActivations.has(target.tabId) &&
    performance.now() < deadline
}

async function finishVerifiedBrowserRestore(id, visit) {
  const restore = pendingBrowserRestore
  if (!restore || restore.pair.id !== id || restore.version !== visit) return

  pendingBrowserRestore = null
  if (!isCurrentBrowserRestore(restore)) return

  const { pair, target, windowId } = restore
  const tab = await readLiveTab(target)
  if (!tab || tab.active || !isCurrentBrowserRestore(restore)) return

  const selectedView = await readLastFocusedFirefoxView()
  if (
    !tabMatchesTarget(tab, target) ||
    !isCurrentBrowserRestore(restore) ||
    selectedView?.windowId !== windowId ||
    !shouldRestoreFirefoxView(selectedView, pair.group)
  ) {
    return
  }

  // The helper just confirmed this exact terminal still owns keyboard focus.
  // Firefox's own focus snapshots can disagree with the compositor.
  await activatePairedView(target)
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

async function activatePairedView(target) {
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
  }
}

function renderAllToolbars() {
  for (const target of eligibleTabs.values()) {
    if (!target.isDetached) renderToolbar(target)
  }
}

function renderGroupToolbars(group) {
  for (const target of group.views) {
    if (!target.isDetached) renderToolbar(target)
  }
}

function getPairingState(tabId, target) {
  if (disabledTabs.has(tabId)) {
    return pairingStates.disabled
  }
  if (!target || target.isDetached) return pairingStates.ineligible

  const { links } = target.group
  if (pending?.target === target) {
    return pairingStates.waiting
  }
  if (pending) {
    if (links.size) return pairingStates.linkedAndBusy

    return pairingStates.busy
  }
  if (links.size) {
    if (links.size > maxTerminalSiblings) return pairingStates.fullGroup
    if (links.size > 1 && !isGroupSelectionReady) return pairingStates.legacyGroup

    for (const pair of links.values()) {
      if (pair.reverseReady) return pairingStates.twoWay
    }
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
