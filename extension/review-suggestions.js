"use strict"

const reviewQueryIntervalMs = 1_000
const reviewReplyTimeoutMs = 1_500

class ReviewSuggestions {
  #integration
  #isSupported = false
  #observationId = null
  #query = null
  #offer = null
  #acceptance = null
  #nextQueryAt = 0

  constructor(integration) {
    this.#integration = integration
  }

  observe(id) {
    if (this.#observationId === id) return

    this.#observationId = id
    if (this.#isSupported && id) {
      this.#send("observe-reviews", id)
    }
  }

  markReady() {
    if (this.#isSupported) return

    this.#isSupported = true
    if (this.#observationId) {
      this.#send("observe-reviews", this.#observationId)
    }
  }

  stop() {
    this.#observationId = null
    this.#query?.finish(null)
    this.cancelAcceptance()
    this.#offer = null
    this.#nextQueryAt = 0
  }

  resetConnection() {
    this.#isSupported = false
    this.stop()
  }

  dropGroup(id) {
    if (this.#isSupported) {
      this.#send("drop-review-group", id)
    }
  }

  refresh(target) {
    if (performance.now() >= this.#nextQueryAt) {
      this.lookup(target)
    }
  }

  offerFor(tabId) {
    const offer = this.#offer
    if (!offer || offer.target.tabId !== tabId || !this.#isEligible(offer.target)) return null

    return offer.id
  }

  lookup(target) {
    if (!this.#isEligible(target) || this.#acceptance) return null
    if (this.#query?.target === target) return this.#query.promise

    this.#query?.finish(null)
    this.#nextQueryAt = performance.now() + reviewQueryIntervalMs
    const id = crypto.randomUUID()
    let resolve
    const promise = new Promise((settle) => {
      resolve = settle
    })
    const finish = (offerId) => {
      if (this.#query !== query) return

      clearTimeout(timer)
      this.#query = null
      this.#offer = null
      if (typeof offerId === "string" && this.#isEligible(target)) {
        this.#offer = { target, id: offerId }
      }
      resolve(this.#offer)
    }
    const timer = setTimeout(() => finish(null), reviewReplyTimeoutMs)
    const query = { id, target, promise, finish }
    this.#query = query
    if (!this.#integration.postToHost({ type: "suggest-review", id, pullRequest: target.pullRequest })) {
      finish(null)
    }
    return promise
  }

  async accept(tabId, actionToken, offerId) {
    const offer = this.#offer
    if (!offer || offer.id !== offerId || offer.target.tabId !== tabId || this.#acceptance) return false
    if (this.#query) {
      await this.#query.promise
    }
    const manual = await this.#integration.getPopupActionTarget(tabId, actionToken)
    if (!manual || this.offerFor(tabId) !== offerId || this.#acceptance) return false

    this.#integration.stopDiscovery()
    this.#offer = null
    const id = crypto.randomUUID()
    return new Promise((resolve) => {
      const finish = (accepted) => {
        if (this.#acceptance !== request) return

        clearTimeout(timer)
        this.#acceptance = null
        if (!accepted) {
          this.#send("cancel-review", id)
        }
        resolve(accepted)
      }
      const timer = setTimeout(() => finish(false), reviewReplyTimeoutMs)
      const request = { id, target: offer.target, manual, actionToken, terminalId: null, finish }
      this.#acceptance = request
      if (!this.#integration.postToHost({ type: "accept-review", id, offer: offerId })) {
        finish(false)
      }
    })
  }

  cancelAcceptance() {
    this.#acceptance?.finish(false)
  }

  handleMessage(message) {
    const { type, id } = message
    if (type === "review-offer" && this.#query?.id === id) {
      this.#query.finish(message.offer)
      return true
    }

    const acceptance = this.#acceptance
    if (!acceptance) return false
    if (type === "forgotten" && (acceptance.id === id || acceptance.terminalId === id)) {
      this.cancelAcceptance()
      return false
    }
    if (id !== acceptance.id) return false
    if (type === "review-refused") {
      this.cancelAcceptance()
      return true
    }
    if (type === "review-prepared" || type === "review-committed") {
      this.#acceptMessage(message, acceptance)
      return true
    }
    return false
  }

  async #acceptMessage(message, request) {
    const { target, manual, actionToken, id } = request
    const active = await this.#integration.getPopupActionTarget(target.tabId, actionToken)
    if (this.#acceptance !== request) return

    let existing = null
    if (message.existing) {
      existing = this.#integration.findReusableTerminal(message.existing)
    }
    if (active !== manual || !this.#isEligible(target) || (message.existing && !existing)) {
      request.finish(false)
      return
    }

    const terminalId = message.existing ?? id
    if (message.type === "review-prepared") {
      if (request.terminalId !== null) return

      request.terminalId = terminalId
      if (!this.#send("commit-review", id)) {
        request.finish(false)
      }
      return
    }
    if (request.terminalId !== terminalId || !this.#send("finish-review", id)) {
      request.finish(false)
      return
    }

    this.#integration.adopt(target, terminalId, existing)
    request.finish(true)
  }

  #isEligible(target) {
    if (!this.#isSupported || !this.#observationId || !target || !this.#integration.canDiscoverTarget(target)) return false

    const [repository, number] = target.pullRequest.split("#")
    return repository.length <= 140 && Number.isSafeInteger(Number(number))
  }

  #send(type, id) {
    return this.#integration.postToHost({ type, id })
  }
}

globalThis.ReviewSuggestions = ReviewSuggestions
