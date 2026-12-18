---
"agents": patch
---

`scheduleEvery(NaN)` now fails with the same `intervalSeconds must be a positive number` error as other invalid intervals, instead of the job queue's `Invalid job time: NaN`.
