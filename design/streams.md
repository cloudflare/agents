# Streams

**Experimental.** Code: `packages/agents/src/streams/`. The decision record is [rfc-streams.md](./rfc-streams.md).

## Instances

`new Streams({ name })` is a second Streams in the same Durable Object, apart from the default (unnamed) one: its own streams, blocks, tag index and schema version ([rfc-capability-instances.md](./rfc-capability-instances.md)). The default keeps `cf_agents_streams`, `cf_agents_stream_blocks`, `idx_cf_agents_streams_tag` and `cf_agents:streams_schema_version` byte for byte. A named instance `audit` has the same names ending in `__n_audit` (`idx_cf_agents_streams_tag__n_audit`) and its key under `cf_agents:streams/audit:`. The names come from the Lifecycle's capability store, once, in the constructor, and are written into statement text, never bound and never built from input. A named instance starts at the current schema: schema v1's per-chunk table is only ever the default's. `open`, `read`, `status`, `list`, `delete` and the sync aperture see only their own instance.
