"use strict"

{
  const github = "https://github.com"

  function githubViewPath(url) {
    if (!url) return null

    const page = new URL(url)
    if (page.origin !== github || page.username || page.password) return null

    const match = /^\/([A-Za-z\d-]+)\/([A-Za-z\d_.-]+)\/(.+)$/.exec(page.pathname)
    if (!match) return null

    const [, owner, repository, path] = match
    return {
      repository: `${owner.toLowerCase()}/${repository.toLowerCase()}`,
      path,
    }
  }

  function pullRequestFromUrl(url) {
    const view = githubViewPath(url)
    if (!view) return null

    const pullRequest = /^pull\/([1-9]\d*)(?:\/|$)/.exec(view.path)
    if (!pullRequest) return null

    return `${view.repository}#${pullRequest[1]}`
  }

  function standaloneCommitFromUrl(url) {
    const view = githubViewPath(url)
    if (!view) return null

    const commit = /^commit\/([\da-f]{7,40})\/?$/.exec(view.path)
    if (!commit) return null

    return {
      repository: view.repository,
      sha: commit[1],
    }
  }

  function firefoxContext(tab) {
    // Explicit links respect Firefox's cookie-store boundaries, even when the URL is identical.
    return `${Boolean(tab.incognito)}:${tab.cookieStoreId ?? ""}`
  }

  class PullRequestGroups {
    #groups = new Map()

    forView(pullRequest, context) {
      const key = `${context}/${pullRequest}`
      let group = this.#groups.get(key)
      if (!group) {
        group = {
          key,
          pullRequest,
          context,
          views: new Set(),
          links: new Map(),
          returningTabId: null,
          nextTerminalNumber: 1,
          linkRevision: 0,
          blocksDiscovery: false,
        }
        this.#groups.set(key, group)
      }
      return group
    }

    delete(group) {
      this.#groups.delete(group.key)
    }

    values() {
      return this.#groups.values()
    }
  }

  globalThis.pullRequestViews = {
    github,
    pullRequestFromUrl,
    standaloneCommitFromUrl,
    firefoxContext,
    PullRequestGroups,
  }
}
