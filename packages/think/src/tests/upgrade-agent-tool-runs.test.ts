import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";

/**
 * Upgrade test for a released row (H11, arch's B3): an agent-tool run
 * think@0.24.0 kept in `cf_agent_tool_child_runs`, with its milestones in
 * `cf_agent_tool_milestones`, written as that release wrote them. After a
 * real restart a parent that asks again reads the same run: its result,
 * its last progress and its milestones, in order. Public behaviour only.
 */
describe("Think upgraded over an agent-tool run a release kept", () => {
  it("still reports the finished run, with its progress and its milestones in order", async () => {
    const name = `agent-tool-runs-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkProgressChild.get(env.ThinkProgressChild.idFromName(name));
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkProgressChild, name);
    // Start it once, so the object exists before the release's rows go in.
    expect(await (await agent()).inspectAgentToolRun("none")).toBeNull();
    const now = Date.now();
    await runInDurableObject(stub(), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`
        CREATE TABLE IF NOT EXISTS cf_agent_tool_child_runs (
          run_id TEXT PRIMARY KEY,
          request_id TEXT,
          stream_id TEXT,
          status TEXT NOT NULL,
          summary TEXT,
          output_json TEXT,
          error_message TEXT,
          started_at INTEGER NOT NULL,
          completed_at INTEGER,
          progress_json TEXT,
          last_signal_at INTEGER,
          event_delivery TEXT
        )`);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS cf_agent_tool_milestones (
          run_id TEXT NOT NULL,
          sequence INTEGER NOT NULL,
          name TEXT NOT NULL,
          data_json TEXT,
          at INTEGER NOT NULL,
          PRIMARY KEY (run_id, sequence)
        )`);
      sql.exec(
        `INSERT OR REPLACE INTO cf_agent_tool_child_runs (
           run_id, request_id, stream_id, status, summary, output_json,
           error_message, started_at, completed_at, progress_json,
           last_signal_at, event_delivery
         ) VALUES ('run-024', 'req-024', 'stream-024', 'completed', ?, ?, NULL,
                   ?, ?, ?, ?, NULL)`,
        "done before the upgrade",
        JSON.stringify({ files: 3 }),
        now - 5_000,
        now - 4_000,
        JSON.stringify({ message: "all done", fraction: 1 }),
        now - 4_100
      );
      for (const [sequence, milestone] of ["planned", "built"].entries()) {
        sql.exec(
          `INSERT OR REPLACE INTO cf_agent_tool_milestones
             (run_id, sequence, name, data_json, at)
           VALUES ('run-024', ?, ?, ?, ?)`,
          sequence,
          milestone,
          JSON.stringify({ step: sequence }),
          now - 4_500 + sequence
        );
      }
    });
    await runInDurableObject(stub(), (_instance, state) => {
      try {
        state.abort("upgrade");
      } catch {
        // The abort ends this isolate; the next request starts a new one.
      }
    }).catch(() => undefined);

    expect(await (await agent()).inspectAgentToolRun("run-024")).toMatchObject({
      runId: "run-024",
      status: "completed",
      summary: "done before the upgrade",
      output: { files: 3 },
      progress: { message: "all done", fraction: 1 },
      milestones: [
        { name: "planned", sequence: 0, data: { step: 0 } },
        { name: "built", sequence: 1, data: { step: 1 } }
      ]
    });
  });

  it("still reports every finished run a release kept, however many: none is dropped", async () => {
    const name = `agent-tool-many-${crypto.randomUUID()}`;
    const stub = () =>
      env.ThinkProgressChild.get(env.ThinkProgressChild.idFromName(name));
    // A reset stub stays broken: each call takes a new one.
    const agent = () => getAgentByName(env.ThinkProgressChild, name);
    expect(await (await agent()).inspectAgentToolRun("none")).toBeNull();
    // More than the 16 an earlier build of the upgrade carried.
    const ids = Array.from({ length: 40 }, (_, i) => `many-${i}`);
    const now = Date.now();
    await runInDurableObject(stub(), (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`
        CREATE TABLE IF NOT EXISTS cf_agent_tool_child_runs (
          run_id TEXT PRIMARY KEY,
          request_id TEXT,
          stream_id TEXT,
          status TEXT NOT NULL,
          summary TEXT,
          output_json TEXT,
          error_message TEXT,
          started_at INTEGER NOT NULL,
          completed_at INTEGER,
          progress_json TEXT,
          last_signal_at INTEGER,
          event_delivery TEXT
        )`);
      for (const [i, id] of ids.entries()) {
        sql.exec(
          `INSERT OR REPLACE INTO cf_agent_tool_child_runs (
             run_id, request_id, status, summary, started_at, completed_at
           ) VALUES (?, ?, 'completed', 'old', ?, ?)`,
          id,
          `req-${id}`,
          now - (ids.length - i) * 1000,
          now - (ids.length - i) * 1000
        );
      }
    });
    await runInDurableObject(stub(), (_instance, state) => {
      try {
        state.abort("upgrade");
      } catch {
        // The abort ends this isolate; the next request starts a new one.
      }
    }).catch(() => undefined);

    const found: string[] = [];
    for (const id of ids) {
      // The same loose shape the cases below read a run by.
      const run = (await (
        await agent()
      ).inspectAgentToolRun(id)) as unknown as { status?: string } | null;
      if (run?.status) found.push(id);
    }
    expect(found).toEqual(ids);
  });

  it.each(["task", "fiber", "legacy-fiber"] as const)(
    "settles a run the release was still running, for the parent that asks again (its turn kept as a %s run)",
    async (as) => {
      const name = `agent-tool-open-${crypto.randomUUID()}`;
      // A reset stub stays broken: each call takes a new one.
      const agent = () => getAgentByName(env.ThinkProgressChild, name);
      // Ends the isolate itself, as the deploy does.
      await (
        await agent()
      )
        .leaveReleasedOpenRunForTest("run-live", as)
        .catch(() => {});

      // The parent is not left waiting: the run ends. The harness-backed
      // Think carries the run's turn on and finishes it. On this seed, which
      // leaves no stream behind, the class ends the run as an error.
      type Inspection = { status?: string; summary?: string } | null;
      const inspect = async () =>
        (await (
          await agent()
        ).inspectAgentToolRun("run-live")) as unknown as Inspection;
      await vi.waitFor(
        async () => {
          expect(["completed", "error", "aborted"]).toContain(
            (await inspect())?.status
          );
        },
        { timeout: 10_000, interval: 100 }
      );
      const ended = await inspect();
      expect(ended?.status).toBe("completed");
      if (ended?.status === "completed") {
        expect(ended.summary).toBe("the child's answer");
      }
    },
    20_000
  );
});
