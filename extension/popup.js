"use strict"

const refreshIntervalMs = 500
const pairingActionLabels = {
  pair: "Pair with terminal",
  cancel: "Cancel",
  unpair: "Unpair",
}
const pairingStatus = document.getElementById("pairing-status")
const pairingAction = document.getElementById("pairing-action")
const tetherAction = document.getElementById("tether-action")
const pairingFeedback = document.getElementById("pairing-feedback")
const naturalPairingStatus = document.getElementById("natural-pairing-status")
const naturalPairingAction = document.getElementById("natural-pairing-action")
const naturalPairingFeedback = document.getElementById("natural-pairing-feedback")
const debugStatus = document.getElementById("debug-status")
const debugAction = document.getElementById("debug-action")
const copyLog = document.getElementById("copy-log")
const debugFeedback = document.getElementById("debug-feedback")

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
  updateButtonAvailability()

  if (!popupState) {
    setText(pairingStatus, "Couldn’t read Tab Tether status.")
    setText(naturalPairingStatus, browser.i18n.getMessage("naturalPairingUnavailable"))
    setText(debugStatus, "Unavailable")
    return
  }

  setText(pairingStatus, popupState.status)
  if (popupState.action) setText(pairingAction, pairingActionLabels[popupState.action])
  if (popupState.tetherEnabled) {
    setText(tetherAction, "Turn off tethering")
  } else {
    setText(tetherAction, "Turn on tethering")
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

function updateButtonAvailability() {
  const canUseControls = Boolean(popupState) && !isChangingState
  pairingAction.hidden = !popupState?.action
  tetherAction.hidden = !popupState?.canToggleTether
  pairingAction.setAttribute("aria-disabled", String(!canUseControls))
  tetherAction.setAttribute("aria-disabled", String(!canUseControls))
  naturalPairingAction.setAttribute("aria-disabled", String(!canUseControls))
  debugAction.setAttribute("aria-disabled", String(!canUseControls))
  copyLog.setAttribute("aria-disabled", String(!canUseControls))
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

  const expectedAction = popupState.action
  return changePopupState(async () => {
    const applied = await backgroundPage.runPairingAction(tabId, expectedAction)
    if (applied === false) {
      return "Pairing status changed. Check this tab and try again."
    }

    return ""
  }, pairingFeedback, "Couldn’t change pairing. Try again.")
}

function handleTetherAction() {
  if (isChangingState || !popupState?.canToggleTether) {
    return
  }

  const enabled = !popupState.tetherEnabled
  return changePopupState(async () => {
    const applied = await backgroundPage.setTetherEnabled(tabId, enabled)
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
  if (isChangingState || !popupState) {
    return
  }

  try {
    const log = backgroundPage.getDebugLog()
    if (!log) {
      setText(debugFeedback, "No debug events to copy.")
      return
    }

    await navigator.clipboard.writeText(log)
    setText(debugFeedback, "Debug log copied.")
  } catch {
    setText(debugFeedback, "Couldn’t copy the debug log to the clipboard. Try again.")
  }
}
