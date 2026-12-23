import { safeValidateUIMessages, type UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { interruptedToolPartAsError } from "../before-turn";
import { repairCutOffTools } from "../chat-host";
import {
  applyChunkToParts,
  type MessagePart,
  type StreamChunkData
} from "../message-builder";
import { toolPartAsError } from "../tool-state";

/** A call that reported progress and has no result yet. */
const progress = {
  type: "tool-demo",
  toolCallId: "t1",
  state: "output-available",
  input: { a: 1 },
  output: { percent: 50 },
  preliminary: true,
  callProviderMetadata: { x: { y: 1 } }
};

/** Whether the AI SDK accepts a reply of `parts` after a JSON round trip. */
async function validates(parts: unknown[]): Promise<boolean> {
  const messages = JSON.parse(
    JSON.stringify([{ id: "a1", role: "assistant", parts }])
  );
  return (await safeValidateUIMessages({ messages })).success;
}

describe("tool parts turned into output-error after progress", () => {
  it("toolPartAsError drops output and preliminary, keeping the call's data", async () => {
    const failed = toolPartAsError(progress, "boom");
    expect(failed).toEqual({
      type: "tool-demo",
      toolCallId: "t1",
      state: "output-error",
      input: { a: 1 },
      callProviderMetadata: { x: { y: 1 } },
      errorText: "boom"
    });
    expect(await validates([failed])).toBe(true);
  });

  it("interruptedToolPartAsError gives a part the AI SDK accepts", async () => {
    const failed = interruptedToolPartAsError(
      progress as unknown as UIMessage["parts"][number]
    );
    expect(await validates([failed])).toBe(true);
  });

  it("repairCutOffTools with no hook gives a part the AI SDK accepts", async () => {
    const message = {
      id: "a1",
      role: "assistant",
      parts: [progress]
    } as unknown as UIMessage;
    const repaired = repairCutOffTools(message, undefined, []);
    const [part] = repaired.parts as unknown as Record<string, unknown>[];
    expect(part.state).toBe("output-error");
    expect("output" in part).toBe(false);
    expect("preliminary" in part).toBe(false);
    expect(await validates(repaired.parts)).toBe(true);
  });

  it("a streamed tool-output-error after progress gives a part the AI SDK accepts", async () => {
    const parts: MessagePart[] = [];
    const chunks: StreamChunkData[] = [
      {
        type: "tool-input-available",
        toolCallId: "t1",
        toolName: "demo",
        input: { a: 1 }
      },
      {
        type: "tool-output-available",
        toolCallId: "t1",
        output: { percent: 50 },
        preliminary: true
      },
      { type: "tool-output-error", toolCallId: "t1", errorText: "boom" }
    ];
    for (const chunk of chunks) applyChunkToParts(parts, chunk);
    const [part] = parts as unknown as Record<string, unknown>[];
    expect(part).toMatchObject({ state: "output-error", errorText: "boom" });
    expect("output" in part).toBe(false);
    expect(await validates(parts)).toBe(true);
  });
});
