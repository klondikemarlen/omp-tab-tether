"use strict"

const refreshIntervalMs = 500
const pairingActionLabels = {
  pair: "Pair with terminal",
  add: "Add another terminal",
  cancel: "Cancel",
}
const pairingStatus = document.getElementById("pairing-status")
const pairingAction = document.getElementById("pairing-action")
const pairingHint = document.getElementById("pairing-hint")
const tetherAction = document.getElementById("tether-action")
const pairingFeedback = document.getElementById("pairing-feedback")
const terminalLinks = document.getElementById("terminal-links")
const linkedTerminals = document.getElementById("linked-terminals")
const terminalRows = new Map()
const naturalPairingStatus = document.getElementById("natural-pairing-status")
const naturalPairingAction = document.getElementById("natural-pairing-action")
const naturalPairingFeedback = document.getElementById("natural-pairing-feedback")
const debugStatus = document.getElementById("debug-status")
const debugAction = document.getElementById("debug-action")
const copyLog = document.getElementById("copy-log")
const debugFeedback = document.getElementById("debug-feedback")
const debugEvents = document.getElementById("debug-events")
const debugLog = document.getElementById("debug-log")

let backgroundPage
let tabId
let popupState = null
let isChangingState = false
let refreshTimer
let currentRefresh

pairingAction.addEventListener("click", handlePairingAction)
tetherAction.addEventListener("click", handleTetherAction)
naturalPairingAction.addEventListener("click", handleNaturalPairingAction)
debugAction.addEventListener("click", handleDebugAction)
copyLog.addEventListener("click", handleCopyLog)
initializePopup()

async function initializePopup() {
  const { version } = browser.runtime.getManifest()
  document.getElementById("version").textContent = `Version ${version}`
  const { getMessage } = browser.i18n
  setText(document.getElementById("natural-pairing-heading"), getMessage("naturalPairingHeading"))
  setText(document.getElementById("natural-pairing-hint"), getMessage("naturalPairingHint"))
  setText(naturalPairingStatus, getMessage("naturalPairingChecking"))
  setText(naturalPairingAction, getMessage("naturalPairingEnable"))

  try {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    })
    tabId = tab?.id
    backgroundPage = await browser.runtime.getBackgroundPage()
  } catch {
    renderPopupState(null)
    return
  }

  refreshPopup()
}

function refreshPopup() {
  currentRefresh = loadPopupState().finally(() => {
    if (!isChangingState) scheduleRefresh()
  })
  return currentRefresh
}

async function loadPopupState() {
  let nextState = null
  try {
    nextState = await backgroundPage.getPopupState(tabId)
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
  renderTerminalLinks(popupState?.links ?? [])
  renderDebugLog(popupState?.debugLog ?? "")
  updateButtonAvailability()

  if (!popupState) {
    setText(pairingStatus, "Couldn’t read Tab Tether status.")
    setText(naturalPairingStatus, browser.i18n.getMessage("naturalPairingUnavailable"))
    setText(debugStatus, "Unavailable")
    return
  }

  setText(pairingStatus, popupState.status)
  if (popupState.action) {
    const label = pairingActionLabels[popupState.action]
    setText(pairingAction, label)
    if (popupState.action !== "cancel") {
      setText(pairingHint, `Choose ${label} and switch to that terminal within 30 seconds.`)
    }
  }

  if (popupState.tetherEnabled) {
    setText(tetherAction, "Pause this Firefox view")
  } else {
    setText(tetherAction, "Resume this Firefox view")
  }

  const { getMessage } = browser.i18n
  if (popupState.naturalPairingEnabled) {
    setText(naturalPairingStatus, getMessage("naturalPairingOn"))
    setText(naturalPairingAction, getMessage("naturalPairingDisable"))
  } else {
    setText(naturalPairingStatus, getMessage("naturalPairingOff"))
    setText(naturalPairingAction, getMessage("naturalPairingEnable"))
  }

  if (popupState.debugEnabled) {
    setText(debugStatus, "On")
    setText(debugAction, "Disable debug logging")
  } else {
    setText(debugStatus, "Off")
    setText(debugAction, "Enable debug logging")
  }
}

function renderDebugLog(log) {
  if (debugLog.textContent === log) return

  const isAtEnd = debugLog.scrollHeight - debugLog.clientHeight - debugLog.scrollTop < 1
  debugEvents.hidden = !log
  debugLog.textContent = log
  if (isAtEnd) debugLog.scrollTop = debugLog.scrollHeight
}

function renderTerminalLinks(links) {
  terminalLinks.hidden = links.length === 0

  for (const { id, label } of links) {
    let row = terminalRows.get(id)
    if (!row) {
      row = document.createElement("li")
      const button = document.createElement("button")
      button.type = "button"
      button.addEventListener("click", () => handleRemoveTerminalLink(id))
      row.append(button)
      linkedTerminals.append(row)
      terminalRows.set(id, row)
    }

    setText(row.firstElementChild, `Unpair ${label}`)
  }

  if (terminalRows.size === links.length) return

  const liveTerminalIds = new Set(links.map(({ id }) => id))

  for (const [id, row] of terminalRows) {
    if (!liveTerminalIds.has(id)) {
      row.remove()
      terminalRows.delete(id)
    }
  }
}

function updateButtonAvailability() {
  const canUseControls = Boolean(popupState) && !isChangingState
  pairingAction.hidden = !popupState?.action
  pairingHint.hidden = popupState?.action !== "pair" && popupState?.action !== "add"
  tetherAction.hidden = !popupState?.canToggleTether
  pairingAction.setAttribute("aria-disabled", String(!canUseControls))
  tetherAction.setAttribute("aria-disabled", String(!canUseControls))
  naturalPairingAction.setAttribute("aria-disabled", String(!canUseControls))
  debugAction.setAttribute("aria-disabled", String(!canUseControls))
  copyLog.setAttribute("aria-disabled", String(!canUseControls || !popupState.debugLog))

  for (const row of terminalRows.values()) {
    row.firstElementChild.setAttribute("aria-disabled", String(!canUseControls))
  }
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text
}

async function changePopupState(operation, feedback, failureMessage) {
  isChangingState = true
  updateButtonAvailability()
  window.clearTimeout(refreshTimer)
  await currentRefresh

  try {
    const message = await operation()
    setText(feedback, message)
  } catch {
    setText(feedback, failureMessage)
  } finally {
    await refreshPopup()
    isChangingState = false
    updateButtonAvailability()
    scheduleRefresh()
  }
}

function handlePairingAction() {
  if (isChangingState || !popupState?.action) {
    return
  }

  const { action, actionToken } = popupState
  return changePopupState(async () => {
    const applied = await backgroundPage.runPairingAction(tabId, action, actionToken)
    if (applied === false) {
      return "Pairing status changed. Check this tab and try again."
    }

    return ""
  }, pairingFeedback, "Couldn’t change pairing. Try again.")
}

function handleRemoveTerminalLink(terminalId) {
  if (isChangingState || !popupState?.links.some(({ id }) => id === terminalId)) {
    return
  }

  const { actionToken } = popupState
  return changePopupState(async () => {
    const applied = await backgroundPage.removeTerminalLink(tabId, terminalId, actionToken)
    if (!applied) {
      return "Terminal links changed. Check the list and try again."
    }

    return ""
  }, pairingFeedback, "Couldn’t unpair the terminal. Try again.")
}

function handleTetherAction() {
  if (isChangingState || !popupState?.canToggleTether) {
    return
  }

  const { actionToken } = popupState
  const enabled = !popupState.tetherEnabled
  return changePopupState(async () => {
    const applied = await backgroundPage.setTetherEnabled(tabId, enabled, actionToken)
    if (!applied) {
      return "Tab status changed. Check this tab and try again."
    }

    return ""
  }, pairingFeedback, "Couldn’t change tethering. Try again.")
}

function handleNaturalPairingAction() {
  if (isChangingState || !popupState) {
    return
  }

  const { getMessage } = browser.i18n
  const enabled = !popupState.naturalPairingEnabled
  let permissionRequest
  if (enabled) {
    // Firefox requires the permission request to begin in the click handler.
    permissionRequest = browser.permissions.request(backgroundPage.naturalPairingPermission)
  }

  const savingPreference = backgroundPage.setNaturalPairingEnabled(enabled, permissionRequest)
  return changePopupState(async () => {
    const applied = await savingPreference
    if (!applied) {
      return getMessage("naturalPairingPermissionDenied")
    }

    return ""
  }, naturalPairingFeedback, getMessage("naturalPairingSaveError"))
}

function handleDebugAction() {
  if (isChangingState || !popupState) {
    return
  }

  const wasDebugEnabled = popupState.debugEnabled
  return changePopupState(async () => {
    if (wasDebugEnabled) {
      await backgroundPage.disableDebugLogging()
      return "Debug logging disabled. Log cleared."
    }

    await backgroundPage.enableDebugLogging()
    return "Debug logging enabled."
  }, debugFeedback, "Couldn’t change debug logging. Try again.")
}

async function handleCopyLog() {
  if (isChangingState || !popupState?.debugLog) {
    return
  }

  try {
    await navigator.clipboard.writeText(popupState.debugLog)
    setText(debugFeedback, "Debug log copied.")
  } catch {
    setText(debugFeedback, "Couldn’t copy the debug log to the clipboard. Try again.")
  }
}
