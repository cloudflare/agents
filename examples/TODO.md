# Examples cleanup TODO

Tracked issues from the examples audit. The conventions each example should follow are the `example-*` and `kumo-usage` checks in `scripts/conventions/checks/`.

## Add frontend + Vite plugin

Most examples should be full-stack (frontend + backend). Focused server-only MCP examples stay minimal when the server setup is the point.

## Vite plugin fix

- [ ] `cross-domain/` — add `@cloudflare/vite-plugin` to existing `vite.config.ts` (currently uses `@vitejs/plugin-react` only)

## SPA routing

- [ ] `codemode/` — audit whether it needs SPA fallback
- [ ] `github-webhook/` — audit whether it needs SPA fallback

## Kumo migration

Migrate examples to use Kumo components and Tailwind.
