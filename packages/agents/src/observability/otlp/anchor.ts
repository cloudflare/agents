/**
 * Native anchor spans: a Workers tracing span with an OTLP span's name,
 * linked to it, so what the runtime records in its body nests under it in
 * the Worker's trace. It ends when its body settles, or with the invocation.
 * No anchor without Workers tracing or span links.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { NativeSpan, NativeTracing } from "../tracing/native";
import { bindSpanToInvocation } from "../tracing/tracer";
import { type AnchorScope, anchorScope } from "./anchor-scope";

/**
 * Runs `body` under an anchor for `agentSpan`. `onError` reports a tracing
 * bug; tracing never throws into the application.
 */
export function anchored<T>(options: {
  readonly runtime: NativeTracing | undefined;
  readonly agentSpan: {
    readonly name: string;
    readonly traceId: string;
    readonly spanId: string;
  };
  readonly onError: (error: unknown) => void;
  readonly body: (anchor: NativeSpan | undefined) => Promise<T>;
}): Promise<T> {
  const { runtime, agentSpan, onError, body } = options;
  const report = (error: unknown) => {
    try {
      onError(error);
    } catch {
      // The host's reporter threw: nothing is left to tell.
    }
  };
  const guard = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      report(error);
    }
  };

  const open = (): Promise<T> => {
    // A phase starts its follow-up work, such as the tool calls a model
    // request asked for, from inside that phase, so the work carries the
    // phase's anchor after it ends. The runtime traces nothing under an ended
    // span: open this anchor where the ended one was opened instead.
    const scope = anchorScope.getStore();
    if (scope?.ended) {
      return scope.outer(open);
    }

    let ran: Promise<T> | undefined;
    try {
      // The active span says whether this request is traced and the runtime
      // links spans. Outside a request there's none, and no anchor.
      const active = runtime?.getActiveSpan();
      if (runtime && active?.isTraced && typeof active.addLink === "function") {
        const outer = AsyncLocalStorage.snapshot();
        const root = scope?.root ?? outer;
        return runtime.startActiveSpan(agentSpan.name, (anchor) => {
          const opened: AnchorScope = { ended: false, outer, root };
          const close = bindSpanToInvocation(anchor);
          guard(() =>
            anchor.addLink?.({
              context: {
                traceId: agentSpan.traceId,
                spanId: agentSpan.spanId,
                traceFlags: 1 // sampled
              }
            })
          );
          ran = anchorScope.run(opened, () => body(anchor));
          const end = () => {
            opened.ended = true;
            guard(close);
          };
          ran.then(end, end);
          return ran;
        });
      }
    } catch (error) {
      // `body` never throws, so this is the runtime's. Tracing never throws
      // into the application: `body` runs unanchored, unless it already ran.
      report(error);
    }
    return ran ?? body(undefined);
  };

  return open();
}
