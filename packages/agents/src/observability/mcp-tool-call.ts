/**
 * Describes an MCP `tools/call` on the `execute_tool` span of the tool that
 * makes it, as the OpenTelemetry MCP semantic conventions ask of a client
 * whose tool execution is already traced: attributes on that span, and no
 * span of its own. `cloudflare.mcp.*` holds what the conventions have no
 * attribute for.
 *
 * Nothing here records content: names, hosts, versions, IDs and sizes only.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ProtocolError,
  SdkHttpError,
  UnauthorizedError
} from "@modelcontextprotocol/client";
import { GenAI, MCP, Network, RPC } from "./genai/span-keys";
import { jsonBytes, measureJSON } from "./otlp/sizing";
import { claimToolSpan, setErrorType } from "./tracing/tool-span";
import {
  writeSpanAttributes,
  type AgentSpan,
  type TraceAttributes
} from "./tracing/tracer";

/** The `error.type` of a `CallToolResult` with `isError: true`. */
export const MCP_TOOL_ERROR = "tool_error";

/** What a client connection knows about both ends of it. */
export type MCPConnectionIdentity = {
  /** The server's URL. Its host and port are recorded, for `http(s)` only. */
  readonly url: URL;
  readonly transport: string | undefined;
  /** The protocol version the connection negotiated. */
  readonly protocolVersion: string | undefined;
  /** The transport's MCP session, when it has one. */
  readonly sessionId: string | undefined;
  /** The `clientInfo` sent to the server. */
  readonly client: { readonly name?: string; readonly version?: string };
  /** The `serverInfo` the server answered with. */
  readonly server:
    | { readonly name?: string; readonly version?: string }
    | undefined;
};

/** How a call ended, in `cloudflare.mcp.outcome`. */
export type MCPOutcome =
  | "success"
  | "tool_error"
  | "server_error"
  | "invalid_request"
  | "auth_failed"
  | "cancelled";

/** UTF-16 units of a result's strings that measuring it may copy. */
const RESPONSE_COPY_BUDGET = 64 * 1024;

/** JSON-RPC errors that mean the caller asked for something it can't have. */
const INVALID_REQUEST_CODES: ReadonlySet<number> = new Set([
  -32700, // parse error
  -32600, // invalid request
  -32601, // method not found
  -32602, // invalid params
  -32002 // resource not found
]);

/**
 * Runs `call`, a `tools/call` for `toolName`, describing it on the
 * `execute_tool` span it is made from. Outside one, or for a call after a
 * tool's first, only runs it. Never changes what `call` returns or throws.
 */
export async function describeMcpToolCall<R>(
  toolName: string,
  connection: () => MCPConnectionIdentity | undefined,
  signal: AbortSignal | undefined,
  call: () => Promise<R>
): Promise<R> {
  const span = claimToolSpan();
  if (!span?.isTraced) return call();

  record(span, () => callAttributes(toolName, connection()));
  let result: R;
  try {
    result = await observeRequestId(
      (id) => record(span, () => ({ [RPC.RequestID]: id })),
      call
    );
  } catch (error) {
    record(span, () => failureAttributes(error, signal));
    throw error;
  }
  record(span, () => {
    // The server decides how large this is: past the budget, its strings are
    // counted in place rather than copied into JSON.
    const json = measureJSON(result, RESPONSE_COPY_BUDGET);
    return {
      [MCP.Outcome]: (isErrorResult(result)
        ? "tool_error"
        : "success") satisfies MCPOutcome,
      [MCP.ResponseSize]: json === undefined ? undefined : jsonBytes(json)
    };
  });
  return result;
}

/** Writes attributes that must never fail the call they describe. */
function record(span: AgentSpan, attributes: () => TraceAttributes): void {
  try {
    writeSpanAttributes(span, attributes());
  } catch {
    // The call matters more than its span.
  }
}

function callAttributes(
  toolName: string,
  connection: MCPConnectionIdentity | undefined
): TraceAttributes {
  return {
    [GenAI.ToolType]: "extension",
    [MCP.MethodName]: "tools/call",
    [MCP.ToolName]: toolName,
    ...(connection && {
      [MCP.ProtocolVersion]: connection.protocolVersion,
      [MCP.SessionID]: connection.sessionId,
      [MCP.ClientName]: connection.client.name,
      [MCP.ClientVersion]: connection.client.version,
      [MCP.ServerName]: connection.server?.name,
      [MCP.ServerVersion]: connection.server?.version,
      ...networkAttributes(connection)
    })
  };
}

/** How a server on the network is reached. An RPC server isn't on it. */
function networkAttributes({
  transport,
  url
}: MCPConnectionIdentity): TraceAttributes {
  if (transport === "rpc" || !/^https?:$/.test(url.protocol)) return {};
  return {
    [Network.Transport]: "tcp",
    [Network.ProtocolName]: "http",
    [Network.ServerAddress]: url.hostname,
    [Network.ServerPort]: Number(
      url.port || (url.protocol === "https:" ? 443 : 80)
    )
  };
}

function isErrorResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

/**
 * The outcome of a call that threw. A JSON-RPC error is also recorded as
 * `rpc.status_code`, and as the `error.type` of the span it fails.
 */
function failureAttributes(
  error: unknown,
  signal: AbortSignal | undefined
): TraceAttributes {
  if (
    signal?.aborted ||
    (error instanceof Error && error.name === "AbortError")
  )
    return { [MCP.Outcome]: "cancelled" satisfies MCPOutcome };
  if (
    UnauthorizedError.isInstance(error) ||
    (SdkHttpError.isInstance(error) &&
      (error.status === 401 || error.status === 403))
  )
    return { [MCP.Outcome]: "auth_failed" satisfies MCPOutcome };
  // Only the SDK's own class: other errors have numeric codes too, such as a
  // DOMException's.
  if (ProtocolError.isInstance(error)) {
    const code = String(error.code);
    setErrorType(error, code);
    const outcome: MCPOutcome = INVALID_REQUEST_CODES.has(error.code)
      ? "invalid_request"
      : "server_error";
    return { [MCP.Outcome]: outcome, [RPC.StatusCode]: code };
  }
  return { [MCP.Outcome]: "server_error" satisfies MCPOutcome };
}

// ---------------------------------------------------------- request ID

type RequestIdObserver = { onRequestId?: (id: string) => void };

const requestIdObserver = new AsyncLocalStorage<RequestIdObserver>();

/**
 * Runs `call`, giving `onRequestId` the JSON-RPC ID of the `tools/call` it
 * sends. The SDK client assigns IDs internally: the transport is the first
 * place one can be seen.
 */
function observeRequestId<T>(
  onRequestId: (id: string) => void,
  call: () => T
): T {
  return requestIdObserver.run({ onRequestId }, call);
}

/** Has `transport` report the `tools/call` requests it sends to their spans. */
export function observeToolCallRequests<
  T extends { send(message: never, options?: never): Promise<void> }
>(transport: T): T {
  const send = transport.send.bind(transport) as (
    ...args: unknown[]
  ) => Promise<void>;
  transport.send = ((...args: unknown[]) => {
    const observer = requestIdObserver.getStore();
    const message = args[0] as { method?: unknown; id?: unknown } | undefined;
    if (
      observer?.onRequestId &&
      message?.method === "tools/call" &&
      message.id !== undefined
    ) {
      observer.onRequestId(String(message.id));
      // A retry is a new request; the span keeps the first.
      observer.onRequestId = undefined;
    }
    return send(...args);
  }) as T["send"];
  return transport;
}
