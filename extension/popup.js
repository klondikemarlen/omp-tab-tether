"use strict"

const refreshIntervalMs = 500
const actionablePairingStates = new Set(["busy", "linkedAndBusy", "unavailable", "expired", "legacyGroup"])
const pairingHeading = document.getElementById("pairing-heading")
const pairingStatus = document.getElementById("pairing-status")
const pairingFeedback = document.getElementById("pairing-feedback")
const partners = document.getElementById("partners")
const emptyPartners = document.getElementById("empty")
const resumeTabButton = document.getElementById("resume-tab")
const pairButton = document.getElementById("pair")
const picker = document.getElementById("picker")
const pickerStatus = document.getElementById("picker-status")
const cancelButton = document.getElementById("cancel")
const suggestionsPanel = document.getElementById("suggestions-panel")
const suggestionsHeading = document.getElementById("suggestions-heading")
const suggestionsHint = document.getElementById("suggestions-hint")
const suggestions = document.getElementById("suggestions")
const suggestionsSwitch = document.getElementById("suggestions-toggle")
const suggestionsState = document.getElementById("suggestions-state")
const suggestionsFeedback = document.getElementById("suggestions-feedback")
const debugPanel = document.getElementById("debug-panel")
const debugHeading = document.getElementById("debug-heading")
const debugSwitch = document.getElementById("debug")
const debugState = document.getElementById("debug-state")
const debugEvents = document.getElementById("debug-events")
const debugLog = document.getElementById("debug-log")
const copyLog = document.getElementById("copy-log")
const debugFeedback = document.getElementById("debug-feedback")
const terminalRows = new Map()
const suggestionRows = new Map()

let backgroundPage
let tabId
let popupState = null
let isChangingState = false
let refreshTimer
let currentRefresh

pairButton.addEventListener("click", handlePairingAction)
cancelButton.addEventListener("click", handlePairingAction)
resumeTabButton.addEventListener("click", handleResumeTab)
suggestionsSwitch.addEventListener("click", handleSuggestionsToggle)
debugSwitch.addEventListener("click", handleDebugToggle)
copyLog.addEventListener("click", handleCopyLog)
initializePopup()

async function initializePopup() {
  const { version } = browser.runtime.getManifest()
  document.getElementById("version").textContent = `v${version}`
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
    if (tab?.incognito) {
      setText(pairingStatus, "Pairing isn’t available in private windows.")
      return
    }
    if (!tab) {
      renderPopupState(null)
      return
    }

    tabId = tab.id
    backgroundPage = await browser.runtime.getBackgroundPage()
    setText(suggestionsHeading, browser.i18n.getMessage("suggestionsHeading"))
    refreshPopup(tab)
  } catch {
    renderPopupState(null)
  }
}

function refreshPopup(tab) {
  currentRefresh = readPopupState(tab).then(nextState => {
    if (isChangingState) return

    renderPopupState(nextState)
    scheduleRefresh()
  })
}

async function readPopupState(tab) {
  try {
    if (tab) {
      return await backgroundPage.refreshPopupTab(tab)
    }

    return await backgroundPage.refreshPopupState(tabId)
  } catch {
    return null
  }
}

function scheduleRefresh() {
  refreshTimer = window.setTimeout(refreshPopup, refreshIntervalMs)
}

function renderPopupState(nextState) {
  popupState = nextState
  renderPairingControls()
  renderTerminalRows(popupState?.links ?? [], terminalRows, partners, createPairedRow, pairingHeading)
  renderSuggestions()
  renderDebugLog()
  updateControlAvailability()
}

function renderPairingControls() {
  const focusedControl = document.activeElement
  const isPicking = popupState?.action === "cancel"
  const canResumeTab = popupState?.canToggleTether && !popupState.tetherEnabled
  let notice = ""

  if (!popupState || popupState.kind === "ineligible") {
    notice = "Couldn’t check this tab. Reopen the popup to try again."
  } else if (actionablePairingStates.has(popupState.kind)) {
    notice = popupState.status
  } else if (!isPicking && !popupState.canEditTethers && (popupState.links.length || canResumeTab)) {
    notice = "Wait for saved pairings to finish loading."
  }

  setText(pairingStatus, notice)
  let pickerMessage = ""
  if (isPicking) {
    pickerMessage = popupState.status
  }
  setText(pickerStatus, pickerMessage)
  pairButton.hidden = !canStartPairing()
  picker.hidden = !isPicking
  resumeTabButton.hidden = !canResumeTab
  emptyPartners.hidden = !popupState || popupState.kind === "ineligible" || popupState.links.length > 0

  if (focusedControl === pairButton && isPicking) {
    cancelButton.focus()
  } else if (focusedControl === cancelButton && !isPicking && !pairButton.hidden) {
    pairButton.focus()
  } else if (
    (focusedControl === pairButton && pairButton.hidden) ||
    (focusedControl === cancelButton && picker.hidden) ||
    (focusedControl === resumeTabButton && resumeTabButton.hidden)
  ) {
    pairingHeading.focus()
  }
}

function renderTerminalRows(terminals, rows, list, createRow, fallbackFocus) {
  const liveIds = new Set()

  // A refresh never reuses a button for a different terminal or moves an existing row.
  for (const terminal of terminals) {
    liveIds.add(terminal.id)
    let row = rows.get(terminal.id)
    if (!row) {
      row = createRow(terminal.id)
      rows.set(terminal.id, row)
      list.append(row.item)
    }

    setText(row.label, terminal.label)
    setAttribute(row.button, "aria-label", `${row.button.textContent} ${terminal.label}`)
    row.updateActions?.(terminal)
  }

  for (const [id, row] of rows) {
    if (liveIds.has(id)) continue

    if (row.item.contains(document.activeElement)) {
      fallbackFocus.focus()
    }
    row.item.remove()
    rows.delete(id)
  }

  list.hidden = rows.size === 0
}

function createTerminalRow(buttonText, buttonClass, onClick) {
  const item = document.createElement("li")
  const label = document.createElement("span")
  label.className = "terminal-name"
  const actions = document.createElement("div")
  actions.className = "row-actions"
  const button = document.createElement("button")
  button.type = "button"
  button.className = buttonClass
  button.textContent = buttonText
  button.addEventListener("click", () => onClick(button))
  actions.append(button)
  item.append(label, actions)
  return { item, label, actions, button }
}

function createPairedRow(terminalId) {
  const row = createTerminalRow("Unpair", "unpair", button => handleRemoveTerminalLink(terminalId, button))
  const resumeButton = document.createElement("button")
  resumeButton.type = "button"
  resumeButton.className = "resume-pairing"
  resumeButton.textContent = "Resume"
  resumeButton.addEventListener("click", () => handleResumeTerminal(terminalId, resumeButton))
  row.actions.prepend(resumeButton)
  row.resumeButton = resumeButton
  row.updateActions = terminal => {
    const isPaused = terminal.manual?.isPaused
    if (!isPaused && document.activeElement === resumeButton) {
      pairingHeading.focus()
    }
    resumeButton.hidden = !isPaused
    setAttribute(resumeButton, "aria-label", `Resume pairing with ${terminal.label}`)
  }
  return row
}

function createSuggestionRow(offerId) {
  return createTerminalRow("Pair", "pair-suggestion", button => handleSuggestion(offerId, button))
}

function renderSuggestions() {
  const isEnabled = popupState?.suggestionsEnabled === true
  const needsHelperUpdate = isEnabled && popupState.suggestionsAvailable === false
  const isUnavailable = !popupState || popupState.kind === "ineligible"
  let offers
  let hintMessage
  if (!isEnabled) {
    offers = []
    hintMessage = "suggestionsOffHint"
  } else if (needsHelperUpdate) {
    offers = []
    hintMessage = "suggestionsUpdateHint"
  } else {
    offers = popupState.suggestions
    hintMessage = "suggestionsEmptyHint"
  }

  renderTerminalRows(offers, suggestionRows, suggestions, createSuggestionRow, suggestionsHeading)
  renderSwitch(suggestionsSwitch, suggestionsState, isEnabled)
  suggestionsHint.hidden = offers.length > 0
  if (!suggestionsHint.hidden) {
    setText(suggestionsHint, browser.i18n.getMessage(hintMessage))
  }
  if (isUnavailable && suggestionsPanel.contains(document.activeElement)) {
    pairingHeading.focus()
  }
  suggestionsPanel.hidden = isUnavailable
}

function renderSwitch(button, label, isEnabled) {
  const message = isEnabled ? "settingOn" : "settingOff"
  setText(label, browser.i18n.getMessage(message))
  setAttribute(button, "aria-checked", String(isEnabled))
}

function renderDebugLog() {
  const isUnavailable = !popupState || popupState.kind === "ineligible"
  if (isUnavailable && debugPanel.contains(document.activeElement)) {
    pairingHeading.focus()
  } else if (!popupState?.debugEnabled && debugEvents.contains(document.activeElement)) {
    debugHeading.focus()
  }

  debugPanel.hidden = isUnavailable
  debugEvents.hidden = !popupState?.debugEnabled
  renderSwitch(debugSwitch, debugState, popupState?.debugEnabled === true)

  const log = popupState?.debugLog ?? ""
  if (debugLog.textContent === log) return

  const isAtEnd = debugLog.scrollHeight - debugLog.clientHeight - debugLog.scrollTop < 1
  debugLog.textContent = log
  if (isAtEnd) debugLog.scrollTop = debugLog.scrollHeight
}

function updateControlAvailability() {
  const canUseControls = Boolean(popupState) && !isChangingState
  const canEditTethers = canUseControls && popupState.canEditTethers
  const canPairSuggestion = canEditTethers && canStartPairing()
  setControlEnabled(pairButton, canUseControls)
  setControlEnabled(cancelButton, canUseControls)
  setControlEnabled(resumeTabButton, canEditTethers)
  setControlEnabled(suggestionsSwitch, canUseControls)
  setControlEnabled(debugSwitch, canUseControls)
  setControlEnabled(copyLog, canUseControls && Boolean(popupState.debugLog))

  for (const { button, resumeButton } of terminalRows.values()) {
    setControlEnabled(button, canEditTethers)
    setControlEnabled(resumeButton, canEditTethers)
  }

  for (const { button } of suggestionRows.values()) {
    setControlEnabled(button, canPairSuggestion)
  }
}

function canStartPairing() {
  return popupState?.action === "pair" || popupState?.action === "add"
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text
}

function setAttribute(element, name, value) {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value)
}

function setControlEnabled(button, isEnabled) {
  setAttribute(button, "aria-disabled", String(!isEnabled))
}

async function changePopupState(button, operation, feedback, failureMessage) {
  if (!popupState || !button.isConnected || button.getAttribute("aria-disabled") === "true") {
    return
  }

  isChangingState = true
  window.clearTimeout(refreshTimer)
  updateControlAvailability()
  setText(feedback, "")

  try {
    if (await operation(popupState) === false) {
      setText(feedback, failureMessage)
    }
  } catch {
    setText(feedback, failureMessage)
  } finally {
    await currentRefresh
    const nextState = await readPopupState()
    isChangingState = false
    renderPopupState(nextState)
    scheduleRefresh()
  }
}

function handlePairingAction(event) {
  return changePopupState(
    event.currentTarget,
    ({ action, actionToken }) => backgroundPage.runPairingAction(tabId, action, actionToken),
    pairingFeedback,
    "Couldn’t change pairing. Check this tab and try again.",
  )
}

function handleSuggestion(offerId, button) {
  return changePopupState(
    button,
    ({ actionToken }) => backgroundPage.acceptSuggestion(tabId, actionToken, offerId),
    suggestionsFeedback,
    "That terminal could not be paired. Choose a current suggestion or pair a tab manually.",
  )
}

function handleRemoveTerminalLink(terminalId, button) {
  return changePopupState(
    button,
    ({ actionToken }) => backgroundPage.removeTerminalLink(tabId, terminalId, actionToken),
    pairingFeedback,
    "Couldn’t confirm unpairing. Check the terminal list and try again if needed.",
  )
}

function handleResumeTerminal(terminalId, button) {
  return changePopupState(
    button,
    ({ actionToken }) => backgroundPage.setTerminalLinkEnabled(tabId, terminalId, actionToken, {
      enabled: true,
      kind: "manual",
    }),
    pairingFeedback,
    "Couldn’t resume the pairing. Check the terminal list and try again if needed.",
  )
}

function handleResumeTab() {
  return changePopupState(
    resumeTabButton,
    ({ actionToken }) => backgroundPage.setTetherEnabled(tabId, true, actionToken),
    pairingFeedback,
    "Couldn’t resume this tab. Try again.",
  )
}

function handleSuggestionsToggle() {
  return changePopupState(
    suggestionsSwitch,
    ({ suggestionsEnabled }) => backgroundPage.setSuggestionsEnabled(!suggestionsEnabled),
    suggestionsFeedback,
    browser.i18n.getMessage("suggestionsSaveError"),
  )
}

function handleDebugToggle() {
  return changePopupState(
    debugSwitch,
    ({ debugEnabled }) => {
      if (debugEnabled) {
        return backgroundPage.disableDebugLogging()
      }

      return backgroundPage.enableDebugLogging()
    },
    debugFeedback,
    "Couldn’t change debug logging. Try again.",
  )
}

async function handleCopyLog() {
  if (copyLog.getAttribute("aria-disabled") === "true") return

  try {
    await navigator.clipboard.writeText(popupState.debugLog)
    setText(debugFeedback, "Log copied.")
  } catch {
    setText(debugFeedback, "Couldn’t copy the log. Select the log text to copy it manually.")
  }
}
