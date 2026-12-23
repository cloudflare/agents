import { env } from "cloudflare:workers";
import { storeAsReleased } from "../shared/schema-versions";
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getCurrentAgent } from "../../lifecycle";
import {
  declareSchedules,
  listDeclaredSchedules,
  type DeclaredScheduleContext,
  type DeclaredSchedules
} from "../../internal";
import {
  nextDeclaredScheduleTime,
  parseDeclaredSchedule,
  tryParseDeclaredSchedule
} from "../../schedules/declared-timing";
import type { SchedulerHarnessObject } from "../capabilities/scheduler";
import { captureDiagnosticsEvents } from "../shared/diagnostics-capture";

/**
 * Declared schedules on the Scheduler capability, driven on a minimal real
 * Durable Object (`SchedulerHarnessObject`) with real storage and real
 * alarms.
 */

function jobTime(storage: DurableObjectStorage, id: string): number | null {
  const [row] = storage.sql
    .exec<{ time: number }>(
      "SELECT time FROM cf_agents_jobs WHERE id = ?",
      `declared:${id}`
    )
    .toArray();
  return row?.time ?? null;
}

/**
 * Move a declared job's wake into the past, as a late alarm or the alarm
 * breaker's backoff would, and return the occurrence it still stands for.
 */
function makeDue(storage: DurableObjectStorage, id: string): number {
  const [row] = storage.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM cf_agents_jobs WHERE id = ?",
      `declared:${id}`
    )
    .toArray();
  storage.sql.exec(
    "UPDATE cf_agents_jobs SET time = ? WHERE id = ?",
    Date.now() - 5_000,
    `declared:${id}`
  );
  return (JSON.parse(row.payload) as { declared: { scheduledFor: number } })
    .declared.scheduledFor;
}

describe("Scheduler declared schedules", () => {
  it("reconciles one job per declared name to the declaration", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        const run = () => {};
        const unrelated = await instance.scheduler.set(3600, "remind", "x");

        await declareSchedules(instance.scheduler, {
          report: { schedule: "every day at 09:00 in UTC", run },
          tick: { schedule: "every 5 minutes", run }
        });
        const report = jobTime(state.storage, "report");
        const tick = jobTime(state.storage, "tick");
        expect(report).not.toBeNull();
        expect(tick).not.toBeNull();
        const listed = listDeclaredSchedules(instance.scheduler).sort((a, b) =>
          a.name.localeCompare(b.name)
        );
        expect(listed.map((info) => info.name)).toEqual(["report", "tick"]);
        expect(listed[0]).toMatchObject({
          schedule: "every day at 09:00",
          scheduleKind: "wall-clock",
          timezone: "UTC",
          nextRunAt: report
        });
        // Declared jobs are not ordinary schedules.
        expect(
          (await instance.scheduler.list()).map((schedule) => schedule.id)
        ).toEqual([unrelated.id]);

        // Same timing: nothing moves.
        await declareSchedules(instance.scheduler, {
          report: {
            schedule: "every day at 09:00 in UTC",
            metadata: { changed: true },
            run
          },
          tick: { schedule: "every 5 minutes", run }
        });
        expect(jobTime(state.storage, "report")).toBe(report);
        expect(jobTime(state.storage, "tick")).toBe(tick);

        // Changed timing re-arms; a removed name is cancelled.
        await declareSchedules(instance.scheduler, {
          report: { schedule: "every day at 10:00 in UTC", run }
        });
        expect(jobTime(state.storage, "report")).not.toBe(report);
        expect(jobTime(state.storage, "tick")).toBeNull();

        await declareSchedules(instance.scheduler, {});
        expect(listDeclaredSchedules(instance.scheduler)).toEqual([]);
        expect(
          (await instance.scheduler.list()).map((schedule) => schedule.id)
        ).toEqual([unrelated.id]);
      }
    );
  });

  it("re-arms wall-clock schedules when the default timezone changes", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        const declaration = {
          reminder: { schedule: "every day at 09:00" as const, run() {} }
        };
        await declareSchedules(instance.scheduler, declaration, {
          defaultTimezone: "UTC"
        });
        const before = jobTime(state.storage, "reminder");
        await declareSchedules(instance.scheduler, declaration, {
          defaultTimezone: () => "America/New_York"
        });
        expect(jobTime(state.storage, "reminder")).not.toBe(before);
        expect(listDeclaredSchedules(instance.scheduler)[0].timezone).toBe(
          "America/New_York"
        );
      }
    );
  });

  it("rejects an invalid declaration and keeps the last good one running", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    let runs = 0;
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        await declareSchedules(instance.scheduler, {
          keep: {
            schedule: "every 1 hour",
            run() {
              runs += 1;
            }
          }
        });
        const kept = jobTime(state.storage, "keep");

        await expect(
          declareSchedules(instance.scheduler, {
            keep: { schedule: "every 1 hour", run() {} },
            "bad name": { schedule: "every 1 hour", run() {} }
          })
        ).rejects.toThrow(/Invalid declared schedule name/);
        await expect(
          declareSchedules(instance.scheduler, {
            wallClock: { schedule: "every day at 09:00", run() {} }
          })
        ).rejects.toThrow(/requires a timezone/);
        expect(jobTime(state.storage, "keep")).toBe(kept);
        expect(listDeclaredSchedules(instance.scheduler)).toHaveLength(1);
        makeDue(state.storage, "keep");
      }
    );

    await runDurableObjectAlarm(stub);

    expect(runs).toBe(1);
  });

  it("runs a due occurrence in host context and arms the next one", async () => {
    const name = crypto.randomUUID();
    const stub = env.SchedulerHarnessObject.getByName(name);
    const capture = captureDiagnosticsEvents("agents:schedule", name);
    const runs: Array<DeclaredScheduleContext & { hostContext: boolean }> = [];
    try {
      const scheduledFor = await runInDurableObject(
        stub,
        async (instance: SchedulerHarnessObject, state) => {
          await declareSchedules(
            instance.scheduler,
            {
              digest: {
                schedule: "every 1 hour",
                metadata: { kind: "digest" },
                run(context) {
                  runs.push({
                    ...context,
                    hostContext:
                      getCurrentAgent<SchedulerHarnessObject>().agent ===
                      instance
                  });
                }
              }
            },
            { idempotencyKeyPrefix: "tenant-a" }
          );
          return makeDue(state.storage, "digest");
        }
      );

      expect(await runDurableObjectAlarm(stub)).toBe(true);

      // The wake moved (late alarm, breaker backoff); the occurrence did not.
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        name: "digest",
        scheduledFor,
        occurrenceKey: `digest:${scheduledFor}`,
        idempotencyKey: `tenant-a:digest:${scheduledFor}`,
        schedule: "every 1 hour",
        scheduleKind: "interval",
        metadata: { kind: "digest" },
        hostContext: true
      });
      expect(runs[0].scheduledForDate.getTime()).toBe(scheduledFor);
      await runInDurableObject(
        stub,
        async (instance: SchedulerHarnessObject, state) => {
          expect(jobTime(state.storage, "digest")).toBe(
            scheduledFor + 3_600_000
          );
          expect(listDeclaredSchedules(instance.scheduler)[0].nextRunAt).toBe(
            scheduledFor + 3_600_000
          );
        }
      );
      expect(capture.events.map((event) => event.type)).toContain(
        "schedule:execute"
      );
    } finally {
      capture.stop();
    }
  });

  it("retries a failing occurrence, reports it, and still arms the next one", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    let attempts = 0;
    const scheduledFor = await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        await declareSchedules(instance.scheduler, {
          broken: {
            schedule: "every 1 hour",
            retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
            run() {
              attempts += 1;
              throw new Error("declared failure");
            }
          }
        });
        return makeDue(state.storage, "broken");
      }
    );

    await runDurableObjectAlarm(stub);

    expect(attempts).toBe(3);
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        expect(instance.callbackErrors).toEqual(["declared failure"]);
        expect(jobTime(state.storage, "broken")).toBe(scheduledFor + 3_600_000);
      }
    );
  });

  it("retires a job whose name left the declaration before it ran", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    let declared = true;
    let ran = false;
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        await declareSchedules(instance.scheduler, (): DeclaredSchedules =>
          declared
            ? {
                gone: {
                  schedule: "every 1 hour",
                  run() {
                    ran = true;
                  }
                }
              }
            : {}
        );
        makeDue(state.storage, "gone");
      }
    );
    declared = false;

    await runDurableObjectAlarm(stub);

    expect(ran).toBe(false);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(jobTime(state.storage, "gone")).toBeNull();
    });
  });

  it("reconciles each group on its own", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        const run = () => {};
        await declareSchedules(instance.scheduler, {
          app: { schedule: "every 1 hour", run }
        });
        await declareSchedules(
          instance.scheduler,
          { lib: { schedule: "every 1 hour", run } },
          { group: "library" }
        );
        expect(
          listDeclaredSchedules(instance.scheduler).find(
            (info) => info.name === "lib"
          )?.group
        ).toBe("library");

        await declareSchedules(instance.scheduler, {}, { group: "library" });
        expect(jobTime(state.storage, "app")).not.toBeNull();
        expect(jobTime(state.storage, "library:lib")).toBeNull();

        await declareSchedules(
          instance.scheduler,
          { lib: { schedule: "every 1 hour", run } },
          { group: "library" }
        );
        await declareSchedules(instance.scheduler, {});
        expect(jobTime(state.storage, "app")).toBeNull();
        expect(jobTime(state.storage, "library:lib")).not.toBeNull();
      }
    );
  });

  it("applies declarations in call order, so a slow older one cannot undo a newer one", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        let finishOlder: (schedules: DeclaredSchedules) => void = () => {};
        const older = declareSchedules(
          instance.scheduler,
          () =>
            new Promise<DeclaredSchedules>((resolve) => {
              finishOlder = resolve;
            })
        );
        const newer = declareSchedules(instance.scheduler, {
          reminder: { schedule: "every 1 hour", run() {} }
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        finishOlder({});
        await Promise.all([older, newer]);
        expect(jobTime(state.storage, "reminder")).not.toBeNull();
      }
    );
  });

  it("keeps a declaration that an occurrence's own run made", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        const minutely: DeclaredSchedules = {
          cleanup: { schedule: "every 1 minute", run() {} }
        };
        await declareSchedules(instance.scheduler, {
          cleanup: {
            schedule: "every 1 hour",
            run: () => declareSchedules(instance.scheduler, minutely)
          }
        });
        makeDue(state.storage, "cleanup");
      }
    );

    await runDurableObjectAlarm(stub);

    await runInDurableObject(stub, async (instance: SchedulerHarnessObject) => {
      expect(listDeclaredSchedules(instance.scheduler)).toEqual([
        expect.objectContaining({ name: "cleanup", schedule: "every 1 minute" })
      ]);
    });
  });

  it("namespaces default idempotency keys by group", async () => {
    const name = crypto.randomUUID();
    const stub = env.SchedulerHarnessObject.getByName(name);
    const keys: string[] = [];
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        const run = (context: DeclaredScheduleContext) => {
          keys.push(context.idempotencyKey);
        };
        await declareSchedules(instance.scheduler, {
          report: { schedule: "every 1 hour", run }
        });
        await declareSchedules(
          instance.scheduler,
          { report: { schedule: "every 1 hour", run } },
          { group: "library" }
        );
        makeDue(state.storage, "report");
        makeDue(state.storage, "library:report");
      }
    );

    await runDurableObjectAlarm(stub);

    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(
      keys.some((key) =>
        key.startsWith(
          `schedule-group:library:SchedulerHarnessObject:${name}:report:`
        )
      )
    ).toBe(true);
  });

  it("keeps a group's keys apart from an object whose name holds a colon", async () => {
    const keys: string[] = [];
    const run = (context: DeclaredScheduleContext) => {
      keys.push(context.idempotencyKey);
    };
    const base = crypto.randomUUID();
    const occurrences: number[] = [];
    for (const [name, group] of [
      [`${base}:library`, undefined],
      [base, "library"]
    ] as const) {
      const stub = env.SchedulerHarnessObject.getByName(name);
      occurrences.push(
        await runInDurableObject(
          stub,
          async (instance: SchedulerHarnessObject, state) => {
            await declareSchedules(
              instance.scheduler,
              { report: { schedule: "every day at 09:00 in UTC", run } },
              group ? { group } : {}
            );
            return makeDue(state.storage, group ? `${group}:report` : "report");
          }
        )
      );
      await runDurableObjectAlarm(stub);
    }
    expect(occurrences[0]).toBe(occurrences[1]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("uses a class-qualified default idempotency key and accepts any valid name", async () => {
    const name = crypto.randomUUID();
    const stub = env.SchedulerHarnessObject.getByName(name);
    const keys: string[] = [];
    const scheduledFor = await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        // A name that is also an Object.prototype key.
        const schedules: DeclaredSchedules = Object.fromEntries([
          [
            "constructor",
            {
              schedule: "every 1 hour",
              run(context: DeclaredScheduleContext) {
                keys.push(context.idempotencyKey);
              }
            }
          ]
        ]);
        await declareSchedules(instance.scheduler, schedules);
        return makeDue(state.storage, "constructor");
      }
    );

    await runDurableObjectAlarm(stub);

    expect(keys).toEqual([
      `schedule:SchedulerHarnessObject:${name}:constructor:${scheduledFor}`
    ]);
  });

  // In a sub-agent the release's table is emptied, not dropped; and with
  // no row in it, no statement is issued against it at all.
  it.each([
    { name: "no row: no write statement", rows: 0, written: [] as string[] },
    {
      name: "a row: emptied, kept",
      rows: 1,
      written: ["DELETE FROM cf_think_scheduled_tasks"]
    }
  ])("a sub-agent's release table with $name", async ({ rows, written }) => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        sql.exec(`CREATE TABLE cf_think_scheduled_tasks (
          owner_key TEXT NOT NULL, task_id TEXT NOT NULL,
          schedule_hash TEXT NOT NULL, task_hash TEXT NOT NULL,
          schedule_id TEXT, next_run_at INTEGER,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner_key, task_id))`);
        for (let at = 0; at < rows; at++) {
          sql.exec(
            "INSERT INTO cf_think_scheduled_tasks VALUES ('owner', ?, 'h', 't', NULL, ?, 0, 0)",
            `task-${at}`,
            Date.now() + 60_000
          );
        }
        // What a parent stores on a sub-agent it creates.
        state.storage.kv.put("cf_agents_is_facet", true);
        storeAsReleased(
          state.storage,
          "scheduler",
          "cf_agents:schedules_schema_version",
          2
        );
      }
    );
    await evictDurableObject(stub);
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        const sql = state.storage.sql;
        const exec = sql.exec.bind(sql);
        const statements: string[] = [];
        sql.exec = ((query: string, ...bindings: unknown[]) => {
          if (
            /cf_think_scheduled_tasks/.test(query) &&
            !/^\s*SELECT/i.test(query)
          ) {
            statements.push(query.trim());
          }
          return exec(query, ...bindings);
        }) as typeof sql.exec;
        try {
          await instance.lifecycle.start();
        } finally {
          sql.exec = exec;
        }
        expect(statements).toEqual(written);
        expect(
          sql
            .exec("SELECT COUNT(*) AS n FROM cf_think_scheduled_tasks")
            .toArray()[0]?.n
        ).toBe(0);
      }
    );
  });

  it("carries Think's former declared-task rows forward on upgrade", async () => {
    const stub = env.SchedulerHarnessObject.getByName(crypto.randomUUID());
    // Think's exact occurrence has milliseconds; the old job time is rounded.
    const legacyTime = Math.floor(Date.now() / 1000) * 1000 + 42 * 60_000 + 456;
    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        await instance.lifecycle.start();
        const sql = state.storage.sql;
        sql.exec(`CREATE TABLE cf_think_scheduled_tasks (
          owner_key TEXT NOT NULL, task_id TEXT NOT NULL,
          schedule_hash TEXT NOT NULL, task_hash TEXT NOT NULL,
          schedule_id TEXT, next_run_at INTEGER,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner_key, task_id))`);
        sql.exec(
          "INSERT INTO cf_think_scheduled_tasks VALUES ('owner', 'report', 'h', 't', 'legacy-root', ?, 0, 0)",
          legacyTime
        );
        const legacyJob = (id: string, ownerPath: string | null) =>
          sql.exec(
            `INSERT INTO cf_agents_jobs (id, capability, fn, time, payload)
             VALUES (?, 'scheduler', '_runDeclaredScheduledTask', ?, ?)`,
            id,
            Math.floor(legacyTime / 1000) * 1000,
            JSON.stringify({
              payload: {
                taskId: "report",
                scheduleHash: "h",
                // The table row wins over a stale payload.
                scheduledFor: legacyTime - 7
              },
              type: "scheduled",
              owner_path: ownerPath,
              owner_path_key: ownerPath
            })
          );
        legacyJob("legacy-root", null);
        legacyJob("legacy-facet", "facet/child");
        // A task whose row never got written: the payload's exact time is used.
        sql.exec(
          `INSERT INTO cf_agents_jobs (id, capability, fn, time, payload)
           VALUES ('legacy-digest', 'scheduler', '_runDeclaredScheduledTask', ?, ?)`,
          Math.floor(legacyTime / 1000) * 1000,
          JSON.stringify({
            payload: {
              taskId: "digest",
              scheduleHash: "h",
              scheduledFor: legacyTime + 1
            },
            type: "scheduled",
            owner_path: null,
            owner_path_key: null
          })
        );
        storeAsReleased(
          state.storage,
          "scheduler",
          "cf_agents:schedules_schema_version",
          2
        );
      }
    );

    await evictDurableObject(stub);

    await runInDurableObject(
      stub,
      async (instance: SchedulerHarnessObject, state) => {
        await instance.lifecycle.start();
        const tables = state.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name = 'cf_think_scheduled_tasks'"
          )
          .toArray();
        // Its rows are this version's state now: at a root the table goes.
        expect(tables).toEqual([]);
        const legacy = state.storage.sql
          .exec(
            "SELECT id FROM cf_agents_jobs WHERE fn = '_runDeclaredScheduledTask'"
          )
          .toArray();
        expect(legacy).toEqual([]);
        // The job the release's root held for its sub-agent's task was
        // that sub-agent's only wake: in its place the root wakes the
        // sub-agent once, so it starts and declares its tasks itself.
        const wakes = state.storage.sql
          .exec(
            "SELECT id, fn, time, payload FROM cf_agents_jobs WHERE id LIKE '%facet/child%' OR payload LIKE '%facet/child%'"
          )
          .toArray();
        expect(wakes).toHaveLength(1);
        // A wake, due at once: the sub-agent is started without waiting
        // for the task's next time.
        expect(wakes[0]?.fn).toBe("wake");
        expect(Number(wakes[0]?.time)).toBeLessThanOrEqual(Date.now());

        // The application's group does not take Think's carried times.
        const declaration = {
          report: { schedule: "every 1 hour" as const, run() {} }
        };
        await declareSchedules(instance.scheduler, declaration);
        expect(jobTime(state.storage, "report")).not.toBe(legacyTime);

        // Think's group keeps the exact pending occurrences.
        await declareSchedules(
          instance.scheduler,
          { ...declaration, digest: declaration.report },
          { group: "think" }
        );
        expect(jobTime(state.storage, "think:report")).toBe(legacyTime);
        expect(jobTime(state.storage, "think:digest")).toBe(legacyTime + 1);
        expect(
          listDeclaredSchedules(instance.scheduler).find(
            (info) => info.group === "think" && info.name === "report"
          )?.nextRunAt
        ).toBe(legacyTime);
        expect(
          await state.storage.get("cf_agents:declared_schedules_legacy_next")
        ).toBeUndefined();
      }
    );
  });
});

describe("declared schedule expressions", () => {
  const error = (
    schedule: string,
    timezone?: string,
    defaultTimezone?: string
  ) => {
    const result = tryParseDeclaredSchedule(
      schedule,
      timezone,
      defaultTimezone
    );
    return result.ok ? null : result.error;
  };

  it("rejects malformed expressions and timezone conflicts", () => {
    expect(error("every day at 25:00", "UTC")).toMatch(
      /Unsupported schedule DSL|Invalid schedule time/
    );
    expect(error("every weekday at 09:00")).toMatch(/requires a timezone/);
    expect(error("every 1 minutes")).toMatch(/singular/);
    expect(error("every day at 09:00", "Not/A_Zone")).toMatch(
      /Invalid timezone/
    );
    expect(error("every day at 09:00 in UTC", "Europe/London")).toMatch(
      /does not match/
    );
    expect(error("every 2 hours", "UTC")).toMatch(
      /Interval schedules cannot specify a timezone/
    );
    expect(error("every week on monday,monday at 09:00", "UTC")).toMatch(
      /Duplicate schedule day/
    );
    expect(error("every week on mon,fri at 23:30", undefined, "UTC")).toBe(
      null
    );
  });

  it("computes late interval and DST wall-clock occurrences", () => {
    const next = (
      schedule: string,
      nowIso: string,
      timezone?: string,
      previous?: number
    ) =>
      nextDeclaredScheduleTime(
        parseDeclaredSchedule(schedule, timezone, undefined),
        new Date(nowIso),
        previous
      ).toISOString();

    expect(
      next(
        "every 1 hour",
        "2026-01-01T10:30:00.000Z",
        undefined,
        Date.parse("2026-01-01T08:00:00.000Z")
      )
    ).toBe("2026-01-01T11:00:00.000Z");
    expect(
      next("every day at 01:30", "2026-03-28T23:00:00.000Z", "Europe/London")
    ).toBe("2026-03-29T01:00:00.000Z");
    expect(
      next("every day at 01:30", "2026-10-24T23:00:00.000Z", "Europe/London")
    ).toBe("2026-10-25T00:30:00.000Z");
  });

  it("reuses one date formatter per timezone", () => {
    const schedule = parseDeclaredSchedule(
      "every week on mon,fri at 23:30",
      "America/New_York",
      undefined
    );
    const now = new Date("2026-01-01T12:00:00.000Z");
    nextDeclaredScheduleTime(schedule, now);
    const original = Intl.DateTimeFormat;
    let constructions = 0;
    Intl.DateTimeFormat = new Proxy(original, {
      construct(target, args, newTarget) {
        constructions++;
        return Reflect.construct(target, args, newTarget);
      }
    });
    try {
      nextDeclaredScheduleTime(schedule, now);
    } finally {
      Intl.DateTimeFormat = original;
    }
    expect(constructions).toBe(0);
  });
});
