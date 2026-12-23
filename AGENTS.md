# AGENTS.md

The Cloudflare Agents SDK: packages, examples, guides and docs in one pnpm workspace. Needs Node 24.

- Before you finish, run `pnpm run check` and the tests for what you changed. `check` doesn't run tests.
- Running examples use the packages' built output. Rebuild a package to see your change.
- If users will notice a change to a published package, add a one-line changeset that links to the docs.
- Nothing syncs `docs/` to developers.cloudflare.com. Port changes by hand to cloudflare/cloudflare-docs.
- People copy the examples. Keep them simple and self-contained, and use Workers AI for models.
- Tests fake HTTP servers with msw rather than replacing `fetch`, where msw can.
- An agent's workspace is a `@cloudflare/computer` `Workspace`. Don't add a separate sandbox or Think options for it.
- Ask before adding a dependency to `packages/`, changing CI, or changing compatibility dates across the repo.
