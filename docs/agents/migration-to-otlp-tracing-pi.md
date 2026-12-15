# Review PiHarness and pi-durable tracing defaults

**Before upgrading:** Pi now records all content categories by default, including
ones you previously left unset. Keep your existing imports and harness setup.
To preserve the previous defaults, add `content: false` alongside any categories
you explicitly enabled. For example, to keep metadata only:

```ts
harness = new PiHarness({
  harness: ({ storage, context, instrument }) =>
    Harness.open(storage, instrument({ models, registry }), context),
  defaults: { model },
  tracing: { exporter: this.env.OTLP, content: false }
});
```

For a harness you open yourself, use `piTracing({ exporter: env.OTLP, content: false })`.
To exclude only error text from the default recording, use `errors: false` instead of `content: false`.

Keep calling `instrument` in the factory. PiHarness still handles flushing
and trace continuation across eviction. Pi's `systemInstructions` and
`errors` controls remain available alongside `messages`, `tools` and
`toolCalls`. For setup and verification, see [Trace runs](./harnesses/pi.md#trace-runs).

See [OTLP tracing configuration and content defaults](./migration-to-otlp-tracing.md).
