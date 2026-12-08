"use strict"

{
  const storageKey = "liveTethersV1"
  const tabValueKey = "liveTetherTab"

  class TetherState {
    #tabMarkers = new WeakMap()
    #write = Promise.resolve(true)
    #revision = 0

    async read() {
      const settings = await browser.storage.local.get(storageKey)
      return settings[storageKey] ?? {
        tabs: [],
        groups: [],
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
      } catch {
        // The saved tab may have closed or no longer be accessible.
        return null
      }
    }

    keepMarker(target, marker) {
      this.#tabMarkers.set(target, marker)
    }

    save(readGraph) {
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

        await browser.storage.local.set({
          [storageKey]: {
            tabs: records,
            groups,
          },
        })
        return true
      }).catch(() => false)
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
        await browser.storage.local.remove(storageKey)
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

      this.keepMarker(target, marker)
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
