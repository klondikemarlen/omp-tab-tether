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

    requestProof(terminalIds) {
      const provenTerminals = new Map()
      if (!terminalIds.size || !this.#ensureConnection()) {
        return Promise.resolve(provenTerminals)
      }

      const exchange = {
        terminalIds,
        provenTerminals,
        pendingTerminals: null,
        settle: null,
      }
      this.#exchange = exchange
      return new Promise((resolve) => {
        const timeout = setTimeout(() => exchange.settle(), restoreTimeoutMs)
        exchange.settle = () => {
          clearTimeout(timeout)
          exchange.settle = null
          // The proof stays live until the graph owner finishes rechecking its tabs.
          resolve(provenTerminals)
        }
        this.#sendRequests()
      })
    }

    endExchange() {
      const exchange = this.#exchange
      if (!exchange) return

      this.#exchange = null
      exchange.provenTerminals.clear()
      exchange.settle?.()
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
          provenTerminals.set(id, {
            reverse,
            isLearned: typeof head?.repository === "string" &&
              typeof head.branch === "string" &&
              typeof head.sha === "string",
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
