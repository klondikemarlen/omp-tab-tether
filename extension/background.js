"use strict"

const {
  github,
  pullRequestFromUrl,
  isPullRequestCommit,
  issueFromUrl,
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
const browserSelectionProofMs = 500
const pairingTimeoutSeconds = 30
const consentPromptTimeoutMs = 120_000
const maxDebugEntries = 50
const waitingForNaturalPairing = "Waiting for the Ptyxis helper to acknowledge natural pairing. If it stays here, check the helper version or pair manually."
const waitingForTerminalEvidence = "Natural pairing is waiting for matching terminal evidence. Switch to the corresponding Ptyxis terminal, or pair manually if needed."
const learningStatusMessages = {
  "waiting-for-focus": "PR checked. Select its Ptyxis tab so Tab Tether can identify the focused session.",
  "no-focus-registration": "No OMP session reported terminal focus. Check that the Tab Tether OMP plugin is installed and start a fresh session.",
  "no-fresh-focus-registration": "No new OMP focus report matched this terminal selection. Switch away from the terminal, then back.",
  "ambiguous-focus-registration": "More than one OMP session reported focus. Select the intended terminal again.",
  "no-matching-checkout": "No reported checkout matches the public PR’s repository, branch and commit. Check the session’s worktree and whether its latest commit is pushed.",
  "duplicate-matching-checkouts": "Multiple OMP sessions match the same PR head. Pair the intended terminal manually.",
  "incomplete-checkout-inspection": "Tab Tether could not verify all reported checkouts. Check for an unavailable worktree or restart the affected OMP session.",
  "focused-session-not-matching": "A checkout matches the PR, but not in the session that reported focus. Select the PR’s terminal.",
  "first-visit-credited": "First matching visit recorded. Later, return to the PR and its terminal to confirm the link.",
  "waiting-for-next-visit": "This visit has already counted. Return to the PR for a separate visit.",
  "ambiguous-browser-visit": "More than one browser candidate matches this PR head. Use manual pairing to choose the tab.",
  "learning-capacity-reached": "The helper is tracking its maximum number of natural pairing candidates. Pair manually.",
  "pairing-conflict": "An existing link prevents this natural pairing. Review the links in the toolbar panel.",
  "terminal-unconfirmed": "The helper could not verify the visible Ptyxis terminal. Select it again.",
  "evidence-conflict": "The two observations disagreed. Return to the same PR and terminal to start again.",
  "confirmation-busy": "Another natural pair is being confirmed. Return to this PR and its terminal afterward.",
  "focus-expired": "The focus observation expired before verification. Select the terminal again.",
  "focus-registration-changed": "Terminal focus changed while its checkout was being verified. Select the intended terminal again.",
  "matching-session-changed": "The matching session changed during verification. Return to the PR and its terminal.",
}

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

const eligibleTabs = new Map()
const manualTabs = new Map()
const groups = new PullRequestGroups()
const commitOpenings = new Map()
const newTabLoads = new Map()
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
    pendingNewTabSelection = null
  },
  onRestoreSettled: renderAllToolbars,
  recordDebugEvent,
})
const terminalLinks = new globalThis.TerminalLinks({
  getPullRequestView: (tabId) => eligibleTabs.get(tabId),
  forgetTerminal: (id) => sendToHost("forget", id),
  cancelTerminalSelection,
  recordDebugEvent,
  onLinksRemoved: renderAfterLinkRemoval,
})
const reviewSuggestions = new globalThis.ReviewSuggestions({
  postToHost,
  canDiscoverTarget,
  getPopupActionTarget,
  stopDiscovery,
  findReusableTerminal(id) {
    const terminal = terminalLinks.findTerminal(id)
    if (!terminal || terminal.group) return null

    return terminal
  },
  adopt(target, terminalId, existing) {
    selectionVersion += 1
    pendingBrowserRestore = null
    terminalLinks.pairPullRequest(target.group, terminalId, existing)
    saveTethers()
    renderGroupToolbars(target.group)
  },
})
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
let lastTabActivationWindowId
let lastFirefoxWindowId
let viewSequence = 0
let manualSequence = 0
let debugEnabled = false
let supportsFocusDebug = false
let focusDebugId = null
let lastDebugFirefoxTabId = null

Object.assign(globalThis, {
  refreshPopupTab,
  getPopupState,
  refreshPopupState,
  acceptReviewSuggestion: (tabId, actionToken, offerId) => reviewSuggestions.accept(tabId, actionToken, offerId),
  checkIssueSuggestion,
  acceptIssueSuggestion,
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
browser.tabs.onAttached.addListener((tabId) => {
  managedTetherUpdate.noteTabChange(tabId, "attached")
  refreshTab(tabId)
})
browser.windows.onFocusChanged.addListener(handleWindowFocus)
browser.runtime.onStartup.addListener(() => managedTetherUpdate.firefoxStarted())
browser.runtime.onInstalled.addListener((event) => managedTetherUpdate.extensionInstalled(event))
browser.runtime.onUpdateAvailable.addListener((event) => managedTetherUpdate.applyAvailableUpdate(event))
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

function isPersistedGroup(group) {
  return group.blocksDiscovery || terminalLinks.hasNaturalLinks(group)
}

function saveTethers() {
  if (!managedTetherUpdate.canSaveLiveGraph) return

  tetherState.save(readTetherGraph)
}

function readTetherGraph() {
  const savedGroups = []
  const groupIndexes = new Map()
  const returningGroupIndexesByTab = new Map()
  for (const group of groups.values()) {
    if (!isPersistedGroup(group)) continue

    const index = savedGroups.length
    const links = terminalLinks.saveGroupLinks(group)
    savedGroups.push({
      pullRequest: group.pullRequest,
      context: group.context,
      blocksDiscovery: group.blocksDiscovery,
      links,
    })
    groupIndexes.set(group, index)
    if (group.returningTabId !== null) {
      let returningGroupIndexes = returningGroupIndexesByTab.get(group.returningTabId)
      if (!returningGroupIndexes) {
        returningGroupIndexes = []
        returningGroupIndexesByTab.set(group.returningTabId, returningGroupIndexes)
      }
      returningGroupIndexes.push(index)
    }
  }

  const tabs = []
  for (const target of manualTabs.values()) {
    const { tabId } = target
    const view = eligibleTabs.get(tabId)
    const groupIndex = groupIndexes.get(view?.group)
    const returningGroupIndexes = returningGroupIndexesByTab.get(tabId) ?? []
    const isDisabled = disabledTabs.has(tabId)
    if (!isDisabled && !terminalLinks.hasManualLinks(target) &&
        groupIndex === undefined && !returningGroupIndexes.length) continue

    const opening = commitOpenings.get(tabId)
    let commitSha
    if (groupIndex !== undefined && opening?.isVerified) commitSha = opening.commit.sha
    const links = terminalLinks.saveTabLinks(target, view)
    tabs.push({
      target,
      isDisabled,
      groupIndex,
      returningGroupIndexes,
      commitSha,
      ...links,
    })
  }
  return {
    tabs,
    groups: savedGroups,
  }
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

function installSavedGraph(candidates, savedGroups, provenTerminals) {
  const installedGroups = new Set()
  tetherState.installSavedTabs(candidates, (tab, record) => {
    const savedGroup = savedGroups[record.groupIndex]
    const matchesNatural = matchesSavedNaturalView(tab, record, savedGroup)
    if (matchesNatural && record.commitSha) {
      const commit = standaloneCommitFromUrl(tab.url)
      commitOpenings.set(tab.id, {
        commit,
        pullRequest: savedGroup.pullRequest,
        context: savedGroup.context,
        isVerified: true,
      })
    }
    observeTab(tab, {
      attached: true,
      fromPopup: true,
    })
    const target = manualTabs.get(tab.id)
    if (record.isDisabled) disabledTabs.add(tab.id)
    const tabLinkOrder = terminalLinks.restoreTabLinks(target, record, provenTerminals)
    manualSequence = Math.max(manualSequence, tabLinkOrder)
    if (matchesNatural) {
      const view = eligibleTabs.get(tab.id)
      if (!installedGroups.has(view.group)) {
        installedGroups.add(view.group)
        view.group.blocksDiscovery = savedGroup.blocksDiscovery
        const groupLinkOrder = terminalLinks.restoreGroupLinks(view.group, savedGroup.links, provenTerminals)
        manualSequence = Math.max(manualSequence, groupLinkOrder)
      }
      const viewLinkOrder = terminalLinks.restoreViewLinks(view, record)
      manualSequence = Math.max(manualSequence, viewLinkOrder)
    }
    for (const index of record.returningGroupIndexes) {
      const returning = savedGroups[index]
      if (firefoxContext(tab) !== returning.context) continue

      const group = groups.forView(returning.pullRequest, returning.context)
      group.blocksDiscovery = true
      if (!group.views.size) group.returningTabId = tab.id
    }
    return target
  })
}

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
  managedTetherUpdate.noteTabChange(tab.id, "ended")
  if (tab.incognito) return

  const opener = eligibleTabs.get(tab.openerTabId)
  if (!tab.discarded) {
    const context = firefoxContext(tab)
    const source = commitLinkSource(tab, opener, context)
    if (source || isBlankNewTab(tab.url)) {
      newTabLoads.set(tab.id, {
        windowId: tab.windowId,
        context,
        source,
      })
    }
  }
  const commit = standaloneCommitFromUrl(tab.url)
  if (
    commit &&
    opener &&
    !opener.isDetached &&
    opener.windowId === tab.windowId &&
    opener.group.context === firefoxContext(tab) &&
    commit.repository === opener.pullRequest.split("#")[0]
  ) {
    // A standalone SHA needs immediate attribution; it carries no PR identity.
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

function commitLinkSource(tab, opener, context) {
  if (
    !opener ||
    opener.windowId !== tab.windowId ||
    opener.group.context !== context ||
    !canDiscoverTarget(opener) ||
    !managedTetherUpdate.canEditTethers ||
    !terminalLinks.singleActiveTerminal(opener.manualTab)
  ) {
    return null
  }

  const actionToken = popupActionToken(opener.manualTab)
  return {
    tabId: opener.tabId,
    actionToken,
    observationId,
  }
}

async function inheritCommitLink(view, source, url) {
  const { manualTab, group, windowId } = view
  const actionToken = popupActionToken(manualTab)
  let tabs
  try {
    // Firefox can deliver navigation and close events after the first URL.
    tabs = await browser.tabs.query({
      windowId,
      url: `${github}/*`,
    })
  } catch {
    return
  }

  const opener = eligibleTabs.get(source.tabId)
  if (
    opener?.group !== group ||
    source.observationId !== observationId ||
    !managedTetherUpdate.canEditTethers ||
    !canDiscoverTarget(view) ||
    !isLiveTarget(opener) ||
    !isPopupActionTarget(opener.manualTab, source.actionToken) ||
    !isPopupActionTarget(manualTab, actionToken) ||
    terminalLinks.hasManualLinks(manualTab)
  ) {
    return
  }

  const parent = tabs.find((tab) => tab.id === source.tabId)
  const child = tabs.find((tab) => tab.id === view.tabId)
  if (
    !parent ||
    parent.discarded ||
    !child ||
    child.discarded ||
    child.openerTabId !== source.tabId ||
    child.url !== url ||
    !tabMatchesTarget(parent, opener) ||
    !tabMatchesTarget(child, view)
  ) {
    return
  }

  const terminal = terminalLinks.singleActiveTerminal(opener.manualTab)
  if (!terminal) return

  // A background opening is not a manual choice of this view.
  terminalLinks.pairManualTab(manualTab, 0, {
    existing: terminal,
    reviewKey: group.key,
  })
  saveTethers()
  renderToolbar(manualTab)
}

function observeUpdatedTab(tabId, changes, tab) {
  managedTetherUpdate.noteTabChange(tabId, "updated")
  if (tab.incognito) return

  // Firefox still exposes completion when it cannot disclose the loaded URL.
  if (changes.status === "complete" && isBlankNewTab(tab.url)) {
    forgetNewTab(tabId)
  }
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
    const viewId = ++viewSequence
    target = {
      tabId: tab.id,
      windowId: tab.windowId,
      viewId,
      revision: 0,
      isDetached: false,
      issue: null,
      didExpire: false,
    }
    terminalLinks.trackManualTab(target)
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
  const opening = newTabLoads.get(tab.id)
  const newTabSelection = takeNewTabSelection(tab, context)
  if (target && (target.pullRequest !== pullRequest || target.group.context !== context)) {
    stopTrackingTab(target)
    target = null
  }

  if (!existingManualTab && !pullRequest && !fromPopup) return

  const manualTab = observeManualTab(tab, existingManualTab)
  let issue = null
  if (!pullRequest) {
    issue = issueFromUrl(tab.url)
  }
  if (manualTab.issue !== issue) {
    manualTab.issue = issue
    manualTab.revision += 1
  }

  if (!pullRequest) {
    renderToolbar(manualTab)
    return
  }

  if (!target) {
    const group = groups.forView(pullRequest, context)
    group.returningTabId = null
    const viewId = ++viewSequence
    target = {
      tabId: tab.id,
      windowId: tab.windowId,
      pullRequest,
      group,
      manualTab,
      viewId,
      revision: 0,
      isDetached: false,
    }
    group.views.add(target)
    eligibleTabs.set(tab.id, target)
    if (isPersistedGroup(group)) saveTethers()
  } else {
    target.windowId = tab.windowId
    target.isDetached = false
  }

  renderToolbar(target.manualTab)
  if (
    opening?.source &&
    opening.windowId === tab.windowId &&
    opening.context === context &&
    opening.source.tabId === tab.openerTabId &&
    eligibleTabs.get(tab.openerTabId)?.group === target.group &&
    isPullRequestCommit(tab.url)
  ) {
    target.commitCheck = {
      selection: newTabSelection,
    }
    inheritCommitLink(target, opening.source, tab.url).finally(() => {
      const { selection } = target.commitCheck
      target.commitCheck = null
      if (selection) {
        followNewTabSelection(target, selection)
      }
    })
  } else if (newTabSelection) {
    followNewTabSelection(target, newTabSelection)
  }
}

function detachTab(tabId) {
  managedTetherUpdate.noteTabChange(tabId, "detached")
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
  terminalLinks.leavePullRequestView(target)

  if (isPersistedGroup(group)) saveTethers()
  if (group.views.size > 0) return

  if (group.blocksDiscovery) {
    // Keep an explicit opt-out if the last view navigates back in this session.
    group.returningTabId = tabId
  } else {
    groups.delete(group)
  }
}

function removeTab(tabId) {
  managedTetherUpdate.noteTabChange(tabId, "ended")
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
    terminalLinks.removeTabLinks(manualTab)
  }
  if (disabledTabs.delete(tabId)) saveTethers()
  for (const group of groups.values()) {
    if (group.returningTabId !== tabId) continue

    saveTethers()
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
  managedTetherUpdate.popupOpened()

  observeTab(tab, {
    fromPopup: true,
  })
  return refreshPopupState(tab.id)
}

function refreshPopupState(tabId) {
  reviewSuggestions.refresh(eligibleTabs.get(tabId))
  return getPopupState(tabId)
}

function getPopupState(tabId) {
  const target = manualTabs.get(tabId)
  const { status, action } = getPairingState(tabId, target)
  const isDisabled = disabledTabs.has(tabId)
  let links
  if (target && !target.isDetached) {
    links = Object.freeze(Array.from(terminalLinks.linkSnapshots(target)))
  } else {
    links = []
  }

  const canToggleTether = Boolean(links.length || isDisabled)
  const offerId = reviewSuggestions.offerFor(tabId)
  const canCheckIssue = canSuggestIssuePairing(target)
  return {
    status,
    action,
    links,
    actionToken: popupActionToken(target),
    reviewOffer: offerId,
    canCheckIssue,
    tetherEnabled: !isDisabled,
    canToggleTether,
    canEditTethers: managedTetherUpdate.canEditTethers,
    naturalPairingEnabled,
    debugEnabled,
    debugLog: getDebugLog(),
  }
}

async function getPopupActionTarget(tabId, actionToken) {
  if (!managedTetherUpdate.canRouteLiveGesture) return null

  const target = manualTabs.get(tabId)
  const view = eligibleTabs.get(tabId)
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

  if (view) {
    if (!tabMatchesTarget(activeTab, view)) return null
  } else if (resolvePullRequest(activeTab)) {
    return null
  } else if (target.issue && issueFromUrl(activeTab.url) !== target.issue) {
    return null
  }

  lastFirefoxWindowId = activeTab.windowId
  return target
}

function canSuggestIssuePairing(target) {
  return Boolean(
    target?.issue &&
    isLiveTarget(target) &&
    !pending &&
    managedTetherUpdate.canEditTethers &&
    !terminalLinks.hasManualLinks(target)
  )
}

function findIssueTether(tabs, pullRequests, context) {
  let match = null
  for (const tab of tabs) {
    const view = eligibleTabs.get(tab.id)
    if (!view || view.group.context !== context || !pullRequests.has(view.pullRequest)) {
      continue
    }
    if (!isLiveTarget(view) || !tabMatchesTarget(tab, view)) {
      continue
    }

    for (const terminal of terminalLinks.linkedTerminals(view.manualTab)) {
      if (match && (match.terminal !== terminal || match.view.group !== view.group)) {
        return null
      }
      match = { view, terminal }
    }
  }
  return match
}

async function checkIssueSuggestion(tabId, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!canSuggestIssuePairing(target)) return null

  const issue = target.issue
  let results
  try {
    // Read GitHub's issue metadata only on an explicit popup gesture.
    results = await browser.tabs.executeScript(tabId, {
      file: "/read-issue-links.js",
    })
  } catch {
    // Navigation or withheld site access can prevent injection.
    return null
  }

  const [links] = results
  if (!links || issueFromUrl(links.issueUrl) !== issue) {
    return null
  }
  if (!links.pullRequestUrls.length) return null

  // Read both ends together: Firefox can deliver navigation and close events late.
  const tabs = await browser.tabs.query({ url: `${github}/*` })
  if (!isPopupActionTarget(target, actionToken) || !canSuggestIssuePairing(target)) {
    return null
  }

  const tab = tabs.find((candidate) => candidate.id === tabId)
  if (!tab?.active || !tabMatchesTarget(tab, target) || issueFromUrl(tab.url) !== issue) {
    return null
  }

  const closingPullRequests = links.pullRequestUrls.map(pullRequestFromUrl)
  const pullRequests = new Set(closingPullRequests)
  const context = firefoxContext(tab)
  const match = findIssueTether(tabs, pullRequests, context)
  if (!match) return null

  return {
    actionToken,
    pullRequest: match.view.pullRequest,
    terminalId: match.terminal.id,
    label: `Terminal ${match.terminal.number}`,
  }
}

async function acceptIssueSuggestion(tabId, offer) {
  const current = await checkIssueSuggestion(tabId, offer.actionToken)
  if (!current || current.pullRequest !== offer.pullRequest || current.terminalId !== offer.terminalId) {
    return false
  }

  const target = manualTabs.get(tabId)
  const existing = terminalLinks.findTerminal(current.terminalId)
  if (!existing || !isPopupActionTarget(target, offer.actionToken) || !canSuggestIssuePairing(target)) {
    return false
  }

  pendingBrowserRestore = null
  selectionVersion += 1
  terminalLinks.pairManualTab(target, ++manualSequence, {
    existing,
  })
  saveTethers()
  renderToolbar(target)
  return true
}

async function runPairingAction(tabId, expectedAction, actionToken) {
  if (!expectedAction) return false

  const decision = managedTetherUpdate.pairingGestureDecision
  if (decision === "blocked") return false

  if (decision === "recover-first") {
    const current = manualTabs.get(tabId)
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

async function setTerminalLinkEnabled(tabId, id, actionToken, options) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!managedTetherUpdate.canEditTethers) return false
  if (!isPopupActionTarget(target, actionToken)) return false

  if (!terminalLinks.setLinkEnabled(target, id, options)) return false

  renderToolbar(target)
  saveTethers()
  return tetherState.flush()
}

async function setTetherEnabled(tabId, enabled, actionToken) {
  const target = await getPopupActionTarget(tabId, actionToken)
  if (!managedTetherUpdate.canEditTethers) return false
  if (!isPopupActionTarget(target, actionToken)) return false

  const isEnabled = !disabledTabs.has(tabId)
  const naturalGroup = eligibleTabs.get(tabId)?.group
  if (
    isEnabled === enabled ||
    (!enabled && !terminalLinks.hasManualLinks(target) && !terminalLinks.hasNaturalLinks(naturalGroup))
  ) {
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
  saveTethers()
  return tetherState.flush()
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
    const hasGrant = await browser.permissions.contains(naturalPairingPermission)
    if (hasGrant && !naturalPairingEnabled && focusDebugId) {
      // Diagnostic focus recorded before consent must not count toward a pair.
      stopObservation()
    }
    naturalPairingEnabled = hasGrant
    if (naturalPairingEnabled) {
      recordDebugEvent("Natural pairing enabled. Select a pull request tab to start an attempt.")
      startObservation()
      reviewSuggestions.observe(observationId)
      startFocusDebug()
    } else {
      recordDebugEvent("Natural pairing was not enabled because its Firefox permissions are no longer granted.")
    }
  } else {
    pendingNaturalPairingGrant?.(false)
    naturalPairingEnabled = false
    stopDiscovery()
    recordDebugEvent("Natural pairing disabled.")
    stopObservation()
    startFocusDebug()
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
  if (naturalPairingEnabled) {
    reviewSuggestions.observe(observationId)
  }
}

function stopObservation() {
  if (!observationId) return

  const id = observationId
  observationId = null
  reviewSuggestions.stop()
  focusDebugId = null
  isLearningReady = false
  sendToHost("unwatch", id)
  for (const target of eligibleTabs.values()) {
    target.hasLearning = false
  }
}

function canDiscoverTarget(target) {
  if (!managedTetherUpdate.canRouteLiveGesture) return false

  return naturalPairingEnabled &&
    eligibleTabs.get(target.tabId) === target &&
    isLiveTarget(target) &&
    !target.group.blocksDiscovery &&
    !terminalLinks.hasInheritedLink(target.manualTab) &&
    !terminalLinks.hasNaturalLinks(target.group) &&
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
    const lookup = reviewSuggestions.lookup(target)
    if (lookup) {
      const offer = await lookup
      if (discovery !== visit) return
      if (offer) {
        clearDiscovery()
        return
      }
    }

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
    recordDebugEvent("Natural pairing is on. Select a public pull request tab to start an attempt.")
  }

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
  if (!naturalPairingEnabled) {
    stopObservation()
  }
}

function recordFirefoxFocus(tab) {
  if (!debugEnabled || tab.incognito || tab.id === lastDebugFirefoxTabId) return

  lastDebugFirefoxTabId = tab.id
  const view = resolvePullRequest(tab) ? "pull request view" : "not a recognized pull request view"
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
  isLearningReady = false
  isGroupSelectionReady = false
  isSharedArmingReady = false
  terminalSelectionTarget = null
  pendingBrowserRestore = null
  pendingNewTabSelection = null
  nativeTerminalRestore.resetConnection()
  selectionVersion += 1
  clearDiscovery()
  isHostUnavailable = true
  clearPending()
  const manualTargets = manualTabs.values()
  const pullRequestGroups = groups.values()
  const pullRequestViews = eligibleTabs.values()
  terminalLinks.reset({
    manualTargets,
    pullRequestGroups,
    pullRequestViews,
  })
  for (const group of groups.values()) {
    if (!group.views.size && !group.blocksDiscovery) groups.delete(group)
  }
  for (const target of manualTabs.values()) {
    target.didExpire = false
  }
  for (const view of eligibleTabs.values()) {
    view.hasLearning = false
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

  if (type === "learning-ready" && id === observationId && !isLearningReady) {
    isLearningReady = true
    if (naturalPairingEnabled) {
      recordDebugEvent("The Ptyxis helper accepted natural pairing observation.")
    }
    if (discovery) {
      lookupVisitHead(discovery)
    }
    return
  }

  const visit = discovery
  if (visit && id === visit.target.learningId && message.visit === visit.token) {
    if (type === "learning-status") {
      if (debugEnabled && typeof message.reason === "string" && Object.hasOwn(learningStatusMessages, message.reason)) {
        recordDebugEvent(learningStatusMessages[message.reason])
      }
    } else if (type === "confirm") {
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
    terminal.reverseReady = true
    for (const target of terminalLinks.manualTargets(terminal)) {
      if (!target.isDetached) renderToolbar(target)
    }
    if (terminal.group) renderGroupToolbars(terminal.group)
  } else if (type === "forgotten") {
    terminalLinks.removeTerminal(terminal)
  } else if (type === "natural-forgotten" && terminal.group) {
    const target = terminalSelectionTarget
    terminalLinks.removeNaturalLink(terminal)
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
  terminalLinks.pairManualTab(target, pairingOrder, {
    id,
    reverseReady: request.reverseReady,
    existing,
  })
  saveTethers()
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
  terminalLinks.pairPullRequest(group, learningId)
  saveTethers()
  renderGroupToolbars(group)
}

function tabMatchesTarget(tab, target) {
  if (tab.incognito || tab.windowId !== target.windowId) return false
  if (!target.group) {
    if (!terminalLinks.hasInheritedLink(target)) return true

    const view = eligibleTabs.get(tab.id)
    return Boolean(view && tabMatchesTarget(tab, view))
  }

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

function selectTerminalForView(target, naturalGroup) {
  if (!managedTetherUpdate.canRouteLiveGesture) return

  let preferred = null
  let preferredOrder = 0
  let candidateCount = 0
  const options = {
    naturalGroup,
  }
  for (const terminal of terminalLinks.linkedTerminals(target, options)) {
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
    terminalLinks.linkedTerminals(target, options),
    {
      isGroupSelectionReady,
      isSharedArmingReady,
      postToHost,
      recordDebugEvent,
    },
  )
  if (sent) terminalSelectionTarget = target
}

function followManualFirefoxView(tab, view = eligibleTabs.get(tab.id)) {
  if (!managedTetherUpdate.canRouteLiveGesture) return

  const target = manualTabs.get(tab.id)
  if (!isLiveTarget(target) || !tabMatchesTarget(tab, target)) return

  const naturalView = matchingPullRequestView(tab, view)
  if (naturalView?.commitCheck) {
    naturalView.commitCheck.selection = {
      windowId: tab.windowId,
      version: activationVersion,
    }
    return
  }
  const naturalGroup = naturalView?.group ?? null

  const order = ++manualSequence
  terminalLinks.recordFirefoxSelection(target, naturalView, order)

  if (terminalLinks.hasManualLinks(target) || terminalLinks.hasNaturalLinks(naturalGroup)) {
    selectTerminalForView(target, naturalGroup)
    saveTethers()
  }
  if (naturalView && !terminalLinks.hasNaturalLinks(naturalGroup)) {
    beginVisit(naturalView)
  }
}

function matchingPullRequestView(tab, view) {
  if (!view || !tabMatchesTarget(tab, view)) return null

  return view
}

async function retryTerminalSelection(target) {
  const version = activationVersion
  if (activationWindowId !== target.windowId) return

  const tab = await readLiveTab(target)
  if (!tab?.active || version !== activationVersion || terminalSelectionTarget) return

  const naturalView = matchingPullRequestView(tab, eligibleTabs.get(tab.id))
  const naturalGroup = naturalView?.group ?? null
  selectTerminalForView(target, naturalGroup)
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
  pendingNewTabSelection = null
  // Losing Firefox focus lets the terminal supply evidence for the current visit.
  if (windowId < 0) {
    lastDebugFirefoxTabId = null
    return
  }

  lastFirefoxWindowId = windowId
  selectionVersion += 1
  cancelTerminalSelection()
  stopDiscovery()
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
    followManualFirefoxView(tab)
  }
}

async function handleTabActivation({ tabId, windowId }) {
  if (!managedTetherUpdate.canRouteLiveGesture) return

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
  lastTabActivationWindowId = windowId
  selectionVersion += 1
  cancelTerminalSelection()
  const opening = commitOpenings.get(tabId)
  pendingNewTabSelection = null
  const isTracked = terminalLinks.hasManualLinks(target) || Boolean(view || opening)
  if (!isTracked) {
    const loadingTab = newTabLoads.get(tabId)
    if (loadingTab?.windowId === windowId) {
      pendingNewTabSelection = {
        tabId,
        windowId,
        context: loadingTab.context,
        version,
      }
    }
    if (!debugEnabled) return
  }

  try {
    const window = await browser.windows.get(windowId)
    if (!window.focused || activationVersion !== version) return

    lastFirefoxWindowId = windowId
    let tab
    if (debugEnabled) {
      tab = await browser.tabs.get(tabId)
      if (activationVersion !== version || !tab.active || tab.windowId !== windowId) return

      recordFirefoxFocus(tab)
    }
    if (!isTracked || !managedTetherUpdate.canRouteLiveGesture) return

    if (manualTabs.get(tabId) !== target) return
    if (!terminalLinks.hasManualLinks(target) &&
        (eligibleTabs.get(tabId) !== view || commitOpenings.get(tabId) !== opening)) {
      return
    }
    if (opening && !view) {
      opening.manualVersion = version
      if (!terminalLinks.hasManualLinks(target)) return
    }
    tab ??= await browser.tabs.get(tabId)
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
  terminalLinks.recordNaturalTerminalSelection(terminal, order)

  if (terminal.group) saveTethers()
  const selectedView = await readLastFocusedFirefoxView()
  if (!selectedView || selectedView.incognito || !isCurrentTerminalSelection(terminal, version)) {
    return
  }

  const visibleManualTarget = visibleManuallyLinkedTarget(selectedView, terminal)
  if (visibleManualTarget) {
    terminalLinks.recordManualTerminalSelection(visibleManualTarget, terminal, order)
    saveTethers()
    return
  }
  if (hasVisibleNaturalLink(selectedView, terminal)) return

  const { windowId } = selectedView
  lastFirefoxWindowId = windowId
  const candidateTargets = [...terminalLinks.manualTargets(terminal)]
  if (terminal.group && firefoxContext(selectedView) === terminal.group.context) {
    for (const view of terminal.group.views) candidateTargets.push(view)
  }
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

function visibleManuallyLinkedTarget(tab, terminal) {
  const target = manualTabs.get(tab.id)
  if (!target || !isLinkedBrowserTarget(target, terminal) || !tabMatchesTarget(tab, target)) {
    return null
  }
  return target
}

function hasVisibleNaturalLink(tab, terminal) {
  const { group } = terminal
  if (disabledTabs.has(tab.id) || !terminalLinks.hasEnabledNaturalLink(manualTabs.get(tab.id), terminal, group)) {
    return false
  }

  return firefoxContext(tab) === group.context && resolvePullRequest(tab) === group.pullRequest
}

function shouldRestoreFirefoxView(tab, terminal, target) {
  if (!tab || tab.incognito) return false
  if (target?.group && firefoxContext(tab) !== target.group.context) return false

  return !visibleManuallyLinkedTarget(tab, terminal) && !hasVisibleNaturalLink(tab, terminal)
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
    !shouldRestoreFirefoxView(selectedView, terminal, target)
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
    !target.group &&
    isCurrentTerminalSelection(terminal, version) &&
    target.revision === revision &&
    isLinkedBrowserTarget(target, terminal)
  ) {
    terminalLinks.recordManualTerminalSelection(target, terminal, order)
    saveTethers()
  }
}

function renderAfterLinkRemoval({ target, group, terminal }) {
  saveTethers()
  if (group) {
    reviewSuggestions.dropGroup(terminal.id)
    renderGroupToolbars(group)
  } else if (!target.isDetached) {
    renderToolbar(target)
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
