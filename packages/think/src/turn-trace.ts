/**
 * The turn a model call's spans describe: the
 * `cloudflare.agents.turn.*` attributes, with the values think@0.24.0 set.
 *
 * @internal
 */
export function turnTraceOf(turn: {
  readonly requestId: string;
  /** What admitted the turn, as its hooks are told. */
  readonly trigger: string;
  readonly channel?: string;
  /** Whether the turn continues a reply stored before it began. */
  readonly continuation: boolean;
  /** How many times the chat was cleared. */
  readonly generation: number;
}): {
  readonly requestId: string;
  readonly trigger: string;
  readonly admission: string;
  readonly channel?: string;
  readonly continuation: boolean;
  readonly generation?: number;
} {
  return {
    requestId: turn.requestId,
    trigger: turn.trigger,
    // A turn is admitted through the queue; `submit` and
    // `execute-submission` name the steps before it, which call no model.
    admission: "queue",
    ...(turn.channel !== undefined && { channel: turn.channel }),
    // A recovered turn that takes up what a reset cut off continues it.
    continuation: turn.continuation || turn.trigger === "recovery-continue",
    // The clear generation is a tab's turn's alone.
    ...(turn.trigger === "ws-chat" && { generation: turn.generation })
  };
}
