import { Think } from "../../think";
import { ThinkExecuteHitlAgent } from "./execute-hitl";

const DESCRIBE_KEY = "test:describe-paused";

/**
 * The execute-hitl agent with what its paused executions are described by
 * chosen per test: Think's own default (nothing overridden), or an override
 * that sets the permissions an approval card shows.
 */
export class ThinkExecuteDescribeAgent extends ThinkExecuteHitlAgent {
  /** From now on: "default" (no override) or "permissions". */
  describeAsForTest(mode: "default" | "permissions"): void {
    this.ctx.storage.kv.put(DESCRIBE_KEY, mode);
  }

  override describePausedExecution(
    pending: Array<{ args: unknown }>
  ): ReturnType<ThinkExecuteHitlAgent["describePausedExecution"]> {
    if (this.ctx.storage.kv.get(DESCRIBE_KEY) === "permissions") {
      return {
        ...super.describePausedExecution(pending),
        permissions: ["deploy:prod"]
      } as ReturnType<ThinkExecuteHitlAgent["describePausedExecution"]>;
    }
    // Think's default description, as an agent that overrides nothing gets.
    return Think.prototype.describePausedExecution.call(
      this,
      pending as Parameters<Think["describePausedExecution"]>[0],
      { requestId: "", toolCallId: "" }
    ) as unknown as ReturnType<
      ThinkExecuteHitlAgent["describePausedExecution"]
    >;
  }
}
