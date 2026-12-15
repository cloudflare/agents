# PiHarness tracing: no migration required

If you already use `PiHarness` or `piTracing()`, keep your existing imports,
configuration and initialization. The AI SDK tracing migration does not
require a new wrapper or integration for Pi.

```ts
harness = new PiHarness({
  harness: ({ storage, context, instrument }) =>
    Harness.open(storage, instrument({ models, registry }), context),
  defaults: { model },
  tracing: { exporter: this.env.OTLP }
});
```

Keep calling `instrument` in the factory. PiHarness still handles flushing
and trace continuation across eviction. Pi's `systemInstructions` and
`errors` controls remain available alongside `messages`, `tools` and
`toolCalls`. For setup and verification, see [Trace runs](./harnesses/pi.md#trace-runs).

See [OTLP tracing configuration and content defaults](./migration-to-otlp-tracing.md).
