import { sendDelivery } from "agents/internal";
import type { DeliverySink } from "agents/internal";
import type { Tasks } from "agents/tasks";
import type { ThinkSubmissionInspection } from "./submissions";
import type { ThinkWorkflowPromptContext } from "./turn-types";

/**
 * The workflow event a terminal submission owes, delivered until the
 * workflow accepts it.
 *
 * @internal
 */
export type WorkflowNotification = {
  workflowName: string;
  workflowId: string;
  event: { type: string; payload: WorkflowEventPayload };
};

/** What a submission's workflow event carries. */
type WorkflowEventPayload = {
  submissionId?: string;
  status?: string;
  output?: unknown;
  error?: string;
  [key: string]: unknown;
};

/** The sink workflow notifications are delivered through. @internal */
export const WORKFLOW_NOTIFICATION_SINK = "think-workflow-notification";

/**
 * One delivery per submission and event type. The id is the queue item id
 * the released version used, so a repeat joins the open delivery.
 *
 * @internal
 */
export function workflowNotificationId(
  submissionId: string,
  eventType: string
): string {
  return `workflow-notification:${submissionId}:${eventType}`;
}

/**
 * The sink. The delivery defaults (2 s doubling, ten-minute cap, giving up
 * twelve hours after the notification was sent) ride out an outage of the
 * workflow binding without waking the object forever for a workflow that
 * is gone. `onGiveUp` gets the give-up error (Think passes it to `onError`).
 *
 * @internal
 */
export function workflowNotificationSink(
  send: (notification: WorkflowNotification) => Promise<void>,
  onGiveUp: (error: Error) => void | Promise<void>
): DeliverySink<WorkflowNotification> {
  return {
    deliver: (notification) => send(notification),
    onGiveUp,
    giveUpError: (notification, _id, attempts, cause) =>
      new Error(
        `Workflow notification for submission ${JSON.stringify(
          notification.event.payload?.submissionId
        )} (${notification.workflowName}/${notification.workflowId}, ${notification.event.type}) ` +
          `could not be delivered after ${attempts} attempts; giving up: ` +
          (cause instanceof Error ? cause.message : String(cause))
      )
  };
}

/**
 * The delivery a queue item or scheduled retry of the released version
 * carries (`_cfDeliverWorkflowNotification`). A retry keeps its give-up
 * window (`firstFailedAt`) and its backoff (`attempts`).
 *
 * TEMPORARY: remove with `_cfDeliverWorkflowNotification` in the next minor.
 *
 * @internal
 */
export function legacyWorkflowNotification(
  payload: WorkflowNotification & { attempts?: number; firstFailedAt?: number }
): {
  id: string;
  notification: WorkflowNotification;
  resume?: { sentAt: number; attempts: number };
} {
  return {
    id: workflowNotificationId(
      payload.event.payload?.submissionId ?? "",
      payload.event.type
    ),
    notification: {
      workflowName: payload.workflowName,
      workflowId: payload.workflowId,
      event: payload.event
    },
    ...(payload.firstFailedAt !== undefined && {
      resume: {
        sentAt: payload.firstFailedAt,
        attempts: payload.attempts ?? 1
      }
    })
  };
}

/** The submission metadata key a workflow's prompt is kept under. */
const WORKFLOW_PROMPT_METADATA_KEY = "__thinkWorkflowPrompt";

/**
 * The workflow prompt a submission's metadata carries, if it is one a
 * workflow step submitted.
 *
 * @internal
 */
export function workflowPromptContext(
  metadata: Record<string, unknown> | null | undefined
): ThinkWorkflowPromptContext | null {
  const workflowPromptValue = metadata?.[WORKFLOW_PROMPT_METADATA_KEY];
  if (
    workflowPromptValue === null ||
    typeof workflowPromptValue !== "object" ||
    Array.isArray(workflowPromptValue)
  ) {
    return null;
  }
  const workflowPrompt = workflowPromptValue as Record<string, unknown>;
  const workflowValue = workflowPrompt.workflow;
  if (
    workflowValue === null ||
    typeof workflowValue !== "object" ||
    Array.isArray(workflowValue)
  ) {
    return null;
  }
  const workflowRecord = workflowValue as Record<string, unknown>;
  if (
    typeof workflowRecord.name !== "string" ||
    typeof workflowRecord.id !== "string" ||
    typeof workflowRecord.stepName !== "string" ||
    typeof workflowRecord.eventType !== "string"
  ) {
    return null;
  }
  const output = workflowPrompt.output;
  const outputRecord =
    output !== null && typeof output === "object" && !Array.isArray(output)
      ? (output as Record<string, unknown>)
      : null;
  return {
    workflow: {
      name: workflowRecord.name,
      id: workflowRecord.id,
      stepName: workflowRecord.stepName,
      eventType: workflowRecord.eventType
    },
    ...(outputRecord
      ? {
          output: {
            schema: outputRecord.schema
          }
        }
      : {}),
    ...(typeof workflowPrompt.fingerprint === "string" && {
      fingerprint: workflowPrompt.fingerprint
    })
  };
}

/**
 * Send the workflow event a terminal submission owes. False when the
 * submission is not a workflow's. A repeat while the delivery is open joins
 * it (the id is stable).
 *
 * @internal
 */
export function sendWorkflowNotification(
  tasks: Tasks,
  submission: ThinkSubmissionInspection,
  output: unknown,
  /**
   * Called once the delivery is accepted (its run exists and retries on
   * its own). Not called when the accept fails: a later report sends again.
   */
  accepted: () => void
): boolean {
  const workflowPrompt = workflowPromptContext(submission.metadata ?? null);
  if (!workflowPrompt) return false;

  const { status, error } = submission;
  const payload = {
    submissionId: submission.submissionId,
    status,
    ...(status === "completed" && { output }),
    ...(error && { error })
  };
  void sendDelivery(
    tasks,
    WORKFLOW_NOTIFICATION_SINK,
    workflowNotificationId(
      submission.submissionId,
      workflowPrompt.workflow.eventType
    ),
    {
      workflowName: workflowPrompt.workflow.name,
      workflowId: workflowPrompt.workflow.id,
      event: { type: workflowPrompt.workflow.eventType, payload }
    } satisfies WorkflowNotification
  ).then(accepted, (error) => {
    console.error("[Think] Failed to send workflow notification", error);
  });
  return true;
}
