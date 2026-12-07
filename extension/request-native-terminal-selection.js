"use strict"

{
  const terminalSiblingsPerFrame = 64

  function requestNativeTerminalSelection(id, candidateCount, candidates, {
    isGroupSelectionReady,
    isSharedArmingReady,
    postToHost,
    recordDebugEvent,
  }) {
    if (!isGroupSelectionReady && candidateCount > 1) return false
    if (!isSharedArmingReady && candidateCount > terminalSiblingsPerFrame + 1) return false

    recordDebugEvent("Requested selection of the paired Ptyxis tab.")
    if (!isGroupSelectionReady) {
      return postToHost({
        type: "select",
        id,
      })
    }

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

  globalThis.requestNativeTerminalSelection = requestNativeTerminalSelection
}
