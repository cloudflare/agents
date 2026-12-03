import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "../../index";

/**
 * A facet has no alarm. Its jobs live in its own queue, and its Lifecycle
 * asks the root to hold one wake job for its path; the root's alarm calls
 * down and the facet runs its due jobs with the same driver as a root.
 */

let rootName = "";

async function root() {
  rootName = crypto.randomUUID();
  return getAgentByName(env.FacetWakeRoot, rootName);
}

/** The root's wake job id for a facet path below the current root. */
function wakeId(below: string): string {
  return `facet:FacetWakeRoot:${rootName}/${below}`;
}

describe("facet wake", () => {
  it("runs a facet's job from the root's alarm, one level down", async () => {
    const agent = await root();
    const pending = await agent.middlePush("m", "job-1", 0);
    expect(pending).toEqual(["job-1"]);

    // The job is due at once, so the root's own alarm can run it before
    // these reads. The root holds the facet's wake until the wake has run:
    // the wake row is read first, then whether the job ran.
    const jobs = await agent.rootJobs();
    const ranAlready = (await agent.middleRan("m")).length > 0;
    // Whatever the root holds is this facet's wake; it holds it unless the
    // job has already run.
    if (jobs.length > 0 || !ranAlready) {
      expect(jobs.map((job) => job.id)).toEqual([wakeId("FacetWakeMiddle:m")]);
    }

    await runDurableObjectAlarm(agent);
    // The alarm that runs it may be the root's own, still in flight.
    await vi.waitFor(
      async () => {
        expect(await agent.middleRan("m")).toEqual(["job-1"]);
        // Nothing left in the facet: the root's wake job is gone.
        expect(await agent.rootJobs()).toEqual([]);
      },
      // Inside the suite's own test timeout.
      { timeout: 5000, interval: 20 }
    );
  });

  it("runs a job two levels down and keeps one wake per facet path", async () => {
    const agent = await root();
    await agent.leafPush("m", "l", "deep-1", 0);
    await agent.leafPush("m", "l", "deep-2", 60_000);
    await agent.middlePush("m", "mid-1", 120_000);

    const ids = (await agent.rootJobs()).map((job) => job.id).sort();
    expect(ids).toEqual([
      wakeId("FacetWakeMiddle:m"),
      wakeId("FacetWakeMiddle:m/FacetWakeLeaf:l")
    ]);

    await runDurableObjectAlarm(agent);
    expect(await agent.leafRan("m", "l")).toEqual(["deep-1"]);
    expect(await agent.leafPending("m", "l")).toEqual(["deep-2"]);
    // The reply moved the leaf's wake to its next job.
    const leafWake = (await agent.rootJobs()).find(
      (job) => job.id === wakeId("FacetWakeMiddle:m/FacetWakeLeaf:l")
    );
    expect(leafWake?.time).toBeGreaterThan(Date.now() + 50_000);
  });

  it("drops a deleted sub-tree's wakes", async () => {
    const agent = await root();
    await agent.leafPush("m", "l", "deep", 60_000);
    await agent.middlePush("m", "mid", 60_000);
    expect((await agent.rootJobs()).length).toBe(2);

    await agent.deleteMiddle("m");
    expect(await agent.rootJobs()).toEqual([]);
  });

  it("keeps a failing facet job inside the facet's own driver", async () => {
    const agent = await root();
    await agent.middlePush("m", "fail-always", 0);
    await runDurableObjectAlarm(agent);
    // The facet's driver retried it and gave it up itself: it ran more than
    // once inside the facet, and when it was given up nothing was left to
    // wake. The root's own alarm did not fail.
    await vi.waitFor(
      async () => {
        expect(
          (await agent.middleRan("m")).filter((id) => id === "fail-always")
            .length
        ).toBeGreaterThan(1);
        expect(await agent.middlePending("m")).toEqual([]);
        expect(await agent.rootJobs()).toEqual([]);
      },
      { timeout: 8_000 }
    );
  });

  it("keeps a facet's wake, backed off, when the call down fails", async () => {
    const agent = await root();
    await agent.failNextFacetDrives(1);
    await agent.middlePush("m", "after-failure", 0);

    const started = Date.now();
    // The push made the facet's wake due now, so the root's alarm drives it
    // on its own. No forced run beside it: a second drive would find no
    // failure left to inject and run the job (see #3305).
    // The failure stayed out of the root's driver: the wake is still there
    // for a later try, and the job has not run.
    await vi.waitFor(
      async () => {
        const [wake] = await agent.rootJobs();
        expect(wake?.time).toBeGreaterThanOrEqual(started + 25_000);
      },
      { timeout: 10_000, interval: 20 }
    );
    expect(await agent.middleRan("m")).toEqual([]);
  }, 20_000);

  it("ignores a wake report older than the one it holds", async () => {
    const agent = await root();
    await agent.reportFacetWake(
      "FacetWakeRoot:x/FacetWakeMiddle:y",
      50_000 + Date.now(),
      200
    );
    await agent.reportFacetWake("FacetWakeRoot:x/FacetWakeMiddle:y", null, 100);
    expect(await agent.rootJobs()).toHaveLength(1);
    await agent.reportFacetWake("FacetWakeRoot:x/FacetWakeMiddle:y", null, 300);
    expect(await agent.rootJobs()).toEqual([]);
  });

  it("backs off a path whose drives keep ending without a reply", async () => {
    const agent = await root();
    await agent.middlePush("m", "first", 60_000);
    const key = (await agent.rootJobs())[0]!.id.slice("facet:".length);
    // Three drives of this path ended with the isolate (a job over the
    // memory limit takes the root down with it, so nothing replied).
    agent.markUnreportedDrives(key, 3);

    const now = Date.now();
    await agent.middlePush("m", "due-now", 0);
    // The report is held to the path's back-off, not woken at once.
    const [wake] = await agent.rootJobs();
    expect(wake?.time).toBeGreaterThanOrEqual(now + 25_000);
  });

  it("is woken within 5 s when it is reset in the middle of a drive", async () => {
    const agent = await root();
    await agent.pushJob("slow-root", 0);
    const alarm = runDurableObjectAlarm(agent).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // Reset while the drive runs: what is stored is all that wakes it.
    const resetAt = Date.now();
    await agent.resetTree().catch(() => {});
    await alarm;
    const again = await getAgentByName(env.FacetWakeRoot, rootName);
    const at = await again.alarmAt();
    expect(at).not.toBeNull();
    expect(at!).toBeLessThanOrEqual(resetAt + 5_000);
  }, 20_000);

  it("does not hold the root's own jobs behind a slow facet job", async () => {
    const agent = await root();
    await agent.middlePush("m", "slow-job", 0);
    await agent.pushJob("root-job", 0);

    // Whichever alarm drives it (the real one may), the root waits on the
    // facet no longer than its drive budget: its own job runs while the
    // facet's slow job is still going.
    await runDurableObjectAlarm(agent);
    await vi.waitFor(
      async () => expect(await agent.ran()).toContain("root-job"),
      { timeout: 6_000 }
    );
    expect(await agent.middleRan("m")).toEqual([]);

    // The facet's job finished on its own and re-armed nothing left.
    await vi.waitFor(
      async () => {
        expect(await agent.middleRan("m")).toEqual(["slow-job"]);
        expect(
          (await agent.rootJobs()).filter((job) => job.id.startsWith("facet:"))
        ).toEqual([]);
      },
      { timeout: 8_000 }
    );
  }, 20_000);

  it("wakes every facet with jobs at once when the root starts again", async () => {
    const name = crypto.randomUUID();
    const agent = await getAgentByName(env.FacetWakeRoot, name);
    await agent.middlePush("m", "later", 60_000);

    const resetAt = Date.now();
    await agent.resetTree().catch(() => {});
    // Start the root again and leave the facet alone: only the root's wake
    // can start it now.
    const again = await getAgentByName(env.FacetWakeRoot, name);
    await again.rootJobs();
    // The facet starts again (its own start recovers what the reset cut
    // off) with nothing but the root's restart to start it. The start is
    // read from the root, so reading it starts nothing.
    await vi.waitFor(
      async () => {
        const starts = await again.middleStartsSeen("m");
        expect(starts.some((at) => at > resetAt)).toBe(true);
      },
      { timeout: 8000, interval: 20 }
    );
  });

  it("drives a facet at once when the root starts again after one unreplied drive", async () => {
    const name = crypto.randomUUID();
    const agent = await getAgentByName(env.FacetWakeRoot, name);
    await agent.middlePush("m", "later", 60_000);
    const key = (await agent.rootJobs())[0]!.id.slice("facet:".length);
    // An ordinary drive the reset cut off.
    await agent.markUnreportedDrives(key, 1);

    const resetAt = Date.now();
    await agent.resetTree().catch(() => {});
    const again = await getAgentByName(env.FacetWakeRoot, name);
    // The restarted root drove it at once, read from the root alone: the
    // drive replied, which clears the count, well inside the old 30 s.
    await vi.waitFor(
      async () => {
        expect(await again.unreportedDrives(key)).toBe(0);
      },
      { timeout: 10_000, interval: 20 }
    );
    expect(Date.now() - resetAt).toBeLessThan(10_000);
  }, 20_000);

  it("keeps the back-off of a facet whose drives keep dying when the root starts again", async () => {
    const name = crypto.randomUUID();
    const agent = await getAgentByName(env.FacetWakeRoot, name);
    await agent.middlePush("m", "later", 60_000);
    const key = (await agent.rootJobs())[0]!.id.slice("facet:".length);
    await agent.markUnreportedDrives(key, 3);
    const marked = Date.now();

    await agent.resetTree().catch(() => {});
    const again = await getAgentByName(env.FacetWakeRoot, name);
    const [wake] = await again.rootJobs();
    // Moved to the back-off deadline, not left at its own minute.
    expect(wake!.time).toBeGreaterThanOrEqual(marked + 25_000);
    expect(wake!.time).toBeLessThan(marked + 45_000);
    expect(await again.alarmAt()).toBe(wake!.time);
  });

  it("drives an already due facet wake in the alarm that starts the root", async () => {
    const name = crypto.randomUUID();
    const agent = await getAgentByName(env.FacetWakeRoot, name);
    await agent.middlePush("m", "later", 60_000);
    const key = (await agent.rootJobs())[0]!.id.slice("facet:".length);
    await agent.markUnreportedDrives(key, 1);
    await agent.makeFacetWakesDueKeepingDrives();

    await agent.resetTree().catch(() => {});
    // The alarm, not a request, starts the root; its own scan drives the
    // facet, with no second wake needed.
    const namespace = env.FacetWakeRoot;
    expect(
      await runDurableObjectAlarm(namespace.get(namespace.idFromName(name)))
    ).toBe(true);
    const again = await getAgentByName(env.FacetWakeRoot, name);
    expect(await again.unreportedDrives(key)).toBe(0);
    // The facet replied with its own next job, so its wake is still held.
    const [wake] = await again.rootJobs();
    expect(wake?.id).toBe(`facet:${key}`);
    expect(wake!.time).toBeGreaterThan(Date.now() + 30_000);
  });

  it("drives an already due facet wake at once when the root starts again, past a later fallback alarm", async () => {
    const name = crypto.randomUUID();
    const agent = await getAgentByName(env.FacetWakeRoot, name);
    await agent.middlePush("m", "later", 60_000);
    const key = (await agent.rootJobs())[0]!.id.slice("facet:".length);
    // A drive was cut off with its wake already due, after the driver had
    // set its fallback alarm 30 s out.
    await agent.markUnreportedDrives(key, 1);
    await agent.makeFacetWakesDueKeepingDrives();
    await agent.setAlarmForTest(Date.now() + 30_000);

    const resetAt = Date.now();
    await agent.resetTree().catch(() => {});
    const again = await getAgentByName(env.FacetWakeRoot, name);
    await vi.waitFor(async () => {
      expect(await again.unreportedDrives(key)).toBe(0);
    });
    expect(Date.now() - resetAt).toBeLessThan(10_000);
  });

  it("gives up a facet job that keeps ending its isolate", async () => {
    const name = crypto.randomUUID();
    // The job ends the isolate, which may take this stub's root with it, so
    // every step gets a fresh stub.
    const fresh = () => getAgentByName(env.FacetWakeRoot, name);
    await (await fresh()).middlePush("m", "abort-always", 0);
    for (let wake = 0; wake < 8; wake++) {
      await (await fresh()).makeFacetWakesDue().catch(() => {});
      await runDurableObjectAlarm(await fresh()).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      const pending = await (
        await fresh()
      )
        .middlePending("m")
        .catch(() => ["unreachable"]);
      if (pending.length === 0) break;
    }
    // The facet's own driver counted each attempt before it ran, so after
    // the attempts ran out it gave the job up instead of running it again.
    const agent = await fresh();
    expect(await agent.middlePending("m")).toEqual([]);
    expect(await agent.middleRan("m")).toContain("gave-up:abort-always");
  }, 20_000);

  it("syncs a driven facet's claimed attempt before the job runs", async () => {
    const agent = await root();
    await agent.middlePush("m", "later", 60_000);
    await agent.middleCountSyncs("m");
    await agent.middlePush("m", "now", 0);
    const afterReport = await agent.middleSyncCount("m");
    await agent.makeFacetWakesDue();
    await runDurableObjectAlarm(agent);
    await vi.waitFor(async () => {
      expect(await agent.middleRan("m")).toContain("now");
    });
    // One sync for the claim of "now", before its job ran.
    expect(await agent.middleSyncCount("m")).toBeGreaterThan(afterReport);
  });

  it("sends its root no report while it has no jobs", async () => {
    const agent = await root();
    await agent.middleRearm("m");
    await agent.middleRearm("m");
    expect(await agent.armReportCount()).toBe(0);
    expect(await agent.rootJobs()).toEqual([]);
  });

  it("reports a facet's new wake to the root without a sync", async () => {
    const agent = await root();
    await agent.middlePush("m", "first", 120_000);
    await agent.middleCountSyncs("m");
    await agent.middlePush("m", "sooner", 60_000);
    // The report moved the root's wake, and the facet did not sync for it.
    const [wake] = await agent.rootJobs();
    expect(wake!.time).toBeLessThan(Date.now() + 61_000);
    expect(await agent.middleSyncCount("m")).toBe(0);
  });

  it("keeps a crashed facet wake's attempt count when the root starts again", async () => {
    const name = crypto.randomUUID();
    const agent = await getAgentByName(env.FacetWakeRoot, name);
    await agent.middlePush("m", "later", 60_000);
    const [wake] = await agent.rootJobs();
    // Its last drive ended with the isolate.
    await agent.setRootJobAttempts(wake!.id, 1);

    // No alarm runs meanwhile, so the read sees what the start left. The
    // hold is shared by every root here, so it is always released.
    await agent.holdRootAlarms(true);
    try {
      await agent.resetTree().catch(() => {});
      const again = await getAgentByName(env.FacetWakeRoot, name);
      // Made due at once, and still marked as a suspect for the next scan.
      expect(await again.rootJobAttempts(wake!.id)).toBe(1);
    } finally {
      await (
        await getAgentByName(env.FacetWakeRoot, crypto.randomUUID())
      ).holdRootAlarms(false);
    }
  });

  it("seals a facet job whose attempts kept ending with the isolate", async () => {
    const agent = await root();
    await agent.middlePush("m", "crasher", 60_000);
    // Three attempts started and never settled: each took the tree down.
    await agent.middleMarkUnsettled("m", "crasher", 3);
    await agent.makeFacetWakesDueKeepingDrives();
    await agent.middleMakeDue("m");

    await runDurableObjectAlarm(agent);

    // Sealed like a struck job at a root: its owner was told and it is gone.
    await vi.waitFor(async () => {
      const ran = await agent.middleRan("m");
      expect(ran).toContain("sealed:crasher");
      expect(ran).not.toContain("crasher");
      expect(await agent.middlePending("m")).toEqual([]);
    });
  });

  it("forgets a facet job's unsettled attempts once one settles", async () => {
    const agent = await root();
    await agent.middlePush("m", "flaky", 60_000);
    await agent.middleMarkUnsettled("m", "flaky", 2);
    await agent.makeFacetWakesDueKeepingDrives();
    await agent.middleMakeDue("m");

    await runDurableObjectAlarm(agent);

    await vi.waitFor(async () => {
      expect(await agent.middleRan("m")).toContain("flaky");
      expect(await agent.middleUnsettled("m", "flaky")).toBeUndefined();
    });
  });

  it("starts a facet job's count again when its owner says it counts its cut-off attempts itself", async () => {
    const agent = await root();
    await agent.middlePush("m", "counted-x", 60_000);
    // Two attempts ended with the isolate; this drive is the third.
    await agent.middleMarkUnsettled("m", "counted-x", 2);
    await agent.makeFacetWakesDueKeepingDrives();
    await agent.middleMakeDue("m");

    await runDurableObjectAlarm(agent);

    // The attempt has not settled (its work is still running), and the
    // count is gone: the owner's own bound decides, not the facet's seal.
    await vi.waitFor(async () => {
      expect(await agent.middlePending("m")).toEqual(["counted-x"]);
      expect(await agent.middleUnsettled("m", "counted-x")).toBeUndefined();
    });
    expect(await agent.middleRan("m")).not.toContain("sealed:counted-x");
  });

  it("does not count a wake of a facet job whose handed-off work still runs", async () => {
    const agent = await root();
    // Woken every 100 ms while its 1.5 s of handed-off work runs.
    await agent.middlePush("m", "handoff-x", 0);

    await vi.waitFor(
      async () => {
        expect(await agent.middleRan("m")).toContain("handoff-x");
      },
      { timeout: 6_000 }
    );
    expect(await agent.middleRan("m")).not.toContain("sealed:handoff-x");
    // Once the work is done the job ends, and its wake with it.
    await vi.waitFor(async () => {
      expect(await agent.middlePending("m")).toEqual([]);
    });
  });

  it("does not hold a cancelled facet job's crashes against its replacement", async () => {
    const agent = await root();
    await agent.middlePush("m", "reused", 60_000);
    await agent.middleMarkUnsettled("m", "reused", 3);
    await agent.middleCancel("m", "reused");

    expect(await agent.middleUnsettled("m", "reused")).toBeUndefined();
  });

  it("writes no attempt-count delete for a cancelled facet job that has none", async () => {
    const agent = await root();
    await agent.middlePush("m", "never-driven", 60_000);
    await agent.middleCountKvDeletes("m");
    expect(await agent.middleCancel("m", "never-driven")).toBe(true);
    // A KV delete is billed as a write, and no attempt was ever counted.
    expect(
      (await agent.middleKvDeletes("m")).filter((key) =>
        key.startsWith("cf_agents:facet_unsettled:")
      )
    ).toEqual([]);
  });

  it("keeps two instances of one capability apart in a facet, woken through one root wake", async () => {
    const agent = await root();
    await agent.middlePush("m", "same-id", 0);
    await agent.middleAuditPush("m", "same-id", 0);

    // The root holds one wake for the facet, whatever its instances.
    const wakes = (await agent.rootJobs()).filter((job) =>
      job.id.startsWith("facet:")
    );
    expect(wakes).toHaveLength(1);
    await runDurableObjectAlarm(agent);
    await vi.waitFor(async () => {
      expect((await agent.middleRan("m")).sort()).toEqual([
        "audit:same-id",
        "same-id"
      ]);
    });
  });
});
