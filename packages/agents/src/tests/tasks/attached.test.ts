import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { seedTaskRun, type TaskHarnessObject } from "../capabilities/tasks";
import { importTaskRun } from "../../tasks/store";

const attached = "__cf_test_attached" as unknown as "pipeline";

function jobIds(storage: DurableObjectStorage): string[] {
  return storage.sql
    .exec<{ id: string }>("SELECT id FROM cf_agents_jobs")
    .toArray()
    .map((row) => row.id);
}

describe("Tasks attached definitions", () => {
  it("arm no wake job for an attached run, and refuse any other start", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        let jobsDuringAttempt: string[] = [];
        instance.tasks.register(
          attached,
          async () => {
            jobsDuringAttempt = jobIds(state.storage);
            return "ok";
          },
          { attached: true }
        );

        await instance.tasks.run(attached, undefined as never, {
          runId: "a",
          start: "now"
        });

        expect(jobsDuringAttempt).toEqual([]);
        expect(jobIds(state.storage)).toEqual([]);
        expect(await state.storage.getAlarm()).toBeNull();
        expect(await instance.tasks.get("a")).toMatchObject({
          status: "completed",
          result: "ok"
        });
        await expect(
          instance.tasks.run(attached, undefined as never, { runId: "b" })
        ).rejects.toThrow('starts only with start: "now"');
      }
    );
  });

  it("wake an attempt a reset cut off on the next start", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const attempts: number[] = [];
        instance.tasks.register(
          attached,
          async (_input, step) => {
            attempts.push(step.attempt);
            return "recovered";
          },
          { attached: true }
        );
        seedTaskRun(state.storage, {
          runId: "cut",
          definition: attached,
          status: "running",
          generation: "dead-generation",
          attempt: 1,
          nextAt: Date.now() + 60_000
        });

        await instance.tasks.onStart();
        expect(jobIds(state.storage)).toContain("task:cut");
      }
    );
    // The wake is due now, so its alarm can fire on its own and
    // runDurableObjectAlarm then returns at once: wait for the run to settle.
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (instance: TaskHarnessObject) => {
      expect(
        await instance.tasks.wait("cut", { timeoutMs: 10_000 })
      ).toMatchObject({
        status: "completed",
        result: "recovered"
      });
    });
  });

  it("wake on the next start a run a reset cut off between its accept and its claim", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        instance.tasks.register(attached, async () => "late", {
          attached: true
        });
        // Accepted, never claimed, and no wake job: what a reset between
        // the two leaves.
        seedTaskRun(state.storage, {
          runId: "accepted",
          definition: attached,
          status: "pending",
          nextAt: Date.now()
        });
        state.storage.sql.exec("DELETE FROM cf_agents_jobs");

        await instance.tasks.onStart();
        expect(jobIds(state.storage)).toContain("task:accepted");
      }
    );
    // The wake is due now, so its alarm can fire on its own and
    // runDurableObjectAlarm then returns at once: wait for the run to settle.
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, async (instance: TaskHarnessObject) => {
      expect(
        await instance.tasks.wait("accepted", { timeoutMs: 10_000 })
      ).toMatchObject({
        status: "completed",
        result: "late"
      });
    });
  });

  it("keep the report job through an attached run's terminal report", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const reportName = "__cf_test_report_wake" as unknown as "pipeline";
        let jobsDuringReport: string[] = [];
        let reports = 0;
        instance.tasks.register(reportName, async () => "done", {
          attached: true,
          onStatus: async (record) => {
            if (record.status !== "completed") return;
            reports += 1;
            jobsDuringReport = jobIds(state.storage);
          }
        });

        await instance.tasks.run(reportName, undefined as never, {
          runId: "w",
          start: "now"
        });

        // A reset inside the report leaves this job to deliver it.
        expect(jobsDuringReport).toEqual(["tasks:reports"]);
        expect(reports).toBe(1);
      }
    );
  });

  it("do not start a terminal report twice when its job fires while it still runs", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const name = "__cf_test_long_report" as unknown as "pipeline";
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        let reports = 0;
        instance.tasks.register(name, async () => "done", {
          attached: true,
          onStatus: async (record) => {
            if (record.status !== "completed") return;
            reports += 1;
            await gate;
          }
        });

        const running = instance.tasks.run(name, undefined as never, {
          runId: "long",
          start: "now"
        });
        for (let i = 0; i < 100 && reports === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // The report job comes due while the report still runs.
        await instance.tasks.onJob({
          job: { id: "tasks:reports", fn: "reports" }
        } as never);
        expect(reports).toBe(1);
        expect(jobIds(state.storage)).toEqual(["tasks:reports"]);

        open();
        await running;
        expect(reports).toBe(1);
      }
    );
  });

  it("deliver the reports after one that keeps failing", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const stuck = "__cf_test_stuck_report" as unknown as "pipeline";
        const fine = "__cf_test_fine_report" as unknown as "pipeline";
        const delivered: string[] = [];
        instance.tasks.register(stuck, async () => "x", {
          attached: true,
          onStatus: (record) => {
            if (record.status === "completed") throw new Error("not yet");
          }
        });
        instance.tasks.register(fine, async () => "x", {
          attached: true,
          onStatus: (record) => {
            if (record.status === "completed") delivered.push(record.runId);
          }
        });
        const now = Date.now();
        for (const [runId, definition, settledAt] of [
          ["first", stuck, now - 2],
          ["second", fine, now - 1]
        ] as const) {
          await instance.tasks.importRun({
            runId,
            definition,
            status: "completed",
            attempt: 1,
            createdAt: settledAt,
            settledAt
          });
        }
        state.storage.sql.exec(
          "UPDATE cf_agents_task_runs SET notified = NULL"
        );

        await instance.tasks.onJob({
          job: { id: "tasks:reports", fn: "reports" }
        } as never);

        expect(delivered).toEqual(["second"]);
        expect(jobIds(state.storage)).toContain("tasks:reports");
      }
    );
  });

  it("keep a report retry's deadline when later runs settle", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const stuck = "__cf_test_retry_report" as unknown as "pipeline";
        const fine = "__cf_test_later_report" as unknown as "pipeline";
        instance.tasks.register(stuck, async () => "x", {
          attached: true,
          onStatus: (record) => {
            if (record.status === "completed") throw new Error("not yet");
          }
        });
        instance.tasks.register(fine, async () => "x", {
          attached: true,
          onStatus: () => {}
        });
        const reportTime = () =>
          state.storage.sql
            .exec<{ time: number }>(
              "SELECT time FROM cf_agents_jobs WHERE id = 'tasks:reports'"
            )
            .toArray()[0]?.time;

        await instance.tasks.run(stuck, undefined as never, { start: "now" });
        const retryAt = reportTime();
        expect(retryAt).toBeDefined();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await instance.tasks.run(fine, undefined as never, { start: "now" });

        expect(reportTime()).toBe(retryAt);
      }
    );
  });

  it("keep the back-off when a whole batch of reports fails, through the alarm", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    const readJobTime = () =>
      runInDurableObject(stub, (_instance, state) => {
        const [job] = state.storage.sql
          .exec<{ time: number }>(
            "SELECT time FROM cf_agents_jobs WHERE id = 'tasks:reports'"
          )
          .toArray();
        return job.time;
      });
    const stuck = "__cf_test_batch_report" as unknown as "pipeline";
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        instance.tasks.register(stuck, async () => "x", {
          attached: true,
          onStatus: (record) => {
            if (record.status === "completed") throw new Error("not yet");
          }
        });
        const now = Date.now();
        for (let i = 0; i < 100; i++) {
          await instance.tasks.importRun({
            runId: `stuck-${i}`,
            definition: stuck,
            status: "completed",
            attempt: 1,
            createdAt: now - 1000 + i,
            settledAt: now - 1000 + i
          });
        }
        state.storage.sql.exec(
          "UPDATE cf_agents_task_runs SET notified = NULL"
        );
        await instance.tasks.onStart();
        // The report job is due now. Its alarm is moved out, so it does not
        // fire on its own: the run below is the one that dispatches the
        // job, and returns once the whole batch has run.
        await state.storage.setAlarm(Date.now() + 60_000);
      }
    );

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await readJobTime()).toBeGreaterThan(Date.now() + 20_000);
    // A hundred imported runs and a hundred failing reports: past the 10 s
    // default on a loaded machine.
  }, 30_000);

  it("run the next batch at once when a run in this one was deleted meanwhile", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        await instance.lifecycle.start();
        const fine = "__cf_test_cleanup_report" as unknown as "pipeline";
        instance.tasks.register(fine, async () => "x", {
          attached: true,
          onStatus: (record) => {
            if (record.runId === "run-0") instance.tasks.deleteRun("run-50");
          }
        });
        const now = Date.now();
        for (let i = 0; i < 101; i++) {
          await instance.tasks.importRun({
            runId: `run-${i}`,
            definition: fine,
            status: "completed",
            attempt: 1,
            createdAt: now - 1000 + i,
            settledAt: now - 1000 + i
          });
        }
        state.storage.sql.exec(
          "UPDATE cf_agents_task_runs SET notified = NULL"
        );
        state.storage.sql.exec("DELETE FROM cf_agents_jobs");

        await instance.tasks.onJob({
          job: { id: "tasks:reports", fn: "reports" }
        } as never);

        const [job] = state.storage.sql
          .exec<{ time: number }>(
            "SELECT time FROM cf_agents_jobs WHERE id = 'tasks:reports'"
          )
          .toArray();
        expect(job?.time).toBeLessThanOrEqual(Date.now());
      }
    );
  });

  it("importTaskRun writes a run from a bare sql handle: the instance holds it, a second import of its id is refused, and no wake is armed", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        const record = {
          runId: "carried-1",
          definition: "__cf_test_carried",
          status: "pending" as const,
          attempt: 0,
          input: { n: 1 },
          metadata: { from: "upgrade" },
          createdAt: Date.now() - 1000
        };
        // No job table yet reads as no job.
        const jobs = () => {
          try {
            return jobIds(state.storage);
          } catch {
            return [];
          }
        };
        const before = jobs();
        expect(importTaskRun(state.storage.sql, record)).toBe(true);
        expect(importTaskRun(state.storage.sql, record)).toBe(false);
        // Due at once, as an imported open run is; the start arms its wake.
        expect(instance.tasks.peek("carried-1")).toMatchObject({
          status: "pending",
          definition: "__cf_test_carried",
          metadata: { from: "upgrade" }
        });
        expect(instance.tasks.inputOf("carried-1")).toEqual({ n: 1 });
        expect(jobs()).toEqual(before);
        // The method form is the same write.
        expect(
          instance.tasks.importRunSync({ ...record, runId: "carried-2" })
        ).toBe(true);
        expect(instance.tasks.peek("carried-2")?.status).toBe("pending");
      }
    );
  });

  it("runs a run importTaskRun wrote exactly once after the start, one queued behind its lane's head after it, and neither again at a later start", async () => {
    const stub = env.TaskHarnessObject.getByName(crypto.randomUUID());
    const ran: string[] = [];
    await runInDurableObject(
      stub,
      async (instance: TaskHarnessObject, state) => {
        // Before this version's Tasks has started: as a migration step.
        const created = Date.now() - 1000;
        for (const [runId, at] of [
          ["head", created],
          ["behind", created + 1]
        ] as const) {
          expect(
            importTaskRun(state.storage.sql, {
              runId,
              definition: "__cf_test_carried_lane",
              status: "pending",
              attempt: 0,
              lane: "carried",
              createdAt: at
            })
          ).toBe(true);
        }
        instance.tasks.register(
          "__cf_test_carried_lane",
          async (_input, step) => {
            ran.push(step.id);
            return null;
          }
        );
        await instance.lifecycle.start();
      }
    );
    const settled = async () => {
      await runInDurableObject(stub, async (instance: TaskHarnessObject) => {
        for (let i = 0; i < 200; i++) {
          if (
            instance.tasks.peek("head")?.status === "completed" &&
            instance.tasks.peek("behind")?.status === "completed"
          ) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });
    };
    await runDurableObjectAlarm(stub);
    await settled();
    await runDurableObjectAlarm(stub);
    await settled();
    expect(ran).toEqual(["head", "behind"]);
    // A later start runs neither again.
    await runInDurableObject(stub, async (instance: TaskHarnessObject) => {
      await instance.tasks.onStart();
    });
    await runDurableObjectAlarm(stub);
    expect(ran).toEqual(["head", "behind"]);
  });
});
