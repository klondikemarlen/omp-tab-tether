"use strict"

{
  const githubApi = "https://api.github.com"
  const githubRepositoryPattern = /^[A-Za-z\d-]+\/[A-Za-z\d_.-]+$/

  async function fetchPullRequestHead(pullRequest, signal) {
    const [repository, number] = pullRequest.split("#")
    const response = await fetch(`${githubApi}/repos/${repository}/pulls/${number}`, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: {
        Accept: "application/vnd.github+json",
      },
    })
    if (!response.ok) {
      return null
    }

    const data = await response.json()
    const baseRepository = data?.base?.repo
    if (
      !Number.isSafeInteger(data?.number) ||
      String(data.number) !== number ||
      baseRepository?.private !== false ||
      typeof baseRepository.full_name !== "string" ||
      baseRepository.full_name.toLowerCase() !== repository
    ) {
      return null
    }

    const { head } = data
    if (
      head?.repo?.private !== false ||
      typeof head.repo.full_name !== "string" ||
      !githubRepositoryPattern.test(head.repo.full_name) ||
      typeof head.ref !== "string" ||
      !head.ref ||
      typeof head.sha !== "string" ||
      !/^[a-f0-9]{40}$/.test(head.sha)
    ) {
      return null
    }

    return {
      repository: head.repo.full_name.toLowerCase(),
      branch: head.ref,
      sha: head.sha,
    }
  }

  globalThis.fetchPullRequestHead = fetchPullRequestHead
}
