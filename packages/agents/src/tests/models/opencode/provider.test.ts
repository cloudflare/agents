import type { Plugin } from "@opencode/plugin";
import { describe, expect, it } from "vitest";
import { CLOUDFLARE_PROVIDER_ID, createAI } from "../../../models/opencode";

const binding = { aiGatewayLogId: null } as unknown as Ai;

describe("agents/models/opencode", () => {
  it("takes Workers AI ids, catalog ids and dynamic routes", () => {
    const ai = createAI({ binding });
    for (const id of [
      "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
      "anthropic/claude-opus-4.8",
      "dynamic/support"
    ] as const) {
      expect(ai(id)).toEqual({ id, providerID: CLOUDFLARE_PROVIDER_ID });
    }
  });

  it("refuses an id that names no model where it is named", () => {
    const ai = createAI({ binding });
    expect(() => ai("claude-opus-4-8" as never)).toThrow(
      /not a model id this provider knows/
    );
  });

  it("names the defect if OpenCode asks its SDK for a model", async () => {
    const ai = createAI({ binding });
    const hooks = new Map<string, (event: { sdk?: unknown }) => void>();
    const registration = { dispose: async () => {} };
    const context = {
      provider: { transform: async () => registration, reload: async () => {} },
      aisdk: {
        hook: async (name: string, callback: (event: object) => void) => {
          hooks.set(name, callback);
          return registration;
        }
      }
    } as unknown as Plugin.Context;
    await ai.plugin.setup(context);
    const event: { sdk?: { languageModel(id: string): unknown } } = {};
    hooks.get("sdk")?.(event);
    expect(() => event.sdk?.languageModel("@cf/x/y")).toThrow(
      /agents\/models\/opencode: no language model was made for "@cf\/x\/y"/
    );
  });
});
