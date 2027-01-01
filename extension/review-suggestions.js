"use strict"

const reviewQueryIntervalMs = 1_000
const reviewReplyTimeoutMs = 1_500

class ReviewSuggestions {
  #integration
  #isSupported = false
  #observationId = null
  #query = null
  #results = null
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
    this.#query?.finish([])
    this.cancelAcceptance()
    this.#results = null
    this.#nextQueryAt = 0
  }

  resetConnection() {
    this.#isSupported = false
    this.stop()
  }

  refresh(target) {
    if (!this.#isEligible(target) || this.#acceptance) {
      return
    }
    if (this.#isCurrent(this.#query, target)) return
    if (this.#isCurrent(this.#results, target) && performance.now() < this.#nextQueryAt) {
      return
    }

    this.#query?.finish([])
    this.#nextQueryAt = performance.now() + reviewQueryIntervalMs
    const id = crypto.randomUUID()
    const revision = target.revision
    const finish = (offers) => {
      if (this.#query !== query) return

      clearTimeout(timer)
      this.#query = null
      this.#results = { target, revision, offers }
    }
    const timer = setTimeout(() => finish([]), reviewReplyTimeoutMs)
    const query = { id, target, revision, finish }
    this.#query = query
    if (!this.#integration.postToHost({ type: "suggest-review", id, pullRequest: target.pullRequest })) {
      finish([])
    }
  }

  #isCurrent(request, target) {
    return request?.target === target && request.revision === target.revision
  }

  offersFor(target) {
    if (!this.#isEligible(target) || !this.#isCurrent(this.#results, target)) {
      return []
    }

    return this.#results.offers.filter(({ existing }) => !existing || this.#integration.canReuse(target, existing))
  }

  async accept(tabId, actionToken, offerId) {
    if (this.#acceptance || !this.#results) {
      return false
    }

    const { target } = this.#results
    if (target.tabId !== tabId) return false
    const active = await this.#integration.getPopupActionTarget(tabId, actionToken)
    if (active !== target || this.#acceptance) {
      return false
    }

    const offer = this.offersFor(target).find(({ id }) => id === offerId)
    if (!offer) return false

    this.#query?.finish([])
    this.#results = null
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
      const request = { id, target, actionToken, offer, prepared: false, finish }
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
    if (type === "review-offers" && this.#query?.id === id) {
      let offers
      if (Array.isArray(message.offers)) {
        offers = message.offers.filter((offer) => typeof offer?.id === "string" && typeof offer.label === "string")
      } else {
        offers = []
      }
      this.#query.finish(offers)
      return true
    }

    const acceptance = this.#acceptance
    if (!acceptance) return false
    if (type === "forgotten" && (acceptance.id === id || acceptance.offer.existing === id)) {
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
    const { target, actionToken, id, offer } = request
    const active = await this.#integration.getPopupActionTarget(target.tabId, actionToken)
    if (this.#acceptance !== request) return

    if (
      active !== target || !this.#isEligible(target) ||
      message.existing !== offer.existing ||
      (offer.existing && !this.#integration.canReuse(target, offer.existing))
    ) {
      request.finish(false)
      return
    }

    if (message.type === "review-prepared") {
      if (request.prepared) return

      request.prepared = true
      if (!this.#send("commit-review", id)) {
        request.finish(false)
      }
      return
    }
    if (!request.prepared || !this.#send("finish-review", id)) {
      request.finish(false)
      return
    }

    const terminalId = offer.existing ?? id
    this.#integration.adopt(target, {
      id: terminalId,
      label: offer.terminalLabel,
    })
    request.finish(true)
  }

  #isEligible(target) {
    if (!this.#isSupported || !this.#observationId || !target?.pullRequest) {
      return false
    }
    if (!this.#integration.canSuggest(target)) return false

    const [repository, number] = target.pullRequest.split("#")
    return repository.length <= 140 && Number.isSafeInteger(Number(number))
  }

  #send(type, id) {
    return this.#integration.postToHost({ type, id })
  }
}

globalThis.ReviewSuggestions = ReviewSuggestions
