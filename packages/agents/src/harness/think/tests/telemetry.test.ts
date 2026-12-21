import { describe, expect, it } from "vitest";
import { turnTelemetryV6, turnTelemetryV7 } from "../telemetry";

describe("turn telemetry", () => {
  const identity = {
    className: "MyAgent",
    agentId: "room-1",
    conversationId: "do-id",
    turn: {
      requestId: "req",
      trigger: "rpc",
      admission: "queue",
      channel: "web"
    }
  };

  it("names the agent and turn, and lets the caller win", () => {
    const settings = turnTelemetryV6(
      { isEnabled: true, metadata: { agentId: "override" } } as never,
      identity
    ) as unknown as Record<string, unknown>;
    expect(settings.functionId).toBe("MyAgent");
    expect(settings.metadata).toEqual({
      agentId: "override",
      conversationId: "do-id",
      "cloudflare.agents.turn.request_id": "req",
      "cloudflare.agents.turn.trigger": "rpc",
      "cloudflare.agents.turn.admission": "queue",
      "cloudflare.agents.turn.channel": "web"
    });
  });

  it("keeps an explicit functionId", () => {
    const settings = turnTelemetryV6({ functionId: "custom" } as never, {
      ...identity,
      turn: undefined
    }) as unknown as Record<string, unknown>;
    expect(settings.functionId).toBe("custom");
    expect(settings.metadata).toEqual({
      agentId: "room-1",
      conversationId: "do-id"
    });
  });

  it("builds v7 options with the runtime context included", () => {
    const { options, runtimeContext } = turnTelemetryV7(
      {
        metadata: { extra: 1 },
        includeRuntimeContext: { extra: false }
      } as never,
      identity
    );
    expect(runtimeContext.extra).toBe(1);
    expect(options.metadata).toBeUndefined();
    expect(options.includeRuntimeContext).toMatchObject({
      agentId: true,
      extra: false
    });
    expect(options.integrations).toEqual([]);
  });
});
