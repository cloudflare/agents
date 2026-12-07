# ThinkHarness

`ThinkHarness` (`agents/harness/think`, experimental) runs Think's agent loop as a Lifecycle capability. It owns no table and schedules no job of its own: its rows are in the capabilities it uses (Tasks, Sessions, Streams). It is a capability because it composes them into the one unit a host installs.

## How it works

- **A model call** streams into a Streams instance the harness composes (`streams/@think-harness`, tables `cf_agents_streams__c_think_2dharness` and `cf_agents_stream_blocks__c_think_2dharness`), apart from the host's; the cutover persists the message and discards the stream in one transaction. After a reset the next attempt finds `streamId` in the checkpoint, keeps the partial and continues the same message.

## Tradeoffs

- A settled run keeps its checkpoint (about 150 bytes) until `reset()` deletes the session's settled runs; the terminal report of a cancelled run needs it after the run settled.
- A seal can settle a run while the next queued run in its lane starts: no lane hold there, unlike `abort()`.
- A cold start reads the schema once for a released version's tables (none after the first start) and the root session's value.

## History

- [rfc-capability-instances.md](./rfc-capability-instances.md): why a composer builds its own named instances and when a host gives it one instead (the harness-backed Think, whose rows are in the Agent's default Tasks).
