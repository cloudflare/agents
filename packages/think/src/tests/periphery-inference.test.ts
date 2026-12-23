import type { ModelMessage, UIMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { MODEL_RECENT_WINDOW, truncationKeepRecent } from "agents/chat";
import {
  ensureValidContinueCheckpoint,
  mediaEvictionCutoff,
  modelMessagesFromHistory,
  toProviderSafeExecutionOutcomeMessage
} from "../inference/model-messages";
import {
  isThinkFinalAnswerToolName,
  thinkFinalAnswerInstruction
} from "../inference/structured-output";

const text = (id: string, role: UIMessage["role"], value: string) =>
  ({ id, role, parts: [{ type: "text", text: value }] }) as UIMessage;

describe("read-time truncation", () => {
  it("keeps the recent window, stepping the cutoff", () => {
    expect(truncationKeepRecent(2, 8)).toBe(MODEL_RECENT_WINDOW);
    expect(truncationKeepRecent(4, 8)).toBe(4);
    expect(truncationKeepRecent(5, 8)).toBe(5);
    expect(truncationKeepRecent(12, 8)).toBe(4);
    expect(truncationKeepRecent(13, 8)).toBe(5);
  });

  it("never moves the cutoff with an infinite step", () => {
    expect(truncationKeepRecent(40, Number.POSITIVE_INFINITY)).toBe(40);
    expect(mediaEvictionCutoff(40, 8, Number.POSITIVE_INFINITY)).toBe(32);
  });

  it("treats an invalid step as one", () => {
    expect(truncationKeepRecent(10, 0)).toBe(4);
    expect(truncationKeepRecent(10, Number.NaN)).toBe(4);
  });

  it("puts the eviction cutoff below the truncation cutoff", () => {
    const cutoff = mediaEvictionCutoff(30, 8, 8);
    expect(cutoff).toBeLessThanOrEqual(30 - truncationKeepRecent(30, 8));
    expect(30 - cutoff).toBeGreaterThanOrEqual(8);
  });
});

describe("request shaping", () => {
  it("adds a continue checkpoint after a trailing assistant message", () => {
    const user: ModelMessage = { role: "user", content: "hi" };
    const assistant: ModelMessage = { role: "assistant", content: "par" };
    expect(ensureValidContinueCheckpoint([user])).toEqual([user]);
    const checked = ensureValidContinueCheckpoint([user, assistant]);
    expect(checked).toHaveLength(3);
    expect(checked[2].role).toBe("user");
    expect(ensureValidContinueCheckpoint([])).toEqual([]);
  });

  it("shows execution outcome notes to providers as user messages", () => {
    const note = text("exec-outcome-1", "system", "done");
    expect(toProviderSafeExecutionOutcomeMessage(note).role).toBe("user");
    const other = text("sys", "system", "x");
    expect(toProviderSafeExecutionOutcomeMessage(other)).toBe(other);
  });
});

describe("modelMessagesFromHistory", () => {
  const options = {
    tools: {},
    truncationStep: 8,
    incompleteToolCallIds: () => [],
    onIncompleteToolCalls: vi.fn()
  };

  it("converts the repaired history", async () => {
    const messages = await modelMessagesFromHistory(
      {
        messages: [text("1", "user", "hi"), text("2", "assistant", "hello")],
        keptToolCallIds: []
      } as never,
      options
    );
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(options.onIncompleteToolCalls).not.toHaveBeenCalled();
  });

  it("refuses a history that still waits on a client tool", async () => {
    await expect(
      modelMessagesFromHistory(
        { messages: [], keptToolCallIds: ["call-1"] } as never,
        options
      )
    ).rejects.toThrow(/call-1/);
  });

  it("reports calls that survived repair", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onIncompleteToolCalls = vi.fn();
    await modelMessagesFromHistory(
      { messages: [text("1", "user", "hi")], keptToolCallIds: [] } as never,
      {
        ...options,
        incompleteToolCallIds: () => ["lost"],
        onIncompleteToolCalls
      }
    );
    expect(onIncompleteToolCalls).toHaveBeenCalledWith(["lost"]);
    warn.mockRestore();
  });
});

describe("structured output", () => {
  it("recognises the final-answer tool and its suffixed names", () => {
    expect(isThinkFinalAnswerToolName("think_final_answer")).toBe(true);
    expect(isThinkFinalAnswerToolName("think_final_answer_2")).toBe(true);
    expect(isThinkFinalAnswerToolName("final_answer")).toBe(false);
    expect(thinkFinalAnswerInstruction("t")).toContain("`t`");
  });
});
