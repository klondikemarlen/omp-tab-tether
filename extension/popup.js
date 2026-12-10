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
const tetherHint = document.getElementById("tether-hint")
const defaultTetherHint = tetherHint.textContent
const pairingFeedback = document.getElementById("pairing-feedback")
const manualTerminalList = document.getElementById("manual-terminals")
const naturalTerminalList = document.getElementById("natural-terminals")
const terminalLists = {
  manual: manualTerminalList,
  natural: naturalTerminalList,
}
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
  setText(document.getElementById("natural-pairing-privacy"), getMessage("naturalPairingPrivacy"))
  setText(naturalPairingStatus, getMessage("naturalPairingChecking"))
  setText(naturalPairingAction, getMessage("naturalPairingEnable"))

  try {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    })
    if (tab?.incognito) {
      setText(pairingStatus, "Linking is unavailable in private windows.")
      document.getElementById("natural-pairing-panel").hidden = true
      document.getElementById("debug-panel").hidden = true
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
  return currentRefresh
}

async function loadPopupState(tab) {
  let nextState = null
  try {
    if (tab) {
      nextState = await backgroundPage.refreshPopupTab(tab)
    } else {
      nextState = await backgroundPage.getPopupState(tabId)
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
    setText(pairingAction, pairingActionLabels[popupState.action])
  }

  if (popupState.tetherEnabled) {
    setText(tetherAction, "Pause this Firefox tab")
  } else {
    setText(tetherAction, "Resume this Firefox tab")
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
  for (const { id, label, kind, isPaused } of links) {
    const rowKey = `${kind}:${id}`
    let row = terminalRows.get(rowKey)
    if (!row) {
      row = createTerminalRow(id, kind)
      terminalRows.set(rowKey, row)
    }

    let pauseAction = "Pause"
    let terminalLabel = label
    if (isPaused) {
      pauseAction = "Resume"
      terminalLabel = `${label} (paused)`
    }

    let linkLabel = `direct link to ${label}`
    let unlinkScope = "from this Firefox tab"
    if (kind === "natural") {
      linkLabel = `automatic link to ${label}`
      unlinkScope = "from all Firefox views of this pull request"
    }

    setText(row.label, terminalLabel)
    setText(row.pauseButton, pauseAction)
    setAttribute(row.pauseButton, "aria-label", `${pauseAction} ${linkLabel} in this Firefox tab`)
    setAttribute(row.unlinkButton, "aria-label", `Unlink ${label} ${unlinkScope}`)
  }

  if (terminalRows.size !== links.length) {
    const rowKeys = links.map(({ id, kind }) => `${kind}:${id}`)
    const liveRowKeys = new Set(rowKeys)

    for (const [rowKey, { item }] of terminalRows) {
      if (liveRowKeys.has(rowKey)) continue

      if (item.contains(document.activeElement)) pairingStatus.focus()
      item.remove()
      terminalRows.delete(rowKey)
    }
  }

  terminalLists.manual.parentElement.hidden = !terminalLists.manual.childElementCount
  terminalLists.natural.parentElement.hidden = !terminalLists.natural.childElementCount
}

function createTerminalRow(id, kind) {
  const item = document.createElement("li")
  const label = document.createElement("span")
  const actions = document.createElement("div")
  actions.className = "link-actions"

  const pauseButton = document.createElement("button")
  pauseButton.type = "button"
  pauseButton.addEventListener("click", () => handleTerminalPauseAction(id, kind))

  const unlinkButton = document.createElement("button")
  unlinkButton.type = "button"
  unlinkButton.textContent = "Unlink"
  unlinkButton.addEventListener("click", () => handleRemoveTerminalLink(id, kind))
  if (kind === "natural") {
    unlinkButton.setAttribute("aria-describedby", "natural-links-hint")
  }

  actions.append(pauseButton, unlinkButton)
  item.append(label, actions)
  terminalLists[kind].append(item)
  return {
    item,
    label,
    pauseButton,
    unlinkButton,
  }
}

function updateButtonAvailability() {
  const canUseControls = Boolean(popupState) && !isChangingState
  const canEditTethers = canUseControls && popupState.canEditTethers
  const hasPairingAction = Boolean(popupState?.action)
  const hasTetherAction = Boolean(popupState?.canToggleTether)
  const canStartPairing = popupState?.action === "pair" || popupState?.action === "add"

  if (
    (document.activeElement === pairingAction && !hasPairingAction) ||
    (document.activeElement === tetherAction && !hasTetherAction)
  ) {
    pairingStatus.focus()
  }

  pairingAction.hidden = !hasPairingAction
  pairingHint.hidden = !canStartPairing
  tetherAction.hidden = !hasTetherAction
  tetherHint.hidden = !hasTetherAction
  if (hasTetherAction && !popupState.canEditTethers) {
    setText(tetherHint, "Pause, resume, and unlink are unavailable until Tab Tether finishes checking saved links.")
  } else {
    setText(tetherHint, defaultTetherHint)
  }
  if (canStartPairing) {
    setAttribute(pairingAction, "aria-describedby", "pairing-hint")
  } else {
    pairingAction.removeAttribute("aria-describedby")
  }

  pairingAction.setAttribute("aria-disabled", String(!canUseControls))
  tetherAction.setAttribute("aria-disabled", String(!canEditTethers))
  naturalPairingAction.setAttribute("aria-disabled", String(!canUseControls))
  debugAction.setAttribute("aria-disabled", String(!canUseControls))
  copyLog.setAttribute("aria-disabled", String(!canUseControls || !popupState.debugLog))

  for (const { pauseButton, unlinkButton } of terminalRows.values()) {
    setAttribute(pauseButton, "aria-disabled", String(!canEditTethers))
    setAttribute(unlinkButton, "aria-disabled", String(!canEditTethers))
  }
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text
}

function setAttribute(element, name, value) {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value)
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

function handleRemoveTerminalLink(terminalId, kind) {
  if (isChangingState || !popupState?.canEditTethers) return

  const link = popupState?.links.find(({ id, kind: linkKind }) => id === terminalId && linkKind === kind)
  if (!link) return

  const { actionToken } = popupState
  return changePopupState(async () => {
    const applied = await backgroundPage.removeTerminalLink(tabId, terminalId, actionToken, kind)
    if (!applied) {
      return "Couldn’t confirm the unlink was saved. Check the terminal list."
    }

    if (kind === "natural") {
      return `${link.label} unlinked from this pull request.`
    }

    return `${link.label} unlinked from this Firefox tab.`
  }, pairingFeedback, "Couldn’t unlink the terminal. Try again.")
}

function handleTerminalPauseAction(terminalId, kind) {
  if (isChangingState || !popupState?.canEditTethers) return

  const link = popupState?.links.find(({ id, kind: linkKind }) => id === terminalId && linkKind === kind)
  if (!link) return

  const { actionToken } = popupState
  const { isPaused, label } = link
  return changePopupState(async () => {
    const applied = await backgroundPage.setTerminalLinkEnabled(tabId, terminalId, actionToken, {
      enabled: isPaused,
      kind,
    })
    if (!applied) {
      return "Couldn’t confirm the change was saved. Check the terminal list."
    }

    if (isPaused) {
      return `Resumed the link to ${label} for this Firefox tab.`
    }

    return `Paused the link to ${label} for this Firefox tab.`
  }, pairingFeedback, "Couldn’t change the terminal link. Try again.")
}

function handleTetherAction() {
  if (isChangingState || !popupState?.canEditTethers || !popupState.canToggleTether) {
    return
  }

  const { actionToken } = popupState
  const enabled = !popupState.tetherEnabled
  return changePopupState(async () => {
    const applied = await backgroundPage.setTetherEnabled(tabId, enabled, actionToken)
    if (!applied) {
      return "Couldn’t confirm the change was saved. Check this tab’s tether status."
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
