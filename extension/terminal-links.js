"use strict"

{
  class TerminalLinks {
    #terminalNumber = 0

    constructor({
      terminalsById,
      manualTabs,
      eligibleTabs,
      groups,
      forgetTerminal,
      cancelTerminalSelection,
      recordDebugEvent,
      renderToolbar,
      renderGroupToolbars,
    }) {
      this.terminalsById = terminalsById
      this.manualTabs = manualTabs
      this.eligibleTabs = eligibleTabs
      this.groups = groups
      this.forgetTerminal = forgetTerminal
      this.cancelTerminalSelection = cancelTerminalSelection
      this.recordDebugEvent = recordDebugEvent
      this.renderToolbar = renderToolbar
      this.renderGroupToolbars = renderGroupToolbars
    }

    pairManualTab(target, order, { id, reverseReady, existing }) {
      const terminal = existing ?? this.#registerTerminal(id, Boolean(reverseReady))
      if (target.links.has(terminal.id)) return

      target.links.set(terminal.id, {
        terminal,
        isPaused: false,
        firefoxSelectionOrder: order,
        terminalSelectionOrder: order,
      })
      terminal.manualTabs.add(target)
      target.revision += 1
      this.recordDebugEvent("Tab paired with a terminal.")
    }

    pairPullRequest(group, id) {
      const terminal = this.#registerTerminal(id, true)
      terminal.group = group
      group.links.set(id, terminal)
      group.linkRevision += 1
      this.recordDebugEvent("Natural pairing linked the pull request to a Ptyxis terminal.")
      this.renderGroupToolbars(group)
    }

    removeLink(target, id, kind) {
      if (kind === "manual") {
        const link = target.links.get(id)
        if (!link) return false

        this.#removeManualLink(target, link.terminal)
        return true
      }
      if (kind !== "natural") return false

      const group = this.eligibleTabs.get(target.tabId)?.group
      const terminal = group?.links.get(id)
      if (!terminal) return false

      group.blocksDiscovery = true
      this.removeNaturalLink(terminal)
      return true
    }

    setLinkEnabled(target, id, enabled, kind) {
      const view = this.eligibleTabs.get(target.tabId)
      const isPaused = !enabled
      if (kind === "manual") {
        const link = target.links.get(id)
        if (!link || link.isPaused === isPaused) return false

        link.isPaused = isPaused
      } else if (kind === "natural") {
        const terminal = view?.group.links.get(id)
        if (!terminal || target.pausedNaturalLinks.has(id) === isPaused) return false

        if (isPaused) {
          target.pausedNaturalLinks.add(id)
        } else {
          target.pausedNaturalLinks.delete(id)
        }
      } else {
        return false
      }

      target.revision += 1
      if (view) view.revision += 1
      this.cancelTerminalSelection(target)
      this.renderToolbar(target)
      return true
    }

    removeTabLinks(target) {
      for (const link of target.links.values()) {
        this.#removeManualLink(target, link.terminal)
      }
    }

    leavePullRequestView({ manualTab, group }) {
      manualTab.pausedNaturalLinks.clear()
      if (!group.links.size) return

      this.cancelTerminalSelection(manualTab)
      for (const view of group.views) {
        if (!view.isDetached) return
      }

      for (const terminal of group.links.values()) {
        this.removeNaturalLink(terminal)
      }
    }

    removeTerminal(terminal) {
      this.terminalsById.delete(terminal.id)
      if (terminal.group) this.removeNaturalLink(terminal)
      for (const target of terminal.manualTabs) {
        this.#removeManualLink(target, terminal)
      }
    }

    removeNaturalLink(terminal) {
      const { group, id } = terminal
      group.links.delete(id)
      group.linkRevision += 1
      terminal.group = null
      for (const view of group.views) {
        view.manualTab.pausedNaturalLinks.delete(id)
        this.cancelTerminalSelection(view.manualTab)
      }
      this.recordDebugEvent("Pull request unpaired.")
      this.renderGroupToolbars(group)
      this.#forgetUnreferencedTerminal(terminal)
    }

    reset() {
      this.terminalsById.clear()
      for (const group of this.groups.values()) {
        if (!group.links.size) continue

        group.links.clear()
        group.linkRevision += 1
        if (!group.views.size && !group.blocksDiscovery) this.groups.delete(group)
      }

      for (const target of this.manualTabs.values()) {
        target.didExpire = false
        target.links.clear()
        target.pausedNaturalLinks.clear()
        target.revision += 1
      }
      for (const view of this.eligibleTabs.values()) {
        view.revision += 1
        view.hasLearning = false
      }
    }

    #registerTerminal(id, reverseReady) {
      const terminal = {
        id,
        group: null,
        manualTabs: new Set(),
        reverseReady,
        number: ++this.#terminalNumber,
        naturalTerminalOrder: 0,
      }
      this.terminalsById.set(id, terminal)
      return terminal
    }

    #removeManualLink(target, terminal) {
      target.links.delete(terminal.id)
      terminal.manualTabs.delete(target)
      target.revision += 1
      this.cancelTerminalSelection(target)
      this.recordDebugEvent("Tab unpaired.")
      if (!target.isDetached) this.renderToolbar(target)
      this.#forgetUnreferencedTerminal(terminal)
    }

    #forgetUnreferencedTerminal(terminal) {
      if (terminal.group || terminal.manualTabs.size) return
      if (this.terminalsById.get(terminal.id) !== terminal) return

      this.terminalsById.delete(terminal.id)
      this.forgetTerminal(terminal.id)
    }
  }

  globalThis.TerminalLinks = TerminalLinks
}
