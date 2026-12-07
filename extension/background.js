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
const terminalSiblingsPerFrame = 64
const browserSelectionProofMs = 500
const pairingTimeoutSeconds = 30
const consentPromptTimeoutMs = 120_000
const maxDebugEntries = 50
const waitingForNaturalPairing = "Waiting for the Ptyxis helper to report that natural pairing is ready. If it stays here, check the helper version or pair manually."
const waitingForTerminalEvidence = "Natural pairing is waiting for matching terminal evidence. Switch to the corresponding Ptyxis terminal, or pair manually if needed."

const pairingStates = {
  ineligible: {
    status: "Private Firefox tabs cannot be linked to Ptyxis.",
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
    status: "Linked to Ptyxis. Terminal-to-Firefox switching only.",
    action: "add",
    badge: "ON",
  },
  twoWay: {
    status: "Linked in both directions with Ptyxis.",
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
    status: "Update the Ptyxis helper to switch among linked terminals.",
    action: "add",
    badge: "ON",
  },
  expired: {
    status: "Pairing expired. You can try again.",
    action: "pair",
    badge: "!",
  },
  waitingForHelper: {
    status: "Waiting for shared pairing support. Update the Ptyxis helper if it does not respond.",
    action: "cancel",
    badge: "?",
  },
}

const eligibleTabs = new Map()
const manualTabs = new Map()
const groups = new PullRequestGroups()
const terminalsById = new Map()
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
let isSharedArmingReady = false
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
let terminalNumber = 0
let debugEnabled = false

Object.assign(globalThis, {
  refreshPopupTab,
  getPopupState,
  runPairingAction,
  removeTerminalLink,
  setTerminalLinkEnabled,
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
  const manualTab = manualTabs.get(tabId)
  const manualRevision = manualTab?.revision
  let tab
  try {
    tab = await browser.tabs.get(tabId)
  } catch {
    // The tab may have closed before Firefox returned its metadata.
    return
  }

  if (eligibleTabs.get(tabId) === target && target?.revision === revision &&
      manualTabs.get(tabId) === manualTab && manualTab?.revision === manualRevision) {
    observeTab(tab, {
      attached: true,
    })
  }
}

function observeCreatedTab(tab) {
  if (tab.incognito) return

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
  if (tab.incognito) return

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

function observeManualTab(tab, target) {
  if (!target) {
    target = {
      tabId: tab.id,
      windowId: tab.windowId,
      viewId: ++viewSequence,
      revision: 0,
      links: new Map(),
      pausedNaturalLinks: new Set(),
      isDetached: false,
      didExpire: false,
    }
    manualTabs.set(tab.id, target)
  } else {
    target.windowId = tab.windowId
    target.isDetached = false
  }
  return target
}

function observeTab(tab, { attached = false, fromPopup = false } = {}) {
  if (tab.incognito) return

  const existingManualTab = manualTabs.get(tab.id)
  let target = eligibleTabs.get(tab.id)
  if (existingManualTab?.isDetached && !attached) return

  observeCommitOpening(tab)
  const pullRequest = resolvePullRequest(tab)
  const context = firefoxContext(tab)
  const newTabSelection = takeNewTabSelection(tab, context)
  if (target && (target.pullRequest !== pullRequest || target.group.context !== context)) {
    stopTrackingTab(target)
    target = null
  }

  if (!existingManualTab && !pullRequest && !fromPopup) return

  const manualTab = observeManualTab(tab, existingManualTab)

  if (!pullRequest) {
    renderToolbar(manualTab)
    return
  }

  if (!target) {
    const group = groups.forView(pullRequest, context)
    group.returningTabId = null
    target = {
      tabId: tab.id,
      windowId: tab.windowId,
      pullRequest,
      group,
      manualTab,
      viewId: ++viewSequence,
      revision: 0,
      firefoxSelectionOrder: 0,
      isDetached: false,
    }
    group.views.add(target)
    eligibleTabs.set(tab.id, target)
  } else {
    target.windowId = tab.windowId
    target.isDetached = false
  }

  renderToolbar(target.manualTab)
  if (newTabSelection) followNewTabSelection(target, newTabSelection)
}

function detachTab(tabId) {
  forgetNewTab(tabId)
  terminalActivations.delete(tabId)
  const opening = commitOpenings.get(tabId)
  if (!opening?.isVerified) commitOpenings.delete(tabId)

  const manualTab = manualTabs.get(tabId)
  if (manualTab) {
    if (automaticallyActiveTabs.get(manualTab.windowId) === tabId) {
      automaticallyActiveTabs.delete(manualTab.windowId)
    }
    cancelTerminalSelection(manualTab)
    manualTab.isDetached = true
    manualTab.revision += 1
    if (pending?.target === manualTab) cancelPending()
    resetToolbar(tabId)
  }

  const target = eligibleTabs.get(tabId)
  if (!target) return
  target.isDetached = true
  target.revision += 1
  if (discovery?.target === target) {
    stopDiscovery()
  }
}

function stopTrackingTab(target) {
  const { group, tabId } = target
  eligibleTabs.delete(tabId)
  group.views.delete(target)
  if (discovery?.target === target) {
    recordDebugEvent("Natural pairing stopped because the pull request view closed or changed.")
    clearDiscovery()
  }
  forgetLearning(target)
  target.manualTab.pausedNaturalLinks.clear()
  if (group.links.size) cancelTerminalSelection(target.manualTab)

  forgetUnattendedLearnedLinks(group)

  if (group.views.size > 0) return

  if (group.blocksDiscovery) {
    // Keep an explicit opt-out if the last view navigates back in this session.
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

  for (const terminal of group.links.values()) {
    removeNaturalLink(terminal)
  }
}

function removeTab(tabId) {
  forgetNewTab(tabId)
  const target = eligibleTabs.get(tabId)
  if (target) stopTrackingTab(target)

  terminalActivations.delete(tabId)
  commitOpenings.delete(tabId)
  const manualTab = manualTabs.get(tabId)
  if (manualTab) {
    manualTab.isDetached = true
    manualTabs.delete(tabId)
    cancelTerminalSelection(manualTab)
    if (pending?.target === manualTab) cancelPending()
    for (const link of manualTab.links.values()) {
      removeManualLink(manualTab, link.terminal)
    }
  }

  disabledTabs.delete(tabId)
  for (const group of groups.values()) {
    if (group.returningTabId !== tabId) continue

    groups.delete(group)
  }
}

function isLiveTarget(target) {
  return Boolean(target && !target.isDetached && !disabledTabs.has(target.tabId))
}

function popupActionToken(target) {
  if (!target) return null

  const view = eligibleTabs.get(target.tabId)
  return `${target.viewId}:${target.revision}:${view?.viewId ?? ""}:${view?.group.linkRevision ?? ""}:${pending?.id ?? ""}`
}

function isPopupActionTarget(target, actionToken) {
  return Boolean(
    target &&
    manualTabs.get(target.tabId) === target &&
    !target.isDetached &&
    popupActionToken(target) === actionToken
  )
}

function refreshPopupTab(tab) {
  observeTab(tab, {
    fromPopup: true,
  })
  return getPopupState(tab.id)
}

function getPopupState(tabId) {
  const target = manualTabs.get(tabId)
  const { status, action } = getPairingState(tabId, target)
  const isDisabled = disabledTabs.has(tabId)
  const links = []
  if (target && !target.isDetached) {
    for (const { terminal, isPaused } of target.links.values()) {
      links.push({
        id: terminal.id,
        label: `Terminal ${terminal.number}`,
        kind: "manual",
        isPaused,
      })
    }
    const group = eligibleTabs.get(tabId)?.group
    for (const terminal of group?.links.values() ?? []) {
      links.push({
        id: terminal.id,
        label: `Terminal ${terminal.number}`,
        kind: "natural",
        isPaused: target.pausedNaturalLinks.has(terminal.id),
      })
    }
  }
  return {
    status,
    action,
    links,
    actionToken: popupActionToken(target),
    tetherEnabled: !isDisabled,
    canToggleTether: Boolean(links.length || isDisabled),
    naturalPairingEnabled,
    debugEnabled,
    debugLog: getDebugLog(),
  }
}

async function getPopupActionTarget(tabId, actionToken) {
  const target = manualTabs.get(tabId)
  const view = eligibleTabs.get(tabId)
  if (!isPopupActionTarget(target, actionToken)) return null

  const activeTab = await readLastFocusedFirefoxView()
  if (
    activeTab?.id !== tabId ||
    !isPopupActionTarget(target, actionToken) ||
    !tabMatchesTarget(activeTab, target) ||
    (view ? !tabMatchesTarget(activeTab, view) : Boolean(resolvePullRequest(activeTab)))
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

async function removeTerminalLink(tabId, id, actionToken, kind = "manual") {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!isPopupActionTarget(target, actionToken)) return false

  if (kind === "manual") {
    const link = target.links.get(id)
    if (!link) return false

    removeManualLink(target, link.terminal)
    return true
  }
  if (kind !== "natural") return false

  const group = eligibleTabs.get(tabId)?.group
  const terminal = group?.links.get(id)
  if (!terminal) return false

  group.blocksDiscovery = true
  removeNaturalLink(terminal)
  return true
}

async function setTerminalLinkEnabled(tabId, id, enabled, actionToken, kind = "manual") {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!isPopupActionTarget(target, actionToken)) return false

  if (kind === "manual") {
    const link = target.links.get(id)
    if (!link || link.isPaused === !enabled) return false

    link.isPaused = !enabled
  } else if (kind === "natural") {
    const terminal = eligibleTabs.get(tabId)?.group.links.get(id)
    if (!terminal || target.pausedNaturalLinks.has(id) === !enabled) return false

    if (enabled) {
      target.pausedNaturalLinks.delete(id)
    } else {
      target.pausedNaturalLinks.add(id)
    }
  } else {
    return false
  }

  target.revision += 1
  const view = eligibleTabs.get(tabId)
  if (view) view.revision += 1
  cancelTerminalSelection(target)
  renderToolbar(target)
  return true
}

async function setTetherEnabled(tabId, enabled, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!isPopupActionTarget(target, actionToken)) return false

  const isEnabled = !disabledTabs.has(tabId)
  if (isEnabled === enabled || (!enabled && linkedTerminals(target, { includePaused: true }).next().done)) {
    return false
  }

  target.revision += 1
  const view = eligibleTabs.get(tabId)
  if (view) view.revision += 1
  if (enabled) {
    disabledTabs.delete(tabId)
  } else {
    disabledTabs.add(tabId)
    selectionVersion += 1
    cancelTerminalSelection(target)
    if (view && discovery?.target === view) stopDiscovery()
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
        target.hasLearning = false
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
    !target.manualTab.links.size &&
    !target.group.blocksDiscovery &&
    !target.group.links.size &&
    !pending
}

function beginVisit(target) {
  if (discovery?.target === target) return

  if (!canDiscoverTarget(target)) {
    if (!naturalPairingEnabled) return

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
  const view = eligibleTabs.get(target.tabId)
  if (view) forgetLearning(view)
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

function removeManualLink(target, terminal) {
  target.links.delete(terminal.id)
  terminal.manualTabs.delete(target)
  target.revision += 1
  cancelTerminalSelection(target)
  recordDebugEvent("Tab unpaired.")
  if (!target.isDetached) renderToolbar(target)
  forgetUnreferencedTerminal(terminal)
}

function removeNaturalLink(terminal) {
  const { group, id } = terminal
  group.links.delete(id)
  group.linkRevision += 1
  terminal.group = null
  for (const view of group.views) {
    view.manualTab.pausedNaturalLinks.delete(id)
    cancelTerminalSelection(view.manualTab)
  }
  recordDebugEvent("Pull request unpaired.")
  renderGroupToolbars(group)
  forgetUnreferencedTerminal(terminal)
}

function forgetUnreferencedTerminal(terminal) {
  if (terminal.group || terminal.manualTabs.size) return
  if (terminalsById.get(terminal.id) !== terminal) return

  terminalsById.delete(terminal.id)
  sendToHost("forget", terminal.id)
}

function removeTerminal(terminal) {
  terminalsById.delete(terminal.id)
  if (terminal.group) removeNaturalLink(terminal)
  for (const target of terminal.manualTabs) {
    removeManualLink(target, terminal)
  }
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
    recordDebugEvent("Could not send a message to the Ptyxis helper.")
    resetConnection()
    connection.disconnect()
    return false
  }
}

function requestNativeTerminalSelection(id, candidateCount, candidates) {
  if (!port) return false
  if (!isGroupSelectionReady && candidateCount > 1) return false
  if (!isSharedArmingReady && candidateCount > terminalSiblingsPerFrame + 1) return false

  recordDebugEvent("Requested selection of the paired Ptyxis tab.")
  if (!isGroupSelectionReady) return sendToHost("select", id)

  let siblings = []
  for (const candidate of candidates) {
    if (candidate.id === id) continue

    if (siblings.length === terminalSiblingsPerFrame) {
      const sent = postToHost({
        type: "select-siblings",
        id,
        siblings,
      })
      if (!sent) return false

      siblings = []
    }
    siblings.push(candidate.id)
  }

  return postToHost({
    type: "select-group",
    id,
    siblings,
  })
}

function resetConnection() {
  port = null
  observationId = null
  isLearningReady = false
  isGroupSelectionReady = false
  isSharedArmingReady = false
  terminalSelectionTarget = null
  pendingBrowserRestore = null
  pendingNewTabSelection = null
  selectionVersion += 1
  clearDiscovery()
  isHostUnavailable = true
  clearPending()
  terminalsById.clear()
  for (const group of groups.values()) {
    if (!group.links.size) continue

    group.links.clear()
    group.linkRevision += 1
    if (!group.views.size && !group.blocksDiscovery) groups.delete(group)
  }

  for (const target of manualTabs.values()) {
    target.didExpire = false
    target.links.clear()
    target.pausedNaturalLinks.clear()
    target.revision += 1
  }
  for (const target of eligibleTabs.values()) {
    target.revision += 1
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
    } else if (type === "arm-shared-ready") {
      isSharedArmingReady = true
      sendPendingArm()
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

  if (pending?.id === id && pending.isArmed && !("visit" in message) &&
      (type === "paired" || type === "paired-existing")) {
    if (performance.now() >= pending.deadline) {
      expireTarget(id)
      return
    }

    if (type === "paired-existing") {
      const existing = terminalsById.get(message.existing)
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
      recordDebugEvent("Ptyxis helper cancelled pairing.")
    }
    renderAllToolbars()
    return
  }

  const terminal = terminalsById.get(id)
  if (!terminal) return

  if (type === "selected") {
    terminalSelectionTarget = null
    showPairedTab(terminal)
  } else if (type === "reverse-ready") {
    terminal.reverseReady = true
    for (const target of terminal.manualTabs) {
      if (!target.isDetached) renderToolbar(target)
    }
    if (terminal.group) renderGroupToolbars(terminal.group)
  } else if (type === "forgotten") {
    removeTerminal(terminal)
  } else if (type === "natural-forgotten" && terminal.group) {
    const target = terminalSelectionTarget
    removeNaturalLink(terminal)
    if (target && !terminalSelectionTarget) retryTerminalSelection(target)
  }
}

async function finishPairing(request, existing) {
  if (request.isCheckingView) return

  request.isCheckingView = true
  terminalSelectionTarget = null
  selectionVersion += 1
  const pairingOrder = ++manualSequence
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
  if (existing && terminalsById.get(existing.id) !== existing) {
    cancelPending()
    return
  }

  clearPending()
  const terminal = existing ?? registerTerminal(id, Boolean(request.reverseReady))
  if (!target.links.has(terminal.id)) {
    target.links.set(terminal.id, {
      terminal,
      isPaused: false,
      firefoxSelectionOrder: pairingOrder,
      terminalSelectionOrder: pairingOrder,
    })
    terminal.manualTabs.add(target)
    target.revision += 1
    recordDebugEvent("Tab paired with a terminal.")
  }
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
  const { group, learningId } = target
  const terminal = registerTerminal(learningId, true)
  terminal.group = group
  group.links.set(learningId, terminal)
  group.linkRevision += 1
  recordDebugEvent("Natural pairing linked the pull request to a Ptyxis terminal.")
  renderGroupToolbars(group)
}

function registerTerminal(id, reverseReady) {
  const terminal = {
    id,
    group: null,
    manualTabs: new Set(),
    reverseReady,
    number: ++terminalNumber,
    naturalTerminalOrder: 0,
  }
  terminalsById.set(id, terminal)
  return terminal
}

function tabMatchesTarget(tab, target) {
  if (tab.incognito || tab.windowId !== target.windowId) return false
  if (!target.group) return true

  return firefoxContext(tab) === target.group.context &&
    resolvePullRequest(tab) === target.pullRequest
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
  if (target.group) return eligibleTabs.get(target.tabId) === target

  return manualTabs.get(target.tabId) === target
}

function cancelTerminalSelection(target = terminalSelectionTarget) {
  if (!target || terminalSelectionTarget !== target) return

  terminalSelectionTarget = null
  if (isGroupSelectionReady) sendToHost("cancel-select", groupSelectionCapability)
}

function* linkedTerminals(target, {
  includePaused = false,
  naturalGroup = eligibleTabs.get(target.tabId)?.group,
} = {}) {
  for (const link of target.links.values()) {
    if (includePaused || !link.isPaused) yield link.terminal
  }
  if (!naturalGroup) return

  for (const terminal of naturalGroup.links.values()) {
    const directLink = target.links.get(terminal.id)
    if (directLink && (includePaused || !directLink.isPaused)) continue
    if (includePaused || !target.pausedNaturalLinks.has(terminal.id)) yield terminal
  }
}

function selectTerminalForView(target, naturalGroup) {
  let preferred = null
  let preferredOrder = 0
  let candidateCount = 0
  const options = {
    naturalGroup,
  }
  for (const terminal of linkedTerminals(target, options)) {
    candidateCount += 1
    if (!terminal.reverseReady) continue

    const order = terminalSelectionOrder(target, terminal, naturalGroup)
    if (!preferred || order > preferredOrder) {
      preferred = terminal
      preferredOrder = order
    }
  }

  if (!preferred) return

  const sent = requestNativeTerminalSelection(
    preferred.id,
    candidateCount,
    linkedTerminals(target, options),
  )
  if (sent) terminalSelectionTarget = target
}

function terminalSelectionOrder(target, terminal, naturalGroup) {
  let order = 0
  const link = target.links.get(terminal.id)
  if (link && !link.isPaused) order = link.terminalSelectionOrder
  if (naturalGroup && terminal.group === naturalGroup && !target.pausedNaturalLinks.has(terminal.id)) {
    order = Math.max(order, terminal.naturalTerminalOrder)
  }
  return order
}

function followManualFirefoxView(tab, view = eligibleTabs.get(tab.id)) {
  const target = manualTabs.get(tab.id)
  if (!isLiveTarget(target) || !tabMatchesTarget(tab, target)) return

  const naturalGroup = naturalGroupForView(tab, view)

  const order = ++manualSequence
  for (const link of target.links.values()) {
    if (!link.isPaused) link.firefoxSelectionOrder = order
  }
  if (naturalGroup) view.firefoxSelectionOrder = order

  if (target.links.size || naturalGroup?.links.size) {
    selectTerminalForView(target, naturalGroup)
  } else if (naturalGroup) {
    beginVisit(view)
  }
}

function naturalGroupForView(tab, view) {
  if (!view || !tabMatchesTarget(tab, view)) return null

  return view.group
}

async function retryTerminalSelection(target) {
  const version = activationVersion
  if (activationWindowId !== target.windowId) return

  const tab = await readLiveTab(target)
  if (!tab?.active || version !== activationVersion || terminalSelectionTarget) return

  const naturalGroup = naturalGroupForView(tab, eligibleTabs.get(tab.id))
  selectTerminalForView(target, naturalGroup)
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
  const target = manualTabs.get(tabId)
  const view = eligibleTabs.get(tabId)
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
  if (!target?.links.size && !view && !opening) {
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
    if (manualTabs.get(tabId) !== target) return
    if (!target?.links.size && (eligibleTabs.get(tabId) !== view || commitOpenings.get(tabId) !== opening)) return
    if (opening && !view) {
      opening.manualVersion = version
      if (!target?.links.size) return
    }
    const tab = await browser.tabs.get(tabId)
    if (activationVersion !== version || !tab.active || tab.windowId !== windowId) return
    if (manualTabs.get(tabId) !== target) return

    let currentView = eligibleTabs.get(tabId)
    if (currentView !== view) currentView = null
    followManualFirefoxView(tab, currentView)
  } catch {
    // Firefox can close the window or tab during a manual selection.
  }
}

async function showPairedTab(terminal) {
  const version = ++selectionVersion
  pendingBrowserRestore = null
  const order = ++manualSequence
  if (terminal.group) terminal.naturalTerminalOrder = order

  const selectedView = await readLastFocusedFirefoxView()
  if (!selectedView || selectedView.incognito || !isCurrentTerminalSelection(terminal, version)) return

  const visibleLink = visibleDirectLink(selectedView, terminal)
  if (visibleLink) {
    visibleLink.terminalSelectionOrder = order
    return
  }
  if (hasVisibleNaturalLink(selectedView, terminal)) return

  const { windowId } = selectedView
  lastFirefoxWindowId = windowId
  const preferredViews = [...terminal.manualTabs]
  if (terminal.group && firefoxContext(selectedView) === terminal.group.context) {
    for (const view of terminal.group.views) preferredViews.push(view)
  }
  preferredViews.sort((left, right) =>
    firefoxSelectionOrder(right, terminal) - firefoxSelectionOrder(left, terminal),
  )

  for (const target of preferredViews) {
    if (!isLinkedBrowserTarget(target, terminal)) continue

    const revision = target.revision
    let legacyWindowFocus
    if (!isGroupSelectionReady) legacyWindowFocus = isFirefoxWindowFocused(target.windowId)

    const tab = await readLiveTab(target)
    if (!isCurrentTerminalSelection(terminal, version)) return
    if (!tab || !isLinkedBrowserTarget(target, terminal) || !tabMatchesTarget(tab, target)) continue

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
      shouldRestoreFirefoxView(currentView, terminal, target) &&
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

async function readLastFocusedFirefoxView() {
  try {
    // The browser's actual last-used window may be inaccessible. A tab query
    // with lastFocusedWindow silently falls back to an accessible window.
    const window = await browser.windows.getLastFocused({
      populate: true,
    })
    if (window.incognito) return null

    return window.tabs?.find((tab) => tab.active)
  } catch {
    return null
  }
}

function firefoxSelectionOrder(target, terminal) {
  if (target.group) return target.firefoxSelectionOrder

  return target.links.get(terminal.id).firefoxSelectionOrder
}

function isLinkedBrowserTarget(target, terminal) {
  if (!isLiveTarget(target) || !isCurrentView(target)) return false
  if (target.group) {
    return terminal.group === target.group && !target.manualTab.pausedNaturalLinks.has(terminal.id)
  }

  const link = target.links.get(terminal.id)
  return link && !link.isPaused
}

function visibleDirectLink(tab, terminal) {
  const target = manualTabs.get(tab.id)
  if (!target || !isLinkedBrowserTarget(target, terminal) || !tabMatchesTarget(tab, target)) {
    return null
  }
  return target.links.get(terminal.id)
}

function hasVisibleNaturalLink(tab, terminal) {
  const { group } = terminal
  if (!group || disabledTabs.has(tab.id) || manualTabs.get(tab.id)?.pausedNaturalLinks.has(terminal.id)) {
    return false
  }
  return firefoxContext(tab) === group.context && resolvePullRequest(tab) === group.pullRequest
}

function shouldRestoreFirefoxView(tab, terminal, target) {
  if (!tab || tab.incognito) return false
  if (target?.group && firefoxContext(tab) !== target.group.context) return false

  return !visibleDirectLink(tab, terminal) && !hasVisibleNaturalLink(tab, terminal)
}

function isCurrentTerminalSelection(terminal, version) {
  return selectionVersion === version && terminalsById.get(terminal.id) === terminal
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

async function finishVerifiedBrowserRestore(id, visit) {
  const restore = pendingBrowserRestore
  if (!restore || restore.terminal.id !== id || restore.version !== visit) return

  pendingBrowserRestore = null
  if (!isCurrentBrowserRestore(restore)) return

  const { terminal, target, windowId } = restore
  const tab = await readLiveTab(target)
  if (!tab || tab.active || !isCurrentBrowserRestore(restore)) return

  const selectedView = await readLastFocusedFirefoxView()
  if (
    !tabMatchesTarget(tab, target) ||
    !isCurrentBrowserRestore(restore) ||
    selectedView?.windowId !== windowId ||
    !shouldRestoreFirefoxView(selectedView, terminal, target)
  ) {
    return
  }

  // The helper just confirmed this exact terminal still owns keyboard focus.
  // Firefox's own focus snapshots can disagree with the compositor.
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
    !target.group &&
    isCurrentTerminalSelection(terminal, version) &&
    target.revision === revision &&
    isLinkedBrowserTarget(target, terminal)
  ) {
    target.links.get(terminal.id).terminalSelectionOrder = order
  }
}

function renderAllToolbars() {
  for (const target of manualTabs.values()) {
    if (!target.isDetached) renderToolbar(target)
  }
}

function renderGroupToolbars(group) {
  for (const target of group.views) {
    if (!target.isDetached) renderToolbar(target.manualTab)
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
  for (const terminal of linkedTerminals(target, { includePaused: true })) {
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
  const pullRequest = eligibleTabs.get(tabId)?.pullRequest
  let title = `OMP Tab Tether: ${status}`
  if (pullRequest) title = `OMP Tab Tether: ${pullRequest} — ${status}`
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
