(() => {
  "use strict"

  const githubOrigin = "https://github.com"
  const resourcePath = /^\/(?<repository>[A-Za-z\d-]+\/(?!\.{1,2}\/)[A-Za-z\d_.-]+)\/(?<kind>issues|pull)\/(?<number>[1-9]\d*)$/

  const page = new URL(location.href)
  if (page.origin !== githubOrigin || page.username || page.password) {
    return null
  }

  const issuePage = resourcePath.exec(page.pathname.replace(/\/$/, ""))?.groups
  if (issuePage?.kind !== "issues") return null

  const embeddedData = document.querySelectorAll('script[type="application/json"][data-target="react-app.embeddedData"]')
  if (embeddedData.length !== 1) return null

  let data
  try {
    data = JSON.parse(embeddedData[0].textContent)
  } catch {
    return null
  }

  const issue = data?.payload?.issueViewerRoute?.data?.repository?.issue
  const issuePath = canonicalResourcePath(issue, "issues")
  if (
    !issuePath ||
    issuePage.repository.toLowerCase() !== issuePath.repository.toLowerCase() ||
    issuePage.number !== issuePath.number
  ) {
    return null
  }

  const closingPullRequests = issue.closedByPullRequestsReferences?.nodes
  if (!Array.isArray(closingPullRequests)) return null

  const pullRequestUrls = []

  for (const pullRequest of closingPullRequests) {
    // Skipping an invalid node could make several closing PRs look like one.
    if (!canonicalResourcePath(pullRequest, "pull")) return null

    pullRequestUrls.push(pullRequest.url)
  }

  return { issueUrl: issue.url, pullRequestUrls }

  function canonicalResourcePath(resource, kind) {
    if (
      !Number.isSafeInteger(resource?.number) ||
      typeof resource.url !== "string" ||
      !resource.url.startsWith(githubOrigin)
    ) {
      return null
    }

    const path = resourcePath.exec(resource.url.slice(githubOrigin.length))?.groups
    if (path?.kind !== kind || path.number !== String(resource.number)) {
      return null
    }

    return path
  }
})()
