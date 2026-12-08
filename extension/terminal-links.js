"use strict"

{
  class TerminalLinks {
    #terminalNumber = 0
    #terminalsById = new Map()
    #terminalEdges = new WeakMap()
    #tabEdges = new WeakMap()
    #naturalViewOrders = new WeakMap()
    #getPullRequestView
    #onLinkRemoved

    constructor({
      getPullRequestView,
      forgetTerminal,
      cancelTerminalSelection,
      recordDebugEvent,
      onLinkRemoved,
    }) {
      this.#getPullRequestView = getPullRequestView
      this.forgetTerminal = forgetTerminal
      this.cancelTerminalSelection = cancelTerminalSelection
      this.recordDebugEvent = recordDebugEvent
      // Notify before a last-reference forget can synchronously reset the graph.
      this.#onLinkRemoved = onLinkRemoved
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

    saveTabLinks(target, view) {
      const { manualLinks, pausedNaturalLinks } = this.#tabEdges.get(target)
      const manualLinkRecords = Array.from(manualLinks.values(), (link) => ({
        id: link.terminal.id,
        isPaused: link.isPaused,
        firefoxSelectionOrder: link.firefoxSelectionOrder,
        terminalSelectionOrder: link.terminalSelectionOrder,
      }))
      const pausedNaturalLinkIds = [...pausedNaturalLinks]
      const naturalViewOrder = this.#naturalViewOrders.get(view) ?? 0

      return {
        manualLinks: manualLinkRecords,
        pausedNaturalLinks: pausedNaturalLinkIds,
        naturalViewOrder,
      }
    }

    saveGroupLinks(group) {
      return Array.from(group.links.values(), (terminal) => {
        const { naturalSelectionOrder } = this.#terminalEdges.get(terminal)
        return {
          id: terminal.id,
          order: naturalSelectionOrder,
        }
      })
    }

    restoreTabLinks(target, record, provenTerminals) {
      const { manualLinks } = this.#tabEdges.get(target)
      let order = 0
      for (const { id, isPaused, firefoxSelectionOrder, terminalSelectionOrder } of record.manualLinks) {
        const evidence = provenTerminals.get(id)
        if (!evidence) continue

        const terminal = this.findTerminal(id) ?? this.#registerTerminal(id, evidence.reverse)
        manualLinks.set(id, {
          terminal,
          isPaused,
          firefoxSelectionOrder,
          terminalSelectionOrder,
        })
        this.#terminalEdges.get(terminal).manualTargets.add(target)
        order = Math.max(order, firefoxSelectionOrder, terminalSelectionOrder)
      }
      return order
    }

    restoreGroupLinks(group, links, provenTerminals) {
      let newestOrder = 0
      for (const { id, order } of links) {
        const evidence = provenTerminals.get(id)
        if (!evidence?.isLearned) continue

        const terminal = this.findTerminal(id) ?? this.#registerTerminal(id, evidence.reverse)
        if (terminal.group) continue

        terminal.group = group
        group.links.set(id, terminal)
        this.#terminalEdges.get(terminal).naturalSelectionOrder = order
        newestOrder = Math.max(newestOrder, order)
      }
      return newestOrder
    }

    restoreViewLinks(view, record) {
      const { group, manualTab } = view
      const { pausedNaturalLinks } = this.#tabEdges.get(manualTab)
      for (const id of record.pausedNaturalLinks) {
        if (group.links.has(id)) pausedNaturalLinks.add(id)
      }
      this.#naturalViewOrders.set(view, record.naturalViewOrder)
      return record.naturalViewOrder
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

    *linkSnapshots(target) {
      const { manualLinks, pausedNaturalLinks } = this.#tabEdges.get(target)
      const group = this.#getPullRequestView(target.tabId)?.group

      // Report both edges even when terminal selection deduplicates them.
      for (const { terminal, isPaused } of manualLinks.values()) {
        yield this.#linkSnapshot(terminal, "manual", isPaused)
      }
      if (group) {
        for (const terminal of group.links.values()) {
          yield this.#linkSnapshot(terminal, "natural", pausedNaturalLinks.has(terminal.id))
        }
      }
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
    }

    removeManualLink(target, id) {
      const link = this.#tabEdges.get(target).manualLinks.get(id)
      if (!link) return false

      this.#removeManualLink(target, link.terminal)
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
      this.#onLinkRemoved({
        kind: "natural",
        group,
      })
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

    #linkSnapshot(terminal, kind, isPaused) {
      return Object.freeze({
        id: terminal.id,
        number: terminal.number,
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
      this.#onLinkRemoved({
        kind: "manual",
        target,
      })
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
