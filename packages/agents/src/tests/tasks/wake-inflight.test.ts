import { env } from "cloudflare:workers";
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { seedTaskRun, type TaskHarnessObject } from "../capabilities/tasks";
import { captureDiagnosticsEvents } from "../shared/diagnostics-capture";

type JobRow = {
  running: number;
  execution_started_at: number | null;
  time: number;
  attempts: number;
  hung_timeout_seconds: number | null;
};

const jobRow = (sql: SqlStorage, id: string): JobRow | undefined =>
  sql
    .exec<JobRow>(
      "SELECT running, execution_started_at, time, attempts, hung_timeout_seconds FROM cf_agents_jobs WHERE id = ?",
      id
    )
    .toArray()[0];

async function waitFor(condition: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("a run whose wake-started attempt the isolate's end cut", () => {
  it("is woken again at the next start, at once", async () => {
    const name = crypto.randomUUID();
    const stub = env.TaskHarnessObject.getByName(name);
    const RUN = "wake-started";
    const capture = captureDiagnosticsEvents("agents:task", name);
    let waited = -1;
    try {
      // A run that is due: its own wake job starts the attempt (as a
      // recovery attempt is started), and the attempt hangs.
      await runInDurableObject(
        stub,
        async (instance: TaskHarnessObject, state) => {
          await instance.lifecycle.start();
          seedTaskRun(state.storage, {
            runId: RUN,
            definition: "blocked",
            status: "pending",
            nextAt: Date.now() - 1000
          });
          await instance.lifecycle.rearmAlarm();
        }
      );
      await runDurableObjectAlarm(stub);
      const during = await runInDurableObject(
        stub,
        async (instance: TaskHarnessObject, state) => {
          await waitFor(() => instance.stepRuns.includes("blocked:hang"));
          return jobRow(state.storage.sql, `task:${RUN}`);
        }
      );
      // The isolate ends with the attempt in flight.
      await evictDurableObject(stub);
      const fresh = env.TaskHarnessObject.getByName(name);
      const after = await runInDurableObject(
        fresh,
        async (instance: TaskHarnessObject, state) => {
          await instance.lifecycle.start();
          return {
            job: jobRow(state.storage.sql, `task:${RUN}`),
            alarm: await state.storage.getAlarm(),
            now: Date.now()
          };
        }
      );
      const ran = await runDurableObjectAlarm(fresh);
      const second = await runInDurableObject(
        fresh,
        async (instance: TaskHarnessObject) => {
          const t0 = Date.now();
          const again = await waitFor(
            () => instance.stepRuns.includes("blocked:hang"),
            2_000
          )
            .then(() => true)
            .catch(() => false);
          waited = Date.now() - t0;
          await instance.tasks.cancel(RUN);
          return again;
        }
      );
      // While the attempt ran, its wake job was in flight: started by the
      // queue, counted, with the queue's default hung timeout.
      expect(during).toMatchObject({
        running: 1,
        attempts: 1,
        hung_timeout_seconds: null
      });
      expect(during?.execution_started_at).not.toBeNull();
      // The start does not leave it in flight: the job is idle again, due
      // now, and the alarm is set for now, not for the hung timeout.
      expect(after.job).toMatchObject({
        running: 0,
        execution_started_at: null,
        attempts: 0
      });
      expect((after.job?.time ?? 0) - after.now).toBeLessThan(1_000);
      expect(after.alarm).not.toBeNull();
      expect((after.alarm ?? 0) - after.now).toBeLessThan(1_000);
      // That alarm starts the next attempt (it may fire before this test
      // runs it), well inside a second.
      void ran;
      expect(second).toBe(true);
      expect(waited).toBeLessThan(1_000);
      expect(
        capture.events.filter((event) => event.type === "task:attempt:started")
      ).toHaveLength(2);
    } finally {
      capture.stop();
    }
  });

  it("is woken at once too when only the job's in-flight mark was stored and the run's claim was lost with the isolate", async () => {
    const name = crypto.randomUUID();
    const stub = env.TaskHarnessObject.getByName(name);
    const RUN = "claim-lost";
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        seedTaskRun(state.storage, {
          runId: RUN,
          definition: "blocked",
          status: "pending",
          nextAt: Date.now() - 1000
        });
        await instance.lifecycle.rearmAlarm();
        // As a reset leaves it when it lands after the queue marked the
        // wake job in flight and before the run's claim was stored.
        state.storage.sql.exec(
          "UPDATE cf_agents_jobs SET running = 1, execution_started_at = ?, attempts = 1 WHERE id = ?",
          Date.now(),
          `task:${RUN}`
        );
      }
    );
    await evictDurableObject(stub);
    const fresh = env.TaskHarnessObject.getByName(name);
    const after = await runInDurableObject(
      fresh,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        return {
          job: jobRow(state.storage.sql, `task:${RUN}`),
          alarm: await state.storage.getAlarm(),
          now: Date.now()
        };
      }
    );
    const ran = await runDurableObjectAlarm(fresh);
    const second = await runInDurableObject(
      fresh,
      async (instance: TaskHarnessObject) => {
        const again = await waitFor(
          () => instance.stepRuns.includes("blocked:hang"),
          1_500
        )
          .then(() => true)
          .catch(() => false);
        await instance.tasks.cancel(RUN);
        return again;
      }
    );
    expect(after.job).toMatchObject({
      running: 0,
      execution_started_at: null,
      attempts: 0
    });
    expect(after.alarm).not.toBeNull();
    expect((after.alarm ?? 0) - after.now).toBeLessThan(1_000);
    void ran;
    expect(second).toBe(true);
  });
});
