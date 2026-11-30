/**
 * Shared message builder for reconstructing UIMessage parts from stream chunks.
 *
 * Used by both @cloudflare/ai-chat (server + client) and @cloudflare/think
 * to avoid duplicating the chunk-type switch/case logic.
 *
 * Operates on a mutable parts array for performance (avoids allocating new arrays
 * on every chunk during streaming).
 */

import type { UIMessage } from "ai";

/** The parts array type from UIMessage */
export type MessageParts = UIMessage["parts"];

/** A single part from the UIMessage parts array */
export type MessagePart = MessageParts[number];

/**
 * Parsed chunk data from an AI SDK stream event.
 * This is the JSON-parsed body of a CF_AGENT_USE_CHAT_RESPONSE message,
 * or the `data:` payload of an SSE line.
 */
export type StreamChunkData = {
  type: string;
  id?: string;
  delta?: string;
  text?: string;
  mediaType?: string;
  url?: string;
  sourceId?: string;
  title?: string;
  filename?: string;
  toolCallId?: string;
  toolName?: string;
  input?: unknown;
  inputTextDelta?: string;
  output?: unknown;
  state?: string;
  errorText?: string;
  /** When true, the output is preliminary (may be updated by a later chunk) */
  preliminary?: boolean;
  /** Approval ID for tools with needsApproval */
  approvalId?: string;
  /** Optional framework-specific metadata for the approval request. */
  approvalDescriptor?: unknown;
  providerMetadata?: Record<string, unknown>;
  /** Metadata declared by the tool, carried on tool-input-* chunks */
  toolMetadata?: unknown;
  /** Whether the tool was executed by the provider (e.g. Gemini code execution) */
  providerExecuted?: boolean;
  /** Payload for data-* parts (developer-defined typed JSON) */
  data?: unknown;
  /** When true, data parts are ephemeral and not persisted to message.parts */
  transient?: boolean;
  /** Message ID assigned by the server at stream start */
  messageId?: string;
  /** Per-message metadata attached by start/finish/message-metadata chunks */
  messageMetadata?: unknown;
  /** Content of a `steering-message` chunk: the parts of the user message */
  parts?: unknown;
  [key: string]: unknown;
};

/** Whether a value is a plain (non-array, non-null) object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Coerce a tool part's `input` into a provider-acceptable object.
 *
 * The Anthropic Messages API requires `tool_use.input` to be a JSON **object** —
 * `null`, `undefined`, `""`, a raw string, **or an array** are all rejected with
 * `tool_use.input: Input should be an object` (verified empirically against the
 * live API: `{}` → 200, but `""`, `[]`, and `[{...}]` all → 400). A streamed
 * tool call that finishes with no `input_json_delta` events (the model called
 * the tool with no args), or whose input surfaces as a stringified JSON blob,
 * can persist one of these shapes — and because it lives in durable storage, the
 * session is then wedged across reconnects, redeploys, and DO evictions.
 * Enforcing the invariant at the write boundary (and as a read-side repair
 * backstop) keeps the transcript valid.
 *
 * - A plain (non-array) object is returned untouched (`changed: false`).
 * - A string that parses to a plain object is parsed.
 * - Everything else (`null`, `undefined`, `""`, arrays, primitives, non-object
 *   or unparseable JSON) collapses to `{}`.
 */
export function normalizeToolInput(raw: unknown): {
  input: unknown;
  changed: boolean;
} {
  if (isPlainObject(raw)) return { input: raw, changed: false };
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPlainObject(parsed)) return { input: parsed, changed: true };
    } catch {
      // Unparseable / partial JSON — fall through to the empty-object default.
    }
  }
  return { input: {}, changed: true };
}

/**
 * Raw JSON text accumulated from `tool-input-delta` chunks, keyed by the tool
 * part it belongs to. Kept off the part so a partial string never reaches
 * storage or a client as the tool's `input`.
 */
const rawToolInputText = new WeakMap<MessagePart, string>();

/**
 * Tool parts whose `input` came from deltas (parsed text or an emitter's
 * partial `input`) rather than the tool call, so the canonical input may
 * still replace it.
 */
const provisionalInput = new WeakSet<MessagePart>();

/**
 * Text and reasoning parts still open, by `${type}:${chunk id}`, for each
 * parts array. Deltas and ends go to the part their id opened, as the AI SDK
 * routes them, so parts that overlap do not mix. A part opened before this
 * array saw its start (a resumed stream) falls back to the last part of the
 * type.
 */
const openTextParts = new WeakMap<MessagePart[], Map<string, MessagePart>>();

function openTextPart(
  parts: MessagePart[],
  type: "text" | "reasoning",
  id: unknown
): MessagePart | undefined {
  const byId =
    typeof id === "string"
      ? openTextParts.get(parts)?.get(`${type}:${id}`)
      : undefined;
  return byId ?? findLastPartByType(parts, type);
}

function startTextPart(
  parts: MessagePart[],
  type: "text" | "reasoning",
  chunk: StreamChunkData
): void {
  const part = {
    type,
    text: "",
    state: "streaming",
    ...(chunk.providerMetadata != null
      ? { providerMetadata: chunk.providerMetadata }
      : {})
  } as MessagePart;
  parts.push(part);
  if (typeof chunk.id !== "string") return;
  let open = openTextParts.get(parts);
  if (!open) {
    open = new Map();
    openTextParts.set(parts, open);
  }
  open.set(`${type}:${chunk.id}`, part);
}

function endTextPart(
  parts: MessagePart[],
  type: "text" | "reasoning",
  chunk: StreamChunkData
): void {
  const part = openTextPart(parts, type, chunk.id);
  if (typeof chunk.id === "string") {
    openTextParts.get(parts)?.delete(`${type}:${chunk.id}`);
  }
  if (part && "state" in part) {
    (part as { state: string }).state = "done";
    mergeProviderMetadata(part, chunk.providerMetadata);
  }
}

const APPROVAL_STATES = new Set(["approval-requested", "approval-responded"]);

/**
 * Whether `chunk` is a `tool-input-available` for a tool part that has
 * already reached an approval state. Stream builders apply it server-side
 * (see {@link applyLateToolInput}) but must not forward it: the AI SDK client
 * would move its part back to `input-available` and drop the approval UI.
 */
export function isLateToolInputChunk(
  parts: MessagePart[],
  chunk: StreamChunkData
): boolean {
  if (chunk.type !== "tool-input-available") return false;
  const existing = findToolPartByCallId(parts, chunk.toolCallId);
  if (!existing) return false;
  return APPROVAL_STATES.has(
    (existing as Record<string, unknown>).state as string
  );
}

/**
 * Move what the parser tracks about a tool part (input text from deltas,
 * input rebuilt from them) to the object that replaces it, so a later
 * chunk still treats the new object the same way.
 *
 * @internal
 */
export function transferToolPartMarks(
  from: MessagePart,
  to: MessagePart
): void {
  const raw = rawToolInputText.get(from);
  if (raw !== undefined) {
    rawToolInputText.set(to, raw);
    rawToolInputText.delete(from);
  }
  if (provisionalInput.has(from)) {
    provisionalInput.add(to);
    provisionalInput.delete(from);
  }
}

/**
 * Fill an approval part's input from a `tool-input-available` that arrived
 * after its `tool-approval-request`, without changing the approval state.
 * Only replaces input that is missing or was reconstructed from deltas, so
 * a complete input the user has already seen is never swapped out.
 *
 * @returns `true` when the part's input changed.
 */
export function applyLateToolInput(
  parts: MessagePart[],
  chunk: StreamChunkData
): boolean {
  if (!isLateToolInputChunk(parts, chunk)) return false;
  const part = findToolPartByCallId(parts, chunk.toolCallId)!;
  const p = part as Record<string, unknown>;
  if (p.input !== undefined && !provisionalInput.has(part)) return false;
  p.input = normalizeToolInput(chunk.input).input;
  provisionalInput.delete(part);
  if (chunk.providerExecuted != null) {
    p.providerExecuted = chunk.providerExecuted;
  }
  if (chunk.providerMetadata != null) {
    p.callProviderMetadata = chunk.providerMetadata;
  }
  if (chunk.toolMetadata != null) {
    p.toolMetadata = chunk.toolMetadata;
  }
  if (chunk.title != null) {
    p.title = chunk.title;
  }
  return true;
}

/**
 * The chunks a stream builder forwards and stores for a late
 * `tool-input-available` (see {@link isLateToolInputChunk}) so clients and
 * stream replay see the input without losing the approval: the input chunk,
 * then the part's approval request again. The AI SDK client moves the part
 * to `input-available` on the first and back to `approval-requested` on the
 * second.
 *
 * Returns `[]` unless the part is still awaiting approval: once the user has
 * responded, re-sending the request would reopen it.
 */
export function lateToolInputForwardChunks(
  parts: MessagePart[],
  chunk: StreamChunkData,
  approvalRequest?: StreamChunkData
): StreamChunkData[] {
  if (chunk.type !== "tool-input-available") return [];
  const part = findToolPartByCallId(parts, chunk.toolCallId) as
    | Record<string, unknown>
    | undefined;
  const approval = part?.approval as
    | { id?: string; descriptor?: unknown }
    | undefined;
  if (part?.state !== "approval-requested" || !approval?.id) return [];
  return [
    { ...chunk, input: part.input },
    approvalRequest ?? {
      type: "tool-approval-request",
      approvalId: approval.id,
      toolCallId: chunk.toolCallId,
      ...(approval.descriptor !== undefined && {
        approvalDescriptor: approval.descriptor
      })
    }
  ];
}

/**
 * Applies a stream chunk to a mutable parts array, building up the message
 * incrementally. Returns true if the chunk was handled, false if it was
 * an unrecognized type (caller may handle it with additional logic).
 *
 * Handles all common chunk types that both server and client need:
 * - text-start / text-delta / text-end
 * - reasoning-start / reasoning-delta / reasoning-end
 * - file
 * - source-url / source-document
 * - tool-input-start / tool-input-delta / tool-input-available / tool-input-error
 * - tool-output-available / tool-output-error
 * - step-start (aliased from start-step)
 * - steering-message (a user message added to the run with AI SDK steering)
 * - data-* (developer-defined typed JSON blobs)
 *
 * @param parts - The mutable parts array to update
 * @param chunk - The parsed stream chunk data
 * @returns true if handled, false if the chunk type is not recognized
 */
export function applyChunkToParts(
  parts: MessagePart[],
  chunk: StreamChunkData
): boolean {
  switch (chunk.type) {
    // Provider metadata is kept as the AI SDK keeps it: from the start
    // chunk, then merged from deltas and the end (Anthropic signs a thinking
    // block on reasoning-end; OpenAI names a text item on text-start).
    case "text-start": {
      startTextPart(parts, "text", chunk);
      return true;
    }

    case "text-delta": {
      const lastTextPart = openTextPart(parts, "text", chunk.id);
      if (lastTextPart && lastTextPart.type === "text") {
        (lastTextPart as { text: string }).text += chunk.delta ?? "";
        mergeProviderMetadata(lastTextPart, chunk.providerMetadata);
      } else {
        // No text-start received — create a new text part (stream resumption fallback)
        parts.push({
          type: "text",
          text: chunk.delta ?? "",
          state: "streaming",
          ...(chunk.providerMetadata != null
            ? { providerMetadata: chunk.providerMetadata }
            : {})
        } as MessagePart);
      }
      return true;
    }

    case "text-end": {
      endTextPart(parts, "text", chunk);
      return true;
    }

    case "reasoning-start": {
      startTextPart(parts, "reasoning", chunk);
      return true;
    }

    case "reasoning-delta": {
      const lastReasoningPart = openTextPart(parts, "reasoning", chunk.id);
      if (lastReasoningPart && lastReasoningPart.type === "reasoning") {
        (lastReasoningPart as { text: string }).text += chunk.delta ?? "";
        mergeProviderMetadata(lastReasoningPart, chunk.providerMetadata);
      } else {
        // No reasoning-start received — create a new reasoning part (stream resumption fallback)
        parts.push({
          type: "reasoning",
          text: chunk.delta ?? "",
          state: "streaming",
          ...(chunk.providerMetadata != null
            ? { providerMetadata: chunk.providerMetadata }
            : {})
        } as MessagePart);
      }
      return true;
    }

    case "reasoning-end": {
      endTextPart(parts, "reasoning", chunk);
      return true;
    }

    case "file": {
      parts.push({
        type: "file",
        mediaType: chunk.mediaType,
        url: chunk.url,
        ...(typeof chunk.filename === "string"
          ? { filename: chunk.filename }
          : {}),
        ...(chunk.providerMetadata != null
          ? { providerMetadata: chunk.providerMetadata }
          : {})
      } as MessagePart);
      return true;
    }

    case "source-url": {
      parts.push({
        type: "source-url",
        sourceId: chunk.sourceId,
        url: chunk.url,
        title: chunk.title,
        providerMetadata: chunk.providerMetadata
      } as MessagePart);
      return true;
    }

    case "source-document": {
      parts.push({
        type: "source-document",
        sourceId: chunk.sourceId,
        mediaType: chunk.mediaType,
        title: chunk.title,
        filename: chunk.filename,
        providerMetadata: chunk.providerMetadata
      } as MessagePart);
      return true;
    }

    case "tool-input-start": {
      // Idempotent against an existing tool part with the same toolCallId.
      // Some providers (notably the OpenAI Responses API) replay prior
      // tool calls in continuation streams as a fresh `tool-input-start`
      // → `tool-input-delta` → `tool-input-available` →
      // `tool-output-available` sequence carrying the original toolCallId
      // and original output. Without this guard a replay would push a
      // duplicate part into the streaming message *and* clobber the
      // original part's state when the AI SDK's mutate-in-place
      // `updateToolPart` processes the replay on the client (issue #1404).
      // A model that genuinely wants a fresh tool call always emits a
      // new toolCallId, so an existing match is never a legitimate
      // "start over".
      const existing = findToolPartByCallId(parts, chunk.toolCallId);
      if (existing) {
        return true;
      }
      parts.push({
        type: `tool-${chunk.toolName}`,
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
        state: "input-streaming",
        input: undefined,
        ...(chunk.providerExecuted != null
          ? { providerExecuted: chunk.providerExecuted }
          : {}),
        ...(chunk.providerMetadata != null
          ? { callProviderMetadata: chunk.providerMetadata }
          : {}),
        ...(chunk.toolMetadata != null
          ? { toolMetadata: chunk.toolMetadata }
          : {}),
        ...(chunk.title != null ? { title: chunk.title } : {})
      } as MessagePart);
      return true;
    }

    case "tool-input-delta": {
      // Only mutate input while the tool is still actively input-streaming.
      // Deltas arriving after the tool has already advanced (input-available
      // or any terminal state) are provider replay and must not regress
      // a fully-formed input back to a partial one.
      const toolPart = findToolPartByCallId(parts, chunk.toolCallId);
      if (
        toolPart &&
        (toolPart as Record<string, unknown>).state === "input-streaming"
      ) {
        if (typeof chunk.inputTextDelta === "string") {
          rawToolInputText.set(
            toolPart,
            (rawToolInputText.get(toolPart) ?? "") + chunk.inputTextDelta
          );
        }
        // Older and custom emitters put a parsed partial input on the delta.
        if (chunk.input !== undefined) {
          (toolPart as Record<string, unknown>).input = chunk.input;
          provisionalInput.add(toolPart);
        }
      }
      return true;
    }

    case "tool-input-available": {
      const existing = findToolPartByCallId(parts, chunk.toolCallId);
      if (existing) {
        const p = existing as Record<string, unknown>;
        // Only advance from the streaming-input phase. Once the tool is
        // already at input-available or any terminal state
        // (output-available, output-error, output-denied,
        // approval-requested, approval-responded), this chunk is a
        // provider replay and must not regress state or overwrite a
        // resolved input/output. See the comment on tool-input-start.
        // The one exception is an approval part still missing its canonical
        // input (see `applyLateToolInput`).
        if (p.state === "input-streaming") {
          p.state = "input-available";
          p.input = normalizeToolInput(chunk.input).input;
          if (chunk.providerExecuted != null) {
            p.providerExecuted = chunk.providerExecuted;
          }
          if (chunk.providerMetadata != null) {
            p.callProviderMetadata = chunk.providerMetadata;
          }
          if (chunk.toolMetadata != null) {
            p.toolMetadata = chunk.toolMetadata;
          }
          if (chunk.title != null) {
            p.title = chunk.title;
          }
          rawToolInputText.delete(existing);
          provisionalInput.delete(existing);
        } else {
          applyLateToolInput(parts, chunk);
        }
        return true;
      }
      parts.push({
        type: `tool-${chunk.toolName}`,
        toolCallId: chunk.toolCallId,
        toolName: chunk.toolName,
        state: "input-available",
        input: normalizeToolInput(chunk.input).input,
        ...(chunk.providerExecuted != null
          ? { providerExecuted: chunk.providerExecuted }
          : {}),
        ...(chunk.providerMetadata != null
          ? { callProviderMetadata: chunk.providerMetadata }
          : {}),
        ...(chunk.toolMetadata != null
          ? { toolMetadata: chunk.toolMetadata }
          : {}),
        ...(chunk.title != null ? { title: chunk.title } : {})
      } as MessagePart);
      return true;
    }

    case "tool-input-error": {
      const existing = findToolPartByCallId(parts, chunk.toolCallId);
      if (existing) {
        const p = existing as Record<string, unknown>;
        // First-write-wins: a tool that's already terminal must not be
        // regressed (or re-decided as an error) by a later chunk. A
        // tool-input-error here is either provider replay or a confused
        // upstream — preserve the existing terminal state.
        if (
          p.state === "output-available" ||
          p.state === "output-error" ||
          p.state === "output-denied"
        ) {
          return true;
        }
        p.state = "output-error";
        p.errorText = chunk.errorText;
        p.input = normalizeToolInput(chunk.input).input;
        if (chunk.providerExecuted != null) {
          p.providerExecuted = chunk.providerExecuted;
        }
        if (chunk.providerMetadata != null) {
          p.callProviderMetadata = chunk.providerMetadata;
        }
        if (chunk.toolMetadata != null) {
          p.toolMetadata = chunk.toolMetadata;
        }
      } else {
        parts.push({
          type: `tool-${chunk.toolName}`,
          toolCallId: chunk.toolCallId,
          toolName: chunk.toolName,
          state: "output-error",
          input: normalizeToolInput(chunk.input).input,
          errorText: chunk.errorText,
          ...(chunk.providerExecuted != null
            ? { providerExecuted: chunk.providerExecuted }
            : {}),
          ...(chunk.providerMetadata != null
            ? { callProviderMetadata: chunk.providerMetadata }
            : {}),
          ...(chunk.toolMetadata != null
            ? { toolMetadata: chunk.toolMetadata }
            : {})
        } as MessagePart);
      }
      return true;
    }

    case "tool-approval-request": {
      const toolPart = findToolPartByCallId(parts, chunk.toolCallId);
      if (toolPart) {
        const p = toolPart as Record<string, unknown>;
        // First-write-wins: a continuation can replay the prior tool
        // round-trip and re-emit `tool-approval-request`. Never regress a part
        // the user has already responded to (`approval-responded`) or that has
        // otherwise settled — that would silently discard the approval
        // decision. Matches the guards on the `tool-input-*` /
        // `tool-output-denied` handlers.
        if (
          p.state === "approval-responded" ||
          p.state === "output-available" ||
          p.state === "output-error" ||
          p.state === "output-denied"
        ) {
          return true;
        }
        // The approval request can be the first boundary after the input
        // deltas (no `tool-input-available` yet, or never). The persisted
        // approval snapshot must carry the input the user is approving.
        const rawInput = rawToolInputText.get(toolPart);
        if (p.input === undefined && rawInput !== undefined) {
          p.input = normalizeToolInput(rawInput).input;
          provisionalInput.add(toolPart);
        }
        rawToolInputText.delete(toolPart);
        p.state = "approval-requested";
        p.approval = {
          id: chunk.approvalId,
          ...(chunk.approvalDescriptor !== undefined && {
            descriptor: chunk.approvalDescriptor
          })
        };
      }
      return true;
    }

    case "tool-output-denied": {
      const toolPart = findToolPartByCallId(parts, chunk.toolCallId);
      if (toolPart) {
        const p = toolPart as Record<string, unknown>;
        // First-write-wins: a tool that's already terminal must not be
        // regressed by a later/replayed chunk. Also preserve an
        // `approval-responded` (user-approved) part — a continuation that
        // re-validates the transcript can emit `tool-output-denied` for an
        // approval the SDK deems unneeded (e.g. a tool without
        // `needsApproval`); that must not silently flip a granted approval
        // into a denial.
        if (
          p.state === "output-available" ||
          p.state === "output-error" ||
          p.state === "output-denied" ||
          p.state === "approval-responded"
        ) {
          return true;
        }
        p.state = "output-denied";
      }
      return true;
    }

    case "tool-output-available": {
      const toolPart = findToolPartByCallId(parts, chunk.toolCallId);
      if (toolPart) {
        const p = toolPart as Record<string, unknown>;
        p.state = "output-available";
        p.output = chunk.output;
        // As the AI SDK records it: a final output carries no `preliminary`
        // and clears an earlier one (#2635).
        if (chunk.preliminary === undefined) delete p.preliminary;
        else p.preliminary = chunk.preliminary;
      }
      return true;
    }

    case "tool-output-error": {
      const toolPart = findToolPartByCallId(parts, chunk.toolCallId);
      if (toolPart) {
        const p = toolPart as Record<string, unknown>;
        p.state = "output-error";
        p.errorText = chunk.errorText;
        // The failure is final: progress reported before it no longer
        // marks the call as still running.
        delete p.preliminary;
      }
      return true;
    }

    // Both "step-start" (client convention) and "start-step" (server convention)
    case "step-start":
    case "start-step": {
      parts.push({ type: "step-start" } as MessagePart);
      return true;
    }

    // AI SDK steering (`experimental_steering`) adds a user message to a
    // running generation and emits it as a chunk between steps. It has to be
    // persisted, or the message disappears from the transcript on reload and
    // resume. The id is the steering message id, unique per message, so a
    // replayed chunk never adds it twice.
    case "steering-message": {
      if (
        chunk.id != null &&
        findDataPartByTypeAndId(parts, chunk.type, chunk.id)
      ) {
        return true;
      }
      parts.push({
        type: "steering-message",
        id: chunk.id,
        parts: chunk.parts
      } as unknown as MessagePart);
      return true;
    }

    default: {
      // https://ai-sdk.dev/docs/ai-sdk-ui/streaming-data
      if (chunk.type.startsWith("data-")) {
        // Transient parts are ephemeral — the AI SDK client fires an onData
        // callback instead of adding them to message.parts. On the server we
        // still broadcast them (so connected clients see them in real time)
        // but skip persisting them into the stored message parts.
        if (chunk.transient) {
          return true;
        }

        // Reconciliation: if a part with the same type AND id already exists,
        // update its data in-place instead of appending a duplicate.
        if (chunk.id != null) {
          const existing = findDataPartByTypeAndId(parts, chunk.type, chunk.id);
          if (existing) {
            (existing as Record<string, unknown>).data = chunk.data;
            return true;
          }
        }

        // Append new data parts to the array directly.
        // Note: `chunk.data` should always be provided — if omitted, the
        // persisted part will have `data: undefined` which JSON.stringify
        // drops, so the part will have no `data` field on reload.
        // The cast is needed because UIMessage["parts"] doesn't include
        // data-* types in its union because they're an open extension point.
        parts.push({
          type: chunk.type,
          ...(chunk.id != null && { id: chunk.id }),
          data: chunk.data
        } as MessagePart);
        return true;
      }

      return false;
    }
  }
}

/**
 * Returns true if `chunk` would be a no-op replay against the already-known
 * `parts` — i.e. some upstream is re-emitting events for a tool call that
 * the message has already advanced past.
 *
 * Used by stream broadcasters to suppress re-broadcasting these chunks to
 * connected clients. AI SDK v6's `updateToolPart` mutates an existing tool
 * part in place when a chunk arrives with a matching `toolCallId`, so a
 * replayed `tool-input-start` would clobber an `output-available` part back
 * to `input-streaming` on the client (issue #1404).
 *
 * Only returns true when re-broadcasting would *visibly regress* state on
 * a v6 client. Safe-by-construction chunk types (e.g. `tool-output-available`
 * carrying the same output the part already has) return false.
 *
 * Conditions:
 * - `tool-input-start` for a `toolCallId` that already exists in `parts`.
 * - `tool-input-delta` for a `toolCallId` whose existing part is no longer
 *   `input-streaming`.
 * - `tool-input-available` for a `toolCallId` whose existing part is no
 *   longer `input-streaming` (i.e. has already advanced to `input-available`
 *   or any terminal state).
 * - `tool-output-denied` for a `toolCallId` whose existing part is already
 *   settled (`output-available` / `output-error` / `output-denied`) or
 *   user-approved (`approval-responded`). A continuation that re-validates
 *   the transcript can re-emit a denial for an approval the SDK now deems
 *   unneeded; `applyChunkToParts` already drops it server-side, and this stops
 *   it reaching the client (where the in-place `updateToolPart` would flip the
 *   part to `output-denied`) and the replay buffer. Mirrors the
 *   first-write-wins guard in `applyChunkToParts`.
 * - `tool-approval-request` for a `toolCallId` whose existing part is already
 *   `approval-responded` or settled. A continuation replaying a prior tool
 *   round-trip can re-emit the approval request; left unfiltered it would
 *   revert an already-approved tool back to `approval-requested` on the client
 *   (re-showing Approve/Reject) and replay that regression on reconnect. Same
 *   pattern and rationale as `tool-output-denied`.
 */
export function isReplayChunk(
  parts: MessagePart[],
  chunk: StreamChunkData
): boolean {
  if (
    chunk.type === "tool-output-denied" ||
    chunk.type === "tool-approval-request"
  ) {
    if (!chunk.toolCallId) return false;
    const existing = findToolPartByCallId(parts, chunk.toolCallId);
    if (!existing) return false;
    const state = (existing as Record<string, unknown>).state;
    return (
      state === "output-available" ||
      state === "output-error" ||
      state === "output-denied" ||
      state === "approval-responded"
    );
  }

  if (
    chunk.type !== "tool-input-start" &&
    chunk.type !== "tool-input-delta" &&
    chunk.type !== "tool-input-available"
  ) {
    return false;
  }
  if (!chunk.toolCallId) return false;
  const existing = findToolPartByCallId(parts, chunk.toolCallId);
  if (!existing) return false;
  if (chunk.type === "tool-input-start") return true;
  const state = (existing as Record<string, unknown>).state;
  return state !== "input-streaming";
}

/**
 * Close a text or reasoning part an interruption left `streaming`.
 *
 * A turn that continues a cut-off reply opens text and reasoning parts of
 * its own, after the parts the reply already holds. So its reasoning and
 * its text follow the cut-off text in the order the model wrote them, and
 * the continuation never writes into the old part. An end chunk closes only
 * the newest part of its type, so a part left streaming would otherwise
 * never be closed.
 *
 * Both chat hosts apply this to the parts of the message a continuation
 * extends, before its first chunk.
 *
 * @returns The same part when it is not a streaming text or reasoning part.
 */
export function settleInterruptedPart(part: MessagePart): MessagePart {
  return (part.type === "text" || part.type === "reasoning") &&
    part.state === "streaming"
    ? { ...part, state: "done" as const }
    : part;
}

/**
 * Finds the last part in the array matching the given type.
 * Searches from the end for efficiency (the part we want is usually recent).
 */
function findLastPartByType(
  parts: MessagePart[],
  type: string
): MessagePart | undefined {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].type === type) {
      return parts[i];
    }
  }
  return undefined;
}

/**
 * Finds a tool part by its toolCallId.
 * Searches from the end since the tool part is usually recent.
 */
function findToolPartByCallId(
  parts: MessagePart[],
  toolCallId: string | undefined
): MessagePart | undefined {
  if (!toolCallId) return undefined;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if ("toolCallId" in p && p.toolCallId === toolCallId) {
      return p;
    }
  }
  return undefined;
}

/**
 * Shallow-merges providerMetadata from a chunk onto an existing part.
 * Preserves any metadata already on the part (e.g. from earlier deltas)
 * while adding new keys from the chunk. This is critical for providers
 * like Anthropic that emit the thinking block signature on reasoning-end.
 */
function mergeProviderMetadata(
  part: MessagePart,
  metadata: Record<string, unknown> | undefined
): void {
  if (metadata == null) return;
  const p = part as Record<string, unknown>;
  p.providerMetadata = {
    ...(p.providerMetadata as Record<string, unknown> | undefined),
    ...metadata
  };
}

/**
 * Finds a data part by its type and id for reconciliation.
 * Data parts use type+id as a composite key so when the same combination
 * is seen again, the existing part's data is updated in-place.
 */
function findDataPartByTypeAndId(
  parts: MessagePart[],
  type: string,
  id: string
): MessagePart | undefined {
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p.type === type && "id" in p && (p as { id: string }).id === id) {
      return p;
    }
  }
  return undefined;
}

/**
 * Rebuild the partial text + parts of an interrupted assistant turn from its
 * stored resumable-stream chunks. Replays each chunk body through
 * {@link applyChunkToParts}; malformed bodies are skipped. Shared by
 * `AIChatAgent` and `Think`, which read the chunks from their
 * `ReplyStreams` (`getStreamChunks`) and pass them in.
 *
 * `@internal`
 */
export function getPartialStreamText(chunks: ReadonlyArray<{ body: string }>): {
  text: string;
  parts: MessagePart[];
} {
  const parts: MessagePart[] = [];

  for (const chunk of chunks) {
    try {
      const data = JSON.parse(chunk.body);
      applyChunkToParts(parts, data);
    } catch {
      // Skip malformed chunk bodies
    }
  }

  const text = parts
    .filter(
      (p): p is MessagePart & { type: "text"; text: string } =>
        p.type === "text" && "text" in p
    )
    .map((p) => p.text)
    .join("");

  return { text, parts };
}
