"use strict"

{
  const storageKey = "liveTethersV1"
  const updateKey = "liveTetherUpdateV1"
  const tabValueKey = "liveTetherTab"

  class TetherState {
    #tabMarkers = new WeakMap()
    #write = Promise.resolve(true)
    #revision = 0
    #preparedUpdate = null

    async claimUpdate({ previousVersion, version }) {
      const settings = await browser.storage.local.get([storageKey, updateKey])
      const handoff = settings[updateKey]
      if (!handoff) return null

      const graph = settings[storageKey]
      if (
        handoff.previousVersion !== previousVersion ||
        handoff.version !== version ||
        !handoff.id ||
        handoff.id !== graph?.updateId
      ) {
        await this.discardUpdate()
        return null
      }

      // Only the incoming background owns this ticket. Consume it durably
      // before using the graph, so a later load cannot claim it again.
      await browser.storage.local.remove(updateKey)
      return graph
    }

    async discardUpdate() {
      try {
        await browser.storage.local.remove(updateKey)
      } catch {
        // Cleanup is best-effort; restoration still requires a matching claim.
      }
    }

    async readTab(record) {
      const { tabId, marker } = record
      if (!Number.isInteger(tabId) || typeof marker !== "string") return null

      try {
        const tab = await browser.tabs.get(tabId)
        if (tab.incognito) return null
        if (await browser.sessions.getTabValue(tabId, tabValueKey) !== marker) return null

        return tab
      } catch (error) {
        if (!await this.#isRegularTab(tabId)) return null
        throw error
      }
    }

    installSavedTabs(candidates, installTab) {
      for (const { tab, record } of candidates) {
        const target = installTab(tab, record)
        this.#tabMarkers.set(target, record.marker)
      }
    }

    save(readGraph) {
      return this.#queueSave(readGraph)
    }

    #queueSave(readGraph, update) {
      // The incoming background must see the matching graph and ticket.
      if (this.#preparedUpdate) {
        this.#preparedUpdate.readDeferredGraph = readGraph
        return Promise.resolve(false)
      }

      const revision = ++this.#revision
      this.#write = this.#write.then(async () => {
        if (revision !== this.#revision) return false

        const { tabs, groups } = readGraph()
        const markings = await Promise.allSettled(tabs.map(async ({ target, ...state }) => {
          const marker = await this.#markTab(target)
          if (!marker) return null

          return {
            tabId: target.tabId,
            marker,
            ...state,
          }
        }))
        // A newer graph owns the write if an edge changed while marking its tabs.
        if (revision !== this.#revision) return false

        const records = []
        for (const marking of markings) {
          if (marking.status === "rejected") return false
          if (marking.value) records.push(marking.value)
        }

        const graph = {
          tabs: records,
          groups,
        }
        const values = {
          [storageKey]: graph,
        }
        if (update) {
          graph.updateId = crypto.randomUUID()
          graph.browserSession = update.browserSession
          values[updateKey] = {
            previousVersion: update.previousVersion,
            version: update.version,
            id: graph.updateId,
          }
        }
        await browser.storage.local.set(values)
        return true
      }).catch(() => false)
      return this.#write
    }

    async prepareUpdate(readGraph, update) {
      let writing
      let didSave
      do {
        if (update.browserSession) {
          writing = this.#queueSave(readGraph, update)
        } else {
          await this.flush()
          const graph = readGraph()
          if (graph.tabs.length || graph.groups.length) return "awaiting-browser-session"

          writing = this.#queueSave(() => graph, update)
        }
        didSave = await writing
      } while (writing !== this.#write)

      if (didSave) {
        this.#preparedUpdate = {
          readDeferredGraph: null,
        }
        return "prepared"
      }

      await this.discardUpdate()
      return "failed"
    }

    async cancelPreparedUpdate() {
      await this.discardUpdate()

      const { readDeferredGraph } = this.#preparedUpdate
      this.#preparedUpdate = null
      if (readDeferredGraph) this.save(readDeferredGraph)
    }

    async flush() {
      let writing
      let didSave
      do {
        writing = this.#write
        didSave = await writing
      } while (writing !== this.#write)

      return didSave
    }

    clear() {
      ++this.#revision
      this.#write = this.#write.then(async () => {
        await browser.storage.local.remove([storageKey, updateKey])
        return true
      }).catch(() => false)
      return this.#write
    }

    async #markTab(target) {
      const existingMarker = this.#tabMarkers.get(target)
      if (existingMarker) return existingMarker

      const { tabId } = target
      if (!await this.#isRegularTab(tabId)) return null

      const marker = crypto.randomUUID()
      try {
        await browser.sessions.setTabValue(tabId, tabValueKey, marker)
      } catch (error) {
        // Closing a tab can race a marker write. Do not drop a still-live tab
        // from the graph just because writing its marker failed.
        if (!await this.#isRegularTab(tabId)) return null
        throw error
      }

      this.#tabMarkers.set(target, marker)
      return marker
    }

    async #isRegularTab(tabId) {
      try {
        const tab = await browser.tabs.get(tabId)
        return !tab.incognito
      } catch (error) {
        // Confirm absence rather than interpreting an arbitrary lookup error
        // as a closed tab. Private tabs are never eligible, even if visible.
        const tabs = await browser.tabs.query({})
        const tab = tabs.find((candidate) => candidate.id === tabId)
        if (!tab || tab.incognito) return false
        throw error
      }
    }
  }

  globalThis.TetherState = TetherState
}
