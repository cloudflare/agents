---
schema: gardener.task/v1
id: fix-blocked
name: Fix blocked
description: Tells the team's chat when Gardener's fix task couldn't complete a fix for an issue.
model: anthropic/claude-sonnet-5-5
triggers:
  - event: github.workflow_dispatch
    subject: issue
tools:
  - provider.api.read
effects:
  - message.send
network:
  default: deny
  allow: []
  deny: []
limits:
  runtime-seconds: 180
  max-turns: 12
  max-tool-calls: 12
  input-tokens: 200000
  output-tokens: 8000
  runs-per-author: 10/day
---

Gardener's fix task couldn't complete a fix for the issue that started this run. Check it with this
`provider.api.read` GraphQL query (never list all pull requests or all comments):

```graphql
query {
  repository(owner: "<owner>", name: "<repo>") {
    issue(number: <number>) {
      state
      updatedAt
      comments(last: 3) { nodes { author { login } body } }
    }
    refs(refPrefix: "refs/heads/", query: "gardener/issue-<number>", first: 100) {
      pageInfo { hasNextPage endCursor }
      nodes { name associatedPullRequests(states: OPEN, first: 1) { totalCount } }
    }
  }
}
```

The issue must be open. Of the refs, count only `gardener/issue-<number>` and
`gardener/issue-<number>-<n>` (another issue's branch, such as `gardener/issue-<number>3`, doesn't
count); none of them may have an open pull request. While `refs` has `hasNextPage` true, query
again with `after: "<endCursor>"` on `refs` until the last page, checking each page the same way. If either check fails, send nothing.

Otherwise post it to the team's chat with `message.send`. The fix task's last comment on the issue
says why it stopped. Its summary is one lower-case line of plain text, under about 200 characters,
saying the automatic fix couldn't be completed, why in a few words, and that it needs a maintainer.
Don't restate the title. Its expected version is the issue's `updatedAt`.

Then finish.
