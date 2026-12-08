"use strict"

{
  const storageKey = "liveTethersV1"
  const tabValueKey = "liveTetherTab"

  class TetherState {
    #tabMarkers = new WeakMap()
    #write = Promise.resolve()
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
      this.#tabMarkers.set(target, Promise.resolve(marker))
    }

    save(readGraph) {
      const revision = ++this.#revision
      this.#write = this.#write.then(async () => {
        if (revision !== this.#revision) return

        const { tabs, groups } = readGraph()
        const records = await Promise.all(tabs.map(async ({ target, ...state }) => {
          const marker = await this.#markTab(target)
          if (!marker) return null

          return {
            tabId: target.tabId,
            marker,
            ...state,
          }
        }))
        // A newer graph owns the write if an edge changed while marking its tabs.
        if (revision !== this.#revision) return

        await browser.storage.local.set({
          [storageKey]: {
            tabs: records.filter(Boolean),
            groups,
          },
        })
      }).catch(() => {
        // An unavailable storage backend must not disable the live graph.
      })
      return this.#write
    }

    async flush() {
      let writing
      do {
        writing = this.#write
        await writing
      } while (writing !== this.#write)
    }

    clear() {
      ++this.#revision
      this.#write = this.#write.then(() => browser.storage.local.remove(storageKey)).catch(() => {
        // A failed clear must not interrupt startup.
      })
      return this.#write
    }

    #markTab(target) {
      let marking = this.#tabMarkers.get(target)
      if (!marking) {
        marking = this.#markLiveTab(target)
        this.#tabMarkers.set(target, marking)
      }
      return marking
    }

    async #markLiveTab(target) {
      const { tabId } = target
      try {
        const marker = crypto.randomUUID()
        // Targets are created only from regular Firefox tabs. The marker belongs
        // to this tab lifetime; a reopened or duplicated tab has a different ID.
        await browser.sessions.setTabValue(tabId, tabValueKey, marker)
        return marker
      } catch {
        this.#tabMarkers.delete(target)
        return null
      }
    }
  }

  globalThis.TetherState = TetherState
}
