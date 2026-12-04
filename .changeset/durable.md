---
"agents": patch
"@cloudflare/think": patch
---

Schedules, jobs and workflows.

- Work cut off by a reset resumes within 5 s instead of 30, and survives a dropped alarm (#3028, #2977).
- A failing job no longer retries forever and reaches its `onJobError` (#3022, #3023, #3032, #3025, #3007).
- Jobs and `getSchedule()` work in sub-agents, and `destroy()` from a scheduled callback sticks (#3012, #3020, #3083).
- A crashing fiber recovery hook no longer takes the agent down (#2970).
- An agent's trace no longer has the `schedule_agent_alarm`, `initialize_fiber`, `persist_fiber_snapshot` and `finalize_fiber` spans (their steps are gone).
- `AgentWorkflow` runs and stubs survive an Agent reset, and `approveWorkflow()` and `rejectWorkflow()` skip an overridden `sendWorkflowEvent()` (#3052, #2978).
- Starting a sub-agent no longer calls back into its root for its WebSocket connections: the root hands them over when it starts it. A root that woke about 14 or more sub-agents in one invocation failed with `Subrequest depth limit exceeded` (#3549).
- `deleteSubAgent()` and a sub-agent's `destroy()` now empty the sub-agent's storage, and its own sub-agents' storage, on deployed Workers.
