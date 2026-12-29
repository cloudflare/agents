/**
 * The perf probe's direct app: a plain Durable Object with ThinkHarness,
 * WebSockets and ThinkChat on the Lifecycle, with no Think class around
 * them. Its storage is metered from construction, as the other classes are.
 *
 * It is bundled for this repository's build only (worker-main.ts): the
 * latest release has no `ThinkChat`.
 */
import { DurableObject } from "cloudflare:workers";
import { ThinkChat, ThinkHarness } from "agents/harness/think";
import { Lifecycle } from "agents/lifecycle";
import { WebSockets } from "agents/websockets";
import { Meter } from "./meter";
import { fakeModel, streamed } from "./model";
import { measure, rest, tools, type Host } from "./worker";

export class PerfDirect extends DurableObject {
  // First, so every statement of the capabilities below is counted.
  readonly meter = (() => {
    const meter = new Meter();
    meter.install(this.ctx.storage);
    return meter;
  })();
  readonly harness = new ThinkHarness({
    model: fakeModel(),
    system: "perf",
    tools: tools()
  });
  readonly webSockets = new WebSockets();
  readonly chat = new ThinkChat({
    harness: this.harness,
    webSockets: this.webSockets
  });
  readonly lifecycle = Lifecycle.install(this)
    .use(this.harness)
    .use(this.webSockets)
    .use(this.chat);

  host(): Host {
    return { meter: this.meter, ctx: this.ctx };
  }

  /**
   * The turns come from a tab; the driver reads the counts with `noop` and
   * stores a long conversation with `seed`.
   */
  async perf(scenario: string, arg?: unknown, opts?: { reset?: boolean }) {
    if (scenario === "seed") {
      return measure(this.host(), () => this.seed(Number(arg ?? 100)), opts);
    }
    if (scenario !== "noop") throw new Error(`unknown scenario ${scenario}`);
    return measure(this.host(), async () => null, opts);
  }
  /**
   * Store `count` messages after one real turn, by SQL in the shape that
   * turn's own rows have (the harness has no call that appends a message
   * without a turn). The driver restarts the object afterwards, so the
   * harness reads them from storage.
   */
  private async seed(count: number) {
    await this.harness.session().prompt("hi");
    const sql = this.ctx.storage.sql;
    const [last] = sql
      .exec(
        "SELECT session_id, id, seq FROM cf_agents_session_messages ORDER BY seq DESC LIMIT 1"
      )
      .toArray() as { session_id: string; id: string; seq: number }[];
    let seq = last.seq;
    let parent = last.id;
    const rows: [string, number, string, string, string, string][] = [];
    for (let i = 0; i < count; i++) {
      seq++;
      const id = `h-${seq}`;
      const role = i % 2 ? "assistant" : "user";
      const content = JSON.stringify({
        id,
        role,
        parts: [{ type: "text", text: `message ${i} `.repeat(20) }]
      });
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(content)
      );
      const hash = [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      rows.push([id, seq, parent, role, content, hash]);
      parent = id;
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const [id, s, p, role, content, hash] of rows) {
        sql.exec(
          "INSERT INTO cf_agents_session_messages (session_id, id, seq, parent_id, type, role, content, content_chunks, token_estimate, created_at, content_hash) VALUES (?, ?, ?, ?, 'message', ?, ?, 0, 56, ?, ?)",
          last.session_id,
          id,
          s,
          p,
          role,
          content,
          now,
          hash
        );
      }
    });
    return null;
  }

  async perfAbort() {
    await this.ctx.storage.sync();
    this.ctx.abort("perf: reset");
  }
  async perfStreaming() {
    return { streaming: streamed.open > 0 };
  }
  async perfSinceStart() {
    return {
      doId: this.ctx.id.toString(),
      constructedAt: this.meter.constructedAt,
      counts: this.meter.snapshot(),
      top: this.meter.topStatements(),
      ...(await rest(this.host()))
    };
  }
}
