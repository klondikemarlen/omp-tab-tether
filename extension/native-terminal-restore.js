"use strict"

{
  const restoreTimeoutMs = 30_000

  class NativeTerminalRestore {
    #capabilityId
    #ensureConnection
    #postToHost
    #isReady = false
    #exchange = null

    constructor({
      capabilityId,
      ensureConnection,
      postToHost,
    }) {
      this.#capabilityId = capabilityId
      this.#ensureConnection = ensureConnection
      this.#postToHost = postToHost
    }

    get isReady() {
      return this.#isReady
    }

    requestProof(terminalIds) {
      const provenTerminals = new Map()
      if (!terminalIds.size) return Promise.resolve(provenTerminals)
      if (!this.#ensureConnection()) return Promise.resolve(null)

      const exchange = {
        terminalIds,
        provenTerminals,
        pendingTerminals: null,
        settle: null,
      }
      this.#exchange = exchange
      return new Promise((resolve) => {
        // Silence is never a completed proof, even before the first capability announcement.
        const timeout = setTimeout(() => exchange.settle(false), restoreTimeoutMs)
        exchange.settle = (complete = true) => {
          clearTimeout(timeout)
          exchange.settle = null
          // The proof stays live until the graph owner finishes rechecking its tabs.
          if (complete) {
            resolve(provenTerminals)
          } else {
            resolve(null)
          }
        }
        this.#sendRequests()
      })
    }

    ownsProof(provenTerminals) {
      return this.#exchange?.provenTerminals === provenTerminals
    }

    endExchange() {
      const exchange = this.#exchange
      if (!exchange) return

      this.#exchange = null
      exchange.provenTerminals.clear()
      exchange.settle?.(false)
    }

    resetConnection() {
      this.#isReady = false
      this.endExchange()
    }

    handleMessage({ type, id, reverse, head }) {
      if (id === this.#capabilityId) {
        if (type !== "restore-ready") return false

        this.#isReady = true
        this.#sendRequests()
        return true
      }

      const exchange = this.#exchange
      if (!exchange?.pendingTerminals || !exchange.terminalIds.has(id)) return false

      const { pendingTerminals, provenTerminals } = exchange
      if (type === "natural-forgotten") {
        const proof = provenTerminals.get(id)
        if (proof) proof.isLearned = false
        return true
      }
      if (type === "expired" || type === "forgotten") {
        provenTerminals.delete(id)
      } else if (type === "restored") {
        if (!exchange.settle || !pendingTerminals.has(id)) return true

        if (typeof reverse === "boolean") {
          const isLearned = typeof head?.repository === "string" &&
            typeof head.branch === "string" &&
            typeof head.sha === "string"
          provenTerminals.set(id, {
            reverse,
            isLearned,
          })
        }
      } else {
        return false
      }

      pendingTerminals.delete(id)
      if (!pendingTerminals.size) exchange.settle?.()
      return true
    }

    #sendRequests() {
      const exchange = this.#exchange
      if (!this.#isReady || !exchange?.settle || exchange.pendingTerminals) return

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
