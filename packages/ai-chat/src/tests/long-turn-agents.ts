import { createUIMessageStreamResponse } from "ai";
import type { Agent } from "agents";
import { AIChatAgent } from "../";
import { noteFacetDrive } from "../../../agents/src/tests/helpers/alarm-meter";
import type { Env } from "./worker";

/** A chat whose reply streams its first words, then waits to be ended. */
abstract class HeldReplyAgent extends AIChatAgent<Env> {
  #replying!: () => void;
  #end!: () => void;
  readonly #isReplying = new Promise<void>((resolve) => {
    this.#replying = resolve;
  });
  readonly #mayEnd = new Promise<void>((resolve) => {
    this.#end = resolve;
  });

  override async onChatMessage(): Promise<Response> {
    const replying = this.#replying;
    const mayEnd = this.#mayEnd;
    return createUIMessageStreamResponse({
      stream: new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "start" });
          controller.enqueue({ type: "text-start", id: "t" });
          controller.enqueue({ type: "text-delta", id: "t", delta: "Well" });
          // The words above are read, and stored, before the wait.
          setTimeout(replying, 20);
          await mayEnd;
          controller.enqueue({ type: "text-end", id: "t" });
          controller.enqueue({ type: "finish" });
          controller.close();
        }
      })
    });
  }

  /** Start a turn; returns once its reply is streaming. */
  async startTurn(): Promise<void> {
    this.ctx.waitUntil(
      this.saveMessages([
        { id: "u1", role: "user", parts: [{ type: "text", text: "Go on" }] }
      ])
    );
    await this.untilReplying();
  }

  untilReplying(): Promise<void> {
    return this.#isReplying;
  }

  endTurn(): void {
    this.#end();
  }
}

export class LongTurnSubAgent extends HeldReplyAgent {
  override async _cf_routeLifecycle(
    ...[target, envelope]: Parameters<Agent["_cf_routeLifecycle"]>
  ): Promise<unknown> {
    noteFacetDrive(this.name, this.ctx.storage, envelope.payload);
    return super._cf_routeLifecycle(target, envelope);
  }
}

export class LongTurnAgent extends HeldReplyAgent {
  readonly #agentToolRuns: Promise<unknown>[] = [];

  /** Run a sub-agent's turn as an agent tool of this chat. */
  async startSubAgentTurn(name: string): Promise<void> {
    this.#agentToolRuns.push(
      this.runAgentTool(LongTurnSubAgent, {
        runId: name,
        input: "Look into it"
      })
    );
    await (await this.subAgent(LongTurnSubAgent, name)).untilReplying();
  }

  async endSubAgentTurns(names: string[]): Promise<void> {
    for (const name of names) {
      await (await this.subAgent(LongTurnSubAgent, name)).endTurn();
    }
    await Promise.all(this.#agentToolRuns);
  }
}
