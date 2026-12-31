"use strict"

{
  class TerminalLinks {
    #terminalNumber = 0
    #terminalsById = new Map()
    #tabEdges = new WeakMap()
    #targetsByTerminal = new WeakMap()

    constructor({ forgetTerminal, cancelTerminalSelection, recordDebugEvent, onLinksRemoved }) {
      this.forgetTerminal = forgetTerminal
      this.cancelTerminalSelection = cancelTerminalSelection
      this.recordDebugEvent = recordDebugEvent
      this.onLinksRemoved = onLinksRemoved
    }

    trackTab(target) {
      this.#tabEdges.set(target, new Map())
    }

    findTerminal(id) {
      return this.#terminalsById.get(id)
    }

    linkedTargets(terminal) {
      return this.#targetsByTerminal.get(terminal).values()
    }

    hasLinks(target) {
      return Boolean(target && this.#tabEdges.get(target).size)
    }

    hasLink(target, id) {
      return this.#tabEdges.get(target).has(id)
    }

    hasEnabledBrowserLink(target, terminal) {
      const link = this.#tabEdges.get(target).get(terminal.id)
      return Boolean(link && !link.isPaused)
    }

    saveTabLinks(target) {
      return Array.from(this.#tabEdges.get(target).values(), ({ terminal, ...state }) => ({
        id: terminal.id,
        label: terminal.savedLabel,
        ...state,
      }))
    }

    restoreTabLinks(target, record, provenTerminals, legacyGroup) {
      let newestOrder = 0
      const links = this.#tabEdges.get(target)
      const restore = ({ id, label, ...state }) => {
        const evidence = provenTerminals.get(id)
        if (!evidence || (state.requiresReviewProof && !evidence.isLearned)) return
        if (state.reviewKey && state.reviewKey !== target.reviewKey) return

        const terminal = this.findTerminal(id) ?? this.#registerTerminal(id, evidence.reverse, label)
        links.set(id, { terminal, ...state })
        this.#targetsByTerminal.get(terminal).add(target)
        newestOrder = Math.max(newestOrder, state.firefoxSelectionOrder, state.terminalSelectionOrder)
      }
      for (const link of record.manualLinks) {
        restore(link)
      }

      // Before 0.15 a shared link covered every matching view. Import only
      // marked, still-matching tabs; an existing direct edge takes precedence.
      if (legacyGroup) {
        for (const { id, order } of legacyGroup.links) {
          if (links.has(id)) continue

          const isPaused = record.pausedNaturalLinks.includes(id)
          restore({
            id,
            reviewKey: target.reviewKey,
            requiresReviewProof: true,
            isPaused,
            firefoxSelectionOrder: record.naturalViewOrder,
            terminalSelectionOrder: order,
          })
        }
      }
      return newestOrder
    }

    *linkedTerminals(target, { includePaused = false } = {}) {
      for (const link of this.#tabEdges.get(target).values()) {
        if (includePaused || !link.isPaused) {
          yield link.terminal
        }
      }
    }

    *linkSnapshots(target) {
      for (const { terminal, isPaused } of this.#tabEdges.get(target).values()) {
        const manual = Object.freeze({ isPaused })
        yield Object.freeze({
          id: terminal.id,
          label: terminal.label,
          manual,
        })
      }
    }

    terminalSelectionOrder(target, terminal) {
      return this.#tabEdges.get(target).get(terminal.id).terminalSelectionOrder
    }

    firefoxSelectionOrder(target, terminal) {
      return this.#tabEdges.get(target).get(terminal.id).firefoxSelectionOrder
    }

    recordFirefoxSelection(target, order) {
      for (const link of this.#tabEdges.get(target).values()) {
        if (!link.isPaused) {
          link.firefoxSelectionOrder = order
        }
      }
    }

    recordTerminalSelection(target, terminal, order) {
      this.#tabEdges.get(target).get(terminal.id).terminalSelectionOrder = order
    }

    markReverseReady(terminal) {
      terminal.reverseReady = true
    }

    pairTab(target, order, { id, reverseReady, label }) {
      let terminal = this.findTerminal(id)
      if (!terminal) {
        terminal = this.#registerTerminal(id, Boolean(reverseReady), label)
      } else if (reverseReady) {
        this.markReverseReady(terminal)
      }

      const links = this.#tabEdges.get(target)
      if (links.has(terminal.id)) return terminal

      links.set(terminal.id, {
        terminal,
        isPaused: false,
        firefoxSelectionOrder: order,
        terminalSelectionOrder: order,
      })
      this.#targetsByTerminal.get(terminal).add(target)
      target.revision += 1
      this.recordDebugEvent("Tab paired with a terminal.")
      return terminal
    }

    setLinkEnabled(target, id, { enabled, kind = "manual" }) {
      const link = this.#tabEdges.get(target).get(id)
      if (kind !== "manual" || !link || link.isPaused === !enabled) return false

      link.isPaused = !enabled
      target.revision += 1
      this.cancelTerminalSelection(target)
      return true
    }

    removeTabLinks(target) {
      for (const id of this.#tabEdges.get(target).keys()) {
        this.removeTerminalLinks(target, id)
      }
    }

    leaveReview(target) {
      for (const [id, link] of this.#tabEdges.get(target)) {
        if (link.reviewKey) {
          this.removeTerminalLinks(target, id)
        }
      }
    }

    removeReviewLinks(terminal) {
      for (const target of this.linkedTargets(terminal)) {
        if (this.#tabEdges.get(target).get(terminal.id).requiresReviewProof) {
          this.removeTerminalLinks(target, terminal.id)
        }
      }
    }

    removeTerminal(terminal) {
      this.#terminalsById.delete(terminal.id)
      for (const target of this.linkedTargets(terminal)) {
        this.removeTerminalLinks(target, terminal.id)
      }
    }

    reset(targets) {
      this.#terminalsById.clear()
      for (const target of targets) {
        this.#tabEdges.get(target).clear()
        target.revision += 1
      }
    }

    #registerTerminal(id, reverseReady, label) {
      const number = ++this.#terminalNumber
      const displayLabel = label ?? `Terminal ${number}`
      const terminal = {
        id,
        reverseReady,
        label: displayLabel,
        savedLabel: label,
      }
      this.#targetsByTerminal.set(terminal, new Set())
      this.#terminalsById.set(id, terminal)
      return terminal
    }

    removeTerminalLinks(target, id) {
      const links = this.#tabEdges.get(target)
      const link = links.get(id)
      if (!link) return false

      const { terminal } = link
      links.delete(id)
      const targets = this.#targetsByTerminal.get(terminal)
      targets.delete(target)
      target.revision += 1
      this.cancelTerminalSelection(target)
      this.recordDebugEvent("Tab unpaired.")
      this.onLinksRemoved(target)
      // Forgetting the last reference can synchronously reset the graph.
      if (!targets.size && this.findTerminal(id) === terminal) {
        this.#terminalsById.delete(id)
        this.forgetTerminal(id)
      }
      return true
    }
  }

  globalThis.TerminalLinks = TerminalLinks
}
