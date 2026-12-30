const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const test = require("node:test")
const { createContext, Script } = require("node:vm")

const sourcePath = join(__dirname, "../extension/read-issue-links.js")
const source = readFileSync(sourcePath, "utf8")
const readIssueLinks = new Script(source, { filename: sourcePath })
const issueUrl = "https://github.com/Acme/Widget/issues/48"

function embeddedIssueData(issue) {
  return JSON.stringify({
    payload: {
      issueViewerRoute: {
        data: {
          repository: { issue },
        },
      },
    },
  })
}

function issueDocument(nodes) {
  return embeddedIssueData({
    number: 48,
    url: issueUrl,
    closedByPullRequestsReferences: { nodes },
  })
}

function issuePage(href, ...embeddedData) {
  const scripts = embeddedData.map(textContent => ({ textContent }))

  return createContext({
    location: { href },
    URL,
    document: {
      querySelectorAll(selector) {
        if (selector === 'script[type="application/json"][data-target="react-app.embeddedData"]') {
          return scripts
        }

        return []
      },
    },
  })
}

test("when the issue route matches despite page URL decorations and repository casing, it returns every closing PR URL", () => {
  // Arrange
  const document = issueDocument([
    { number: 49, url: "https://github.com/Acme/Widget/pull/49", state: "OPEN" },
    { number: 7, url: "https://github.com/Other/Another_Repo/pull/7", state: "MERGED" },
  ])
  const page = issuePage("https://github.com/acme/WIDGET/issues/48/?view=all#event-1", document)

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.deepEqual(structuredClone(result), {
    issueUrl: "https://github.com/Acme/Widget/issues/48",
    pullRequestUrls: [
      "https://github.com/Acme/Widget/pull/49",
      "https://github.com/Other/Another_Repo/pull/7",
    ],
  })
})

test("when the script runs twice in the same page, the second run reads the issue again", () => {
  // Arrange
  const page = issuePage(issueUrl, issueDocument([{ number: 49, url: "https://github.com/Acme/Widget/pull/49" }]))
  readIssueLinks.runInContext(page)
  const [script] = page.document.querySelectorAll('script[type="application/json"][data-target="react-app.embeddedData"]')
  script.textContent = issueDocument([])

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.deepEqual(structuredClone(result), {
    issueUrl: "https://github.com/Acme/Widget/issues/48",
    pullRequestUrls: [],
  })
})

test("when the issue has linked PRs but no closing PRs, it returns an empty closing list", () => {
  // Arrange
  const document = embeddedIssueData({
    number: 48,
    url: issueUrl,
    closedByPullRequestsReferences: { nodes: [] },
    linkedPullRequests: { nodes: [{ number: 49, url: "https://github.com/Acme/Widget/pull/49" }] },
  })
  const page = issuePage(issueUrl, document)

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.deepEqual(structuredClone(result), {
    issueUrl: "https://github.com/Acme/Widget/issues/48",
    pullRequestUrls: [],
  })
})

for (const href of [
  "http://github.com/Acme/Widget/issues/48",
  "https://github.com.example.net/Acme/Widget/issues/48",
  "https://name@github.com/Acme/Widget/issues/48",
  "https://github.com/Acme/Widget/pull/48",
  "https://github.com/Acme/Widget/Issues/48",
  "https://github.com/Acme/Widget/issues/048",
  "https://github.com/Acme/Widget/issues/48//",
]) {
  test(`when ${href} is not a supported GitHub issue page, it returns null`, () => {
    // Arrange
    const page = issuePage(href, issueDocument([]))

    // Act
    const result = readIssueLinks.runInContext(page)

    // Assert
    assert.equal(result, null)
  })
}

test("when GitHub's embedded data is missing, it returns null", () => {
  // Arrange
  const page = issuePage(issueUrl)

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

test("when more than one embedded data script matches, it returns null instead of choosing one", () => {
  // Arrange
  const document = issueDocument([])
  const page = issuePage(issueUrl, document, document)

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

test("when GitHub's embedded data is malformed JSON, it returns null", () => {
  // Arrange
  const page = issuePage(issueUrl, '{"payload":')

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

test("when the embedded issue belongs to a different repository, it returns null", () => {
  // Arrange
  const page = issuePage("https://github.com/Other/Widget/issues/48", issueDocument([]))

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

test("when the embedded issue is not the issue currently open, it returns null", () => {
  // Arrange
  const page = issuePage("https://github.com/Acme/Widget/issues/47", issueDocument([]))

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

test("when the embedded issue number disagrees with its URL, it returns null", () => {
  // Arrange
  const document = embeddedIssueData({ number: 47, url: issueUrl, closedByPullRequestsReferences: { nodes: [] } })
  const page = issuePage(issueUrl, document)

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

test("when the closing reference collection is absent, it does not report an empty list", () => {
  // Arrange
  const document = embeddedIssueData({ number: 48, url: issueUrl })
  const page = issuePage(issueUrl, document)

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

test("when a closing PR number is encoded as a string, it returns null", () => {
  // Arrange
  const document = issueDocument([{ number: "49", url: "https://github.com/Acme/Widget/pull/49" }])
  const page = issuePage(issueUrl, document)

  // Act
  const result = readIssueLinks.runInContext(page)

  // Assert
  assert.equal(result, null)
})

for (const url of [
  "https://github.com/Acme/Widget/pull/51",
  "https://github.com/Acme/Widget/issues/50",
  "https://github.com/Acme/Widget/pull/50/files",
  "https://github.com/Acme/Widget/pull/50?private=detail",
  "https://github.com/Acme/../pull/50",
  "https://github.com.example.net/Acme/Widget/pull/50",
]) {
  test(`when a closing PR numbered 50 has URL ${url}, it returns null rather than dropping that reference`, () => {
    // Arrange
    const document = issueDocument([
      { number: 49, url: "https://github.com/Acme/Widget/pull/49" },
      { number: 50, url },
    ])
    const page = issuePage(issueUrl, document)

    // Act
    const result = readIssueLinks.runInContext(page)

    // Assert
    assert.equal(result, null)
  })
}
