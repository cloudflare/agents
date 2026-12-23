/**
 * Running one chat recovery attempt as steps of a Task run: the run waits
 * for any requested backoff, then dispatches the bounded host callback
 * through model handoff. The durable recovery incident remains the source
 * of truth for attempt and work budgets. The run is a chat-turn run: the
 * one of the turn being recovered, or one started only for the attempt.
 * The recovery Task's own definition only finishes runs an earlier version
 * enqueued.
 *
 * @internal Sibling-package support for AI Chat and Think.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { TaskJson } from "../tasks";
import { MAX_SERIALIZED_BYTES } from "../tasks/serialization";
import type { TaskStep } from "../tasks/types";

/** Reserved Task definition shared by the chat hosts. */
export const CHAT_RECOVERY_TASK_NAME = "__cf_internal_chat_recovery";

/** Input persisted for one recovery continuation attempt. */
export type ChatRecoveryTaskInput = ChatRecoveryAttemptInput;

/** The host's bounded entry point for each continuation callback. */
export type ChatRecoveryTaskHooks = Record<
  ChatRecoveryScheduleCallback,
  (data: Record<string, unknown>) => Promise<void>
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseChatRecoveryTaskInput(input: unknown): ChatRecoveryTaskInput {
  if (!isRecord(input)) {
    throw new Error("Chat recovery Task input must be an object");
  }
  const callback = input.callback;
  if (
    callback !== "_chatRecoveryContinue" &&
    callback !== "_chatRecoveryRetry"
  ) {
    throw new Error("Chat recovery Task input has an unknown callback");
  }
  if (!isRecord(input.data)) {
    throw new Error("Chat recovery Task input data must be an object");
  }
  const delaySeconds = input.delaySeconds;
  if (
    typeof delaySeconds !== "number" ||
    !Number.isFinite(delaySeconds) ||
    delaySeconds < 0
  ) {
    throw new Error(
      "Chat recovery Task delaySeconds must be a finite non-negative number"
    );
  }
  return { callback, data: input.data, delaySeconds };
}

/**
 * Build the recovery Task's handler. Nothing enqueues this Task any more:
 * an attempt no turn's run keeps runs in a chat-turn run of its own
 * (`ChatTurns.startAttemptRun`). The definition stays registered to finish
 * the runs an earlier version enqueued, each of which is one attempt, and
 * is removed once no version that enqueued it is supported.
 */
export function createChatRecoveryTaskDefinition(
  hooks: ChatRecoveryTaskHooks
): (input: unknown, step: TaskStep) => Promise<void> {
  return async (unknownInput, step) => {
    await runChatRecoveryAttempt(
      step,
      hooks,
      parseChatRecoveryTaskInput(unknownInput)
    );
  };
}

/**
 * Run one recovery attempt as steps of `step`'s run: wait out its backoff,
 * then dispatch the host callback. `step`'s run is the chat-turn run that
 * recovers its own turn, one started only for the attempt, or a recovery
 * Task run an earlier version enqueued.
 */
export async function runChatRecoveryAttempt(
  step: TaskStep,
  hooks: ChatRecoveryTaskHooks,
  first: ChatRecoveryAttemptInput,
  /**
   * Told `true` as the run starts to wait out a backoff and `false` once
   * that wait is over. A wait that suspends the run is still going.
   */
  backingOff?: (waiting: boolean) => void
): Promise<void> {
  // An attempt that times out waiting for a stable chat plans the next one
  // (`rescheduleAfterStableTimeout`) into this run, bounded by the
  // incident's attempt budget: the run waits and dispatches it again.
  let input = first;
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    if (input.delaySeconds > 0) {
      backingOff?.(true);
      await step.sleep(`backoff${suffix}`, input.delaySeconds * 1000);
      backingOff?.(false);
    }
    const next = await step.do(
      `continuation${suffix}`,
      {
        retries: { limit: 3, delay: 100, backoff: "exponential" },
        timeout: "15 minutes"
      },
      async () => {
        let planned: ChatRecoveryAttemptInput | undefined;
        let open = true;
        try {
          await runAttempt.run(
            (attempt) => {
              if (!open || planned || !journalableAttempt(attempt)) {
                return false;
              }
              planned = attempt;
              return true;
            },
            () => hooks[input.callback](input.data)
          );
        } finally {
          open = false;
        }
        // SAFETY: the attempt is the recovery engine's JSON payload.
        return (planned ?? null) as unknown as TaskJson;
      }
    );
    if (!next) return;
    input = next as unknown as ChatRecoveryAttemptInput;
  }
}

const utf8 = new TextEncoder();

/**
 * Whether a recovery attempt fits in a step result (at most 1 MiB). One
 * carrying a larger request body gets a run of its own, whose input is
 * parted (`ChatTurns.startAttemptRun`).
 */
export function journalableAttempt(attempt: ChatRecoveryAttemptInput): boolean {
  return (
    utf8.encode(JSON.stringify(attempt)).byteLength <=
    MAX_SERIALIZED_BYTES - 1024
  );
}

/** Where a running recovery attempt plans the next one. */
const runAttempt = new AsyncLocalStorage<
  (attempt: ChatRecoveryAttemptInput) => boolean
>();

/** The scheduled-callback entrypoints a recovery schedule can target. */
export type ChatRecoveryScheduleCallback =
  | "_chatRecoveryContinue"
  | "_chatRecoveryRetry";

/** The schedule of an incident whose turn has returned. */
export type ChatRecoveryEndedTurn = { incidentId: string; delivery: number };

/**
 * One scheduled recovery attempt: the host callback, its payload, and how
 * long to wait first.
 *
 * @internal
 */
export type ChatRecoveryAttemptInput = {
  readonly callback: ChatRecoveryScheduleCallback;
  readonly data: Record<string, unknown>;
  readonly delaySeconds: number;
};
