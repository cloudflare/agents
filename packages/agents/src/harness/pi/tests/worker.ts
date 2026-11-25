import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type Message,
  type TranscriptContext
} from "@earendil-works/pi-ai";
import { num, obj, str } from "@earendil-works/pi-schema";
import {
  createRegistry,
  defineSignal,
  defineTask,
  hook,
  SubmissionSettled,
  ToolTask,
  type Extension,
  type TaskId,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "../../../lifecycle";
import { LiveInstances } from "../../../tests/shared/live-instances";
import { setHeartbeatForTests } from "../harness";
import { PiHarness } from "../index";
import { fauxModels, TEST_SETTINGS } from "./faux";
import {
  conversation,
  defaultAgent,
  entryTexts,
  modelRef,
  prompt,
  settle,
  submit,
  transcript,
  type Settled
} from "./helpers";
import { TEST_HEARTBEAT_MS } from "./timing";

const RELEASE_KEY = "test:gate:release";
const GATE_RUNS_KEY = "test:gate:runs";
const HOLD_RUNS_KEY = "test:hold:runs";
const FLAKY_KEY = "test:flaky:failed";

/**
 * A background task that sleeps until `until` with pi's `sleepUntil`, as a
 * reminder due days out would, then completes.
 */
const Reminder = defineTask<
  { until: number },
  { phase: "sleep" } | { phase: "due" },
  null
>({
  name: "test.reminder",
  version: 1,
  initial: () => ({ phase: "sleep" }),
  phases: {
    sleep: async (task, runtime, context) => {
      await runtime.sleepUntil(task.input.until, { phase: "due" }, context);
    },
    due: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: null }
        }),
        context
      );
    }
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context
    );
  }
});

/**
 * Variants of `PiHarnessTestObject`, by the prefix of the object's name, so
 * a variant survives a restart:
 *
 * - `retry:` retries a failed generation once, after two seconds.
 * - `park:` ends a task cut off once (pi's `restartLimit` of 1).
 */
function variantSettings(name: string) {
  if (name.startsWith("retry:")) {
    return { retry: { enabled: true, maxRetries: 1, baseDelayMs: 2_000 } };
  }
  if (name.startsWith("park:")) return { ...TEST_SETTINGS, restartLimit: 1 };
  return TEST_SETTINGS;
}

function textOf(content: Message["content"] | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map((part) =>
      "text" in part && typeof part.text === "string" ? part.text : ""
    )
    .join("");
}

/**
 * The faux model's script, derived from the transcript alone so it gives
 * the same answer after an eviction as before it:
 *
 * - `multiply N` calls `multiply`, `gate` calls `gate`, `gate-unsafe` calls
 *   `gate_unsafe`, `hold` calls `hold`; `flaky` fails once with a retryable
 *   error; anything else is echoed back.
 * - `gate-fail` calls `gate`, then fails with a model error.
 * - `approval` calls `await_approval`, `approval-gate` calls
 *   `approval_then_gate`, `deadline` calls `await_deadline`, and
 *   `subagent:<task>` calls `subagent` with the task.
 * - After a tool result it answers `tool said: <result>`.
 */
/** The answer the `await_approval` tool parks on, delivered by the test. */
const Approval = defineSignal({
  name: "test.approval",
  version: 1,
  schema: obj({ text: str() })
});

/** Where `await_approval` records the task id of its parked call. */
const PARKED_TASK_KEY = "pi-test-parked-task";
/** How many times a parked call's `cancel()` ran. */
const CANCELS_KEY = "pi-test-cancels";
/** How many times the `beforeTool` gate on `multiply 77` ran. */
const GATE_HOOK_RUNS_KEY = "pi-test-gate-hook-runs";

function script(
  context: TranscriptContext,
  storage: DurableObjectStorage
): AssistantMessage {
  // pi places system-prompt changes positionally, so a system message can
  // follow the user's input.
  const messages = context.messages.filter((m) => m.role !== "system");
  const last = messages.at(-1);
  if (last?.role === "toolResult") {
    const asked = messages.filter((m) => m.role === "user").at(-1);
    if (asked && textOf(asked.content) === "gate-fail") {
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "model failed after the gate"
      });
    }
    return fauxAssistantMessage([
      fauxText(
        `${last.isError ? "tool failed" : "tool said"}: ${textOf(last.content)}`
      )
    ]);
  }
  const prompt = last?.role === "user" ? textOf(last.content) : "";
  // `flaky` fails once with a retryable error, then is echoed.
  if (prompt === "flaky" && storage.kv.get(FLAKY_KEY) === undefined) {
    storage.kv.put(FLAKY_KEY, true);
    return fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "overloaded"
    });
  }
  const multiply = /^multiply (\d+)$/.exec(prompt);
  if (multiply) {
    return fauxAssistantMessage(
      [fauxToolCall("multiply", { value: Number(multiply[1]) })],
      { stopReason: "toolUse" }
    );
  }
  if (prompt === "approval") {
    return fauxAssistantMessage([fauxToolCall("await_approval", {})], {
      stopReason: "toolUse"
    });
  }
  if (prompt === "approval-gate") {
    return fauxAssistantMessage([fauxToolCall("approval_then_gate", {})], {
      stopReason: "toolUse"
    });
  }
  if (prompt === "deadline") {
    return fauxAssistantMessage([fauxToolCall("await_deadline", {})], {
      stopReason: "toolUse"
    });
  }
  if (prompt.startsWith("subagent:")) {
    return fauxAssistantMessage(
      [fauxToolCall("subagent", { task: prompt.slice("subagent:".length) })],
      { stopReason: "toolUse" }
    );
  }
  if (prompt === "hold") {
    return fauxAssistantMessage([fauxToolCall("hold", {})], {
      stopReason: "toolUse"
    });
  }
  if (prompt === "gate" || prompt === "gate-fail" || prompt === "gate-unsafe") {
    return fauxAssistantMessage(
      [fauxToolCall(prompt === "gate-unsafe" ? "gate_unsafe" : "gate", {})],
      { stopReason: "toolUse" }
    );
  }
  // `big:` inputs are too long to echo at the faux provider's pace.
  if (prompt.startsWith("big:")) {
    return fauxAssistantMessage([fauxText(`got ${prompt.length}`)]);
  }
  return fauxAssistantMessage([fauxText(`echo: ${prompt}`)]);
}

/** Usage for an imported assistant message, which has none: pi sums it. */

/**
 * The error the next pi storage commit in this isolate fails with, as a lost
 * disk would. Any error a Storage commit throws fails pi's Session for good.
 * PiHarness opens pi's storage itself, so the fault goes on the class.
 */
let commitFault: Error | undefined;
const commit = SqliteStorage.prototype.commit;
SqliteStorage.prototype.commit = function (
  this: SqliteStorage,
  ...args: Parameters<SqliteStorage["commit"]>
) {
  const error = commitFault;
  commitFault = undefined;
  return error ? Promise.reject(error) : commit.apply(this, args);
};

/** Every {@link PiHarnessTestObject} harness, by object name. */
const piHarnessInstances = new LiveInstances();

/**
 * Real Durable Object fixture: a harness over pi-ai's faux provider. It
 * talks to pi directly, as an app does; `./helpers` holds the few calls
 * the tests repeat.
 */
export class PiHarnessTestObject extends DurableObject<Cloudflare.Env> {
  readonly #faux = fauxProvider({
    tokensPerSecond: 200,
    tokenSize: { min: 2, max: 4 }
  });
  readonly registry = createRegistry();
  readonly harness = new PiHarness({
    open: () => {
      this.registry.install(this.#testTools());
      return {
        models: fauxModels(this.#faux.provider),
        registry: this.registry,
        settings: variantSettings(this.ctx.id.name ?? ""),
        conversationCreated: defaultAgent({
          model: modelRef(this.#faux.getModel())
        }),
        onReport: (report) => console.warn("pi report", report)
      };
    }
  });
  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  /** Random per instance, so a test can tell the object was evicted. */
  readonly #instance = crypto.randomUUID();
  #releaseHold: (() => void) | undefined;
  #failWakes = false;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    setHeartbeatForTests(this.harness, TEST_HEARTBEAT_MS);
    this.#faux.setResponses(
      Array.from(
        { length: 200 },
        () => (context: TranscriptContext) => script(context, ctx.storage)
      )
    );
    piHarnessInstances.track(ctx.id.name ?? "", this.harness);
  }

  // ── Conversations, through pi ────────────────────────────────────────────

  async prompt(text: string, session?: number) {
    const response = await prompt(this.harness, text, session);
    return {
      status: response.status,
      reason: response.reason,
      text: response.text,
      messages: entryTexts(response.entries)
    };
  }

  /** Submit; returns pi's submission id. */
  submit(text: string, session?: number): Promise<number> {
    return submit(this.harness, text, { conversationId: session });
  }

  wait(submission: number): Promise<Settled> {
    return settle(this.harness, submission);
  }

  /** `wait()`, given up after `ms`: `"waiting"` if it had not settled. */
  async waitWithin(submission: number, ms: number) {
    const signal = AbortSignal.timeout(ms);
    try {
      return await settle(this.harness, submission, signal);
    } catch (error) {
      if (signal.aborted) return "waiting";
      throw error;
    }
  }

  async messages(session?: number): Promise<string[]> {
    return entryTexts(await transcript(this.harness, session));
  }

  /** How many submissions pi has not settled. */
  async pending(): Promise<number> {
    const pi = await this.harness.pi();
    return (await pi.inspect(BACKGROUND_CONTEXT)).submissions.length;
  }

  /** Abort a session's work, through `admit`: a parked call's cancel() is work. */
  async abort(session?: number): Promise<void> {
    const target = await conversation(this.harness, session);
    await this.harness.admit(() => target.abort(BACKGROUND_CONTEXT));
  }

  async createSession(): Promise<number> {
    const pi = await this.harness.pi();
    const created = await pi.createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT
    );
    return created.id;
  }

  /** Every conversation's id, subagents' included. */
  async sessions(): Promise<number[]> {
    const pi = await this.harness.pi();
    const page = await pi.commit(
      (tx) => tx.scanConversations({}, 100),
      BACKGROUND_CONTEXT
    );
    return page.items.map((record) => record.id);
  }

  /**
   * Deliver the approval the parked call waits for, through `admit`, under
   * `key`: `approval` for the tools, `gate` for the `beforeTool` gate.
   */
  async approve(text: string, key = "approval"): Promise<string> {
    const taskId = (await this.parkedTask()) as TaskId | null;
    if (taskId === null) throw new Error("no parked call");
    return this.harness.admit((pi) =>
      pi.signal(taskId, Approval, key, { text }, BACKGROUND_CONTEXT)
    );
  }

  /**
   * Submit with pi's next storage commit failing with `message`, which fails
   * pi's Session. Returns the error the submit rejected with.
   */
  async submitThroughStorageError(text: string): Promise<string> {
    await this.harness.pi();
    commitFault = new Error("disk gone");
    try {
      await submit(this.harness, text);
      return "submitted";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      commitFault = undefined;
    }
  }

  async dispose(): Promise<void> {
    await this.harness.dispose();
  }

  // ── The wake ─────────────────────────────────────────────────────────────

  async piWake() {
    return (await this.harness.pi()).wake();
  }

  async alarmTime(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /** The harness's pending Lifecycle jobs. */
  wakeJobs(): string[] {
    return this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM cf_agents_jobs WHERE capability = 'pi-harness'"
      )
      .toArray()
      .map((row) => row.id);
  }

  /** When the harness's wake job is due, while it has one. */
  wakeJobTime(): number | null {
    return (
      this.ctx.storage.sql
        .exec<{ time: number }>(
          "SELECT time FROM cf_agents_jobs WHERE id = 'pi-wake'"
        )
        .toArray()[0]?.time ?? null
    );
  }

  /** Leave a per-session wake job as a version before Pi 1.4 did, due now. */
  async addLegacyWakeJob(): Promise<void> {
    // A first prompt creates the jobs table.
    await prompt(this.harness, "hello");
    this.ctx.storage.sql.exec(
      `INSERT INTO cf_agents_jobs (id, capability, fn, time, payload, singleflight, recovery_loop)
       VALUES ('pi-wake:1', 'pi-harness', 'wake', ?, '{"session":"1"}', 1, 1)`,
      Date.now()
    );
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Make the wake job due now, creating it if it is gone. */
  async wakeJobDueNow(): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO cf_agents_jobs (id, capability, fn, time, singleflight, recovery_loop)
       VALUES ('pi-wake', 'pi-harness', 'wake', ?, 0, 1)
       ON CONFLICT(id) DO UPDATE SET time = excluded.time, running = 0`,
      Date.now()
    );
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** Make every wake dispatch fail, as a broken pi would. */
  async failWakes(fail: boolean): Promise<void> {
    const pi = await this.harness.pi();
    this.#failWakes = fail;
    if (!Object.hasOwn(pi, "resume")) {
      const resume = pi.resume.bind(pi);
      pi.resume = () => {
        if (this.#failWakes) throw new Error("pi is unavailable");
        resume();
      };
    }
  }

  /** Start a background reminder in the root session that sleeps until `until`. */
  async remindAt(until: number): Promise<void> {
    const root = await conversation(this.harness);
    await this.harness.admit(async (pi) => {
      await root.commit(
        (tx) =>
          tx.createTask(
            Reminder,
            { until },
            { ownership: { kind: "conversation" }, background: true }
          ),
        BACKGROUND_CONTEXT
      );
      pi.resume();
    });
  }

  /** How many reminder tasks are still live. */
  async liveReminders(): Promise<number> {
    const pi = await this.harness.pi();
    const inspection = await pi.inspect(BACKGROUND_CONTEXT);
    return inspection.tasks.filter(
      ({ record }) => record.kind === Reminder.definition.name
    ).length;
  }

  countLiveHarnesses(): Promise<number> {
    return piHarnessInstances.countAfterGC(this.ctx.id.name ?? "");
  }

  instance(): string {
    return this.#instance;
  }

  // ── The test tools' state ────────────────────────────────────────────────

  async gateStarted(runs: number): Promise<number> {
    return this.#toolStarted("gate", GATE_RUNS_KEY, runs);
  }

  async release(): Promise<void> {
    await this.ctx.storage.put(RELEASE_KEY, true);
  }

  async gateRuns(): Promise<number> {
    return (await this.ctx.storage.get<number>(GATE_RUNS_KEY)) ?? 0;
  }

  async holdStarted(runs: number): Promise<number> {
    return this.#toolStarted("hold", HOLD_RUNS_KEY, runs);
  }

  async holdRuns(): Promise<number> {
    return (await this.ctx.storage.get<number>(HOLD_RUNS_KEY)) ?? 0;
  }

  /** Release this instance's hold tool, if it is running here. */
  releaseHold(): boolean {
    const release = this.#releaseHold;
    release?.();
    return release !== undefined;
  }

  async parkedTask(): Promise<number | null> {
    return (await this.ctx.storage.get<number>(PARKED_TASK_KEY)) ?? null;
  }

  async cancels(): Promise<number> {
    return (await this.ctx.storage.get<number>(CANCELS_KEY)) ?? 0;
  }

  async gateHookRuns(): Promise<number> {
    return (await this.ctx.storage.get<number>(GATE_HOOK_RUNS_KEY)) ?? 0;
  }

  async #toolStarted(
    tool: string,
    runsKey: string,
    runs: number
  ): Promise<number> {
    for (let i = 0; i < 200; i++) {
      const count = (await this.ctx.storage.get<number>(runsKey)) ?? 0;
      if (count >= runs) return count;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`The ${tool} tool never started`);
  }

  /** The fixture's tools and preamble, as one pi extension. */
  #testTools(): Extension {
    const storage = this.ctx.storage;
    // Waits on an in-memory promise and does no I/O, like a tool waiting
    // for an approval. Only something else in flight keeps the object
    // alive while it waits.
    const holdTool = (): ToolRegistration<typeof NoParameters> => ({
      name: "hold",
      description: "Wait in memory until the test releases it.",
      parameters: NoParameters,
      replay: "safe",
      execute: async () => {
        const runs = ((await storage.get<number>(HOLD_RUNS_KEY)) ?? 0) + 1;
        await storage.put(HOLD_RUNS_KEY, runs);
        await new Promise<void>((resolve) => {
          this.#releaseHold = resolve;
        });
        return { output: [{ type: "text", text: `held after ${runs} runs` }] };
      }
    });
    const gate = (
      name: string,
      replay: "safe" | "unsafe"
    ): ToolRegistration<typeof NoParameters> => ({
      name,
      description: "Wait until the test releases it.",
      parameters: NoParameters,
      replay,
      async execute(_args, api, context) {
        const runs = ((await storage.get<number>(GATE_RUNS_KEY)) ?? 0) + 1;
        await storage.put(GATE_RUNS_KEY, runs);
        api.output(`run ${runs}\n`);
        while (!(await storage.get<boolean>(RELEASE_KEY))) {
          context.abortSignal?.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return {
          output: [{ type: "text", text: `released after ${runs} runs` }]
        };
      }
    });
    // Parks on the Approval signal instead of returning, holding no
    // invocation, and runs again with the answer once it is delivered.
    const awaitApproval: ToolRegistration<typeof NoParameters> = {
      name: "await_approval",
      description: "Wait for a person's approval.",
      parameters: NoParameters,
      replay: "safe",
      async execute(_args, api, context) {
        const answer = await api.readSignal(Approval, "approval", context);
        if (answer?.kind === "value") {
          return { output: [{ type: "text", text: answer.value.text }] };
        }
        await storage.put(PARKED_TASK_KEY, api.taskId);
        return { kind: "sleep", signals: [Approval.key("approval")] };
      }
    };
    // Waits for approval, then for the gate: a call woken by a signal that
    // is still running when the object dies. Counts its cancels.
    const approvalThenGate: ToolRegistration<typeof NoParameters> = {
      name: "approval_then_gate",
      description: "Wait for approval, then until the test releases it.",
      parameters: NoParameters,
      replay: "safe",
      async execute(_args, api, context) {
        const answer = await api.readSignal(Approval, "approval", context);
        if (answer?.kind !== "value") {
          await storage.put(PARKED_TASK_KEY, api.taskId);
          return { kind: "sleep", signals: [Approval.key("approval")] };
        }
        const runs = ((await storage.get<number>(GATE_RUNS_KEY)) ?? 0) + 1;
        await storage.put(GATE_RUNS_KEY, runs);
        while (!(await storage.get<boolean>(RELEASE_KEY))) {
          context.abortSignal?.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return {
          output: [
            { type: "text", text: `${answer.value.text} after ${runs} runs` }
          ]
        };
      },
      async cancel() {
        await storage.put(
          CANCELS_KEY,
          ((await storage.get<number>(CANCELS_KEY)) ?? 0) + 1
        );
      }
    };
    // Waits for approval for at most 1.5 s.
    const awaitDeadline: ToolRegistration<typeof NoParameters> = {
      name: "await_deadline",
      description: "Wait for approval, at most 1.5 s.",
      parameters: NoParameters,
      replay: "safe",
      async execute(_args, api) {
        if (api.wake !== undefined) {
          return {
            output: [{ type: "text", text: `woke ${api.wake.reason}` }]
          };
        }
        await storage.put(PARKED_TASK_KEY, api.taskId);
        return {
          kind: "sleep",
          until: api.now() + 1_500,
          signals: [Approval.key("approval")]
        };
      }
    };
    // Pi's subagent pattern, as the docs show it: a child owned by the
    // call, a submission that notifies the call when it settles, and the
    // child's answer as the result.
    const subagent: ToolRegistration<typeof SubagentParameters> = {
      name: "subagent",
      description: "Delegate a task to a subagent and get its answer back.",
      parameters: SubagentParameters,
      replay: "safe",
      async execute({ task }, api, context) {
        const state = await api.readSignal(
          SubmissionSettled,
          "answered",
          context
        );
        if (state?.kind === "value") {
          const settled = state.value;
          if (settled.status !== "done" || settled.type === "write") {
            return {
              output: [{ type: "text", text: `Subagent ${settled.status}` }],
              isError: true
            };
          }
          const answer = await api.commit(
            (tx) => tx.entry(settled.answer),
            context
          );
          return {
            output: [
              { type: "text", text: textOf(answer?.model?.[0]?.content) }
            ]
          };
        }
        const child = await api.commit(async (tx) => {
          const existing = (
            await tx.scanConversations({ ownerTaskId: api.taskId }, 1)
          ).items[0];
          if (existing !== undefined) return existing.id;
          const created = await tx.createConversation({
            ownership: { kind: "task", taskId: api.taskId }
          });
          return created.id;
        }, context);
        const handle = await api.conversation(child, context);
        await handle?.submit(
          {
            type: "input",
            content: task,
            requestId: `subagent:${api.taskId}`,
            notify: { taskId: api.taskId, key: "answered" }
          },
          context
        );
        await storage.put(PARKED_TASK_KEY, api.taskId);
        return { kind: "sleep", signals: [SubmissionSettled.key("answered")] };
      }
    };
    // Holds `multiply 77` until the test delivers the `gate` signal.
    const multiplyGate = hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        if (call.name !== "multiply" || call.arguments.value !== 77) {
          return undefined;
        }
        await storage.put(
          GATE_HOOK_RUNS_KEY,
          ((await storage.get<number>(GATE_HOOK_RUNS_KEY)) ?? 0) + 1
        );
        if ((await api.readSignal(Approval, "gate", context)) !== undefined) {
          return undefined;
        }
        await storage.put(PARKED_TASK_KEY, api.taskId);
        return { sleep: { signals: [Approval.key("gate")] } };
      }
    });
    return {
      name: "test-tools",
      hooks: [multiplyGate],
      sections: [
        {
          key: "preamble",
          render: () => "Use the supplied test tools.",
          tag: false
        }
      ],
      tasks: [Reminder],
      tools: [
        holdTool(),
        multiplyTool(),
        gate("gate", "safe"),
        gate("gate_unsafe", "unsafe"),
        awaitApproval,
        approvalThenGate,
        awaitDeadline,
        subagent
      ]
    };
  }
}

const NoParameters = obj({});
const MultiplyParameters = obj({ value: num() });
const SubagentParameters = obj({ task: str() });

/** Multiplies by three: no gating, no storage. */
function multiplyTool(): ToolRegistration<typeof MultiplyParameters> {
  return {
    name: "multiply",
    description: "Multiply by three.",
    parameters: MultiplyParameters,
    replay: "safe",
    async execute({ value }) {
      return {
        output: [{ type: "text", text: String(value * 3) }],
        details: { result: value * 3 }
      };
    }
  };
}

/** A bare object whose SQLite database the storage conformance suite uses. */
export class PiStoreTestObject extends DurableObject<Cloudflare.Env> {}

export { PiBrowserTestObject } from "./browser-fixture";
export { PiWebTestObject } from "./web-fixture";
export { CodemodeRuntime } from "@cloudflare/codemode";
export {
  PiFactoryTestObject,
  PiFlakyFactoryTestObject
} from "./factory-fixture";
export { PiWireTestObject } from "./wire-fixture";

export default { fetch: () => new Response("Not found", { status: 404 }) };
