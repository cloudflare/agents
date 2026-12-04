import { Agent, callable } from "../../index.ts";
import {
  alarmIsDue,
  armReleaseAlarm,
  seedReleaseStorage,
  storageShape,
  type ReleaseDump,
  type StorageShape
} from "../helpers/release-storage";
import releasedParentStorage from "../helpers/release-dumps/hub-fthink.json";
import type {
  Connection,
  ConnectionContext,
  StreamingResponse
} from "../../index.ts";

// Test Agent for @callable decorator tests
export class TestCallableAgent extends Agent<
  Cloudflare.Env,
  { value: number }
> {
  initialState = { value: 0 };

  /** How many times `bump()` ran, for the closed-connection tests. */
  #bumps = 0;

  // `?rejectAfterMs=N` stands in for async auth in onConnect: wait N ms,
  // then reject the connection with 4001.
  async onConnect(connection: Connection, ctx: ConnectionContext) {
    const delay = new URL(ctx.request.url).searchParams.get("rejectAfterMs");
    if (delay === null) return;
    await new Promise((resolve) => setTimeout(resolve, Number(delay)));
    connection.close(4001, "Unauthorized");
  }

  // A callable with a side effect, for the closed-connection tests.
  @callable()
  bump(): number {
    this.#bumps += 1;
    this.setState({ value: this.state.value + 1 });
    return this.#bumps;
  }

  /** Durable Object RPC: how many times `bump()` ran. */
  bumpCount(): number {
    return this.#bumps;
  }

  /** Durable Object RPC: the synced state value. */
  stateValue(): number {
    return this.state.value;
  }

  // Served over BOTH wires: natively on the legacy JSON RPC protocol
  // and, via the decorator-fallback target, on the WebSockets
  // capability's Cap'n Web endpoint.
  @callable()
  multiply(a: number, b: number): number {
    return a * b;
  }

  // A result of `mib` MiB, for the frame-limit test.
  @callable()
  huge(mib: number): string {
    return "x".repeat(mib * 1024 * 1024);
  }

  // For client call-timeout tests over the Cap'n Web endpoint.
  @callable()
  slowConfig(): Promise<string> {
    return new Promise<string>((resolve) =>
      setTimeout(() => resolve("done"), 60_000)
    );
  }

  // Basic sync method
  @callable()
  add(a: number, b: number): number {
    return a + b;
  }

  // Which instance served the call, for address-change tests.
  @callable()
  whoAmI(): string {
    return this.name;
  }

  // Async method
  @callable()
  async asyncMethod(delayMs: number): Promise<string> {
    await new Promise((r) => setTimeout(r, delayMs));
    return "done";
  }

  readonly #gates = new Map<string, () => void>();
  readonly #gated = new Map<string, Promise<void>>();

  #gate(key: string): Promise<void> {
    let gate = this.#gated.get(key);
    if (!gate) {
      gate = new Promise<void>((resolve) => this.#gates.set(key, resolve));
      this.#gated.set(key, gate);
    }
    return gate;
  }

  // Async method that returns once the test opens its gate
  @callable()
  async gatedMethod(key: string): Promise<string> {
    await this.#gate(key);
    return key;
  }

  /** Open `gatedMethod`'s gate for `key`. */
  openGateForTest(key: string): void {
    void this.#gate(key);
    this.#gates.get(key)?.();
  }

  // Async method used to verify RPC response delivery tolerates disconnects
  @callable()
  async delayedThrow(delayMs: number): Promise<never> {
    await new Promise((r) => setTimeout(r, delayMs));
    throw new Error("delayed failure");
  }

  // Method that throws an error
  @callable()
  throwError(message: string): never {
    throw new Error(message);
  }

  // Method that never responds — for client-side timeout tests
  @callable()
  async hang(): Promise<string> {
    await new Promise(() => {});
    return "unreachable";
  }

  @callable()
  closeConnectionsForTest(code: number, reason: string): number {
    const connections = Array.from(this.getConnections());
    setTimeout(() => {
      for (const connection of connections) {
        connection.close(code, reason);
      }
    }, 0);
    return connections.length;
  }

  // Void return type
  @callable()
  voidMethod(): void {
    // does nothing, returns undefined
  }

  // Returns null
  @callable()
  returnNull(): null {
    return null;
  }

  // Returns undefined
  @callable()
  returnUndefined(): undefined {
    return undefined;
  }

  // Streaming method - sync
  @callable({ streaming: true })
  streamNumbers(stream: StreamingResponse, count: number) {
    for (let i = 0; i < count; i++) {
      stream.send(i);
    }
    stream.end(count);
  }

  /** What `hugeStream` saw: whether the over-limit chunk was sent. */
  hugeStreamResult: { sent: boolean; closed: boolean } | undefined;

  @callable({ streaming: true })
  hugeStream(stream: StreamingResponse) {
    stream.send("small");
    const sent = stream.send("x".repeat(33 * 1024 * 1024));
    this.hugeStreamResult = { sent, closed: stream.isClosed };
    stream.end("done");
  }

  /** Durable Object RPC: what `hugeStream` saw. */
  getHugeStreamResult() {
    return this.hugeStreamResult;
  }

  // Streaming method - async with delays
  @callable({ streaming: true })
  async streamWithDelay(
    stream: StreamingResponse,
    chunks: string[],
    delayMs: number
  ) {
    for (const chunk of chunks) {
      await new Promise((r) => setTimeout(r, delayMs));
      stream.send(chunk);
    }
    stream.end("complete");
  }

  // Streaming method that throws after sending a chunk
  @callable({ streaming: true })
  streamError(stream: StreamingResponse) {
    stream.send("chunk1");
    throw new Error("Stream failed");
  }

  // Streaming method that uses stream.error() to send error
  @callable({ streaming: true, description: "Sends chunk then graceful error" })
  streamGracefulError(stream: StreamingResponse) {
    stream.send("chunk1");
    stream.error("Graceful error");
  }

  // Streaming method that double-closes (error then end) - should not throw
  @callable({
    streaming: true,
    description: "Tests double-close no-op behavior"
  })
  streamDoubleClose(stream: StreamingResponse) {
    stream.send("chunk1");
    stream.error("First close");
    // These should be no-ops, not throw
    stream.end("ignored");
    stream.send("also ignored");
    stream.error("also ignored");
  }

  // Streaming method that throws before sending any response
  @callable({ streaming: true })
  streamThrowsImmediately(_stream: StreamingResponse) {
    throw new Error("Immediate failure");
  }

  // NOT decorated with @callable - should fail when called via RPC
  privateMethod(): string {
    return "secret";
  }
}

// Base class with @callable methods for testing prototype chain traversal
// PROBE (not for merge): every write the hub issues, in order.
const PROBE: string[] = [];

export class TestParentAgent extends Agent {
  constructor(...args: ConstructorParameters<typeof Agent>) {
    const storage = args[0].storage;
    const sql = storage.sql;
    const exec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const text = query.replace(/\s+/g, " ").trim();
      let cursor: ReturnType<typeof exec>;
      try {
        cursor = exec(query, ...bindings);
      } catch (error) {
        PROBE.push(
          `${"HUB"} FAILED ${text.slice(0, 110)} :: ${String((error as Error).message).slice(0, 70)}`
        );
        throw error;
      }
      if (!/^(SELECT|PRAGMA|WITH)/i.test(text)) {
        const at = PROBE.length;
        PROBE.push(`HUB SQL ${text.slice(0, 120)}`);
        queueMicrotask(() => {
          PROBE[at] += ` [rows written ${cursor.rowsWritten}]`;
        });
      }
      return cursor;
    }) as typeof sql.exec;
    const kv = storage.kv;
    const put = kv.put.bind(kv);
    kv.put = ((key: string, value: unknown) => {
      PROBE.push(`HUB KV put ${key}`);
      return put(key, value as never);
    }) as typeof kv.put;
    const del = kv.delete.bind(kv);
    kv.delete = ((key: string) => {
      PROBE.push(
        `HUB KV delete ${key}${kv.get(key) !== undefined ? "" : " (not there)"}`
      );
      return del(key);
    }) as typeof kv.delete;
    const setAlarm = storage.setAlarm.bind(storage);
    storage.setAlarm = ((...given: Parameters<typeof setAlarm>) => {
      PROBE.push(`HUB ALARM set (+${Number(given[0]) - Date.now()} ms)`);
      return setAlarm(...given);
    }) as typeof storage.setAlarm;
    const deleteAlarm = storage.deleteAlarm.bind(storage);
    storage.deleteAlarm = ((...given: Parameters<typeof deleteAlarm>) => {
      PROBE.push("HUB ALARM delete");
      return deleteAlarm(...given);
    }) as typeof storage.deleteAlarm;
    PROBE.push("--- the hub's constructor");
    super(...args);
  }

  override async alarm(...args: Parameters<Agent["alarm"]>): Promise<void> {
    PROBE.push("--- the hub's alarm() begins");
    await super.alarm(...args);
    PROBE.push("--- the hub's alarm() ends");
  }

  async probeSeedAndEnd(): Promise<void> {
    await seedReleaseStorage(this.ctx, releasedParentStorage as ReleaseDump);
    // As the keyed-fiber room leaves it: the sub-agent's fiber completed,
    // so the hub's index of its sub-agents' fibers is empty, and the
    // dump's open submission item is not there.
    this.ctx.storage.sql.exec("DELETE FROM cf_agents_facet_runs");
    this.ctx.storage.sql.exec(
      "DELETE FROM cf_agents_jobs WHERE capability = 'queue'"
    );
    await this.ctx.storage.sync();
    await armReleaseAlarm(this.ctx, releasedParentStorage as ReleaseDump);
    PROBE.length = 0;
    this.ctx.abort("test: the upgrade");
  }

  async probeRead(): Promise<string[]> {
    PROBE.push("--- the first request is answered");
    await new Promise((resolve) => setTimeout(resolve, 300));
    return [...PROBE];
  }

  /**
   * Replaces this object's storage with what an agents@0.34 Agent that
   * was the parent of a sub-agent left (a dump the release wrote).
   * Returns what the storage is made of then, so a test can see the
   * release's storage is there before the restart.
   */
  async seedReleasedStorageForTest(): Promise<StorageShape> {
    await seedReleaseStorage(this.ctx, releasedParentStorage as ReleaseDump);
    // Written before the isolate ends, as a deploy finds it.
    await this.ctx.storage.sync();
    return storageShape(this.ctx);
  }

  /** Ends the isolate as a deploy does: the next call starts this version. */
  async endIsolateForTest(): Promise<void> {
    // The release's alarm, set in the call that ends the isolate: it
    // fires in the version that starts next, not in this one.
    await armReleaseAlarm(this.ctx, releasedParentStorage as ReleaseDump);
    this.ctx.abort("test: the upgrade");
  }

  /** Whether work is waiting to run: an alarm whose time has come. */
  async workIsWaitingForTest(): Promise<boolean> {
    return alarmIsDue(this.ctx);
  }

  /** What this object's storage is made of. */
  async storageShapeForTest(): Promise<StorageShape> {
    return storageShape(this.ctx);
  }

  @callable({ description: "Parent method from base class" })
  parentMethod(): string {
    return "from parent";
  }

  @callable()
  sharedMethod(): string {
    return "parent implementation";
  }
}

// Child agent that extends TestParentAgent - tests getCallableMethods prototype chain
export class TestChildAgent extends TestParentAgent {
  @callable({ description: "Child method from derived class" })
  childMethod(): string {
    return "from child";
  }

  // Override parent method - child version should be found first
  @callable()
  sharedMethod(): string {
    return "child implementation";
  }

  // Non-callable method for testing introspection
  nonCallableMethod(): string {
    return "not callable";
  }

  // Helper to test getCallableMethods returns parent methods
  getCallableMethodNames(): string[] {
    const methods = this.getCallableMethods();
    return Array.from(methods.keys()).sort();
  }
}
