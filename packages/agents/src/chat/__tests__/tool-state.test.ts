import { describe, it, expect } from "vitest";
import {
  applyToolUpdate,
  toolResultUpdate,
  toolApprovalUpdate,
  hasPendingToolInteraction,
  unexecutedToolNames
} from "../tool-state";

function makePart(
  toolCallId: string,
  state: string,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  return { type: "tool-invocation", toolCallId, state, ...extra };
}

describe("toolResultUpdate", () => {
  it("builds an update for output-available", () => {
    const update = toolResultUpdate("tc1", { result: 42 });
    expect(update.toolCallId).toBe("tc1");
    expect(update.matchStates).toEqual([
      "input-available",
      "approval-requested",
      "approval-responded",
      "output-available",
      "output-error",
      "output-denied"
    ]);

    const applied = update.apply({
      toolCallId: "tc1",
      state: "input-available"
    });
    expect(applied.state).toBe("output-available");
    expect(applied.output).toEqual({ result: 42 });
    expect(applied.preliminary).toBe(false);
  });

  it("builds an update for output-error", () => {
    const update = toolResultUpdate("tc1", null, "output-error", "denied");
    const applied = update.apply({
      toolCallId: "tc1",
      state: "input-available"
    });
    expect(applied.state).toBe("output-error");
    expect(applied.errorText).toBe("denied");
  });

  it("uses default errorText when not provided", () => {
    const update = toolResultUpdate("tc1", null, "output-error");
    const applied = update.apply({
      toolCallId: "tc1",
      state: "input-available"
    });
    expect(applied.errorText).toBe("Tool execution denied by user");
  });

  it("leaves a settled part as it is: the first result wins", () => {
    const update = toolResultUpdate("tc1", { result: "second" });
    for (const state of ["output-available", "output-error", "output-denied"]) {
      const part = makePart("tc1", state, { output: { result: "first" } });
      expect(update.apply(part)).toBe(part);
    }
  });
});

describe("toolApprovalUpdate", () => {
  it("builds an update for approval-responded", () => {
    const update = toolApprovalUpdate("tc1", true);
    expect(update.matchStates).toEqual([
      "input-available",
      "approval-requested"
    ]);

    const applied = update.apply({
      toolCallId: "tc1",
      state: "approval-requested",
      approval: { id: "a1" }
    });
    expect(applied.state).toBe("approval-responded");
    expect(applied.approval).toEqual({ id: "a1", approved: true });
  });

  it("builds an update for output-denied", () => {
    const update = toolApprovalUpdate("tc1", false);
    const applied = update.apply({
      toolCallId: "tc1",
      state: "approval-requested",
      approval: { id: "a1" }
    });
    expect(applied.state).toBe("output-denied");
    expect(applied.approval).toEqual({ id: "a1", approved: false });
  });

  it("synthesizes an approval id when an older transcript is missing one", () => {
    const update = toolApprovalUpdate("tc-missing-id", true);
    const applied = update.apply({
      toolCallId: "tc-missing-id",
      state: "approval-requested"
    });

    expect(applied.state).toBe("approval-responded");
    expect(applied.approval).toEqual({
      id: "tc-missing-id",
      approved: true
    });
  });
});

describe("applyToolUpdate", () => {
  it("applies update to the matching part", () => {
    const parts = [
      makePart("tc1", "input-available"),
      { type: "text", text: "hello" },
      makePart("tc2", "input-available")
    ];

    const result = applyToolUpdate(
      parts,
      toolResultUpdate("tc2", "output-value")
    );

    expect(result).not.toBeNull();
    expect(result!.changed).toBe(true);
    expect(result!.parts[2]).toEqual(
      expect.objectContaining({
        state: "output-available",
        output: "output-value"
      })
    );
    expect(result!.parts[0]).toBe(parts[0]);
    expect(result!.parts[1]).toBe(parts[1]);
  });

  it("returns null when no part matches the toolCallId", () => {
    const parts = [makePart("tc1", "input-available")];
    const result = applyToolUpdate(
      parts,
      toolResultUpdate("tc-unknown", "value")
    );
    expect(result).toBeNull();
  });

  it("returns null when part is in wrong state", () => {
    const parts = [makePart("tc1", "input-streaming")];
    const result = applyToolUpdate(parts, toolResultUpdate("tc1", "new-value"));
    expect(result).toBeNull();
  });

  it("matches a settled part without changing it", () => {
    const parts = [makePart("tc1", "output-available")];
    const result = applyToolUpdate(parts, toolResultUpdate("tc1", "new-value"));
    expect(result).toEqual({ parts, changed: false });
  });

  it("does not mutate the original parts array", () => {
    const parts = [makePart("tc1", "input-available")];
    const original = [...parts];

    applyToolUpdate(parts, toolResultUpdate("tc1", "value"));

    expect(parts).toEqual(original);
    expect(parts[0]).toBe(original[0]);
  });

  it("matches approval-requested state for tool result", () => {
    const parts = [makePart("tc1", "approval-requested")];
    const result = applyToolUpdate(parts, toolResultUpdate("tc1", "value"));
    expect(result).not.toBeNull();
    expect(result!.parts[0]).toEqual(
      expect.objectContaining({ state: "output-available" })
    );
  });

  it("applies approval update correctly", () => {
    const parts = [
      makePart("tc1", "approval-requested", { approval: { id: "a1" } })
    ];
    const result = applyToolUpdate(parts, toolApprovalUpdate("tc1", true));
    expect(result).not.toBeNull();
    expect(result!.parts[0]).toEqual(
      expect.objectContaining({
        state: "approval-responded",
        approval: { id: "a1", approved: true }
      })
    );
  });

  it("matches only the approval an approval id names", () => {
    const parts = [
      makePart("tc1", "approval-requested", { approval: { id: "a" } }),
      makePart("tc1", "approval-requested", { approval: { id: "b" } })
    ];
    const result = applyToolUpdate(parts, toolApprovalUpdate("tc1", true, "b"));
    expect(result!.parts[0]).toBe(parts[0]);
    expect(result!.parts[1]).toMatchObject({ state: "approval-responded" });
    expect(
      applyToolUpdate(parts, toolApprovalUpdate("tc1", true, "c"))
    ).toBeNull();
  });

  it("updates every copy of a call a legacy message holds twice", () => {
    const parts = [
      makePart("tc1", "output-available", { output: "first" }),
      makePart("tc1", "input-available")
    ];
    const result = applyToolUpdate(parts, toolResultUpdate("tc1", "value"));
    expect(result!.changed).toBe(true);
    expect(result!.parts[0]).toBe(parts[0]);
    expect(result!.parts[1]).toMatchObject({
      state: "output-available",
      output: "value"
    });
  });
});

describe("hasPendingToolInteraction", () => {
  const user = { id: "user-1", role: "user", parts: [] };
  const call = (toolName: string, state = "input-available") => ({
    type: `tool-${toolName}`,
    toolCallId: `call-${toolName}`,
    state,
    input: {}
  });
  const reply = (id: string, ...parts: unknown[]) => ({
    id,
    role: "assistant",
    parts
  });
  const pending = (input: {
    messages: Array<{ id: string; role: string; parts: unknown[] }>;
    streaming?: { id: string; role: string; parts: unknown[] } | null;
    clientToolNames?: string[];
    clientAnswerableToolNames?: string[] | null;
  }) =>
    hasPendingToolInteraction({
      messages: input.messages,
      streaming: input.streaming ?? null,
      clientToolNames: new Set(input.clientToolNames ?? []),
      ...(input.clientAnswerableToolNames !== undefined && {
        clientAnswerableToolNames:
          input.clientAnswerableToolNames === null
            ? null
            : new Set(input.clientAnswerableToolNames)
      })
    });

  describe("a host that cannot tell which tools are a client's", () => {
    it("counts every unanswered call in the latest reply", () => {
      expect(pending({ messages: [user, reply("a1", call("ask"))] })).toBe(
        true
      );
      expect(
        pending({
          messages: [user, reply("a1", call("ask"))],
          clientAnswerableToolNames: null
        })
      ).toBe(true);
    });

    it("counts only a known client's call in a reply the conversation moved past", () => {
      const moved = [user, reply("a1", call("ask")), { ...user, id: "user-2" }];
      expect(pending({ messages: moved })).toBe(false);
      expect(pending({ messages: moved, clientToolNames: ["ask"] })).toBe(true);
    });
  });

  describe("a host that knows which tools a client may answer", () => {
    it("does not wait on a server tool call an older version stored in the latest reply", () => {
      expect(
        pending({
          messages: [user, reply("a1", call("serverSearch"))],
          clientAnswerableToolNames: []
        })
      ).toBe(false);
    });

    it("waits on a tool the server declares and a client answers", () => {
      expect(
        pending({
          messages: [user, reply("a1", call("askUser"))],
          clientAnswerableToolNames: ["askUser"]
        })
      ).toBe(true);
    });

    it("waits on a tool the client sent a schema for", () => {
      expect(
        pending({
          messages: [user, reply("a1", call("pickFile"))],
          clientToolNames: ["pickFile"],
          clientAnswerableToolNames: ["pickFile"]
        })
      ).toBe(true);
    });

    it("waits on an approval whatever the tool", () => {
      expect(
        pending({
          messages: [
            user,
            reply("a1", call("serverSearch", "approval-requested"))
          ],
          clientAnswerableToolNames: []
        })
      ).toBe(true);
    });

    it("waits on the answerable call when the reply also holds a dead server call", () => {
      expect(
        pending({
          messages: [user, reply("a1", call("serverSearch"), call("askUser"))],
          clientAnswerableToolNames: ["askUser"]
        })
      ).toBe(true);
    });
  });

  it("counts only a known client's call in the reply that is streaming", () => {
    const streaming = reply("a1", call("serverSearch"));
    expect(pending({ messages: [user], streaming })).toBe(false);
    expect(
      pending({
        messages: [user],
        streaming: reply("a1", call("pickFile")),
        clientToolNames: ["pickFile"]
      })
    ).toBe(true);
  });
});

describe("unexecutedToolNames", () => {
  it("names the tools the server does not run, sorted", () => {
    expect(
      unexecutedToolNames({
        zebra: { description: "client answers" },
        run: { execute: () => 1 },
        search: { type: "provider" },
        legacy: { type: "provider-defined" },
        ask: {}
      })
    ).toEqual(["ask", "zebra"]);
  });
});
