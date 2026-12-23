/**
 * `agents/observability/pi`: OpenTelemetry GenAI traces of a pi-durable
 * harness, from pi's own telemetry.
 *
 * ```ts
 * import { piTracing } from "agents/observability/pi";
 *
 * const tracing = piTracing({ exporter: env.OTLP });
 * const harness = await Harness.open(
 *   storage,
 *   tracing.instrument({ models, registry }),
 *   context
 * );
 * ```
 *
 * One pi run is one `invoke_agent` span, whichever processes it ran in, with
 * a `chat` span per model request and an `execute_tool` span per tool call.
 * Spans follow the OpenTelemetry GenAI semantic conventions.
 */
import type {
  CommitObservation,
  CommitObserver,
  Extension,
  HarnessOptions,
  HarnessSettings,
  RegistryReader,
  RegistrySnapshot
} from "@earendil-works/pi-durable";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import { nativeTracing } from "../tracing/cloudflare";
import {
  Exporter,
  type OTLPSink,
  type TracingWarning,
  warnToConsole
} from "../otlp/otlp";
import { SCOPE } from "./scope";
import { teeTelemetry } from "./tee";
import {
  type PiRun,
  type PiToolCall,
  type PiToolIdentity,
  type PiTracingContent,
  type PiTracingState,
  Tracer,
  tracerOf
} from "./tracer";

export {
  memoryExporter,
  type ExportedSpan,
  type MemoryExporter,
  type OTLPSink,
  type OTLPTraceRequest,
  type TracingWarning,
  type TracingWarningName
} from "../otlp/otlp";
export type {
  PiRun,
  PiToolCall,
  PiToolIdentity,
  PiTracingContent,
  PiTracingState,
  Recording
} from "./tracer";

/** `piTracing()`'s options. Only `exporter` is required. */
export type PiTracingOptions = PiTracingContent & {
  /**
   * Where spans go: the `otlp` binding (`env.OTLP`), or anything with its
   * `ingest()`, such as `memoryExporter()` in tests.
   */
  readonly exporter: OTLPSink;
  /**
   * `gen_ai.conversation.id` of a run's spans: a string, or a function asked
   * once per run. Default: pi's session ID for the conversation
   * (`ProviderDoc`), which pi makes with the conversation and keeps.
   * Subagents take their root run's.
   */
  readonly conversationId?: string | ((run: PiRun) => string);
  /** `gen_ai.agent.id` of every span, such as a Durable Object's ID. */
  readonly agentId?: string;
  /**
   * `gen_ai.agent.name` of runs. A string names the runs that aren't
   * subagents. A function names any run, asked once per run, when pi first
   * needs its trace context: by then a subagent's `run.parent` is the tool
   * call that started it. Return nothing for the default: the tool's name
   * for a subagent, otherwise `"pi"`.
   *
   * Name kinds of agent, never IDs or customer-chosen titles: backends
   * group by the name, and the conventions require it to have low
   * cardinality.
   */
  readonly agentName?: string | ((run: PiRun) => string | undefined);
  /**
   * Attributes for every span of a run, such as a user or tenant ID, asked
   * once a run in each process, when its first span opens. A subagent's run
   * is asked for itself. Recorded whatever the ladder says, so return IDs,
   * never content. Keys under `gen_ai.` and `pi.` are skipped.
   */
  readonly attributes?: (
    run: PiRun
  ) => Readonly<Record<string, string | number | boolean | undefined>>;
  /**
   * What a tool call is, when pi's name for its tool doesn't say: a tool that
   * runs one of several operations, for example. Asked once per call, and
   * again in a process that resumes the call, unless `state` kept the answer.
   * The answer is recorded whatever the content settings are, so return
   * names, never content.
   */
  readonly identifyTool?: (call: PiToolCall) => PiToolIdentity | undefined;
  /**
   * Where `identifyTool`'s answer is kept until the call's span is written,
   * so a call that a restart interrupts keeps it: a Durable Object's
   * `ctx.storage.kv`. Nothing else is stored. Without it, a call pi ends
   * after a restart without running its hooks has pi's name for its tool, or
   * none. `PiHarness` sets it to its object's storage.
   */
  readonly state?: PiTracingState;
  /**
   * Tracing's own warnings (`export_failed`, `spans_dropped`,
   * `tracing_failed`), with IDs, counts, statuses and an error code, never
   * an error's text. Default: a JSON line on `console.warn`.
   */
  readonly onError?: (warning: TracingWarning) => void;
};

/** `Harness.open()`'s options as `instrument()` returns them. */
export type InstrumentedOptions<O extends HarnessOptions> = Omit<
  O,
  "registry" | "telemetry" | "settings"
> & {
  readonly registry: RegistryReader;
  readonly telemetry: TelemetryContext;
  readonly settings?: HarnessOptions["settings"];
};

export type PiTracing = {
  /**
   * `Harness.open()`'s options with tracing added: its telemetry, beside
   * `options.telemetry` when there is one (both receive pi's spans), and a
   * registry that adds tracing's extension to `options.registry`, which it
   * reads and never changes.
   *
   * The extension reads content through pi's hooks. `settings.extensions`,
   * a harness-wide list of the extensions conversations run, gets it added
   * last. A conversation that selects its own list (`extensions` in its
   * agent state) must list `extension`, or its spans have no content; their
   * timings, usage and status are still recorded. Tracing can't add to a
   * conversation's own list from outside pi.
   */
  instrument<O extends HarnessOptions>(options: O): InstrumentedOptions<O>;
  /**
   * Tracing's telemetry, for wiring tracing by hand rather than through
   * `instrument`: pass it as `Harness.open()`'s `telemetry`. It gives spans
   * their structure, timings, usage and status. To keep a telemetry of your
   * own as well, pass one that forwards pi's calls to both.
   */
  readonly telemetry: TelemetryContext;
  /**
   * Tracing's extension, named `agents.tracing`, for wiring tracing by hand: it
   * records content through pi's hooks. Install it last, so it records
   * requests as they were sent, after your extensions change them, and list
   * it wherever extensions are selected by an explicit list.
   */
  readonly extension: Extension;
  /**
   * Watch a harness's commits, for runs pi ends outside their own spans:
   * its scheduler ends a run whose abort a crash kept cutting off, or whose
   * generation it faults or orphans. Without it, such a run's
   * `invoke_agent` is never written, and the run started for an input that
   * joins another run or is withdrawn is kept, among a bounded number,
   * until it's evicted. Call it on every harness tracing is given to, right
   * after `Harness.open()`; `PiHarness` does. Detaches when the harness
   * closes.
   */
  observe(harness: {
    observeCommits(observer: CommitObserver): CommitObservation;
  }): CommitObservation;
  /**
   * Resolves once every span that has ended has been sent or dropped. Pass
   * it to `waitUntil()`.
   */
  flush(): Promise<void>;
};

/**
 * A registry that reads as `registry` with `extension` installed last. It
 * never installs into `registry`, which `Harness.open()` takes read-only.
 * Each of `registry`'s snapshots maps to one of these, so pi sees a stable
 * snapshot until `registry` publishes another.
 */
function withExtension(
  registry: RegistryReader,
  extension: Extension
): RegistryReader {
  const snapshots = new WeakMap<RegistrySnapshot, RegistrySnapshot>();
  const wrap = (base: RegistrySnapshot): RegistrySnapshot => {
    let installed: readonly Extension[] | undefined;
    return {
      installed: () =>
        (installed ??= [
          ...base.installed().filter((e) => e.name !== extension.name),
          extension
        ]),
      extension: (name) =>
        name === extension.name ? extension : base.extension(name),
      tools: () => base.tools(),
      sections: () => base.sections(),
      tasks: () => base.tasks(),
      task: (name) => base.task(name)
    };
  };
  return {
    snapshot() {
      const base = registry.snapshot();
      let snapshot = snapshots.get(base);
      if (snapshot === undefined) {
        snapshot = wrap(base);
        snapshots.set(base, snapshot);
      }
      return snapshot;
    },
    subscribe: (listener) => registry.subscribe(listener)
  };
}

/** `agentName` as a function: a string names the runs that aren't subagents. */
function agentNamer(
  name: PiTracingOptions["agentName"]
): ((run: PiRun) => string | undefined) | undefined {
  if (typeof name !== "string") return name;
  return (run) => (run.parent ? undefined : name);
}

/**
 * `settings` with `extension` added last to its `extensions`, when it lists
 * them: an explicit list replaces pi's default of every installed
 * extension. pi reads settings at every resolution and allows getters, so
 * this reads through to `settings` rather than copying it.
 */
function withSettingsExtension(
  settings: HarnessOptions["settings"],
  extension: Extension
): HarnessOptions["settings"] {
  if (settings === undefined) return undefined;
  const lists = new WeakMap<readonly Extension[], readonly Extension[]>();
  const withOurs = (list: readonly Extension[]) => {
    let out = lists.get(list);
    if (out === undefined) {
      out = [...list.filter((e) => e.name !== extension.name), extension];
      lists.set(list, out);
    }
    return out;
  };
  const ours = (key: string | symbol, value: unknown) =>
    key === "extensions" && Array.isArray(value) ? withOurs(value) : value;
  // Over an empty target, every read goes to `base`, live: a proxy must
  // answer a frozen property of its target as it is, and this target has
  // none. Its descriptors say they can be removed, as the target lacks them.
  const wrap = (base: HarnessSettings): HarnessSettings =>
    new Proxy<HarnessSettings>(
      {},
      {
        get: (_target, key) => ours(key, Reflect.get(base, key)),
        set: (_target, key, value) => Reflect.set(base, key, value),
        has: (_target, key) => Reflect.has(base, key),
        ownKeys: () => Reflect.ownKeys(base),
        getOwnPropertyDescriptor: (_target, key) => {
          const own = Reflect.getOwnPropertyDescriptor(base, key);
          if (own === undefined) return undefined;
          return "value" in own
            ? { ...own, value: ours(key, own.value), configurable: true }
            : { ...own, configurable: true };
        },
        getPrototypeOf: () => Reflect.getPrototypeOf(base)
      }
    );
  if (typeof settings === "function") {
    return () => {
      const base = settings();
      return base === undefined ? undefined : wrap(base);
    };
  }
  return wrap(settings);
}

/**
 * Tracing for pi-durable harnesses: OpenTelemetry GenAI spans of their
 * runs, model requests and tool calls, sent to `exporter`. One tracing can
 * serve any number of harnesses, over one storage or several.
 *
 * Tracing never throws into pi: every method pi calls and every hook is
 * guarded, and a failure is reported through `onError`.
 */
export function piTracing(options: PiTracingOptions): PiTracing {
  const warn = (warning: TracingWarning) => {
    try {
      (options.onError ?? warnToConsole)(warning);
    } catch {
      // The host's logger threw: nothing is left to tell.
    }
  };
  const exporter = new Exporter({
    sink: options.exporter,
    warn,
    serviceName: "pi",
    scope: SCOPE
  });
  const tracer = new Tracer({
    exporter,
    warn,
    conversationId: options.conversationId,
    agentId: options.agentId,
    agentName: agentNamer(options.agentName),
    attributes: options.attributes,
    content: options.content,
    messages: options.messages,
    systemInstructions: options.systemInstructions,
    tools: options.tools,
    toolCalls: options.toolCalls,
    errors: options.errors,
    runtime: nativeTracing,
    identifyTool: options.identifyTool,
    state: options.state
  });
  const extension = tracer.extension();
  const tracing: PiTracing = {
    instrument: (harnessOptions) => ({
      ...harnessOptions,
      settings: withSettingsExtension(harnessOptions.settings, extension),
      registry: withExtension(harnessOptions.registry, extension),
      telemetry: harnessOptions.telemetry
        ? teeTelemetry(tracer.root, harnessOptions.telemetry)
        : tracer.root
    }),
    telemetry: tracer.root,
    extension,
    observe: (harness) =>
      harness.observeCommits({
        advance: (publication, context) => tracer.commit(publication, context),
        end: () => {}
      }),
    flush: () => exporter.flush()
  };
  tracerOf.set(tracing, tracer);
  return tracing;
}
