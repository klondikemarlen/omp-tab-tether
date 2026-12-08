"use strict"

{
  class ManagedTetherUpdate {
    #tetherState
    #nativeTerminalRestore
    #ensureHostConnection
    #readTetherGraph
    #addRestoreTerminalIds
    #installSavedGraph
    #onUpdateApplying
    #onRestoreAttempt
    #onRestoreSettled
    #recordDebugEvent
    #restore = null
    #isFirefoxStarting = false
    #isApplyingUpdate = false
    #updateWaitingForBrowserSession = null

    constructor({
      tetherState,
      nativeTerminalRestore,
      ensureHostConnection,
      readTetherGraph,
      addRestoreTerminalIds,
      installSavedGraph,
      onUpdateApplying,
      onRestoreAttempt,
      onRestoreSettled,
      recordDebugEvent,
    }) {
      this.#tetherState = tetherState
      this.#nativeTerminalRestore = nativeTerminalRestore
      this.#ensureHostConnection = ensureHostConnection
      this.#readTetherGraph = readTetherGraph
      this.#addRestoreTerminalIds = addRestoreTerminalIds
      this.#installSavedGraph = installSavedGraph
      this.#onUpdateApplying = onUpdateApplying
      this.#onRestoreAttempt = onRestoreAttempt
      this.#onRestoreSettled = onRestoreSettled
      this.#recordDebugEvent = recordDebugEvent
    }

    get canSaveLiveGraph() {
      return !this.#restore
    }

    get canEditTethers() {
      return this.canSaveLiveGraph && !this.#isApplyingUpdate
    }

    get canRouteLiveGesture() {
      return !this.#activeRestore && !this.#isApplyingUpdate
    }

    get canHandleLinkedTerminalEvents() {
      return !this.#activeRestore
    }

    get canFinishManualPairing() {
      return !this.#isApplyingUpdate
    }

    get pairingGestureDecision() {
      if (this.#isApplyingUpdate) return "blocked"
      if (this.#activeRestore || (this.#restore && this.#nativeTerminalRestore.canRetryDeferredProof)) {
        return "recover-first"
      }

      return "proceed"
    }

    firefoxStarted() {
      this.#isFirefoxStarting = true
      this.#discardSavedTethers()
    }

    extensionInstalled({ reason, previousVersion }) {
      if (this.#isFirefoxStarting) return
      if (reason !== "update" || !previousVersion) {
        this.#discardSavedTethers()
        return
      }

      const version = browser.runtime.getManifest().version
      const tabStates = new Map()
      this.#restore = {
        previousVersion,
        version,
        attempt: null,
        graph: null,
        tabStates,
        isDeferred: false,
      }
      this.retrySavedLinks()
    }

    async applyAvailableUpdate({ version }) {
      if (this.#isApplyingUpdate || !version) return

      const previousVersion = browser.runtime.getManifest().version
      if (version === previousVersion) return

      this.#updateWaitingForBrowserSession = null
      this.#isApplyingUpdate = true
      this.#onUpdateApplying()
      await this.retrySavedLinks()

      if (!this.#restore) {
        const update = {
          previousVersion,
          version,
          browserSession: this.#nativeTerminalRestore.browserSession,
        }
        const preparation = await this.#tetherState.prepareUpdate(this.#readTetherGraph, update)
        if (preparation === "awaiting-browser-session") {
          this.#isApplyingUpdate = false
          this.#updateWaitingForBrowserSession = update
          this.#ensureHostConnection()
          this.#retryUpdateWithBrowserSession()
          return
        }
        if (preparation === "prepared") {
          try {
            await browser.runtime.reload()
            return
          } catch {
            await this.#tetherState.cancelPreparedUpdate()
          }
        }
      }

      this.#isApplyingUpdate = false
      this.#recordDebugEvent("Could not apply the available Firefox add-on update.")
    }

    popupOpened() {
      if (this.#updateWaitingForBrowserSession || this.#restore) {
        this.#nativeTerminalRestore.retryBrowserSessionRecheck()
      }
    }

    handleNativeRestoreEvent(event) {
      if (event === "ready" && this.#restore?.isDeferred) this.retrySavedLinks()
      if (event === "ready" || event === "identity-unavailable") {
        this.#retryUpdateWithBrowserSession()
      }
    }

    noteTabChange(tabId, change) {
      const state = this.#restore?.tabStates.get(tabId)
      if (!state || state.isInvalidated) return

      state.revision += 1
      if (change === "detached") {
        state.attachment ??= Promise.withResolvers()
      } else if (change === "attached" || change === "ended") {
        if (change === "ended") state.isInvalidated = true
        state.attachment?.resolve()
        state.attachment = null
      }
    }

    retrySavedLinks() {
      const restore = this.#restore
      if (!restore) return
      if (restore.isDeferred && !this.#nativeTerminalRestore.canRetryDeferredProof) return

      restore.isDeferred = false
      restore.attempt ??= this.#restoreSavedTethers(restore)
      return restore.attempt
    }

    get #activeRestore() {
      if (this.#restore?.isDeferred) return null

      return this.#restore
    }

    #retryUpdateWithBrowserSession() {
      if (!this.#updateWaitingForBrowserSession) return

      if (!this.#nativeTerminalRestore.browserSession) {
        this.#nativeTerminalRestore.recheckBrowserSession()
        return
      }

      this.applyAvailableUpdate(this.#updateWaitingForBrowserSession)
    }

    #discardSavedTethers() {
      if (this.#restore) {
        for (const state of this.#restore.tabStates.values()) state.attachment?.resolve()
      }
      this.#restore = null
      this.#nativeTerminalRestore.endExchange()
      this.#tetherState.clear()
    }

    async #restoreSavedTethers(restore) {
      this.#onRestoreAttempt()

      let didFinish = false
      try {
        // Claim once before asking the helper. Retries use that exact graph even
        // if reading a tab marker fails or the native connection drops.
        restore.graph ??= await this.#tetherState.claimUpdate(restore)
        if (this.#activeRestore !== restore) return
        if (!restore.graph?.tabs.length || !restore.graph.browserSession) {
          didFinish = true
          return
        }

        const { tabs, groups: savedGroups } = restore.graph
        if (!restore.tabStates.size) {
          for (const record of tabs) {
            restore.tabStates.set(record.tabId, {
              record,
              revision: 0,
            })
          }
        }
        for (const state of restore.tabStates.values()) state.checkedRevision = null

        while (this.#activeRestore === restore) {
          const reads = this.#pendingTabReads(restore.tabStates.values())
          if (!reads) break
          await reads
        }
        if (this.#activeRestore !== restore) return

        const terminalIds = new Set()
        const candidates = []
        for (const state of restore.tabStates.values()) {
          const { tab, record } = state
          if (!tab) continue

          candidates.push(state)
          this.#addRestoreTerminalIds(terminalIds, tab, record, savedGroups)
        }

        if (!candidates.length) {
          didFinish = true
          return
        }

        const proof = await this.#nativeTerminalRestore.requestProof(terminalIds, restore.graph.browserSession)
        if (this.#activeRestore !== restore) return
        if (proof.disposition === "interrupted") return
        if (!this.#nativeTerminalRestore.isCurrentResult(proof)) return

        if (proof.disposition === "deferred") {
          // Older helpers still support manual pairing. Hold the claimed graph
          // until a helper actually becomes ready to verify it.
          restore.isDeferred = true
          restore.attempt = null
          this.#nativeTerminalRestore.endExchange()
          this.#onRestoreSettled()
          return
        }
        if (proof.disposition === "declined") {
          didFinish = true
          return
        }

        // Native proof can take long enough for a tab to move. Recheck its marker
        // and current window, and wait for any in-progress move to attach.
        for (const state of candidates) state.checkedRevision = null
        while (this.#activeRestore === restore) {
          const reads = this.#pendingTabReads(candidates)
          if (!reads) break
          await reads
        }
        if (this.#activeRestore !== restore) return
        if (!this.#nativeTerminalRestore.isCurrentResult(proof)) return

        this.#installSavedGraph(this.#readCandidates(candidates), savedGroups, proof.provenTerminals)
        didFinish = true
      } catch {
        this.#recordDebugEvent("Could not recover saved tethers after the Firefox add-on updated.")
      } finally {
        if (this.#activeRestore === restore) {
          this.#nativeTerminalRestore.endExchange()
          restore.attempt = null
          // Keep saves blocked until the claimed graph has been accounted for.
          if (didFinish) {
            this.#restore = null
            if (restore.graph) this.#tetherState.save(this.#readTetherGraph)
          }
          this.#onRestoreSettled()
        }
      }
    }

    #pendingTabReads(tabStates) {
      let reads
      for (const state of tabStates) {
        if (state.checkedRevision === state.revision) continue

        reads ??= []
        reads.push(this.#readTab(state))
      }
      if (!reads) return null

      return Promise.all(reads).catch(async (error) => {
        // Keep the attempt in charge of its tab states until every read finishes.
        await Promise.allSettled(reads)
        throw error
      })
    }

    async #readTab(state) {
      if (state.attachment) {
        await state.attachment.promise
        return
      }

      const revision = state.revision
      state.checkedRevision = revision
      state.tab = null
      if (state.isInvalidated) return

      try {
        const tab = await this.#tetherState.readTab(state.record)
        if (state.revision === revision) state.tab = tab
      } catch (error) {
        if (state.revision === revision) throw error
      }
    }

    *#readCandidates(candidates) {
      for (const { tab, record } of candidates) {
        if (!tab) continue

        yield {
          tab,
          record,
        }
      }
    }
  }

  globalThis.ManagedTetherUpdate = ManagedTetherUpdate
}
