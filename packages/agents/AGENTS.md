# AGENTS.md — packages/agents

The core Agents SDK, published to npm as `agents`. This is the most complex package in the monorepo.

## Testing

### Browser connector e2e tests (`src/browser-tests/`)

Spawns a real `wrangler dev` (local Browser Rendering simulator + worker
loader) and exercises the `BrowserConnector` end to end: CDP spec queries,
`browser_execute` runs, and session lifecycle modes (one-shot, dynamic
promotion, reuse + sweep, survive-a-pause, multi-socket probe). Kept out of
the default `test` target so CI's `nx affected -t test` doesn't require
