/**
 * TEMPORARY: remove in the next minor. The recovered messenger replies
 * think@0.24.0 kept under `cf_think_messenger_recovery:`, carried as
 * deliveries: on the root
 * and in any sub-agent (0.24 kept most of them in a thread's sub-agent, of
 * this class or a resolver's), with or without messengers of its own. Each
 * is posted by the agent that owns the messenger.
 *
 * The sink stays after the import goes: a reply whose model call was tried
 * again posts through it.
 *
 * @internal
 */

import {
  deliveryDefinition,
  registerDeliverySink,
  releaseDelivery,
  sendDelivery
} from "agents/internal";
import {
  CHAT_RECOVERY_INCIDENT_KEY_PREFIX,
  CHAT_RECOVERY_TASK_NAME,
  type ChatRecoveryIncident
} from "agents/chat";
import type { Tasks } from "agents/tasks";
import {
  migrateLegacyRecoveredReplies,
  RECOVERED_REPLY_SINK,
  recoveredReplyId,
  recoveredReplyOutcome,
  recoveredReplySink,
  type RecoveredReplyClaim,
  type RecoveredReplyPost
} from "../messengers/recovered-reply";

/** @internal */
export type ReleasedReplies = {
  /**
   * Move the replies 0.24 kept into deliveries. Called at start.
   *
   * @param releaseRan - Whether 0.24 ran since its records were last moved.
   * @returns Whether every record was moved (false: a later start tries).
   */
  importAll(releaseRan: boolean): Promise<boolean>;
  /** Release the reply held for a 0.24 recovery incident. */
  release(
    incidentId: string,
    outcome: "completed" | "interrupted",
    text?: string
  ): Promise<boolean>;
};

/**
 * Register the recovered-reply sink, and 0.24's recovery job, on `tasks`.
 * `post` connects to whoever posts a piece of a reply.
 *
 * @internal
 */
export function releasedReplies(options: {
  tasks: Tasks;
  storage: DurableObjectStorage;
  post(): Promise<(input: RecoveredReplyPost) => Promise<{ chunks: number }>>;
  /**
   * A recovery job 0.24 queued has come due and held no messenger reply:
   * the host takes up the request it was to retry or continue.
   */
  takeUp?(data: Record<string, unknown>): Promise<void>;
}): ReleasedReplies {
  const { tasks, storage } = options;

  // A recovered reply is posted as Think posts it: the rest of the answer,
  // from its cursor, the apology, or the empty-response text.
  registerDeliverySink(
    tasks,
    RECOVERED_REPLY_SINK,
    recoveredReplySink(options.post)
  );

  /** Whether a 0.24 recovery incident is over (or never was). */
  async function incidentGone(incidentId: string): Promise<boolean> {
    const incident = await storage.get<ChatRecoveryIncident>(
      CHAT_RECOVERY_INCIDENT_KEY_PREFIX + encodeURIComponent(incidentId)
    );
    return (
      !incident ||
      incident.status === "skipped" ||
      incident.status === "exhausted"
    );
  }

  async function release(
    incidentId: string,
    outcome: "completed" | "interrupted",
    text?: string
  ): Promise<boolean> {
    const id = recoveredReplyId(incidentId);
    const claim = tasks.inputOf<RecoveredReplyClaim>(id);
    if (!claim) return false;
    await releaseDelivery(
      tasks,
      id,
      recoveredReplyOutcome(claim, outcome, text)
    );
    return true;
  }

  // A recovery job 0.24 queued, come due (it waited out its backoff). A
  // messenger reply held for its incident is released as interrupted: that
  // thread is told. Any other request it was to retry or continue is taken
  // up by the host, so it is answered and not lost.
  tasks.register(CHAT_RECOVERY_TASK_NAME, async (input: unknown) => {
    const data = (input as { data?: Record<string, unknown> } | null)?.data;
    const incidentId = data?.incidentId;
    const held =
      typeof incidentId === "string" &&
      (await release(incidentId, "interrupted"));
    if (!held && data) await options.takeUp?.(data);
  });

  return {
    async importAll(releaseRan) {
      // As Think moves them: settled ones are delivered; one whose incident
      // still recovers is held, at once, so a release finds it; the rest
      // are apologized for. 0.24's records are read only at a start after
      // it ran: once moved they are gone.
      const moved =
        !releaseRan ||
        (await migrateLegacyRecoveredReplies(
          storage,
          incidentGone,
          (id, claim, progress) =>
            progress.outcome === undefined
              ? sendDelivery(tasks, RECOVERED_REPLY_SINK, id, claim)
              : sendDelivery(tasks, RECOVERED_REPLY_SINK, id, claim, {
                  sentAt: Date.now(),
                  attempts: 0,
                  progress
                })
        ));
      // A held reply whose incident is gone: nothing will release it now.
      const prefix = recoveredReplyId("");
      for (const held of tasks.peekList({
        definition: deliveryDefinition(RECOVERED_REPLY_SINK),
        status: ["pending"],
        parked: true,
        results: false
      })) {
        const incidentId = held.runId.slice(prefix.length);
        if (await incidentGone(incidentId)) {
          await release(incidentId, "interrupted");
        }
      }
      return moved;
    },
    release
  };
}
