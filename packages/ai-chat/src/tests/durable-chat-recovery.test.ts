import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "agents";
import { subscribe } from "agents/observability";
import type { UIMessage as ChatMessage } from "ai";
import { connectChatWS, socketBarrier } from "./test-utils";
import { MessageType } from "../types";

/** Every frame `ws` receives from now on, parsed. */
function seenFrames(ws: WebSocket): unknown[] {
  const frames: unknown[] = [];
  ws.addEventListener("message", (e) => {
    frames.push(JSON.parse(e.data as string));
  });
  return frames;
}

interface ChatRecoveryTestStub {
  sealCutOffTurnForTest(requestId: string): Promise<{
    exhausted: string[];
    run: string | null;
    responses: Array<{ requestId: string; status: string; parts: number }>;
  }>;
  setRecoveryOverride(options: {
    persist?: boolean;
    continue?: boolean;
  }): Promise<void>;
  getRecoveryContexts(): Promise<unknown[]>;
  getPersistedMessages(): Promise<unknown[]>;
  getPartialText(streamId?: string): Promise<unknown>;
  getOnChatMessageCallCount(): Promise<number>;
  waitForIdleForTest(): Promise<void>;
  triggerInterruptedStreamCheck(): Promise<void>;
  insertInterruptedStream(
    streamId: string,
    requestId: string,
    chunks: Array<{ body: string; index: number }>,
    ageMs?: number,
    metadata?: { messageId?: string; continuation?: boolean }
  ): Promise<void>;
  insertInterruptedFiber(name: string, snapshot?: unknown): Promise<void>;
  insertInterruptedLaneTurn(
    requestId: string,
    began: boolean,
    stash?: unknown
  ): Promise<void>;
  getActiveFibers(): Promise<Array<{ id: string; name: string }>>;
  openChatTurnRunsForTest(): Promise<number>;
  armHeldFailingTurnForTest(message: string): Promise<void>;
  armFailingReaderTurnForTest(
    message: string,
    prelude: "partial"
  ): Promise<void>;
  insertLegacyChatFiberForTest(
    requestId: string,
    snapshot?: unknown
  ): Promise<void>;
  triggerFiberRecovery(): Promise<void>;
  persistMessages(messages: unknown[]): Promise<void>;
  runRecoveryRetryForTest(options?: {
    targetUserId?: string;
    lastBody?: Record<string, unknown>;
  }): Promise<void>;
  runScheduledRecoveryRetryForTest(): Promise<void>;
  runScheduledRecoveryContinueForTest(): Promise<void>;
  setRequestContextForTest(
    body?: Record<string, unknown>,
    clientTools?: Array<{ name: string; description?: string }>
  ): Promise<void>;
  getOnChatMessageBodies(): Promise<Array<Record<string, unknown> | undefined>>;
  recordModelRequestsForTest(rejectPrefill?: boolean): Promise<void>;
  callContinueLastTurn(
    body?: Record<string, unknown>
  ): Promise<{ requestId: string; status: string }>;
  getModelRequests(): Promise<string[][]>;
  getMessageIdsAfterCalls(): Promise<string[][]>;
  getOnChatMessageClientTools(): Promise<
    Array<Array<{ name: string; description?: string }> | undefined>
  >;
  getScheduleCountForCallback(callback: string): Promise<number>;
  testRecoveryDispatchHandoffForTest(options: {
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry";
    phase: "before" | "after";
  }): Promise<{ threw: boolean; tasks: number; schedules: number }>;
  getRunFiberCountForTest(): Promise<number>;
  setSimulateSupersededIsolateForTest(value: boolean): Promise<void>;
  setSimulateTransientErrorForTest(message: string | null): Promise<void>;
  getSupersededThrowsForTest(): Promise<number>;
  testStableTimeoutSealTransientDefer(input: {
    transientMessage: string;
    terminalMessage: string;
  }): Promise<{
    firstThrew: boolean;
    incidentStatusAfterFirst: string | undefined;
    secondThrew: boolean;
    incidentStatusAfterSecond: string | undefined;
    terminalBroadcast: string | undefined;
    exhaustedReasons: string[];
  }>;
  testStableTimeoutIncidentReadBestEffort(input: {
    transientMessage: string;
    terminalMessage: string;
  }): Promise<{
    threw: boolean;
    terminalBroadcast: string | undefined;
    exhaustedReasons: string[];
    incidentStatus: string | undefined;
  }>;
  testStableTimeoutSealWriteBestEffort(input: {
    transientMessage: string;
    terminalMessage: string;
  }): Promise<{
    threw: boolean;
    terminalBroadcast: string | undefined;
    exhaustedReasons: string[];
    incidentStatus: string | undefined;
  }>;
  setChatRecoveryConfigForTest(config: {
    maxAttempts?: number;
    terminalMessage?: string;
    maxRecoveryWork?: number;
    noProgressTimeoutMs?: number;
  }): Promise<void>;
  getChatRecoveryIncidentsForTest(): Promise<unknown[]>;
  holdNextTurnForTest(): Promise<void>;
  abortAllRequestsForTest(): Promise<void>;
  isTurnHeldForTest(): Promise<boolean>;
  releaseHeldTurnForTest(): Promise<void>;
  beginIncidentForTest(input: {
    requestId: string;
    recoveryRootRequestId?: string | null;
    latestUserMessageId?: string | null;
    recoveryKind: "retry" | "continue";
    nowMs?: number;
  }): Promise<{
    incidentId: string;
    attempt: number;
    exhausted: boolean;
    reason?: string;
  }>;
  probeProgressReconnectImmunityForTest(): Promise<{
    start: number;
    afterFlush: number;
    afterPersist: number;
  }>;
  updateIncidentForTest(
    incidentId: string,
    status: string,
    reason?: string
  ): Promise<void>;
  seedIncidentForTest(incident: {
    incidentId: string;
    requestId: string;
    recoveryKind: "retry" | "continue";
    attempt: number;
    maxAttempts: number;
    status: string;
    firstSeenAt: number;
    lastAttemptAt: number;
    lastProgressAt?: number;
    progress?: number;
    workBaseline?: number;
    interruptedAttempts?: number;
    recoveryRootRequestId?: string;
    scheduleCount?: number;
    scheduled?: {
      callback: "_chatRecoveryContinue" | "_chatRecoveryRetry";
      targetMessageId?: string;
    };
  }): Promise<void>;
  setRequestContextForTest(
    body: Record<string, unknown> | undefined,
    clientTools: Array<{ name: string }>
  ): Promise<void>;
  persistPendingToolCallForTest(
    messageId: string,
    toolName: string,
    options?: { cutOff?: boolean }
  ): Promise<void>;
  runChatRecoveryContinueDirectForTest(
    data: Record<string, unknown>
  ): Promise<void>;
  runChatRecoveryRetryDirectForTest(
    data: Record<string, unknown>
  ): Promise<void>;
  seedReleasedRecoveryRunForTest(
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry",
    data: Record<string, unknown>,
    delaySeconds: number
  ): Promise<void>;
  openReleasedRecoveryRunsForTest(): Promise<number>;
  startAttemptRunForTest(
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry",
    data: Record<string, unknown>,
    delaySeconds: number
  ): Promise<void>;
  preScheduleRecoveryContinueForTest(
    data: Record<string, unknown>
  ): Promise<void>;
  preScheduleRecoveryRetryForTest(data: Record<string, unknown>): Promise<void>;
  getIncidentForTest(incidentId: string): Promise<{
    attempt: number;
    status: string;
    reason?: string;
  } | null>;
  getChatRecoveringForTest(): Promise<{ requestId?: string } | null>;
  isChatResponseDrainIdleForTest(): Promise<boolean>;
  driveSuccessfulTurnForTest(): Promise<
    "completed" | "error" | "aborted" | "skipped"
  >;
  driveAbortedTurnForTest(when?: "before" | "after-store"): Promise<{
    status: "completed" | "error" | "aborted" | "skipped";
    userTexts: string[];
    chatCalls: number;
  }>;
  driveFailingRecoveryAttemptForTest(
    message: string
  ): Promise<"completed" | "error" | "aborted" | "skipped">;
  driveFailingFirstCallForTest(
    message: string
  ): Promise<"completed" | "error" | "aborted" | "skipped">;
  driveErroredTurnForTest(
    message: string
  ): Promise<"completed" | "error" | "aborted" | "skipped">;
  setChatStreamStallTimeoutForTest(ms: number): Promise<void>;
  stopWhileStallRoutedForTest(): Promise<{
    outcomes: string[];
    streamOpen: boolean;
    status: string;
  }>;
  driveStallingTurnForTest(options?: {
    timeoutMs?: number;
    hangTurns?: number;
  }): Promise<"completed" | "error" | "aborted" | "skipped">;
  driveStreamTextProviderErrorForTest(
    statusCode: number,
    rethrow: boolean
  ): Promise<string>;
  driveFailingReaderTurnForTest(
    message: string,
    turns?: number,
    options?: {
      prelude?: "partial" | "approval" | "server-tool" | "start-only" | "none";
      priorAssistant?: boolean;
      responseHeaders?: Record<string, string>;
      statusCode?: number;
    }
  ): Promise<"completed" | "error" | "aborted" | "skipped">;
  endRecoveryBackoffsForTest(): Promise<number>;
  getFailingReaderCallsForTest(): Promise<number>;
  startFailingReaderTurnForTest(
    message: string,
    turns: number,
    options?: {
      responseHeaders?: Record<string, string>;
      waitsAtLeastMs?: number;
    }
  ): Promise<string>;
  startedFailingTurnStatusForTest(): Promise<string>;
  endedRequestIdsForTest(): Promise<string[]>;
  resetHoldingNextTurnForTest(): Promise<void>;
  answerRecoveryAcrossResetsForTest(answer: {
    continue?: boolean;
    persist?: boolean;
  }): Promise<void>;
  endedResponsesForTest(): Promise<
    Array<{ requestId: string; status: string; parts: number }>
  >;
  leaveReleasedLastTerminalForTest(record: {
    requestId: string;
    body: string;
  }): Promise<void>;
  hasReleasedLastTerminalForTest(): Promise<boolean>;
  endRetryWaitsForTest(): Promise<number>;
  openChatLaneRunsForTest(): Promise<number>;
  setStashData(data: unknown): Promise<void>;
  trackRecoveryTaskKeysForTest(): Promise<void>;
  failNextIncidentBeginForTest(): Promise<void>;
  runRecoveryCallbackForTest(
    callback: "_chatRecoveryContinue" | "_chatRecoveryRetry",
    data: Record<string, unknown>
  ): Promise<void>;
}

async function getTestAgent(room: string): Promise<ChatRecoveryTestStub> {
  const stub = await getAgentByName(env.ChatRecoveryTestAgent, room);
  return stub as unknown as ChatRecoveryTestStub;
}

/**
 * A failure whose recovery waits a minute before it runs: the provider's
 * `retry-after` is believed. A test that acts during a recovery's backoff
 * uses it so the backoff cannot end by itself, and ends it with
 * `endRecoveryBackoffsForTest()` when the recovery is to run.
 */
const HELD_BACKOFF = { responseHeaders: { "retry-after": "60" } };

describe("onChatRecovery", () => {
  function makeChunks(
    texts: string[],
    messageId?: string
  ): Array<{ body: string; index: number }> {
    const chunks: Array<{ body: string; index: number }> = [];
    let i = 0;
    if (messageId) {
      chunks.push({
        body: JSON.stringify({ type: "start", messageId }),
        index: i++
      });
    }
    chunks.push({ body: JSON.stringify({ type: "text-start" }), index: i++ });
    for (const text of texts) {
      chunks.push({
        body: JSON.stringify({ type: "text-delta", delta: text }),
        index: i++
      });
    }
    return chunks;
  }

  it("answers after a platform transient before the model call, within a minute", async () => {
    const agentStub = await getTestAgent(`transient-${crypto.randomUUID()}`);
    const turn = await (
      agentStub as unknown as {
        turnAfterPlatformTransientForTest(): Promise<{
          retryInMs: number | null;
          alarmInMs: number | null;
          claimed: boolean;
          reply: boolean;
        }>;
      }
    ).turnAfterPlatformTransientForTest();
    // The run is tried again after a short backoff, not at its claim
    // deadline (minutes away), and the reply arrives when it is.
    expect(turn.claimed).toBe(false);
    expect(turn.retryInMs).toBeGreaterThanOrEqual(0);
    expect(turn.retryInMs).toBeLessThan(60_000);
    // The object's alarm is set to wake it by then, with nothing moved by
    // the test.
    expect(turn.alarmInMs).not.toBeNull();
    expect(turn.alarmInMs).toBeLessThanOrEqual(turn.retryInMs ?? 0);
    expect(turn.reply).toBe(true);
  }, 30_000);

  it("should fire onChatRecovery for an orphaned stream", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    // Disable continuation for this test (just check the hook fires)
    await agentStub.setRecoveryOverride({ continue: false });

    await agentStub.insertInterruptedStream(
      "stream-1",
      "req-1",
      makeChunks(["Hello ", "world"])
    );
    await agentStub.triggerInterruptedStreamCheck();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      streamId: string;
      requestId: string;
      partialText: string;
    }>;

    expect(contexts).toHaveLength(1);
    expect(contexts[0].streamId).toBe("stream-1");
    expect(contexts[0].requestId).toBe("req-1");
    expect(contexts[0].partialText).toBe("Hello world");
  });

  it("should fire onChatRecovery for stale streams (>5min)", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    const ageMs = 10 * 60 * 1000;
    await agentStub.insertInterruptedStream(
      "stream-stale",
      "req-stale",
      makeChunks(["Stale content"]),
      ageMs
    );
    await agentStub.triggerInterruptedStreamCheck();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      streamId: string;
      partialText: string;
      createdAt: number;
    }>;

    expect(contexts).toHaveLength(1);
    expect(contexts[0].partialText).toBe("Stale content");
    expect(typeof contexts[0].createdAt).toBe("number");
    // createdAt reflects the back-dated stream age so apps can gate on it.
    expect(Date.now() - contexts[0].createdAt).toBeGreaterThanOrEqual(
      ageMs - 1000
    );
  });

  it("should expose createdAt on the recovery context for fiber recovery", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    const before = Date.now();
    await agentStub.insertInterruptedStream(
      "stream-createdat",
      "req-createdat",
      makeChunks(["Hi"])
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-createdat"
    );
    await agentStub.triggerFiberRecovery();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      requestId: string;
      createdAt: number;
    }>;
    const match = contexts.find((c) => c.requestId === "req-createdat");
    expect(match).toBeDefined();
    expect(typeof match!.createdAt).toBe("number");
    expect(match!.createdAt).toBeGreaterThanOrEqual(before);
    expect(match!.createdAt).toBeLessThanOrEqual(Date.now());
  });

  it("recovers a chat turn's fiber row an older version left", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });
    await agentStub.insertInterruptedStream(
      "stream-legacy",
      "req-legacy",
      makeChunks(["Hi"])
    );
    await agentStub.insertLegacyChatFiberForTest("req-legacy");
    await agentStub.triggerFiberRecovery();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      requestId: string;
      partialText: string;
    }>;
    expect(contexts).toEqual([
      expect.objectContaining({ requestId: "req-legacy", partialText: "Hi" })
    ]);
    expect(await agentStub.getRunFiberCountForTest()).toBe(0);
  });

  it("leaves nothing of an earlier version's recovery behind when it carries its cut-off turn", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.persistMessages([
      { id: "u-live", role: "user", parts: [{ type: "text", text: "Hi" }] },
      {
        id: "a-live",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }]
      }
    ] as ChatMessage[]);
    // The earlier version had opened an incident for the turn and was
    // about to continue it.
    await agentStub.seedIncidentForTest({
      incidentId: "req-live:",
      requestId: "req-live",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 10,
      status: "scheduled",
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });
    await agentStub.insertInterruptedFiber("__cf_internal_chat_turn:req-live");
    await agentStub.triggerFiberRecovery();
    await vi.waitFor(async () =>
      expect(await agentStub.openChatLaneRunsForTest()).toBe(0)
    );

    // The reply was continued, and no incident or recovering status of the
    // earlier version's is left.
    expect(await storedAssistantText(agentStub)).toContain(
      "Continued response."
    );
    expect(await agentStub.getChatRecoveryIncidentsForTest()).toEqual([]);
    expect(await agentStub.getChatRecoveringForTest()).toBeNull();
  });

  it("retries a question whose scheduled recovery names no request, past an earlier reply stored with a dead tool call", async () => {
    const agentStub = await getTestAgent(`retry-legacy-${crypto.randomUUID()}`);

    // An older version stored a cut-off reply as it was: its server tool
    // call still looks like it is running. The user then asked again, and
    // that turn was interrupted before it streamed.
    await agentStub.persistPendingToolCallForTest(
      "assistant-legacy",
      "previewTool"
    );
    await agentStub.persistMessages([
      ...((await agentStub.getPersistedMessages()) as ChatMessage[]),
      {
        id: "user-retry",
        role: "user",
        parts: [{ type: "text", text: "Try again" }]
      }
    ]);

    // The retry does not wait on the dead call: it settles it and answers.
    await agentStub.runRecoveryCallbackForTest("_chatRecoveryRetry", {
      targetUserId: "user-retry"
    });
    await agentStub.waitForIdleForTest();

    expect(await agentStub.getOnChatMessageCallCount()).toBe(1);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored[0].parts[0]).toMatchObject({ state: "output-error" });
    expect(stored.at(-1)?.role).toBe("assistant");
  }, 8_000);

  it("does not carry a turn an earlier version left cut off when the conversation moved on", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    // A newer question is the latest message: there is no reply of this
    // turn's to continue and no question of its own to answer again.
    await agentStub.persistMessages([
      { id: "u-old", role: "user", parts: [{ type: "text", text: "Hi" }] },
      {
        id: "a-old",
        role: "assistant",
        parts: [{ type: "text", text: "Hey" }]
      },
      { id: "u-new", role: "user", parts: [{ type: "text", text: "And?" }] }
    ]);
    await agentStub.insertInterruptedFiber("__cf_internal_chat_turn:req-moved");
    await agentStub.triggerFiberRecovery();

    // The turn is not carried: no run is started for it and the model is
    // not asked. The newer question's own turn answers it.
    expect(await agentStub.openChatLaneRunsForTest()).toBe(0);
    expect(await agentStub.getOnChatMessageCallCount()).toBe(0);
  });

  it("should persist partial by default (persist !== false)", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    await agentStub.persistMessages([
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      }
    ] as ChatMessage[]);

    await agentStub.insertInterruptedStream(
      "stream-persist",
      "req-persist",
      makeChunks(["Partial response"], "assistant-persist")
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter(
      (m: ChatMessage) => m.role === "assistant"
    );

    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0].id).toBe("assistant-persist");
  });

  it("#1691: a new turn's orphan is its own message, NOT merged into the previous assistant", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    // History: user-one, assistant-one (already answered), user-two (new turn).
    await agentStub.persistMessages([
      {
        id: "user-one",
        role: "user",
        parts: [{ type: "text", text: "first question" }]
      },
      {
        id: "assistant-one",
        role: "assistant",
        parts: [{ type: "text", text: "first response" }]
      },
      {
        id: "user-two",
        role: "user",
        parts: [{ type: "text", text: "second question" }]
      }
    ] as ChatMessage[]);

    // New (non-continuation) response stream for user-two whose chunks carry
    // NO provider start.messageId. The allocated assistant id is stored in
    // stream metadata so recovery can re-create it as its own message.
    await agentStub.insertInterruptedStream(
      "stream-1691",
      "req-1691",
      makeChunks(["second response"]),
      undefined,
      { messageId: "assistant-two" }
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const textOf = (m: ChatMessage) =>
      m.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("");

    // assistant-one must remain untouched.
    expect(textOf(messages.find((m) => m.id === "assistant-one")!)).toBe(
      "first response"
    );
    // The recovered turn is its own NEW assistant message.
    const assistantMessages = messages.filter((m) => m.role === "assistant");
    expect(assistantMessages).toHaveLength(2);
    expect(textOf(messages.find((m) => m.id === "assistant-two")!)).toBe(
      "second response"
    );
  });

  it("#1691: a continuation orphan WITHOUT a provider messageId still merges into the last assistant", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    await agentStub.persistMessages([
      {
        id: "user-one",
        role: "user",
        parts: [{ type: "text", text: "question" }]
      },
      {
        id: "assistant-one",
        role: "assistant",
        parts: [{ type: "text", text: "partial " }]
      }
    ] as ChatMessage[]);

    // Continuation stream: metadata records the cloned last-assistant id, so
    // recovery reuses it and appends onto assistant-one. No continuation
    // flag and no base part count: a row imported from 0.8.4 looks like this.
    await agentStub.insertInterruptedStream(
      "stream-cont",
      "req-cont",
      makeChunks(["continued"]),
      undefined,
      { messageId: "assistant-one" }
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter((m) => m.role === "assistant");
    expect(assistantMessages).toHaveLength(1);
    expect(
      assistantMessages[0].parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("")
    ).toBe("partial continued");
  });

  it("#1691: legacy rows without metadata keep the pre-fix continuation fallback", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    await agentStub.persistMessages([
      {
        id: "user-one",
        role: "user",
        parts: [{ type: "text", text: "question" }]
      },
      {
        id: "assistant-one",
        role: "assistant",
        parts: [{ type: "text", text: "partial " }]
      }
    ] as ChatMessage[]);

    // No metadata (messageId omitted) → simulates a row written before #1691.
    // Backward-compatible fallback appends to last assistant.
    await agentStub.insertInterruptedStream(
      "stream-legacy",
      "req-legacy",
      makeChunks(["continued"])
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter((m) => m.role === "assistant");
    expect(assistantMessages).toHaveLength(1);
    expect(
      assistantMessages[0].parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("")
    ).toBe("partial continued");
  });

  it("#1691: a provider start.messageId is preserved over the stored id (matches the live path)", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    await agentStub.persistMessages([
      {
        id: "user-one",
        role: "user",
        parts: [{ type: "text", text: "question" }]
      }
    ] as ChatMessage[]);

    // The chunks carry a provider `start.messageId` ("provider-msg"). For a new
    // turn the live path ADOPTS that id (see `_streamSSEReply`), so the message
    // is persisted under it. Recovery must do the same, even though metadata
    // also recorded the id allocated before the provider id was seen — otherwise
    // a recovered turn would diverge from a completed live turn. The stored id
    // is only a fallback for when no provider id is present.
    await agentStub.insertInterruptedStream(
      "stream-prefer",
      "req-prefer",
      makeChunks(["answer"], "provider-msg"),
      undefined,
      { messageId: "allocated-msg" }
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter((m) => m.role === "assistant");
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0].id).toBe("provider-msg");
  });

  it("#1691: recovering after an early (tool-approval) persist does not duplicate the tool part", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    // Simulate the state after an early persist at tool approval: the assistant
    // message already exists with the tool part, and the stream's stored chunks
    // (which recovery replays in full) reconstruct that SAME tool part. The
    // merge must not leave two parts with the same toolCallId.
    await agentStub.persistMessages([
      {
        id: "user-one",
        role: "user",
        parts: [{ type: "text", text: "q" }]
      },
      {
        id: "assistant-early",
        role: "assistant",
        parts: [
          {
            type: "tool-myTool",
            toolCallId: "tc-dup",
            toolName: "myTool",
            state: "input-available",
            input: { x: 1 }
          }
        ] as unknown as ChatMessage["parts"]
      }
    ] as ChatMessage[]);

    await agentStub.insertInterruptedStream(
      "stream-dup",
      "req-dup",
      [
        { body: JSON.stringify({ type: "start" }), index: 0 },
        {
          body: JSON.stringify({
            type: "tool-input-start",
            toolCallId: "tc-dup",
            toolName: "myTool"
          }),
          index: 1
        },
        {
          body: JSON.stringify({
            type: "tool-input-available",
            toolCallId: "tc-dup",
            toolName: "myTool",
            input: { x: 1 }
          }),
          index: 2
        },
        { body: JSON.stringify({ type: "text-start", id: "t" }), index: 3 },
        {
          body: JSON.stringify({
            type: "text-delta",
            id: "t",
            delta: "answer"
          }),
          index: 4
        }
      ],
      undefined,
      { messageId: "assistant-early" }
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistant = messages.find((m) => m.id === "assistant-early");
    expect(assistant).toBeDefined();
    const toolParts = assistant!.parts.filter(
      (p) =>
        "toolCallId" in p &&
        (p as { toolCallId?: string }).toolCallId === "tc-dup"
    );
    expect(toolParts).toHaveLength(1);
  });

  it("#1691: two sequentially recovered new turns stay distinct (not merged into each other)", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    // ai-chat serializes to one active stream, so orphans are recovered one at
    // a time. Two interrupted NEW turns recovered in sequence must each become
    // their own assistant message, never merging into one another.
    await agentStub.persistMessages([
      { id: "user-1", role: "user", parts: [{ type: "text", text: "q1" }] },
      { id: "user-2", role: "user", parts: [{ type: "text", text: "q2" }] }
    ] as ChatMessage[]);

    await agentStub.insertInterruptedStream(
      "seq-1",
      "req-seq-1",
      makeChunks(["answer one"]),
      undefined,
      { messageId: "asst-seq-1" }
    );
    await agentStub.triggerInterruptedStreamCheck();

    await agentStub.insertInterruptedStream(
      "seq-2",
      "req-seq-2",
      makeChunks(["answer two"]),
      undefined,
      { messageId: "asst-seq-2" }
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter((m) => m.role === "assistant");
    expect(assistantMessages.map((m) => m.id).sort()).toEqual([
      "asst-seq-1",
      "asst-seq-2"
    ]);
    const textOf = (id: string) =>
      messages
        .find((m) => m.id === id)!
        .parts.filter(
          (p): p is { type: "text"; text: string } => p.type === "text"
        )
        .map((p) => p.text)
        .join("");
    expect(textOf("asst-seq-1")).toBe("answer one");
    expect(textOf("asst-seq-2")).toBe("answer two");
  });

  // ── Continue-path (fiber recovery) tests ────────────────────────────────
  // The default chatRecovery flow does NOT go through the reconnect-ACK
  // `_persistOrphanedStream` path the tests above drive — it schedules a fiber
  // continuation (`_chatRecoveryContinue` -> `continueLastTurn`). These tests
  // exercise that real path via `triggerFiberRecovery` + the scheduled continue.
  const chatTurnSnapshot = (requestId: string, userId: string) => ({
    __cfAIChatFiberSnapshot: {
      kind: "ai-chat-turn",
      version: 1,
      requestId,
      continuation: false,
      latestMessageId: userId,
      latestMessageRole: "user",
      latestUserMessageId: userId,
      startedAt: Date.now()
    },
    user: null
  });
  const assistantText = (messages: ChatMessage[], id: string) =>
    (messages.find((m) => m.id === id)?.parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");

  it("#1691 (continue path): a recovered NEW turn continues as its own message, not the previous one", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({});

    await agentStub.persistMessages([
      { id: "u1", role: "user", parts: [{ type: "text", text: "q1" }] },
      {
        id: "assistant-one",
        role: "assistant",
        parts: [{ type: "text", text: "first answer" }]
      },
      { id: "u2", role: "user", parts: [{ type: "text", text: "q2" }] }
    ] as ChatMessage[]);

    // Interrupted NEW turn for u2: partial chunks carry NO provider
    // start.messageId, but the allocated id is recorded in stream metadata.
    await agentStub.insertInterruptedStream(
      "stream-fc1",
      "req-fc1",
      makeChunks(["partial two "]),
      undefined,
      { messageId: "assistant-two" }
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-fc1",
      chatTurnSnapshot("req-fc1", "u2")
    );

    await agentStub.triggerFiberRecovery();
    await agentStub.runScheduledRecoveryContinueForTest();
    await agentStub.waitForIdleForTest();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(assistantText(messages, "assistant-one")).toBe("first answer");
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistantText(messages, "assistant-two")).toContain("partial two");
    expect(assistantText(messages, "assistant-two")).toContain(
      "Continued response."
    );
  });

  it("#1691 (continue path): an empty partial (no parts persisted) does not merge the new turn into the previous one", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({});

    await agentStub.persistMessages([
      { id: "u1", role: "user", parts: [{ type: "text", text: "q1" }] },
      {
        id: "assistant-one",
        role: "assistant",
        parts: [{ type: "text", text: "first answer" }]
      },
      { id: "u2", role: "user", parts: [{ type: "text", text: "q2" }] }
    ] as ChatMessage[]);

    // Interrupted in the window AFTER `start` but BEFORE any text/tool part, so
    // the orphan reconstructs to zero parts and nothing is persisted for u2.
    await agentStub.insertInterruptedStream(
      "stream-fc2",
      "req-fc2",
      [{ body: JSON.stringify({ type: "start" }), index: 0 }],
      undefined,
      { messageId: "assistant-two" }
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-fc2",
      chatTurnSnapshot("req-fc2", "u2")
    );

    await agentStub.triggerFiberRecovery();
    await agentStub.runScheduledRecoveryContinueForTest();
    await agentStub.runScheduledRecoveryRetryForTest();
    await agentStub.waitForIdleForTest();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    // The previous turn must be untouched.
    expect(assistantText(messages, "assistant-one")).toBe("first answer");
    // u2 must get its own assistant message, not be folded into assistant-one.
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
  });

  it("#1691 (continue path): persist:false on a new turn does not merge it into the previous one", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({ persist: false });

    await agentStub.persistMessages([
      { id: "u1", role: "user", parts: [{ type: "text", text: "q1" }] },
      {
        id: "assistant-one",
        role: "assistant",
        parts: [{ type: "text", text: "first answer" }]
      },
      { id: "u2", role: "user", parts: [{ type: "text", text: "q2" }] }
    ] as ChatMessage[]);

    // A real partial exists, but the app opts out of persisting it.
    await agentStub.insertInterruptedStream(
      "stream-fc3",
      "req-fc3",
      makeChunks(["discarded partial "]),
      undefined,
      { messageId: "assistant-two" }
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-fc3",
      chatTurnSnapshot("req-fc3", "u2")
    );

    await agentStub.triggerFiberRecovery();
    await agentStub.runScheduledRecoveryContinueForTest();
    await agentStub.runScheduledRecoveryRetryForTest();
    await agentStub.waitForIdleForTest();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(assistantText(messages, "assistant-one")).toBe("first answer");
    const assistants = messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
  });

  it("should skip persistence when persist: false", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({
      persist: false,
      continue: false
    });

    await agentStub.insertInterruptedStream(
      "stream-no-persist",
      "req-no-persist",
      makeChunks(["Should not be saved"])
    );
    await agentStub.triggerInterruptedStreamCheck();

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter(
      (m: ChatMessage) => m.role === "assistant"
    );

    expect(assistantMessages).toHaveLength(0);
  });

  it("should not fire hook again after cleanup", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.setRecoveryOverride({ continue: false });

    await agentStub.insertInterruptedStream(
      "stream-once",
      "req-once",
      makeChunks(["Once"])
    );
    await agentStub.triggerInterruptedStreamCheck();
    await agentStub.triggerInterruptedStreamCheck();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      streamId: string;
    }>;
    expect(contexts).toHaveLength(1);
  });

  it("should extract partial text from stored chunks", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.insertInterruptedStream(
      "stream-text",
      "req-text",
      makeChunks(["First ", "second ", "third"])
    );

    const result = (await agentStub.getPartialText("stream-text")) as {
      text: string;
      parts: unknown[];
    };

    expect(result.text).toBe("First second third");
    expect(result.parts).toHaveLength(1);
  });

  it("should return empty when no stream exists", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    const result = (await agentStub.getPartialText()) as {
      text: string;
      parts: unknown[];
    };

    expect(result.text).toBe("");
    expect(result.parts).toEqual([]);
  });

  it("should return default options ({}) from onChatRecovery", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    // Don't set an override — use default behavior
    await agentStub.persistMessages([
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      }
    ] as ChatMessage[]);

    await agentStub.insertInterruptedStream(
      "stream-default",
      "req-default",
      makeChunks(["Default behavior"], "assistant-default")
    );
    await agentStub.triggerInterruptedStreamCheck();
    await agentStub.waitForIdleForTest();

    // Default: persist = true → partial should be saved
    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter(
      (m: ChatMessage) => m.role === "assistant"
    );
    expect(assistantMessages).toHaveLength(1);

    // Default: continue = true → onChatMessage should have been called
    const callCount =
      (await agentStub.getOnChatMessageCallCount()) as unknown as number;
    expect(callCount).toBeGreaterThanOrEqual(1);
  });

  // ── Fiber-based recovery (via runFiber system) ────────────────

  it("should recover a chat fiber via _handleInternalFiberRecovery", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({ continue: false });

    // Pre-populate a user message
    await agentStub.persistMessages([
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      }
    ] as ChatMessage[]);

    // Insert stream chunks first
    await agentStub.insertInterruptedStream(
      "stream-fiber",
      "req-fiber",
      makeChunks(["Fiber recovery text"], "assistant-fiber")
    );

    // Insert a fiber row — name encodes requestId after the prefix
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-fiber",
      { someUserData: true }
    );

    // Trigger fiber-based recovery (not the old stream-based one)
    await agentStub.triggerFiberRecovery();

    // onChatRecovery should have been called via _handleInternalFiberRecovery
    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      streamId: string;
      partialText: string;
      recoveryData: unknown;
    }>;

    expect(contexts.length).toBeGreaterThanOrEqual(1);
    const fiberCtx = contexts[contexts.length - 1];
    expect(fiberCtx.streamId).toBe("stream-fiber");
    expect(fiberCtx.partialText).toBe("Fiber recovery text");
    expect(fiberCtx.recoveryData).toEqual({ someUserData: true });
  });

  it("recovers a lane turn whose model call began, with its stash data", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({ continue: false });
    await agentStub.persistMessages([
      { id: "user-1", role: "user", parts: [{ type: "text", text: "Hello" }] }
    ] as ChatMessage[]);
    await agentStub.insertInterruptedStream(
      "stream-lane",
      "req-lane",
      makeChunks(["Lane recovery text"], "assistant-lane")
    );
    await agentStub.insertInterruptedLaneTurn("req-lane", true, {
      someUserData: true
    });

    await agentStub.triggerFiberRecovery();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      streamId: string;
      partialText: string;
      recoveryData: unknown;
    }>;
    const context = contexts[contexts.length - 1];
    expect(context?.streamId).toBe("stream-lane");
    expect(context?.partialText).toBe("Lane recovery text");
    expect(context?.recoveryData).toEqual({ someUserData: true });
  });

  it("does not recover a lane turn whose model call never began", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({ continue: false });
    await agentStub.insertInterruptedLaneTurn("req-queued", false);

    await agentStub.triggerFiberRecovery();

    expect(await agentStub.getRecoveryContexts()).toEqual([]);
    expect(await agentStub.getActiveFibers()).toEqual([]);
    // Its run ended, so the lane is free.
    expect(await agentStub.openChatTurnRunsForTest()).toBe(0);
  });

  it("answers the latest question when an earlier version stored later questions behind the cut-off turn's own (F33)", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    // An earlier version stored the questions of submits it superseded or
    // merged before their turn ran (`latest`, `merge`, `debounce`), and
    // kept its queue in memory: after the upgrade the cut-off turn's
    // question is followed by them, and nothing else answers them.
    await agentStub.persistMessages([
      { id: "u-1", role: "user", parts: [{ type: "text", text: "One" }] },
      { id: "u-2", role: "user", parts: [{ type: "text", text: "Two" }] },
      { id: "u-3", role: "user", parts: [{ type: "text", text: "Three" }] }
    ] as ChatMessage[]);
    await agentStub.insertInterruptedFiber("__cf_internal_chat_turn:req-f33", {
      __cfAIChatFiberSnapshot: {
        kind: "ai-chat-turn",
        version: 1,
        requestId: "req-f33",
        continuation: false,
        latestMessageId: "u-1",
        latestMessageRole: "user",
        latestUserMessageId: "u-1",
        startedAt: Date.now()
      }
    });
    await agentStub.triggerFiberRecovery();
    await agentStub.waitForIdleForTest();

    // One reply, after the last question.
    expect(await agentStub.getOnChatMessageCallCount()).toBe(1);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "user",
      "user",
      "assistant"
    ]);
  });

  it("runs that later question with the request body the cut-off turn stored, the only one an earlier version kept", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    // An earlier version stored a request's body when its turn ran and
    // kept a waiting request's own body in memory, so the later
    // question's body did not outlive the restart. The most recent
    // request that ran is what every turn with no request of its own
    // runs with.
    await agentStub.persistMessages([
      { id: "u-1", role: "user", parts: [{ type: "text", text: "One" }] },
      { id: "u-2", role: "user", parts: [{ type: "text", text: "Two" }] }
    ] as ChatMessage[]);
    await agentStub.insertInterruptedFiber("__cf_internal_chat_turn:req-ctx", {
      __cfAIChatFiberSnapshot: {
        kind: "ai-chat-turn",
        version: 1,
        requestId: "req-ctx",
        continuation: false,
        latestMessageId: "u-1",
        latestMessageRole: "user",
        latestUserMessageId: "u-1",
        lastBody: { language: "en" },
        startedAt: Date.now()
      }
    });
    await agentStub.triggerFiberRecovery();
    await agentStub.waitForIdleForTest();

    expect(await agentStub.getOnChatMessageCallCount()).toBe(1);
    expect(await agentStub.getOnChatMessageBodies()).toEqual([
      { language: "en" }
    ]);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "user",
      "assistant"
    ]);
  });

  it("should retry a pre-stream interrupted user turn by default", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.persistMessages([
      {
        id: "user-retry",
        role: "user",
        parts: [{ type: "text", text: "Retry this unanswered message" }]
      }
    ] as ChatMessage[]);

    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-retry",
      {
        __cfAIChatFiberSnapshot: {
          kind: "ai-chat-turn",
          version: 1,
          requestId: "req-retry",
          continuation: false,
          latestMessageId: "user-retry",
          latestMessageRole: "user",
          latestUserMessageId: "user-retry",
          startedAt: Date.now(),
          lastBody: { mode: "snapshot" }
        },
        user: { responseId: "pre-stream" }
      }
    );

    await agentStub.triggerFiberRecovery();
    const retryScheduleCount =
      await agentStub.getScheduleCountForCallback("_chatRecoveryRetry");
    if (retryScheduleCount > 0) {
      await agentStub.runScheduledRecoveryRetryForTest();
    }
    await agentStub.waitForIdleForTest();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      streamId: string;
      partialText: string;
      recoveryData: unknown;
      lastBody?: Record<string, unknown>;
    }>;
    const ctx = contexts[contexts.length - 1];
    expect(ctx.streamId).toBe("");
    expect(ctx.partialText).toBe("");
    expect(ctx.recoveryData).toEqual({ responseId: "pre-stream" });
    expect(ctx.lastBody).toEqual({ mode: "snapshot" });

    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(messages[0].id).toBe("user-retry");
    expect(await agentStub.getOnChatMessageBodies()).toEqual([
      { mode: "snapshot" }
    ]);
  });

  it("should continue a partial stream with request context from the recovered snapshot", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);

    await agentStub.persistMessages([
      {
        id: "user-continue",
        role: "user",
        parts: [{ type: "text", text: "Continue this partial answer" }]
      }
    ] as ChatMessage[]);

    await agentStub.insertInterruptedStream(
      "stream-continue",
      "req-continue",
      makeChunks(["Partial answer"], "assistant-continue")
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-continue",
      {
        __cfAIChatFiberSnapshot: {
          kind: "ai-chat-turn",
          version: 1,
          requestId: "req-continue",
          continuation: false,
          latestMessageId: "user-continue",
          latestMessageRole: "user",
          latestUserMessageId: "user-continue",
          startedAt: Date.now(),
          lastBody: { mode: "snapshot" },
          lastClientTools: [{ name: "snapshotTool", description: "Snapshot" }]
        },
        user: null
      }
    );

    await agentStub.triggerFiberRecovery();
    const continueScheduleCount = await agentStub.getScheduleCountForCallback(
      "_chatRecoveryContinue"
    );

    await agentStub.setRequestContextForTest({ mode: "stale" }, [
      { name: "staleTool", description: "Stale" }
    ]);
    if (continueScheduleCount > 0) {
      await agentStub.runScheduledRecoveryContinueForTest();
    }
    await agentStub.waitForIdleForTest();

    expect(await agentStub.getOnChatMessageBodies()).toEqual([
      { mode: "snapshot" }
    ]);
    expect(await agentStub.getOnChatMessageClientTools()).toEqual([
      [{ name: "snapshotTool", description: "Snapshot" }]
    ]);
  });

  it("ends the request that continues a cut-off reply in a user message asking the model to carry on, and stores none of it", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.recordModelRequestsForTest();

    await agentStub.persistMessages([
      {
        id: "user-shape",
        role: "user",
        parts: [{ type: "text", text: "Count to ten" }]
      }
    ] as ChatMessage[]);
    // The reply was cut off in its text.
    await agentStub.insertInterruptedStream(
      "stream-shape",
      "req-shape",
      makeChunks(["One, two, three"], "assistant-shape")
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-shape",
      {
        __cfAIChatFiberSnapshot: {
          kind: "ai-chat-turn",
          version: 1,
          requestId: "req-shape",
          continuation: false,
          latestMessageId: "user-shape",
          latestMessageRole: "user",
          latestUserMessageId: "user-shape",
          startedAt: Date.now()
        },
        user: null
      }
    );
    await agentStub.triggerFiberRecovery();
    await agentStub.waitForIdleForTest();

    // The model is sent the question, the partial reply, then one user
    // message that asks it to carry on: a request ending in the partial is
    // answered from the top by some models, and the reply holds it twice.
    expect(await agentStub.getModelRequests()).toEqual([
      [
        "user: Count to ten",
        "assistant: One, two, three",
        "user: Continue your previous response from exactly where it left off. Do not repeat any of it."
      ]
    ]);
    // Nothing of that message is stored: one question, one reply, which
    // holds the partial once and what the model added.
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(
      stored[1].parts
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("")
    ).toBe("One, two, three and the rest.");
    // And the app's `this.messages` is the stored list again once
    // `onChatMessage` has returned.
    expect(await agentStub.getMessageIdsAfterCalls()).toEqual([
      ["user-shape", "assistant-shape"]
    ]);
  });

  it("asks the question again, with no continue message, when the reply was cut off in its reasoning", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.recordModelRequestsForTest();

    await agentStub.persistMessages([
      {
        id: "user-reasoning",
        role: "user",
        parts: [{ type: "text", text: "Count to ten" }]
      }
    ] as ChatMessage[]);
    // The model had only begun to reason.
    await agentStub.insertInterruptedStream(
      "stream-reasoning",
      "req-reasoning",
      [
        {
          body: JSON.stringify({
            type: "start",
            messageId: "assistant-reasoning"
          }),
          index: 0
        },
        {
          body: JSON.stringify({ type: "reasoning-start", id: "r" }),
          index: 1
        },
        {
          body: JSON.stringify({
            type: "reasoning-delta",
            id: "r",
            delta: "Counting"
          }),
          index: 2
        }
      ]
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-reasoning",
      {
        __cfAIChatFiberSnapshot: {
          kind: "ai-chat-turn",
          version: 1,
          requestId: "req-reasoning",
          continuation: false,
          latestMessageId: "user-reasoning",
          latestMessageRole: "user",
          latestUserMessageId: "user-reasoning",
          startedAt: Date.now()
        },
        user: null
      }
    );
    await agentStub.triggerFiberRecovery();
    await agentStub.waitForIdleForTest();

    // Nothing of the reply is kept to continue: the request ends in the
    // question, as a first attempt's does.
    expect(await agentStub.getModelRequests()).toEqual([
      ["user: Count to ten"]
    ]);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
  });

  it("sends a tool's result last, with no continue message, when the reply ends in it", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.recordModelRequestsForTest();
    await agentStub.persistMessages([
      {
        id: "user-tool",
        role: "user",
        parts: [{ type: "text", text: "What is the weather?" }]
      },
      {
        id: "assistant-tool",
        role: "assistant",
        parts: [
          { type: "text", text: "Looking it up." },
          {
            type: "tool-weather",
            toolCallId: "call-1",
            state: "output-available",
            input: { city: "Lisbon" },
            output: "sunny"
          }
        ]
      }
    ] as ChatMessage[]);
    (await agentStub.callContinueLastTurn()) as unknown;
    await agentStub.waitForIdleForTest();
    // The model answers the result: the request ends in it.
    const [request] = await agentStub.getModelRequests();
    expect(request.at(-1)).toMatch(/^tool: /);
    expect(request.join("\n")).not.toContain("Continue your previous response");
  });

  it("ends in the continue message when the reply ends in a tool the provider ran itself", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.recordModelRequestsForTest();
    await agentStub.persistMessages([
      {
        id: "user-provider",
        role: "user",
        parts: [{ type: "text", text: "What is the weather?" }]
      },
      {
        id: "assistant-provider",
        role: "assistant",
        parts: [
          { type: "text", text: "Searching." },
          {
            type: "tool-web_search",
            toolCallId: "call-1",
            state: "output-available",
            input: { query: "weather" },
            output: { results: [] },
            providerExecuted: true
          }
        ]
      }
    ] as ChatMessage[]);
    (await agentStub.callContinueLastTurn()) as unknown;
    await agentStub.waitForIdleForTest();
    // The provider's own call and result stay in the assistant's message,
    // so the request would end in the assistant: it ends in the continue
    // message instead.
    const [request] = await agentStub.getModelRequests();
    expect(request.slice(-2)).toEqual([
      "assistant: Searching.[tool-call][tool-result]",
      "user: Continue your previous response from exactly where it left off. Do not repeat any of it."
    ]);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.id)).toEqual([
      "user-provider",
      "assistant-provider"
    ]);
  });

  it("adds no continue message when the reply's last step also holds a tool the agent ran", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.recordModelRequestsForTest();
    await agentStub.persistMessages([
      {
        id: "user-mixed",
        role: "user",
        parts: [{ type: "text", text: "What is the weather?" }]
      },
      {
        id: "assistant-mixed",
        role: "assistant",
        parts: [
          { type: "text", text: "Checking both." },
          {
            type: "tool-weather",
            toolCallId: "call-1",
            state: "output-available",
            input: { city: "Lisbon" },
            output: "sunny"
          },
          {
            type: "tool-web_search",
            toolCallId: "call-2",
            state: "output-available",
            input: { query: "weather" },
            output: { results: [] },
            providerExecuted: true
          }
        ]
      }
    ] as ChatMessage[]);
    (await agentStub.callContinueLastTurn()) as unknown;
    await agentStub.waitForIdleForTest();
    // The agent's tool result is sent after the assistant's block, so the
    // request ends in it: the model answers that, with no continue message.
    const [request] = await agentStub.getModelRequests();
    expect(request.at(-1)).toMatch(/^tool: /);
    expect(request.join("\n")).not.toContain("Continue your previous response");
  });

  it("ends an app's own continueLastTurn() over a reply that ends in text in the continue message", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.recordModelRequestsForTest();
    await agentStub.persistMessages([
      { id: "u-1", role: "user", parts: [{ type: "text", text: "Count" }] },
      {
        id: "a-1",
        role: "assistant",
        parts: [{ type: "text", text: "One, two" }]
      }
    ] as ChatMessage[]);
    (await agentStub.callContinueLastTurn()) as unknown;
    await agentStub.waitForIdleForTest();
    expect((await agentStub.getModelRequests())[0]).toEqual([
      "user: Count",
      "assistant: One, two",
      "user: Continue your previous response from exactly where it left off. Do not repeat any of it."
    ]);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.id)).toEqual(["u-1", "a-1"]);
  });

  it("continues a reply cut off inside a tool's input from that call's failed result, with no continue message", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.recordModelRequestsForTest();
    await agentStub.persistMessages([
      {
        id: "user-input",
        role: "user",
        parts: [{ type: "text", text: "What is the weather?" }]
      }
    ] as ChatMessage[]);
    // The model was still writing the tool's input.
    await agentStub.insertInterruptedStream("stream-input", "req-input", [
      {
        body: JSON.stringify({ type: "start", messageId: "assistant-input" }),
        index: 0
      },
      {
        body: JSON.stringify({
          type: "tool-input-start",
          toolCallId: "call-1",
          toolName: "weather"
        }),
        index: 1
      },
      {
        body: JSON.stringify({
          type: "tool-input-delta",
          toolCallId: "call-1",
          inputTextDelta: '{"city":"Lis'
        }),
        index: 2
      }
    ]);
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-input",
      {
        __cfAIChatFiberSnapshot: {
          kind: "ai-chat-turn",
          version: 1,
          requestId: "req-input",
          continuation: false,
          latestMessageId: "user-input",
          latestMessageRole: "user",
          latestUserMessageId: "user-input",
          startedAt: Date.now()
        },
        user: null
      }
    );
    await agentStub.triggerFiberRecovery();
    await agentStub.waitForIdleForTest();

    // The cut-off call is failed as interrupted and kept: the model is sent
    // the call and that result, which it answers. No continue message.
    expect(await agentStub.getModelRequests()).toEqual([
      [
        "user: What is the weather?",
        "assistant: [tool-call]",
        "tool: [tool-result]"
      ]
    ]);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(
      stored.map(
        (message) =>
          `${message.role}: ${message.parts.map((part) => `${part.type}${"state" in part ? `/${part.state}` : ""}`).join(",")}`
      )
    ).toEqual([
      "user: text",
      "assistant: tool-weather/output-error,step-start,text/done"
    ]);
  });

  it("continues a cut-off reply on a model that refuses a request ending in an assistant message", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    // As Claude 4.6 and later: a 400 for a request that ends in the
    // assistant's partial reply.
    await agentStub.recordModelRequestsForTest(true);
    await agentStub.persistMessages([
      {
        id: "user-refuse",
        role: "user",
        parts: [{ type: "text", text: "Count to ten" }]
      }
    ] as ChatMessage[]);
    await agentStub.insertInterruptedStream(
      "stream-refuse",
      "req-refuse",
      makeChunks(["One, two, three"], "assistant-refuse")
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-refuse",
      {
        __cfAIChatFiberSnapshot: {
          kind: "ai-chat-turn",
          version: 1,
          requestId: "req-refuse",
          continuation: false,
          latestMessageId: "user-refuse",
          latestMessageRole: "user",
          latestUserMessageId: "user-refuse",
          startedAt: Date.now()
        },
        user: null
      }
    );
    await agentStub.triggerFiberRecovery();
    await agentStub.waitForIdleForTest();

    // The model took the request and the reply was finished.
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(
      stored[1].parts
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("")
    ).toBe("One, two, three and the rest.");
  });

  it("never stores the continue message, also when an app persists the list it was shown", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.persistMessages([
      { id: "u-1", role: "user", parts: [{ type: "text", text: "Hi" }] },
      {
        id: "cf_continue_checkpoint",
        role: "user",
        parts: [{ type: "text", text: "Continue your previous response" }]
      }
    ] as ChatMessage[]);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.id)).toEqual(["u-1"]);
  });

  it("should not double-recover when fiber recovery runs from both onStart and alarm", async () => {
    const room = crypto.randomUUID();
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({ continue: false });

    await agentStub.persistMessages([
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Hello" }]
      }
    ] as ChatMessage[]);

    await agentStub.insertInterruptedStream(
      "stream-double",
      "req-double",
      makeChunks(["Double recovery text"], "assistant-double")
    );
    await agentStub.insertInterruptedFiber(
      "__cf_internal_chat_turn:req-double"
    );

    // First call (simulates onStart path)
    await agentStub.triggerFiberRecovery();

    // Second call (simulates alarm path — should be a no-op since
    // the fiber row was deleted after the first recovery)
    await agentStub.triggerFiberRecovery();

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      streamId: string;
      partialText: string;
    }>;

    // Recovery should have fired exactly once, not twice
    const doubleContexts = contexts.filter(
      (c) => c.streamId === "stream-double"
    );
    expect(doubleContexts).toHaveLength(1);
    expect(doubleContexts[0].partialText).toBe("Double recovery text");

    // Message should be persisted once (not duplicated)
    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const assistantMessages = messages.filter(
      (m: ChatMessage) => m.role === "assistant"
    );
    expect(assistantMessages).toHaveLength(1);
  });

  it("finishes a recovery run an earlier version enqueued, after its backoff", async () => {
    const agentStub = await getTestAgent(`upgrade-${crypto.randomUUID()}`);
    await agentStub.persistMessages([
      { id: "u-up", role: "user", parts: [{ type: "text", text: "Hi" }] },
      {
        id: "a-up",
        role: "assistant",
        parts: [{ type: "text", text: "Partial" }]
      }
    ]);
    // What the earlier version left: a scheduled incident, and its attempt
    // as a run of the recovery Task waiting out a backoff.
    await agentStub.seedIncidentForTest({
      incidentId: "inc-up",
      requestId: "root-up",
      recoveryRootRequestId: "root-up",
      recoveryKind: "continue",
      attempt: 1,
      maxAttempts: 6,
      status: "scheduled",
      scheduleCount: 1,
      scheduled: { callback: "_chatRecoveryContinue", targetMessageId: "a-up" },
      firstSeenAt: Date.now(),
      lastAttemptAt: Date.now()
    });
    await agentStub.seedReleasedRecoveryRunForTest(
      "_chatRecoveryContinue",
      {
        incidentId: "inc-up",
        originalRequestId: "root-up",
        targetAssistantId: "a-up",
        delivery: 1
      },
      60
    );
    expect(await agentStub.openReleasedRecoveryRunsForTest()).toBe(1);

    // This version runs it: the reply is continued, once, and the run ends.
    await agentStub.runScheduledRecoveryContinueForTest();
    await agentStub.waitForIdleForTest();
    expect(await agentStub.getOnChatMessageCallCount()).toBe(1);
    expect(await agentStub.getIncidentForTest("inc-up")).toBeNull();
    expect(await agentStub.openReleasedRecoveryRunsForTest()).toBe(0);
    const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];
    expect(stored.map((message) => message.role)).toEqual([
      "user",
      "assistant"
    ]);
    expect(
      stored[1].parts.map((p) => (p as { text?: string }).text ?? "").join("")
    ).toContain("Continued response.");
  });

  it.each<{
    name: string;
    recoveryKind: "retry" | "continue";
    scheduled?: {
      callback: "_chatRecoveryContinue" | "_chatRecoveryRetry";
      targetMessageId?: string;
    };
  }>([
    { name: "a scheduled retry", recoveryKind: "retry" },
    {
      name: "a retry scheduled on a continue incident",
      recoveryKind: "continue",
      scheduled: { callback: "_chatRecoveryRetry" }
    },
    {
      name: "a continue of another reply",
      recoveryKind: "continue",
      scheduled: {
        callback: "_chatRecoveryContinue",
        targetMessageId: "assistant-older"
      }
    }
  ])(
    "a client's answer does not take over $name",
    async ({ recoveryKind, scheduled }) => {
      const room = `answer-other-recovery-${crypto.randomUUID()}`;
      const agentStub = await getTestAgent(room);
      await agentStub.setRequestContextForTest(undefined, [
        { name: "chooseOption" }
      ]);
      await agentStub.persistPendingToolCallForTest(
        "assistant-latest",
        "chooseOption"
      );
      // A recovery is scheduled, but not to continue the latest reply.
      await agentStub.seedIncidentForTest({
        incidentId: "inc-other",
        requestId: "root-other",
        recoveryKind,
        attempt: 1,
        maxAttempts: 6,
        status: "scheduled",
        firstSeenAt: Date.now(),
        lastAttemptAt: Date.now(),
        ...(scheduled && { scheduled })
      });

      // The client answers the latest reply's tool call, and the answer's
      // turn continues that reply.
      const { ws } = await connectChatWS(
        `/agents/chat-recovery-test-agent/${room}`
      );
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_TOOL_RESULT,
          toolCallId: "call_assistant-latest",
          toolName: "chooseOption",
          output: { choice: "a" },
          autoContinue: true
        })
      );
      await expect
        .poll(() => agentStub.getOnChatMessageCallCount(), { timeout: 5000 })
        .toBe(1);
      await agentStub.waitForIdleForTest();
      ws.close(1000);

      // The other recovery is still scheduled. It reaches its own leaf check.
      const incident = await agentStub.getIncidentForTest("inc-other");
      expect(incident?.status).toBe("scheduled");
    },
    15_000
  );

  // #1645: a recovery that exhausts while NO client is connected currently
  // only broadcasts the terminal frame transiently — there is no durable
  // record, so a client that (re)connects afterward and runs the standard
  // resume probe is told RESUME_NONE and the failed turn stays frozen.
  // This drives the real WebSocket reconnect protocol against a real DO.
  it("tells a tab that reconnects the app's terminal message for a turn whose recovery gave up (#1645)", async () => {
    const room = `terminal-reconnect-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const TERMINAL = "Recovery exhausted — the assistant could not finish.";
    await agentStub.setChatRecoveryConfigForTest({
      maxAttempts: 1,
      terminalMessage: TERMINAL
    });

    // Every attempt streams a little and stalls: the budget is spent with no
    // client connected.
    expect(
      await agentStub.driveStallingTurnForTest({
        timeoutMs: 100,
        hangTurns: 20
      })
    ).toBe("error");
    const [requestId] = await agentStub.endedRequestIdsForTest();

    const asked = await endsOnReconnect(room, [requestId]);
    expect(
      asked.end,
      `expected the request's end on reconnect; received frame types: ${JSON.stringify(asked.types)}`
    ).toMatchObject({
      id: requestId,
      done: true,
      error: true,
      body: TERMINAL
    });
  }, 15_000);

  // #1645 (clear-on-success): the durable terminal record must be superseded
  // when a LATER turn succeeds — including a turn driven purely server-side via
  // `saveMessages` (no client request in between, which is the only path that
  // would otherwise clear it). Otherwise the stale exhaustion replays to the
  // next client to connect, even though the conversation has since recovered.
  it("still tells a tab how its request ended after a later turn succeeded (#1645)", async () => {
    const room = `terminal-kept-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const STREAM_ERROR = "Provider returned HTTP 500.";
    expect(await agentStub.driveErroredTurnForTest(STREAM_ERROR)).toBe("error");
    const [requestId] = await agentStub.endedRequestIdsForTest();

    // A later turn of the server's own completes.
    expect(await agentStub.driveSuccessfulTurnForTest()).toBe("completed");

    // Each request's end is kept under its own id: the later success does
    // not drop it.
    const asked = await endsOnReconnect(room, [requestId]);
    expect(asked.end).toMatchObject({
      id: requestId,
      done: true,
      error: true,
      body: STREAM_ERROR
    });

    // A page loaded now waits on no request, and is told nothing: a later
    // turn has ended since.
    const unnamed = await endsOnReconnect(room, []);
    expect(unnamed.end).toBeUndefined();
    expect(unnamed.types).toContain(MessageType.CF_AGENT_STREAM_RESUME_NONE);
  });

  // #1645 (clear-on-abort): an ABORTED server-side turn must also supersede the
  // terminal record, not just a completed one. The conversation has moved on
  // either way; only a fresh error should leave a terminal to replay. The
  // client-submit path clears eagerly, so this gap is reachable only for turns
  // driven purely server-side (`saveMessages` / `continueLastTurn` with an
  // external abort signal).
  // A turn stopped before it starts stores nothing and calls nothing. The
  // conversation did not move, so the record of the failure before it stays
  // for a client that reconnects.
  it("still tells a tab how its request ended after a later turn was stopped before it started (#1645)", async () => {
    const room = `terminal-untouched-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const STREAM_ERROR = "Provider returned HTTP 500.";
    expect(await agentStub.driveErroredTurnForTest(STREAM_ERROR)).toBe("error");
    const [requestId] = await agentStub.endedRequestIdsForTest();

    const aborted = await agentStub.driveAbortedTurnForTest("before");
    expect(aborted).toEqual({
      status: "aborted",
      userTexts: ["hello"],
      chatCalls: 0
    });

    const asked = await endsOnReconnect(room, [requestId]);
    expect(asked.end).toMatchObject({
      id: requestId,
      done: true,
      error: true,
      body: STREAM_ERROR
    });
  });

  // #1645 (record-on-error): a terminal NON-exhaustion error (e.g. a provider
  // 500 surfaced as a stream `error` part) must also be durably recorded, not
  // just broadcast transiently — otherwise a client disconnected at that moment
  // never learns the turn failed and stays frozen on reconnect. Brings ai-chat
  // to parity with Think's `_fireResponseHook`, which records on `error`.
  it("tells a tab that reconnects how the request it waited on ended in error (#1645)", async () => {
    const room = `terminal-error-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const STREAM_ERROR = "Provider returned HTTP 500.";

    // A turn ends in a stream error with no client connected.
    expect(await agentStub.driveErroredTurnForTest(STREAM_ERROR)).toBe("error");
    const [requestId] = await agentStub.endedRequestIdsForTest();

    // A tab that was waiting on that request reconnects and asks: it learns
    // the turn failed, rather than being told nothing streams.
    const asked = await endsOnReconnect(room, [requestId]);
    expect(
      asked.end,
      `expected the request's end on reconnect; received frame types: ${JSON.stringify(asked.types)}`
    ).toMatchObject({
      id: requestId,
      done: true,
      error: true,
      body: STREAM_ERROR
    });

    // A page loaded afterwards waits on no request, and is told too: the
    // failed turn is the last thing that happened in the chat.
    const unnamed = await endsOnReconnect(room, []);
    expect(unnamed.end).toMatchObject({
      id: requestId,
      error: true,
      body: STREAM_ERROR
    });
  });

  it("tells a page loaded after an upgrade of the error an earlier version's last turn ended in, once carried (#1645)", async () => {
    const room = `terminal-released-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const TERMINAL = "Recovery exhausted — the assistant could not finish.";
    await agentStub
      .leaveReleasedLastTerminalForTest({
        requestId: "req-released",
        body: TERMINAL
      })
      .catch(() => {});

    // The page waits on no request.
    const told = await endsOnReconnect(room, []);
    expect(told.end).toMatchObject({
      id: "req-released",
      error: true,
      body: TERMINAL
    });
    // Read once: the earlier version's record is gone.
    const again = await getTestAgent(room);
    expect(await again.hasReleasedLastTerminalForTest()).toBe(false);
  });

  // #1645 (clear-on-chat-clear): clearing the conversation must also drop the
  // terminal record. Otherwise a stale exhaustion replays onto the now-empty
  // chat the next time a client connects and runs the resume probe.
});

// Slice 3b (#1626): the live-stream inactivity watchdog. With
// `chatStreamStallTimeoutMs > 0`, a model/transport stream that parks between
// chunks is aborted and routed into the SAME bounded-recovery machinery a
// deploy/eviction interruption uses, instead of leaving the turn hung forever.
describe("stall watchdog (chatStreamStallTimeoutMs)", () => {
  it("retries a stalled live stream inside the turn, which completes with the partial kept", async () => {
    const room = `stall-route-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);

    // The model streams a partial then hangs; the watchdog trips after the gap.
    const stalled: unknown[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      // Only this test's agent: the channel carries every agent's events.
      if (event.name === room && event.type === "chat:stream:stalled") {
        stalled.push(event.payload);
      }
    });
    let status: string;
    try {
      status = await agentStub.driveStallingTurnForTest({
        timeoutMs: 150,
        hangTurns: 1
      });
    } finally {
      unsubscribe();
    }
    // The stall is observable, as in `Think`.
    expect(stalled).toEqual([expect.objectContaining({ timeoutMs: 150 })]);

    // The stalled attempt is retried inside the turn, which completes.
    expect(status).toBe("completed");

    // The partial generated before the stall was persisted (not lost), so the
    // continuation re-anchors onto it rather than re-running from scratch.
    const messages = (await agentStub.getPersistedMessages()) as Array<{
      role: string;
      parts: Array<{ type: string; text?: string }>;
    }>;
    const assistant = messages.find((m) => m.role === "assistant");
    expect(assistant, `messages=${JSON.stringify(messages)}`).toBeTruthy();
    expect(
      assistant?.parts.some(
        (p) =>
          p.type === "text" && (p.text ?? "").includes("partial before stall")
      )
    ).toBe(true);
  });

  it("bounds a turn that streams a chunk and stalls on every attempt", async () => {
    const agentStub = await getTestAgent(
      `stall-progress-${crypto.randomUUID()}`
    );
    await agentStub.setChatRecoveryConfigForTest({ maxAttempts: 2 });

    // Every attempt streams a partial (progress) and then hangs.
    expect(
      await agentStub.driveStallingTurnForTest({
        timeoutMs: 100,
        hangTurns: 20
      })
    ).toBe("error");

    // The first attempt and two recoveries of it, and no more afterwards.
    expect(await agentStub.getOnChatMessageCallCount()).toBe(3);
    await agentStub.waitForIdleForTest();
    expect(await agentStub.getOnChatMessageCallCount()).toBe(3);
  }, 15_000);

  it("passes a healthy (non-stalling) stream through unchanged when the watchdog is armed", async () => {
    const room = `stall-healthy-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);

    // Arm the watchdog with a timeout comfortably above the (effectively
    // instant) inter-chunk gap of a healthy SSE stream. The guarded read path
    // must pass a non-stalling stream through unchanged — the turn completes
    // normally, with no recovery incident and no continuation scheduled, and
    // the watchdog timer must be cleared on completion (no spurious late trip).
    await agentStub.setChatStreamStallTimeoutForTest(1000);
    expect(await agentStub.driveSuccessfulTurnForTest()).toBe("completed");

    expect(await agentStub.getChatRecoveryIncidentsForTest()).toHaveLength(0);
    expect(
      await agentStub.getScheduleCountForCallback("_chatRecoveryContinue")
    ).toBe(0);
  });

  it("does not arm the watchdog when the stall timeout is 0 (default, opt-in)", async () => {
    const room = `stall-off-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);

    // Timeout 0 => watchdog disabled. A normal (non-hanging) turn completes as
    // usual with no recovery incident and no continuation scheduled.
    await agentStub.setChatStreamStallTimeoutForTest(0);
    expect(await agentStub.driveSuccessfulTurnForTest()).toBe("completed");

    expect(await agentStub.getChatRecoveryIncidentsForTest()).toHaveLength(0);
    expect(
      await agentStub.getScheduleCountForCallback("_chatRecoveryContinue")
    ).toBe(0);
  });
});

/**
 * A tab connects and asks about the requests it still waits on, as the
 * client does after a reconnect. Returns the end frame it was given for one
 * of them, if any, and the types of every frame it got.
 */
async function endsOnReconnect(
  room: string,
  requestIds: string[]
): Promise<{ end?: Record<string, unknown>; types: unknown[] }> {
  const { ws } = await connectChatWS(
    `/agents/chat-recovery-test-agent/${room}`
  );
  const received: Array<Record<string, unknown>> = [];
  const answered = new Promise<void>((resolve) => {
    ws.addEventListener("message", (event: MessageEvent) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(event.data as string) as Record<string, unknown>;
      } catch {
        return;
      }
      received.push(frame);
      if (frame.type === MessageType.CF_AGENT_STREAM_RESUMING) {
        // An ended request is offered like a stream: accept it.
        ws.send(
          JSON.stringify({
            type: MessageType.CF_AGENT_STREAM_RESUME_ACK,
            id: frame.id
          })
        );
      }
      if (
        frame.type === MessageType.CF_AGENT_STREAM_RESUME_NONE ||
        (frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frame.done === true)
      ) {
        resolve();
      }
    });
  });
  ws.send(
    JSON.stringify({
      type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST,
      requestIds,
      probeId: crypto.randomUUID()
    })
  );
  await answered;
  await socketBarrier(ws, received);
  ws.close(1000);
  return {
    end: received.find(
      (frame) =>
        frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
        frame.done === true
    ),
    types: received.map((frame) => frame.type)
  };
}

/** The text of every stored assistant message, joined. */
async function storedAssistantText(agentStub: {
  getPersistedMessages(): Promise<unknown>;
}): Promise<string> {
  return (
    (await agentStub.getPersistedMessages()) as Array<{
      role: string;
      parts: Array<{ type: string; text?: string }>;
    }>
  )
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.parts)
    .map((part) => part.text ?? "")
    .join("");
}

describe("provider errors the chat turn reads itself", () => {
  it.each([
    ["a rate limit", 429, "Rate limit reached for requests"],
    ["an overloaded provider", 529, "Overloaded"],
    ["a server error", 503, "Service unavailable"]
  ])(
    "retries %s mid-stream inside the turn, which completes",
    async (_what, status, msg) => {
      const agentStub = await getTestAgent(
        `provider-error-${status}-${crypto.randomUUID()}`
      );
      expect(
        await agentStub.driveFailingReaderTurnForTest(msg, 1, {
          statusCode: status
        })
      ).toBe("completed");
      // The failed attempt's text is kept and the retry's follows it.
      const reply = await storedAssistantText(agentStub);
      expect(reply).toContain("partial before failure");
      expect(reply).toContain("Continued response.");
    }
  );

  it("reads a streamText provider error when the app lets it fail the stream", async () => {
    const agentStub = await getTestAgent(
      `provider-error-streamtext-${crypto.randomUUID()}`
    );
    // Read as transient: the turn is retried and completes.
    expect(await agentStub.driveStreamTextProviderErrorForTest(429, true)).toBe(
      "completed"
    );
  });

  it("reads an in-stream overload the app's onError sends as JSON", async () => {
    const agentStub = await getTestAgent(
      `provider-error-overload-${crypto.randomUUID()}`
    );
    // Read as transient: the turn is retried and completes.
    expect(await agentStub.driveStreamTextProviderErrorForTest(0, true)).toBe(
      "completed"
    );
  });

  it("cannot read a provider error that toUIMessageStreamResponse() masked", async () => {
    // The default `onError` sends "An error occurred." with no status.
    const agentStub = await getTestAgent(
      `provider-error-masked-${crypto.randomUUID()}`
    );
    expect(
      await agentStub.driveStreamTextProviderErrorForTest(429, false)
    ).toBe("error");
  });

  it("leaves an error the provider says nothing about terminal", async () => {
    const agentStub = await getTestAgent(
      `provider-error-401-${crypto.randomUUID()}`
    );
    expect(
      await agentStub.driveFailingReaderTurnForTest("Invalid API key", 1, {
        statusCode: 401
      })
    ).toBe("error");
  });
});

describe("platform-transient reader errors (#1964)", () => {
  it("retries a dropped connection mid-stream inside the turn, which completes", async () => {
    const agentStub = await getTestAgent(
      `transient-reader-${crypto.randomUUID()}`
    );

    expect(
      await agentStub.driveFailingReaderTurnForTest("Network connection lost.")
    ).toBe("completed");

    const reply = await storedAssistantText(agentStub);
    expect(reply).toContain("partial before failure");
    expect(reply).toContain("Continued response.");
  });

  it("retries a recovery attempt whose model call failed with a platform transient, reported in the stream", async () => {
    const agentStub = await getTestAgent(
      `transient-in-recovery-${crypto.randomUUID()}`
    );

    // The reply is cut off by a dropped connection; the attempt that
    // continues it fails the same way, and the app's stream says so as an
    // error chunk. It is tried again, not ended as the turn's error.
    expect(
      await agentStub.driveFailingRecoveryAttemptForTest(
        "Network connection lost."
      )
    ).toBe("completed");

    const reply = await storedAssistantText(agentStub);
    expect(reply).toContain("partial before failure");
    expect(reply).toContain("Continued response.");
  });

  it("retries a first model call that failed with a platform transient, reported in the stream", async () => {
    const agentStub = await getTestAgent(
      `transient-first-call-${crypto.randomUUID()}`
    );

    expect(
      await agentStub.driveFailingFirstCallForTest("Network connection lost.")
    ).toBe("completed");
    expect((await storedAssistantText(agentStub)).length).toBeGreaterThan(0);
  });

  it("ends a recovery attempt whose model call failed for good as the turn's error", async () => {
    const agentStub = await getTestAgent(
      `terminal-in-recovery-${crypto.randomUUID()}`
    );

    expect(
      await agentStub.driveFailingRecoveryAttemptForTest("Invalid API key")
    ).toBe("error");
  });

  it.each([
    ["before the first chunk", "none", false],
    ["before the first chunk", "none", true],
    ["after a start-only chunk", "start-only", false],
    ["after a start-only chunk", "start-only", true]
  ] as const)(
    "re-runs a new turn that failed %s (prelude %s, prior assistant %s)",
    async (_when, prelude, priorAssistant) => {
      const agentStub = await getTestAgent(
        `transient-empty-${prelude}-${priorAssistant}-${crypto.randomUUID()}`
      );

      expect(
        await agentStub.driveFailingReaderTurnForTest(
          "Network connection lost.",
          1,
          { prelude, priorAssistant }
        )
      ).toBe("completed");

      type Stored = Array<{
        id: string;
        role: string;
        parts: Array<{ type: string; text?: string }>;
      }>;
      const textOf = (m: Stored[number]) =>
        m.parts.map((p) => p.text ?? "").join("");
      await expect
        .poll(
          async () => {
            const stored = (await agentStub.getPersistedMessages()) as Stored;
            const last = stored[stored.length - 1];
            return last?.role === "assistant" ? textOf(last) : "";
          },
          { timeout: 5000 }
        )
        .toBe("Continued response.");

      const stored = (await agentStub.getPersistedMessages()) as Stored;
      expect(stored.map((m) => m.role)).toEqual(
        priorAssistant
          ? ["user", "assistant", "user", "assistant"]
          : ["user", "assistant"]
      );
      if (priorAssistant) {
        expect(textOf(stored[1])).toBe("Earlier answer.");
      }
    }
  );

  it("honours onChatRecovery declining the continuation", async () => {
    const agentStub = await getTestAgent(
      `transient-declined-${crypto.randomUUID()}`
    );
    await agentStub.setRecoveryOverride({ continue: false });

    expect(
      await agentStub.driveFailingReaderTurnForTest("Network connection lost.")
    ).toBe("error");

    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await agentStub.getFailingReaderCallsForTest()).toBe(1);
    expect(await agentStub.getOnChatMessageCallCount()).toBe(1);
  });

  it("passes what the turn stashed and its start time to onChatRecovery", async () => {
    const agentStub = await getTestAgent(
      `transient-context-${crypto.randomUUID()}`
    );
    await agentStub.setRecoveryOverride({ continue: false });
    await agentStub.setStashData({ responseId: "r-123" });
    const before = Date.now();

    expect(
      await agentStub.driveFailingReaderTurnForTest("Network connection lost.")
    ).toBe("error");

    const contexts = (await agentStub.getRecoveryContexts()) as Array<{
      recoveryData: unknown;
      createdAt: number;
    }>;
    expect(contexts).toHaveLength(1);
    expect(contexts[0].recoveryData).toEqual({ responseId: "r-123" });
    expect(contexts[0].createdAt).toBeGreaterThanOrEqual(before);
    // When the turn began, not when its recovery did.
    expect(contexts[0].createdAt).toBeLessThanOrEqual(Date.now());
  });

  it("ends a transient failure the app declines to continue as the stream error, and records it", async () => {
    const room = `transient-declined-record-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    await agentStub.setRecoveryOverride({ continue: false });

    expect(
      await agentStub.driveFailingReaderTurnForTest("Network connection lost.")
    ).toBe("error");

    // A tab that waited on it and was away learns what happened.
    const [requestId] = await agentStub.endedRequestIdsForTest();
    const asked = await endsOnReconnect(room, [requestId]);
    expect(asked.end).toMatchObject({
      id: requestId,
      done: true,
      error: true,
      body: "Network connection lost."
    });
  });

  it("exhausts repeated disconnects on the transient retry budget", async () => {
    const agentStub = await getTestAgent(
      `transient-budget-${crypto.randomUUID()}`
    );
    await agentStub.setChatRecoveryConfigForTest({ maxAttempts: 2 });

    expect(
      await agentStub.driveFailingReaderTurnForTest(
        "Network connection lost.",
        10
      )
    ).toBe("error");

    // The first attempt and two recoveries of it: the budget.
    expect(await agentStub.getFailingReaderCallsForTest()).toBe(3);
  }, 20_000);

  it("keeps an application error terminal", async () => {
    const agentStub = await getTestAgent(
      `app-reader-error-${crypto.randomUUID()}`
    );
    expect(await agentStub.driveFailingReaderTurnForTest("boom")).toBe("error");
    expect(await agentStub.getChatRecoveryIncidentsForTest()).toHaveLength(0);
  });

  it("leaves a deploy reset to the restart's recovery", async () => {
    const agentStub = await getTestAgent(
      `deploy-reader-error-${crypto.randomUUID()}`
    );
    expect(
      await agentStub.driveFailingReaderTurnForTest(
        "Durable Object reset because its code was updated."
      )
    ).toBe("error");
    expect(await agentStub.getChatRecoveryIncidentsForTest()).toHaveLength(0);
  });

  type Stored = Array<{
    role: string;
    parts: Array<{ type: string; text?: string }>;
  }>;
  const textsOf = async (agentStub: ChatRecoveryTestStub) =>
    ((await agentStub.getPersistedMessages()) as Stored).map((m) =>
      m.parts.map((p) => p.text ?? "").join("")
    );

  it("drops the partial and retries the turn when onChatRecovery returns persist: false", async () => {
    const agentStub = await getTestAgent(
      `transient-no-persist-${crypto.randomUUID()}`
    );
    await agentStub.setRecoveryOverride({ persist: false });

    expect(
      await agentStub.driveFailingReaderTurnForTest("Network connection lost.")
    ).toBe("completed");

    expect(await textsOf(agentStub)).toEqual([
      "tell me a long story",
      "Continued response."
    ]);
  });

  it("drops an early-persisted approval request with the partial under persist: false", async () => {
    const agentStub = await getTestAgent(
      `transient-no-persist-approval-${crypto.randomUUID()}`
    );
    await agentStub.setRecoveryOverride({ persist: false });

    expect(
      await agentStub.driveFailingReaderTurnForTest(
        "Network connection lost.",
        1,
        { prelude: "approval" }
      )
    ).toBe("completed");

    expect(await textsOf(agentStub)).toEqual([
      "tell me a long story",
      "Continued response."
    ]);
    const stored = (await agentStub.getPersistedMessages()) as Stored;
    expect(
      stored
        .flatMap((m) => m.parts.map((p) => p.type))
        .filter((type) => type.startsWith("tool-"))
    ).toEqual([]);
  });

  it("publishes chat:recovery:exhausted, not failed, when the budget ends a turn", async () => {
    const room = `exhausted-event-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const events: Array<{ type: string; reason?: unknown }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        events.push({
          type: event.type,
          reason: (event.payload as { reason?: unknown }).reason
        });
      }
    });
    try {
      await agentStub.setChatRecoveryConfigForTest({
        maxAttempts: 1,
        terminalMessage: "Gave up."
      });
      // Every attempt streams a little and stalls: the budget is spent.
      expect(
        await agentStub.driveStallingTurnForTest({
          timeoutMs: 100,
          hangTurns: 20
        })
      ).toBe("error");
      expect(events.at(-1)).toEqual({
        type: "chat:recovery:exhausted",
        reason: "max_attempts_exceeded"
      });
      expect(events.map((event) => event.type)).not.toContain(
        "chat:recovery:failed"
      );
    } finally {
      unsubscribe();
    }
  }, 15_000);

  it("gives up a turn the memory-limit breaker seals: onExhausted with out_of_memory, the event, one error end", async () => {
    const room = `sealed-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const events: Array<{ type: string; reason?: unknown }> = [];
    const unsubscribe = subscribe("chat", (event) => {
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        events.push({
          type: event.type,
          reason: (event.payload as { reason?: unknown }).reason
        });
      }
    });
    try {
      const left = await agentStub.sealCutOffTurnForTest("sealed-1");
      expect(left.exhausted).toEqual(["out_of_memory"]);
      expect(events).toEqual([
        { type: "chat:recovery:exhausted", reason: "out_of_memory" }
      ]);
      // The app hears of the end once, and Tasks has failed the run.
      expect(left.responses).toEqual([
        { requestId: "sealed-1", status: "error", parts: 0 }
      ]);
      expect(left.run).toBe("error");
    } finally {
      unsubscribe();
    }
  });

  it("completes after two transient failures in a row, and says the recovery completed", async () => {
    const room = `transient-chain-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const events: string[] = [];
    const unsubscribe = subscribe("chat", (event) => {
      // Only this test's agent: the channel carries every agent's events,
      // and an earlier test's recovery can still be ending.
      if (event.name === room && event.type.startsWith("chat:recovery:")) {
        events.push(event.type);
      }
    });
    try {
      expect(
        await agentStub.driveFailingReaderTurnForTest(
          "Network connection lost.",
          2
        )
      ).toBe("completed");

      expect((await textsOf(agentStub)).at(-1)).toContain(
        "Continued response."
      );
      expect(await agentStub.getFailingReaderCallsForTest()).toBe(2);
      expect(events).not.toContain("chat:recovery:failed");
      expect(events.at(-1)).toBe("chat:recovery:completed");
    } finally {
      unsubscribe();
    }
  }, 20_000);

  it("says the chat is recovering while a turn waits for its next attempt, and stops saying so when the turn ends (#1620)", async () => {
    const room = `transient-recovering-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    // A tab is connected throughout.
    const { ws } = await connectChatWS(
      `/agents/chat-recovery-test-agent/${room}`
    );
    const received = seenFrames(ws) as Array<{ type?: string }>;
    const recoveringFrames = () =>
      received.filter(
        (frame) => frame.type === MessageType.CF_AGENT_CHAT_RECOVERING
      ).length;

    // The first attempt fails and the next one is a minute away.
    const requestId = await agentStub.startFailingReaderTurnForTest(
      "Network connection lost.",
      1,
      HELD_BACKOFF
    );
    await vi.waitFor(async () =>
      expect((await agentStub.getChatRecoveringForTest())?.requestId).toBe(
        requestId
      )
    );
    // The tab is told.
    await socketBarrier(ws, received);
    expect(recoveringFrames()).toBe(1);

    // The wait ends, the turn completes, the status is cleared and the tab
    // is told again.
    await agentStub.endRetryWaitsForTest();
    expect(await agentStub.startedFailingTurnStatusForTest()).toBe("completed");
    await vi.waitFor(async () =>
      expect(await agentStub.getChatRecoveringForTest()).toBeNull()
    );
    await socketBarrier(ws, received);
    expect(recoveringFrames()).toBe(2);
    ws.close(1000);
  }, 30_000);

  it("tells a tab that connects while a turn waits for its next attempt that the chat is recovering (#1620)", async () => {
    const room = `recovering-connect-live-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const requestId = await agentStub.startFailingReaderTurnForTest(
      "Network connection lost.",
      1,
      HELD_BACKOFF
    );

    // The turn's stream is still open while it waits: the tab is offered it
    // and is told the chat is recovering.
    const { ws } = await connectChatWS(
      `/agents/chat-recovery-test-agent/${room}`
    );
    const received = seenFrames(ws) as Array<{
      type?: string;
      recovering?: boolean;
      id?: string;
    }>;
    await socketBarrier(ws, received);
    expect(
      received.filter(
        (frame) => frame.type === MessageType.CF_AGENT_CHAT_RECOVERING
      )
    ).toEqual([expect.objectContaining({ recovering: true, id: requestId })]);

    await agentStub.endRetryWaitsForTest();
    expect(await agentStub.startedFailingTurnStatusForTest()).toBe("completed");
    ws.close(1000);
  }, 30_000);

  it("sends every tab, the one that asked included, the stored messages once after a recovered turn ends", async () => {
    const room = `recovered-messages-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);
    const path = `/agents/chat-recovery-test-agent/${room}`;
    const asker = await connectChatWS(path);
    const other = await connectChatWS(path);
    const askerFrames = seenFrames(asker.ws) as Array<Record<string, unknown>>;
    const otherFrames = seenFrames(other.ws) as Array<Record<string, unknown>>;
    await agentStub.armHeldFailingTurnForTest("Network connection lost.");

    const requestId = crypto.randomUUID();
    asker.ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: requestId,
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                id: "u-recovered",
                role: "user",
                parts: [{ type: "text", text: "tell me a long story" }]
              }
            ]
          })
        }
      })
    );
    await vi.waitFor(
      () =>
        expect(
          askerFrames.some(
            (frame) => frame.type === MessageType.CF_AGENT_CHAT_RECOVERING
          )
        ).toBe(true),
      { timeout: 10_000 }
    );
    await agentStub.endRetryWaitsForTest();
    await vi.waitFor(
      () =>
        expect(
          askerFrames.some(
            (frame) =>
              frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
              frame.id === requestId &&
              frame.done === true
          )
        ).toBe(true),
      { timeout: 10_000 }
    );
    await socketBarrier(asker.ws, askerFrames);
    await socketBarrier(other.ws, otherFrames);

    const stored = await agentStub.getPersistedMessages();
    for (const frames of [askerFrames, otherFrames]) {
      const end = frames.findIndex(
        (frame) =>
          frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frame.id === requestId &&
          frame.done === true
      );
      // The recovered attempt's last chunk.
      let lastChunk = end - 1;
      while (
        lastChunk >= 0 &&
        !(
          frames[lastChunk].type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frames[lastChunk].done !== true
        )
      ) {
        lastChunk--;
      }
      const lists = frames.filter(
        (frame, index) =>
          frame.type === MessageType.CF_AGENT_CHAT_MESSAGES && index > lastChunk
      );
      // One list once the recovered reply is done, with what the chat
      // stored. It follows the end frame: a tab still reading the reply's
      // stream keeps what it drew from it over a list.
      expect(lists).toHaveLength(1);
      expect(frames.indexOf(lists[0])).toBeGreaterThan(end);
      expect(lists[0].messages).toEqual(stored);
    }
    asker.ws.close(1000);
    other.ws.close(1000);
  }, 30_000);

  it("settles a server tool its reply was cut off in as the release did, through repairInterruptedToolPart", async () => {
    const agentStub = await getTestAgent(
      `server-tool-cut-${crypto.randomUUID()}`
    );
    expect(
      await agentStub.driveFailingReaderTurnForTest(
        "Network connection lost.",
        1,
        { prelude: "server-tool" }
      )
    ).toBe("completed");
    const messages = (await agentStub.getPersistedMessages()) as ChatMessage[];
    const call = messages
      .flatMap((message) => message.parts)
      .find(
        (part) => (part as { toolCallId?: string }).toolCallId === "call-server"
      ) as { state?: string; errorText?: string } | undefined;
    expect(call).toMatchObject({
      state: "output-error",
      errorText:
        "The tool call was interrupted before a result was recorded. The tool may still have run."
    });
  }, 20_000);

  it("ends the turn's run when the user stops it while it waits for its next attempt", async () => {
    const room = `transient-cancel-run-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);

    // The wait for the next attempt is a minute: only the stop can end it.
    const stoppedId = await agentStub.startFailingReaderTurnForTest(
      "Network connection lost.",
      1,
      HELD_BACKOFF
    );

    const { ws } = await connectChatWS(
      `/agents/chat-recovery-test-agent/${room}`
    );
    const frames = seenFrames(ws) as Array<Record<string, unknown>>;
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
        id: stoppedId
      })
    );
    // The stop ends the turn: its caller gets its result now, not in a
    // minute.
    expect(await agentStub.startedFailingTurnStatusForTest()).toBe("aborted");
    // Its recovery is over: the tab's recovering status goes off (#1620).
    await expect
      .poll(
        () =>
          frames
            .filter(
              (frame) => frame.type === MessageType.CF_AGENT_CHAT_RECOVERING
            )
            .at(-1)?.recovering,
        { timeout: 5_000 }
      )
      .toBe(false);
    ws.close(1000);

    // Its run is gone (nothing holds the lane for a minute), and the model
    // was not asked again.
    expect(await agentStub.openChatLaneRunsForTest()).toBe(0);
    expect(await agentStub.getFailingReaderCallsForTest()).toBe(1);
  }, 30_000);

  // Replays of paths the chat recovery model (verify-chat) found.
  it("stops a turn the user cancels while its next attempt waits on the model", async () => {
    const room = `transient-cancel-running-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);

    // The first attempt is cut off; the next one starts three seconds later
    // and is held on the model.
    const stoppedId = await agentStub.startFailingReaderTurnForTest(
      "Network connection lost.",
      1,
      { responseHeaders: { "retry-after": "3" }, waitsAtLeastMs: 1_000 }
    );
    await agentStub.holdNextTurnForTest();
    await expect
      .poll(() => agentStub.isTurnHeldForTest(), { timeout: 10_000 })
      .toBe(true);

    // A tab presses stop: it knows the turn by its request id.
    const { ws } = await connectChatWS(
      `/agents/chat-recovery-test-agent/${room}`
    );
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_CHAT_REQUEST_CANCEL,
        id: stoppedId
      })
    );
    await socketBarrier(ws, seenFrames(ws));
    // The model answers.
    await agentStub.releaseHeldTurnForTest();
    expect(await agentStub.startedFailingTurnStatusForTest()).toBe("aborted");
    ws.close(1000);

    // What the stopped attempt would have said is not in the reply.
    expect(await storedAssistantText(agentStub)).not.toContain(
      "Continued response."
    );
    expect(await agentStub.openChatLaneRunsForTest()).toBe(0);
  }, 20_000);

  it("a tab that opens after a reset cut a recovered attempt is offered the reply and shown the rest of it (F26)", async () => {
    const room = `reset-in-recovery-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);

    // The first attempt is cut off; the next one is held on the model, and
    // a reset cuts that one too. The attempt after it is held as well, so
    // the reply is still on its way when the tab asks.
    const requestId = await agentStub.startFailingReaderTurnForTest(
      "Network connection lost.",
      1,
      { responseHeaders: { "retry-after": "1" }, waitsAtLeastMs: 500 }
    );
    await agentStub.holdNextTurnForTest();
    await expect
      .poll(() => agentStub.isTurnHeldForTest(), { timeout: 10_000 })
      .toBe(true);
    await agentStub.resetHoldingNextTurnForTest().catch(() => {});

    // A tab opens, the first thing the new isolate sees, and asks what is
    // going on: it waits on no request.
    const { ws } = await connectChatWS(
      `/agents/chat-recovery-test-agent/${room}`
    );
    const frames = seenFrames(ws) as Array<Record<string, unknown>>;
    const ended = new Promise<void>((resolve) => {
      ws.addEventListener("message", (event: MessageEvent) => {
        const frame = JSON.parse(event.data as string) as Record<
          string,
          unknown
        >;
        if (frame.type === MessageType.CF_AGENT_STREAM_RESUMING) {
          ws.send(
            JSON.stringify({
              type: MessageType.CF_AGENT_STREAM_RESUME_ACK,
              id: frame.id
            })
          );
        }
        if (
          frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frame.done === true
        ) {
          resolve();
        }
      });
    });
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_STREAM_RESUME_REQUEST,
        probeId: "p-f26"
      })
    );
    await socketBarrier(ws, frames);
    const restarted = await getTestAgent(room);
    await expect
      .poll(() => restarted.isTurnHeldForTest(), { timeout: 10_000 })
      .toBe(true);
    await restarted.releaseHeldTurnForTest();
    await ended;
    // The stored messages follow the end frame.
    await vi.waitFor(() =>
      expect(frames.map((frame) => frame.type)).toContain(
        MessageType.CF_AGENT_CHAT_MESSAGES
      )
    );
    ws.close(1000);

    const types = frames.map((frame) => frame.type);
    expect(types).toContain(MessageType.CF_AGENT_STREAM_RESUMING);
    expect(types).not.toContain(MessageType.CF_AGENT_STREAM_RESUME_NONE);
    expect(types).toContain(MessageType.CF_AGENT_CHAT_MESSAGES);
    expect(
      frames.find(
        (frame) =>
          frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frame.done === true
      )
    ).toMatchObject({ id: requestId, outcome: "completed" });
  }, 30_000);

  it.each([
    ["keeps the reply", { continue: false }, true],
    ["does not keep the reply", { continue: false, persist: false }, false]
  ] as const)(
    "a turn given up after a reset reports its end to onChatResponse once, when the app %s",
    async (_name, answer, kept) => {
      const room = `given-up-after-reset-${crypto.randomUUID()}`;
      const agentStub = await getTestAgent(room);
      // The first attempt streams a little and is cut off; the next one is
      // held on the model, and a reset cuts that one too.
      const requestId = await agentStub.startFailingReaderTurnForTest(
        "Network connection lost.",
        1,
        { responseHeaders: { "retry-after": "1" }, waitsAtLeastMs: 500 }
      );
      await agentStub.holdNextTurnForTest();
      await expect
        .poll(() => agentStub.isTurnHeldForTest(), { timeout: 10_000 })
        .toBe(true);
      // From here the app declines to continue.
      await agentStub.answerRecoveryAcrossResetsForTest(answer);
      await agentStub.resetHoldingNextTurnForTest().catch(() => {});

      // The new isolate knows nothing of the turn but its run: the end is
      // still the app's to hear, once.
      const restarted = await getTestAgent(room);
      await expect
        .poll(() => restarted.endedResponsesForTest(), { timeout: 10_000 })
        .toHaveLength(1);
      const [ended] = await restarted.endedResponsesForTest();
      expect(ended).toMatchObject({ requestId, status: "error" });
      expect(ended.parts > 0).toBe(kept);
    },
    30_000
  );

  it("abortAllRequests() stops a turn that waits for its next attempt", async () => {
    const room = `transient-stop-all-${crypto.randomUUID()}`;
    const agentStub = await getTestAgent(room);

    // The wait for the next attempt is a minute: only the stop can end it.
    await agentStub.startFailingReaderTurnForTest(
      "Network connection lost.",
      1,
      HELD_BACKOFF
    );

    // The app stops everything. No model call is running: the waiting turn
    // is all there is to stop.
    await agentStub.abortAllRequestsForTest();

    expect(await agentStub.startedFailingTurnStatusForTest()).toBe("aborted");
    expect(await agentStub.openChatLaneRunsForTest()).toBe(0);
    expect(await agentStub.getOnChatMessageCallCount()).toBe(1);
  }, 20_000);

  it.each([
    ["once", 1],
    ["again while it recovers", 2]
  ])(
    "answers a question sent while a turn waits for its next attempt after that turn's reply, cut off %s",
    async (_, cuts) => {
      const room = `transient-newer-question-${crypto.randomUUID()}`;
      const agentStub = await getTestAgent(room);

      // The first turn is cut off and waits a minute for its next attempt.
      // With two cuts, that attempt is cut off too and waits again.
      await agentStub.startFailingReaderTurnForTest(
        "Network connection lost.",
        cuts,
        HELD_BACKOFF
      );
      const stored = (await agentStub.getPersistedMessages()) as ChatMessage[];

      // A tab sends a second question during the wait. It waits in the lane
      // behind the first turn, which holds it (ChatOrder).
      const { ws } = await connectChatWS(
        `/agents/chat-recovery-test-agent/${room}`
      );
      const question: ChatMessage = {
        id: "user-second",
        role: "user",
        parts: [{ type: "text", text: "Never mind, something else" }]
      };
      let answered = false;
      ws.addEventListener("message", (event: MessageEvent) => {
        const frame = JSON.parse(event.data as string) as {
          type?: string;
          id?: string;
          done?: boolean;
        };
        if (
          frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frame.id === "req-second" &&
          frame.done
        ) {
          answered = true;
        }
      });
      ws.send(
        JSON.stringify({
          type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
          id: "req-second",
          init: {
            method: "POST",
            body: JSON.stringify({ messages: [...stored, question] })
          }
        })
      );
      // The question is queued behind the turn whose recovery still backs
      // off: its lane run is open beside that turn's, and nothing ran.
      await vi.waitFor(
        async () => {
          expect(await agentStub.openChatLaneRunsForTest()).toBe(2);
        },
        { timeout: 10_000, interval: 20 }
      );
      expect(answered).toBe(false);
      expect(await agentStub.getOnChatMessageCallCount()).toBe(1);

      // Now the waits end, one for each cut: the first turn is finished,
      // and the question is answered after it.
      await vi.waitFor(
        async () => {
          await agentStub.endRetryWaitsForTest();
          expect(answered).toBe(true);
        },
        { timeout: 10_000, interval: 50 }
      );
      await agentStub.waitForIdleForTest();
      ws.close(1000);

      // The recovered reply comes first, then the question and its answer.
      const after = (await agentStub.getPersistedMessages()) as ChatMessage[];
      const at = after.findIndex((m) => m.id === "user-second");
      expect(at).toBeGreaterThan(0);
      expect(
        after
          .slice(0, at)
          .flatMap((m) => m.parts)
          .map((p) => (p as { text?: string }).text ?? "")
          .join("")
      ).toContain("Continued response.");
      expect(after.at(-1)?.role).toBe("assistant");
    },
    // Above the three bounded waits (10 s each) taken together.
    60_000
  );
});
