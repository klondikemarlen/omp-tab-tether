"use strict"

const refreshIntervalMs = 500
const pairingStatus = document.getElementById("pairing-status")
const pairButton = document.getElementById("pair")
const reviewSuggestionButton = document.getElementById("review-suggestion")
const issueCheck = document.getElementById("issue-check")
const issueSuggestionButton = document.getElementById("issue-suggestion")
const picker = document.getElementById("picker")
const pickerStatus = document.getElementById("picker-status")
const cancelButton = document.getElementById("cancel")
const resumeTabButton = document.getElementById("resume-tab")
const restoreHint = document.getElementById("restore-hint")
const pairingFeedback = document.getElementById("pairing-feedback")
const partners = document.getElementById("partners")
const emptyPartners = document.getElementById("empty")
const terminalRows = new Map()
const naturalSwitch = document.getElementById("natural")
const naturalState = document.getElementById("natural-state")
const naturalFeedback = document.getElementById("natural-pairing-feedback")
const debugSwitch = document.getElementById("debug")
const debugState = document.getElementById("debug-state")
const debugEvents = document.getElementById("debug-events")
const debugLog = document.getElementById("debug-log")
const copyLog = document.getElementById("copy-log")
const debugFeedback = document.getElementById("debug-feedback")

let backgroundPage
let tabId
let popupState = null
let issueOffer = null
let nextTerminalRowNumber = 0
let isChangingState = false
let refreshTimer
let currentRefresh

pairButton.addEventListener("click", handlePairingAction)
reviewSuggestionButton.addEventListener("click", handleReviewSuggestion)
issueSuggestionButton.addEventListener("click", handleIssueSuggestion)
cancelButton.addEventListener("click", handlePairingAction)
resumeTabButton.addEventListener("click", handleResumeTab)
naturalSwitch.addEventListener("click", handleNaturalPairingAction)
debugSwitch.addEventListener("click", handleDebugAction)
copyLog.addEventListener("click", handleCopyLog)
initializePopup()

async function initializePopup() {
  const { version } = browser.runtime.getManifest()
  document.getElementById("version").textContent = `v${version}`

  const { getMessage } = browser.i18n
  setText(document.getElementById("natural-pairing-heading"), getMessage("naturalPairingHeading"))
  setText(document.getElementById("natural-pairing-hint"), getMessage("naturalPairingHint"))
  setText(document.getElementById("natural-pairing-privacy"), getMessage("naturalPairingPrivacy"))
  setText(document.getElementById("manual-pairing-privacy"), getMessage("manualPairingPrivacy"))

  try {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    })
    if (tab?.incognito) {
      setText(pairingStatus, "Pairing isn’t available in private windows.")
      document.getElementById("settings").hidden = true
      return
    }

    tabId = tab?.id
    backgroundPage = await browser.runtime.getBackgroundPage()
    refreshPopup(tab)
  } catch {
    renderPopupState(null)
  }
}

function refreshPopup(tab) {
  currentRefresh = loadPopupState(tab).finally(() => {
    if (!isChangingState) scheduleRefresh()
  })
}

async function loadPopupState(tab) {
  let nextState = null
  try {
    if (tab) {
      nextState = await backgroundPage.refreshPopupTab(tab)
    } else {
      nextState = await backgroundPage.refreshPopupState(tabId)
    }
  } catch {
    // The panel has no usable state until the background page responds.
  }

  renderPopupState(nextState)
}

function scheduleRefresh() {
  refreshTimer = window.setTimeout(refreshPopup, refreshIntervalMs)
}

function renderPopupState(nextState) {
  popupState = nextState
  renderPairingControls()
  renderTerminalLinks(popupState?.links ?? [])
  renderSwitch(naturalSwitch, naturalState, popupState?.naturalPairingEnabled)
  renderSwitch(debugSwitch, debugState, popupState?.debugEnabled)
  renderDebugLog()
  updateControlAvailability()
}

function renderPairingControls() {
  const focusedControl = document.activeElement
  const action = popupState?.action
  const isPicking = action === "cancel"
  const canResumeTab = popupState?.canToggleTether && !popupState.tetherEnabled

  pairingStatus.hidden = isPicking
  if (isPicking) {
    setText(pickerStatus, popupState.status)
  } else {
    setText(pairingStatus, popupState?.status ?? "Couldn’t read Tab Tether status.")
  }

  pairButton.hidden = action !== "pair" && action !== "add"
  reviewSuggestionButton.hidden = !popupState?.reviewOffer
  issueCheck.hidden = !popupState?.canCheckIssue
  if (issueCheck.hidden || issueOffer?.actionToken !== popupState.actionToken) {
    issueOffer = null
  }
  if (issueOffer) {
    setText(issueSuggestionButton, `Pair issue with ${issueOffer.label}`)
  } else {
    setText(issueSuggestionButton, "Check for a linked PR")
  }
  picker.hidden = !isPicking
  resumeTabButton.hidden = !canResumeTab
  restoreHint.hidden = !popupState || popupState.canEditTethers
  emptyPartners.hidden = !popupState || popupState.links.length > 0 || (!action && !canResumeTab)

  if (
    (focusedControl === pairButton && pairButton.hidden) ||
    (focusedControl === reviewSuggestionButton && reviewSuggestionButton.hidden) ||
    (focusedControl === issueSuggestionButton && issueCheck.hidden) ||
    (focusedControl === cancelButton && picker.hidden) ||
    (focusedControl === resumeTabButton && resumeTabButton.hidden)
  ) {
    focusPairingAction()
  }
}

function focusPairingAction() {
  if (!pairButton.hidden) {
    pairButton.focus()
  } else if (!picker.hidden) {
    cancelButton.focus()
  } else if (!resumeTabButton.hidden) {
    resumeTabButton.focus()
  } else {
    pairingStatus.focus()
  }
}

function renderTerminalLinks(links) {
  for (const link of links) {
    let row = terminalRows.get(link.id)
    if (!row) {
      row = createTerminalRow(link.id)
      terminalRows.set(link.id, row)
    }
    renderTerminalRow(row, link)
  }

  if (terminalRows.size > links.length) {
    const liveIds = new Set(links.map(({ id }) => id))
    for (const [id, { item }] of terminalRows) {
      if (liveIds.has(id)) continue

      if (item.contains(document.activeElement)) focusPairingAction()
      item.remove()
      terminalRows.delete(id)
    }
  }

  partners.hidden = links.length === 0
}

function createTerminalRow(id) {
  const item = document.createElement("li")
  const description = document.createElement("div")
  const label = document.createElement("span")
  const scope = document.createElement("small")
  nextTerminalRowNumber += 1
  scope.id = `unpair-scope-${nextTerminalRowNumber}`
  scope.textContent = "Unpairing also affects other views of this PR."
  const paused = document.createElement("small")
  paused.textContent = "A pairing is paused for this tab."
  description.append(label, scope, paused)

  const actions = document.createElement("div")
  actions.className = "row-actions"
  const resumeButton = document.createElement("button")
  resumeButton.type = "button"
  resumeButton.className = "resume-pairing"
  resumeButton.textContent = "Resume"
  resumeButton.addEventListener("click", () => handleResumeTerminal(id))

  const unpairButton = document.createElement("button")
  unpairButton.type = "button"
  unpairButton.className = "unpair"
  unpairButton.textContent = "Unpair"
  unpairButton.addEventListener("click", () => handleRemoveTerminalLink(id))

  actions.append(resumeButton, unpairButton)
  item.append(description, actions)
  partners.append(item)
  return {
    item,
    label,
    scope,
    paused,
    resumeButton,
    unpairButton,
    pausedKind: null,
  }
}

function renderTerminalRow(row, { label, manual, natural }) {
  setText(row.label, label)
  setAttribute(row.unpairButton, "aria-label", `Unpair ${label}`)
  row.scope.hidden = !natural
  if (natural) {
    setAttribute(row.unpairButton, "aria-describedby", row.scope.id)
  } else {
    row.unpairButton.removeAttribute("aria-describedby")
  }

  row.pausedKind = null
  if (manual?.isPaused) {
    row.pausedKind = "manual"
  } else if (natural?.isPaused) {
    row.pausedKind = "natural"
  }

  row.paused.hidden = !row.pausedKind
  if (row.pausedKind) {
    setAttribute(row.resumeButton, "aria-label", `Resume ${row.pausedKind} pairing with ${label} for this tab`)
  } else if (document.activeElement === row.resumeButton) {
    row.unpairButton.focus()
  }
  row.resumeButton.hidden = !row.pausedKind
}

function renderSwitch(button, label, isEnabled) {
  let message = "settingUnavailable"
  if (isEnabled === true) {
    message = "settingOn"
  } else if (isEnabled === false) {
    message = "settingOff"
  }

  setText(label, browser.i18n.getMessage(message))
  setAttribute(button, "aria-checked", String(isEnabled === true))
}

function renderDebugLog() {
  if (!popupState?.debugEnabled && debugEvents.contains(document.activeElement)) {
    debugSwitch.focus()
  }
  debugEvents.hidden = !popupState?.debugEnabled

  const log = popupState?.debugLog ?? ""
  if (debugLog.textContent === log) return

  const isAtEnd = debugLog.scrollHeight - debugLog.clientHeight - debugLog.scrollTop < 1
  debugLog.textContent = log
  if (isAtEnd) debugLog.scrollTop = debugLog.scrollHeight
}

function updateControlAvailability() {
  const canUseControls = Boolean(popupState) && !isChangingState
  const canEditTethers = canUseControls && popupState.canEditTethers
  setAttribute(pairButton, "aria-disabled", String(!canUseControls))
  setAttribute(reviewSuggestionButton, "aria-disabled", String(!canUseControls || !popupState?.reviewOffer))
  setAttribute(issueSuggestionButton, "aria-disabled", String(!canUseControls || !popupState?.canCheckIssue))
  setAttribute(cancelButton, "aria-disabled", String(!canUseControls))
  setAttribute(resumeTabButton, "aria-disabled", String(!canEditTethers))
  setAttribute(naturalSwitch, "aria-disabled", String(!canUseControls))
  setAttribute(debugSwitch, "aria-disabled", String(!canUseControls))
  setAttribute(copyLog, "aria-disabled", String(!canUseControls || !popupState.debugLog))

  for (const { resumeButton, unpairButton } of terminalRows.values()) {
    setAttribute(resumeButton, "aria-disabled", String(!canEditTethers))
    setAttribute(unpairButton, "aria-disabled", String(!canEditTethers))
  }
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text
}

function setAttribute(element, name, value) {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value)
}

async function changePopupState(operation, feedback, failureMessage, unappliedMessage = failureMessage) {
  isChangingState = true
  window.clearTimeout(refreshTimer)
  updateControlAvailability()
  setText(feedback, "")

  try {
    if (await operation() === false) setText(feedback, unappliedMessage)
  } catch {
    setText(feedback, failureMessage)
  } finally {
    await currentRefresh
    await loadPopupState()
    isChangingState = false
    updateControlAvailability()
    scheduleRefresh()
  }
}

function handleReviewSuggestion() {
  if (isChangingState || !popupState?.reviewOffer) return

  const { actionToken, reviewOffer } = popupState
  return changePopupState(
    () => backgroundPage.acceptReviewSuggestion(tabId, actionToken, reviewOffer),
    pairingFeedback,
    "The suggested terminal no longer matches. Try again or pair a tab manually.",
  )
}

function handleIssueSuggestion() {
  if (isChangingState || !popupState?.canCheckIssue) {
    return
  }

  if (issueOffer) {
    const offer = issueOffer
    issueOffer = null
    return changePopupState(
      () => backgroundPage.acceptIssueSuggestion(tabId, offer),
      pairingFeedback,
      "The suggested pairing changed. Check again or pair a tab manually.",
    )
  }

  const { actionToken } = popupState
  return changePopupState(
    async () => {
      issueOffer = await backgroundPage.checkIssueSuggestion(tabId, actionToken)
      return Boolean(issueOffer)
    },
    pairingFeedback,
    "Couldn’t verify a single paired PR. Reload the issue or pair a tab manually.",
  )
}

function handlePairingAction() {
  if (isChangingState || !popupState?.action) return

  const { action, actionToken } = popupState
  return changePopupState(
    () => backgroundPage.runPairingAction(tabId, action, actionToken),
    pairingFeedback,
    "Couldn’t change pairing. Try again.",
    "Pairing status changed. Check this tab and try again.",
  )
}

function handleRemoveTerminalLink(terminalId) {
  if (isChangingState || !popupState?.canEditTethers) return

  const { actionToken } = popupState
  return changePopupState(
    () => backgroundPage.removeTerminalLink(tabId, terminalId, actionToken),
    pairingFeedback,
    "Couldn’t unpair the terminal. Try again.",
    "Couldn’t confirm the change was saved. Check the terminal list.",
  )
}

function handleResumeTerminal(terminalId) {
  if (isChangingState || !popupState?.canEditTethers) return

  const kind = terminalRows.get(terminalId)?.pausedKind
  if (!kind) return

  const { actionToken } = popupState
  return changePopupState(
    () => backgroundPage.setTerminalLinkEnabled(tabId, terminalId, actionToken, {
      enabled: true,
      kind,
    }),
    pairingFeedback,
    "Couldn’t resume the pairing. Try again.",
    "Couldn’t confirm the change was saved. Check the terminal list.",
  )
}

function handleResumeTab() {
  if (isChangingState || !popupState?.canEditTethers || !popupState.canToggleTether || popupState.tetherEnabled) return

  const { actionToken } = popupState
  return changePopupState(
    () => backgroundPage.setTetherEnabled(tabId, true, actionToken),
    pairingFeedback,
    "Couldn’t resume this tab. Try again.",
    "Couldn’t confirm the change was saved. Check this tab’s status.",
  )
}

function handleNaturalPairingAction() {
  if (isChangingState || !popupState) return

  const { getMessage } = browser.i18n
  const isEnabling = !popupState.naturalPairingEnabled
  return changePopupState(
    () => {
      if (!isEnabling) return backgroundPage.setNaturalPairingEnabled(false)

      // Firefox requires the permission request to start in this user gesture.
      const permissionRequest = browser.permissions.request(backgroundPage.naturalPairingPermission)
      return backgroundPage.setNaturalPairingEnabled(true, permissionRequest)
    },
    naturalFeedback,
    getMessage("naturalPairingSaveError"),
    getMessage("naturalPairingPermissionDenied"),
  )
}

function handleDebugAction() {
  if (isChangingState || !popupState) return

  const wasDebugEnabled = popupState.debugEnabled
  return changePopupState(
    () => {
      if (wasDebugEnabled) return backgroundPage.disableDebugLogging()

      return backgroundPage.enableDebugLogging()
    },
    debugFeedback,
    "Couldn’t change debug logging. Try again.",
  )
}

async function handleCopyLog() {
  if (isChangingState || !popupState?.debugLog) return

  try {
    await navigator.clipboard.writeText(popupState.debugLog)
    setText(debugFeedback, "Log copied.")
  } catch {
    setText(debugFeedback, "Couldn’t copy the log. Select the log text to copy it manually.")
  }
}
