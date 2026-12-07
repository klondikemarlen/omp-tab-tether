"use strict"

{
  class TerminalLinks {
    #terminalNumber = 0
    #terminalsById = new Map()
    #terminalEdges = new WeakMap()
    #tabEdges = new WeakMap()
    #naturalViewOrders = new WeakMap()
    #getPullRequestView

    constructor({
      getPullRequestView,
      forgetTerminal,
      cancelTerminalSelection,
      recordDebugEvent,
      renderToolbar,
      renderGroupToolbars,
    }) {
      this.#getPullRequestView = getPullRequestView
      this.forgetTerminal = forgetTerminal
      this.cancelTerminalSelection = cancelTerminalSelection
      this.recordDebugEvent = recordDebugEvent
      this.renderToolbar = renderToolbar
      this.renderGroupToolbars = renderGroupToolbars
    }

    trackManualTab(target) {
      const manualLinks = new Map()
      const pausedNaturalLinks = new Set()
      this.#tabEdges.set(target, {
        manualLinks,
        pausedNaturalLinks,
      })
    }

    findTerminal(id) {
      return this.#terminalsById.get(id)
    }

    manualTargets(terminal) {
      return this.#terminalEdges.get(terminal).manualTargets.values()
    }

    hasManualLinks(target) {
      return Boolean(target && this.#tabEdges.get(target).manualLinks.size)
    }

    hasNaturalLinks(group) {
      return Boolean(group?.links.size)
    }

    hasEnabledBrowserLink(target, terminal) {
      if (target.group) return this.hasEnabledNaturalLink(target.manualTab, terminal, target.group)

      return Boolean(this.#enabledManualLink(target, terminal.id))
    }

    hasEnabledNaturalLink(target, terminal, group) {
      return Boolean(group && terminal.group === group && !this.#isNaturalLinkPaused(target, terminal.id))
    }

    *linkedTerminals(target, {
      includePaused = false,
      naturalGroup = this.#getPullRequestView(target.tabId)?.group,
    } = {}) {
      const { manualLinks, pausedNaturalLinks } = this.#tabEdges.get(target)
      for (const link of manualLinks.values()) {
        if (includePaused || !link.isPaused) yield link.terminal
      }
      if (!naturalGroup) return

      for (const terminal of naturalGroup.links.values()) {
        const manualLink = manualLinks.get(terminal.id)
        if (manualLink && (includePaused || !manualLink.isPaused)) continue
        if (includePaused || !pausedNaturalLinks.has(terminal.id)) yield terminal
      }
    }

    popupLinks(target) {
      const links = []
      const { manualLinks, pausedNaturalLinks } = this.#tabEdges.get(target)
      const group = this.#getPullRequestView(target.tabId)?.group

      // The popup shows both edges even when terminal selection deduplicates them.
      for (const { terminal, isPaused } of manualLinks.values()) {
        links.push(this.#popupLink(terminal, "manual", isPaused))
      }
      if (group) {
        for (const terminal of group.links.values()) {
          links.push(this.#popupLink(terminal, "natural", pausedNaturalLinks.has(terminal.id)))
        }
      }
      return Object.freeze(links)
    }

    terminalSelectionOrder(target, terminal) {
      const manualLink = this.#enabledManualLink(target, terminal.id)
      if (manualLink) return manualLink.terminalSelectionOrder

      return this.#terminalEdges.get(terminal).naturalSelectionOrder
    }

    firefoxSelectionOrder(target, terminal) {
      if (!target.group) {
        return this.#tabEdges.get(target).manualLinks.get(terminal.id).firefoxSelectionOrder
      }

      // An overlapping natural view must not outrank its enabled direct link.
      const manualLink = this.#enabledManualLink(target.manualTab, terminal.id)
      if (manualLink) return manualLink.firefoxSelectionOrder

      return this.#naturalViewOrders.get(target) ?? 0
    }

    recordFirefoxSelection(target, naturalView, order) {
      for (const link of this.#tabEdges.get(target).manualLinks.values()) {
        if (!link.isPaused) link.firefoxSelectionOrder = order
      }
      if (naturalView) this.#naturalViewOrders.set(naturalView, order)
    }

    recordNaturalTerminalSelection(terminal, order) {
      if (terminal.group) this.#terminalEdges.get(terminal).naturalSelectionOrder = order
    }

    recordManualTerminalSelection(target, terminal, order) {
      this.#tabEdges.get(target).manualLinks.get(terminal.id).terminalSelectionOrder = order
    }

    pairManualTab(target, order, { id, reverseReady, existing }) {
      const terminal = existing ?? this.#registerTerminal(id, Boolean(reverseReady))
      const { manualLinks } = this.#tabEdges.get(target)
      if (manualLinks.has(terminal.id)) return

      manualLinks.set(terminal.id, {
        terminal,
        isPaused: false,
        firefoxSelectionOrder: order,
        terminalSelectionOrder: order,
      })
      this.#terminalEdges.get(terminal).manualTargets.add(target)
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
        const link = this.#tabEdges.get(target).manualLinks.get(id)
        if (!link) return false

        this.#removeManualLink(target, link.terminal)
        return true
      }
      if (kind !== "natural") return false

      const group = this.#getPullRequestView(target.tabId)?.group
      const terminal = group?.links.get(id)
      if (!terminal) return false

      group.blocksDiscovery = true
      this.removeNaturalLink(terminal)
      return true
    }

    setLinkEnabled(target, id, {
      enabled,
      kind = "manual",
    }) {
      const view = this.#getPullRequestView(target.tabId)
      const { manualLinks, pausedNaturalLinks } = this.#tabEdges.get(target)
      const isPaused = !enabled
      if (kind === "manual") {
        const link = manualLinks.get(id)
        if (!link || link.isPaused === isPaused) return false

        link.isPaused = isPaused
      } else if (kind === "natural") {
        const terminal = view?.group.links.get(id)
        if (!terminal || pausedNaturalLinks.has(id) === isPaused) return false

        if (isPaused) {
          pausedNaturalLinks.add(id)
        } else {
          pausedNaturalLinks.delete(id)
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
      for (const { terminal } of this.#tabEdges.get(target).manualLinks.values()) {
        this.#removeManualLink(target, terminal)
      }
    }

    leavePullRequestView({ manualTab, group }) {
      this.#tabEdges.get(manualTab).pausedNaturalLinks.clear()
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
      this.#terminalsById.delete(terminal.id)
      if (terminal.group) this.removeNaturalLink(terminal)
      for (const target of this.manualTargets(terminal)) {
        this.#removeManualLink(target, terminal)
      }
    }

    removeNaturalLink(terminal) {
      const { group, id } = terminal
      group.links.delete(id)
      group.linkRevision += 1
      terminal.group = null
      for (const view of group.views) {
        this.#tabEdges.get(view.manualTab).pausedNaturalLinks.delete(id)
        this.cancelTerminalSelection(view.manualTab)
      }
      this.recordDebugEvent("Pull request unpaired.")
      this.renderGroupToolbars(group)
      this.#forgetUnreferencedTerminal(terminal)
    }

    reset({ manualTargets, pullRequestGroups, pullRequestViews }) {
      this.#terminalsById.clear()
      for (const group of pullRequestGroups) {
        if (!group.links.size) continue

        group.links.clear()
        group.linkRevision += 1
      }

      for (const target of manualTargets) {
        const { manualLinks, pausedNaturalLinks } = this.#tabEdges.get(target)
        manualLinks.clear()
        pausedNaturalLinks.clear()
        target.revision += 1
      }
      for (const view of pullRequestViews) {
        view.revision += 1
      }
    }

    #enabledManualLink(target, id) {
      const link = this.#tabEdges.get(target).manualLinks.get(id)
      if (link && !link.isPaused) return link

      return null
    }

    #isNaturalLinkPaused(target, id) {
      return Boolean(target && this.#tabEdges.get(target).pausedNaturalLinks.has(id))
    }

    #popupLink(terminal, kind, isPaused) {
      return Object.freeze({
        id: terminal.id,
        label: `Terminal ${terminal.number}`,
        kind,
        isPaused,
      })
    }

    #registerTerminal(id, reverseReady) {
      const number = ++this.#terminalNumber
      const terminal = {
        id,
        group: null,
        reverseReady,
        number,
      }
      const manualTargets = new Set()
      this.#terminalEdges.set(terminal, {
        manualTargets,
        naturalSelectionOrder: 0,
      })
      this.#terminalsById.set(id, terminal)
      return terminal
    }

    #removeManualLink(target, terminal) {
      this.#tabEdges.get(target).manualLinks.delete(terminal.id)
      this.#terminalEdges.get(terminal).manualTargets.delete(target)
      target.revision += 1
      this.cancelTerminalSelection(target)
      this.recordDebugEvent("Tab unpaired.")
      if (!target.isDetached) this.renderToolbar(target)
      this.#forgetUnreferencedTerminal(terminal)
    }

    #forgetUnreferencedTerminal(terminal) {
      if (terminal.group || this.#terminalEdges.get(terminal).manualTargets.size) return
      if (this.findTerminal(terminal.id) !== terminal) return

      this.#terminalsById.delete(terminal.id)
      this.forgetTerminal(terminal.id)
    }
  }

  globalThis.TerminalLinks = TerminalLinks
}
