"use strict"

{
  const restoreTimeoutMs = 30_000

  class NativeTerminalRestore {
    #capabilityId
    #hasConnection
    #ensureConnection
    #postToHost
    #canRecheckBrowserSession = false
    #browserSessionRecheck = null
    #browserSession = null
    #exchange = null

    constructor({
      capabilityId,
      hasConnection,
      ensureConnection,
      postToHost,
    }) {
      this.#capabilityId = capabilityId
      this.#hasConnection = hasConnection
      this.#ensureConnection = ensureConnection
      this.#postToHost = postToHost
    }

    get canRetryDeferredProof() {
      return Boolean(this.#browserSession) || !this.#hasConnection()
    }

    get browserSession() {
      return this.#browserSession
    }

    recheckBrowserSession() {
      if (this.#browserSession || !this.#canRecheckBrowserSession) return
      if (this.#browserSessionRecheck) return

      this.#browserSessionRecheck = "pending"
      this.#postToHost({
        type: "check-browser-session",
        id: this.#capabilityId,
      })
    }

    retryBrowserSessionRecheck() {
      if (this.#browserSessionRecheck !== "unavailable") return

      this.#browserSessionRecheck = null
      this.recheckBrowserSession()
    }

    requestProof(terminalIds, browserSession) {
      this.endExchange()
      if (!this.#ensureConnection()) {
        return Promise.resolve({
          disposition: "interrupted",
        })
      }

      const provenTerminals = new Map()

      const exchange = {
        terminalIds,
        browserSession,
        provenTerminals,
        pendingTerminals: null,
        settle: null,
        result: null,
      }
      this.#exchange = exchange
      return new Promise((resolve) => {
        // Silence is never a completed proof, even before the first capability announcement.
        const timeout = setTimeout(() => {
          if (this.#browserSession) {
            exchange.settle("interrupted")
          } else {
            exchange.settle("deferred")
          }
        }, restoreTimeoutMs)
        exchange.settle = (disposition) => {
          clearTimeout(timeout)
          exchange.settle = null
          const result = {
            disposition,
          }
          if (disposition === "verified") result.provenTerminals = provenTerminals

          // The proof stays live until the graph owner finishes rechecking its tabs.
          exchange.result = result
          resolve(result)
        }
        this.#sendRequests()
      })
    }

    isCurrentResult(result) {
      if (this.#exchange?.result !== result) return false
      return result.disposition !== "deferred" || !this.#browserSession
    }

    endExchange() {
      const exchange = this.#exchange
      if (!exchange) return

      this.#exchange = null
      exchange.provenTerminals.clear()
      exchange.settle?.("interrupted")
    }

    resetConnection() {
      this.#canRecheckBrowserSession = false
      this.#browserSessionRecheck = null
      this.#browserSession = null
      this.endExchange()
    }

    handleMessage({ type, id, reverse, head, reviewGroup, browserSession, canRecheckBrowserSession }) {
      if (id === this.#capabilityId) {
        if (type !== "restore-ready") return null

        let reportedBrowserSession = null
        if (typeof browserSession === "string" && browserSession) reportedBrowserSession = browserSession

        if (
          reportedBrowserSession !== this.#browserSession &&
          this.#exchange?.result?.disposition === "verified"
        ) {
          this.endExchange()
        }
        this.#canRecheckBrowserSession = canRecheckBrowserSession === true
        this.#browserSession = reportedBrowserSession
        if (reportedBrowserSession) {
          this.#browserSessionRecheck = null
        } else if (this.#browserSessionRecheck === "pending") {
          this.#browserSessionRecheck = "unavailable"
        }
        this.#sendRequests()
        if (!reportedBrowserSession) return "identity-unavailable"

        return "ready"
      }

      const exchange = this.#exchange
      if (!exchange?.pendingTerminals || !exchange.terminalIds.has(id)) return null

      const { pendingTerminals, provenTerminals } = exchange
      if (type === "natural-forgotten") {
        const proof = provenTerminals.get(id)
        if (proof) proof.isLearned = false
        return "handled"
      }
      if (type === "expired" || type === "forgotten") {
        provenTerminals.delete(id)
      } else if (type === "restored") {
        if (!exchange.settle || !pendingTerminals.has(id)) return "handled"

        if (typeof reverse === "boolean") {
          const isLearned = reviewGroup === true || (
            typeof head?.repository === "string" &&
            typeof head.branch === "string" &&
            typeof head.sha === "string"
          )
          provenTerminals.set(id, {
            reverse,
            isLearned,
          })
        }
      } else {
        return null
      }

      pendingTerminals.delete(id)
      if (!pendingTerminals.size) exchange.settle?.("verified")
      return "handled"
    }

    #sendRequests() {
      const exchange = this.#exchange
      if (!exchange?.settle) return

      if (!this.#browserSession) {
        this.recheckBrowserSession()
        if (exchange.pendingTerminals) exchange.settle?.("deferred")
        return
      }

      // An unclaimed ticket can survive a failed storage cleanup at startup.
      // Never query its terminal IDs in a different Firefox process.
      if (exchange.browserSession !== this.#browserSession) {
        exchange.settle("declined")
        return
      }
      if (exchange.pendingTerminals) return
      if (!exchange.terminalIds.size) {
        exchange.settle("verified")
        return
      }

      exchange.pendingTerminals = new Set(exchange.terminalIds)
      for (const id of exchange.terminalIds) {
        const sent = this.#postToHost({
          type: "restore",
          id,
        })
        if (!sent) break
      }
    }
  }

  globalThis.NativeTerminalRestore = NativeTerminalRestore
}
