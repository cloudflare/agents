import { DurableObject } from "cloudflare:workers";
import {
  configure,
  createRegistry,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import {
  Channels,
  type GatewayEvent,
  type GatewayOrigin
} from "agents/experimental/channels";
import { WebChannel } from "agents/experimental/channels/web";
import { Lifecycle } from "agents/lifecycle";
import { createModels } from "@earendil-works/pi-ai/models";
import { PiHarness } from "agents/harness/pi";
import { createAI } from "agents/models/pi-ai";
import { piChannelsHarness } from "./channels-harness";

const MODEL_ID = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

const PREAMBLE =
  "You are a concise assistant. Use current_time when asked about the time.";

const currentTime: ToolRegistration = {
  name: "current_time",
  description: "Return the current UTC time.",
  parameters: obj({}),
  replay: "safe",
  async execute() {
    const iso = new Date().toISOString();
    return { output: [{ type: "text", text: iso }], details: { iso } };
  }
};

/**
 * The pi harness served through Channels. `piChannelsHarness` puts
 * `PiHarness` behind the shared harness interface, and each harness session
 * is a conversation. pi rejects tool answers, so this agent has no client
 * tools or approvals.
 */
export class PiAgent extends DurableObject<Env> {
  readonly ai = createAI({ binding: this.env.AI });
  readonly registry = createRegistry();
  readonly harness = new PiHarness({
    open: () => {
      this.registry.install({
        name: "channels-example",
        sections: [{ key: "preamble", render: () => PREAMBLE, tag: false }],
        tools: [currentTime]
      });
      const models = createModels();
      models.setProvider(this.ai.provider);
      const model = this.ai(MODEL_ID);
      return {
        models,
        registry: this.registry,
        // Every new top-level conversation starts on this model.
        conversationCreated: (tx, conversation) =>
          conversation.owner === undefined && conversation.parent === undefined
            ? configure(tx, conversation.id, {
                model: { provider: model.provider, modelId: model.id },
                thinkingLevel: "low"
              })
            : undefined,
        onReport: (report) => console.warn("pi report", report)
      };
    }
  });
  readonly channels = Channels.forHarness(
    piChannelsHarness(this.harness, {
      kv: this.ctx.storage.kv,
      storage: this.ctx.storage
    }),
    { channels: { web: new WebChannel() } }
  );
  readonly lifecycle = Lifecycle.install(this)
    .use(this.harness)
    .use(this.channels.streams)
    .use(this.channels)
    .use(this.channels.websockets);

  /** Events from the gateway, such as Slack messages, arrive over RPC. */
  receive(event: GatewayEvent, origin: GatewayOrigin) {
    return this.channels.receive(event, origin);
  }
}
