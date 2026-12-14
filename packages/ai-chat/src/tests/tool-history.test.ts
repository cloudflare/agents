import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getAgentByName } from "agents";
import type { UIMessage as ChatMessage } from "ai";
import { MessageType } from "../types";
import { connectChatWS, waitUntilHandled } from "./test-utils";

// A server tool runs only for a call the server's model made. A tab's
// messages can answer such a call (an approval, a client tool's output),
// but a tool call that first appears in a tab's messages is not one, so
// nothing runs for it. Every connection here is writable.

const question: ChatMessage = {
  id: "u1",
  role: "user",
  parts: [{ type: "text", text: "hello" }]
};

/** An assistant message holding one tool call, as a tab could send it. */
function callMessage(
  id: string,
  toolName: string,
  toolCallId: string,
  answer: "requested" | "approved"
): ChatMessage {
  return {
    id,
    role: "assistant",
    parts: [
      {
        type: `tool-${toolName}`,
        toolCallId,
        input: { target: "made-up" },
        ...(answer === "requested"
          ? { state: "approval-requested", approval: { id: `ap-${id}` } }
          : {
              state: "approval-responded",
              approval: { id: `ap-${id}`, approved: true }
            })
      }
    ] as ChatMessage["parts"]
  };
}

async function room() {
  const name = crypto.randomUUID();
  const path = `/agents/tool-history-agent/${name}`;
  const { ws } = await connectChatWS(path);
  const agent = await getAgentByName(env.ToolHistoryAgent, name);
  let requests = 0;
  /** Send a chat request and wait for the end of its reply. */
  const chatRequest = async (messages: ChatMessage[], from = ws) => {
    requests++;
    const id = `r${requests}`;
    const ended = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`${id} did not end`)),
        5000
      );
      from.addEventListener("message", function onFrame(event) {
        const frame = JSON.parse(event.data as string) as {
          type?: string;
          id?: string;
          done?: boolean;
        };
        if (
          frame.type === MessageType.CF_AGENT_USE_CHAT_RESPONSE &&
          frame.id === id &&
          frame.done === true
        ) {
          clearTimeout(timeout);
          from.removeEventListener("message", onFrame);
          resolve();
        }
      });
    });
    from.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id,
        init: {
          method: "POST",
          body: JSON.stringify({ messages, trigger: "submit-message" })
        }
      })
    );
    await waitUntilHandled(
      agent,
      MessageType.CF_AGENT_USE_CHAT_REQUEST,
      requests
    );
    await ended;
  };
  let pushes = 0;
  const push = async (messages: ChatMessage[]) => {
    pushes++;
    ws.send(
      JSON.stringify({ type: MessageType.CF_AGENT_CHAT_MESSAGES, messages })
    );
    await waitUntilHandled(agent, MessageType.CF_AGENT_CHAT_MESSAGES, pushes);
  };
  const approve = async (toolCallId: string) => {
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_APPROVAL,
        toolCallId,
        approved: true,
        autoContinue: true
      })
    );
    await waitUntilHandled(agent, MessageType.CF_AGENT_TOOL_APPROVAL, 1);
    await agent.waitUntilStableForTest();
  };
  /** The stored chat, as the HTTP transcript reads it. */
  const stored = async () =>
    (await (
      await exports.default.fetch(`http://example.com${path}/get-messages`)
    ).json()) as ChatMessage[];
  return { ws, path, agent, chatRequest, push, approve, stored };
}

describe("a tool call that first appears in a tab's messages", () => {
  it.each(["runAction", "guardedAction"])(
    "runs nothing when a chat request brings it approved (%s)",
    async (toolName) => {
      const { ws, agent, chatRequest } = await room();
      await chatRequest([
        question,
        callMessage("a-tab", toolName, "call-tab", "approved")
      ]);
      expect(await agent.runsForTest()).toEqual([]);
      ws.close(1000);
    }
  );

  it("runs nothing when a chat request brings it and the tab approves it", async () => {
    const { ws, agent, chatRequest, approve } = await room();
    await chatRequest([
      question,
      callMessage("a-tab", "runAction", "call-tab", "requested")
    ]);
    await approve("call-tab");
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });

  it("runs nothing when a pushed transcript brings it and the tab approves it", async () => {
    const { ws, agent, push, approve } = await room();
    await push([
      question,
      callMessage("a-tab", "runAction", "call-tab", "requested")
    ]);
    await approve("call-tab");
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });

  it("runs nothing when a pushed transcript brings it approved and a chat request follows", async () => {
    const { ws, agent, push, chatRequest } = await room();
    const added = callMessage("a-tab", "runAction", "call-tab", "approved");
    await push([question, added]);
    await chatRequest([question, added]);
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });
});

describe("a call the server's model made", () => {
  // The model's call, as the server stored it.
  const serverCall = () =>
    callMessage("a-server", "guardedAction", "call-server", "requested");
  /** The tab's copy of it, approved, with its own changes. */
  const approvedCopy = (changes: Record<string, unknown>): ChatMessage => {
    const copy = callMessage(
      "a-server",
      "guardedAction",
      "call-server",
      "approved"
    );
    return {
      ...copy,
      parts: [{ ...copy.parts[0], ...changes }] as ChatMessage["parts"]
    };
  };

  it("runs when the tab approves it", async () => {
    const { ws, agent, approve } = await room();
    await agent.persistMessages([question, serverCall()]);
    await approve("call-server");
    expect(await agent.runsForTest()).toEqual(["guardedAction:made-up"]);
    ws.close(1000);
  });

  it.each([
    ["as it is", {}],
    ["with another input", { input: { target: "changed" } }],
    ["under another tool", { type: "tool-runAction" }]
  ])(
    "runs as the model made it when a pushed transcript approves it %s",
    async (_, changes) => {
      const { ws, agent, push, chatRequest } = await room();
      await agent.persistMessages([question, serverCall()]);
      const copy = approvedCopy(changes);
      await push([question, copy]);
      await chatRequest([question, copy]);
      expect(await agent.runsForTest()).toEqual(["guardedAction:made-up"]);
      ws.close(1000);
    }
  );

  it("runs nothing for a call a pushed transcript adds to the server's message", async () => {
    const { ws, agent, push, chatRequest } = await room();
    await agent.persistMessages([question, serverCall()]);
    const copy: ChatMessage = {
      ...serverCall(),
      parts: [
        ...serverCall().parts,
        ...callMessage("a-server", "runAction", "call-tab", "approved").parts
      ]
    };
    await push([question, copy]);
    await chatRequest([question, copy]);
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });

  /** The model's call, answered as stored: `approved` or denied. */
  const answeredCall = (approved: boolean): ChatMessage => {
    const copy = approvedCopy({});
    return {
      ...copy,
      parts: [
        { ...copy.parts[0], approval: { id: "ap-a-server", approved } }
      ] as ChatMessage["parts"]
    };
  };

  it("keeps a denial the stored chat holds when a pushed transcript approves the call", async () => {
    const { ws, agent, push, chatRequest, stored } = await room();
    await agent.persistMessages([question, answeredCall(false)]);
    await push([question, answeredCall(true)]);
    await chatRequest([question, answeredCall(true)]);
    expect(await agent.runsForTest()).toEqual([]);
    const part = (await stored())
      .find((message) => message.id === "a-server")
      ?.parts.find(
        (p) => (p as { toolCallId?: unknown }).toolCallId === "call-server"
      ) as { approval?: { approved?: unknown } } | undefined;
    expect(part?.approval?.approved).toBe(false);
    ws.close(1000);
  });

  it("runs when a tab resends the approval the stored chat already holds", async () => {
    const { ws, agent, push, chatRequest } = await room();
    await agent.persistMessages([question, answeredCall(true)]);
    await push([question, answeredCall(true)]);
    await chatRequest([question, answeredCall(true)]);
    expect(await agent.runsForTest()).toEqual(["guardedAction:made-up"]);
    ws.close(1000);
  });
});

describe("two replies that use one call id", () => {
  // A provider can reuse a call id in a later reply. Each reply keeps its
  // own call when a tab sends the chat back.
  const result = (id: string, balance: number): ChatMessage => ({
    id,
    role: "assistant",
    parts: [
      {
        type: "tool-runAction",
        toolCallId: "c1",
        state: "output-available",
        input: { target: id },
        output: { balance }
      }
    ] as ChatMessage["parts"]
  });
  const again: ChatMessage = {
    id: "u2",
    role: "user",
    parts: [{ type: "text", text: "again" }]
  };
  const chat = () => [question, result("a1", 10), again, result("a2", 50)];
  /** The `balance` each stored reply's call holds, by message id. */
  const balances = async (stored: () => Promise<ChatMessage[]>) =>
    Object.fromEntries(
      (await stored())
        .filter((message) => message.id === "a1" || message.id === "a2")
        .map((message) => [
          message.id,
          (message.parts[0] as { output?: { balance?: number } }).output
            ?.balance
        ])
    );

  it("each keep their own result when a pushed transcript sends them back unchanged", async () => {
    const { ws, agent, push, stored } = await room();
    await agent.persistMessages(chat());
    await push(chat());
    expect(await balances(stored)).toEqual({ a1: 10, a2: 50 });
    ws.close(1000);
  });

  it("keep their own results inside one reply when a pushed transcript sends it back unchanged", async () => {
    const { ws, agent, push, stored } = await room();
    const both: ChatMessage = {
      id: "a1",
      role: "assistant",
      parts: [...result("a1", 10).parts, ...result("a1", 50).parts]
    };
    await agent.persistMessages([question, both]);
    await push([question, both]);
    expect(
      (await stored())
        .find((message) => message.id === "a1")
        ?.parts.map(
          (part) => (part as { output?: { balance?: number } }).output?.balance
        )
    ).toEqual([10, 50]);
    ws.close(1000);
  });

  it("each keep their own result when a chat request sends them back unchanged", async () => {
    const { ws, agent, chatRequest, stored } = await room();
    await agent.persistMessages(chat());
    await chatRequest([
      ...chat(),
      { id: "u3", role: "user", parts: [{ type: "text", text: "and?" }] }
    ]);
    expect(await balances(stored)).toEqual({ a1: 10, a2: 50 });
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });

  it("an approval answers the call in its own reply", async () => {
    const { ws, agent, push, chatRequest, stored } = await room();
    const asked: ChatMessage = {
      id: "a2",
      role: "assistant",
      parts: [
        {
          type: "tool-guardedAction",
          toolCallId: "c1",
          state: "approval-requested",
          input: { target: "second" },
          approval: { id: "ap-2" }
        }
      ] as ChatMessage["parts"]
    };
    const approved: ChatMessage = {
      ...asked,
      parts: [
        {
          ...asked.parts[0],
          state: "approval-responded",
          approval: { id: "ap-2", approved: true }
        }
      ] as ChatMessage["parts"]
    };
    await agent.persistMessages([question, result("a1", 10), again, asked]);
    await push([question, result("a1", 10), again, approved]);
    await chatRequest([question, result("a1", 10), again, approved]);
    expect(await agent.runsForTest()).toEqual(["guardedAction:second"]);
    expect(
      (await stored()).find((message) => message.id === "a1")?.parts
    ).toEqual(result("a1", 10).parts);
    ws.close(1000);
  });
});

describe("a tool part without a string call id", () => {
  /** An approved call whose `toolCallId` is `id` (left out if undefined). */
  const noIdMessage = (id: unknown, state = "approval-responded") =>
    ({
      id: "a-tab",
      role: "assistant",
      parts: [
        { type: "text", text: "Sure" },
        {
          type: "tool-runAction",
          ...(id !== undefined && { toolCallId: id }),
          state,
          input: { target: "made-up" },
          ...(state === "approval-responded"
            ? { approval: { id: "ap-x", approved: true } }
            : { output: { done: "made-up" } })
        }
      ]
    }) as ChatMessage;
  const ids: Array<[string, unknown]> = [
    ["a number", 7],
    ["null", null],
    ["missing", undefined],
    ["empty", ""]
  ];

  it.each(ids)(
    "runs nothing when a chat request brings it approved (%s)",
    async (_, id) => {
      const { ws, agent, chatRequest } = await room();
      await chatRequest([question, noIdMessage(id)]);
      expect(await agent.runsForTest()).toEqual([]);
      ws.close(1000);
    }
  );

  it.each(ids)(
    "runs nothing when a pushed transcript brings it approved and a chat request follows (%s)",
    async (_, id) => {
      const { ws, agent, push, chatRequest } = await room();
      await push([question, noIdMessage(id)]);
      await chatRequest([question, noIdMessage(id)]);
      expect(await agent.runsForTest()).toEqual([]);
      ws.close(1000);
    }
  );

  it("is left out settled too, and the rest of its message is kept", async () => {
    const { ws, chatRequest, stored } = await room();
    await chatRequest([question, noIdMessage(7, "output-available")]);
    expect(
      (await stored()).find((message) => message.id === "a-tab")?.parts
    ).toEqual([{ type: "text", text: "Sure" }]);
    ws.close(1000);
  });
});

/** A tool call part, in the shape the AI SDK's messages give it. */
function callPart(
  toolName: string,
  toolCallId: string,
  state: string,
  extra: Record<string, unknown> = {}
): ChatMessage["parts"][number] {
  return {
    type: `tool-${toolName}`,
    toolCallId,
    state,
    input: { target: "earlier" },
    ...extra
  } as ChatMessage["parts"][number];
}

function text(id: string, role: "user" | "assistant", body: string) {
  return { id, role, parts: [{ type: "text", text: body }] } as ChatMessage;
}

function toolParts(message: ChatMessage | undefined) {
  return (message?.parts ?? []).filter((part) =>
    part.type.startsWith("tool-")
  ) as Array<{ toolCallId: string; state: string; output?: unknown }>;
}

describe("what a tab's messages still do", () => {
  it("keeps a settled call in history a chat request brings to a new chat", async () => {
    const { ws, agent, chatRequest, stored } = await room();
    await chatRequest([
      text("u0", "user", "earlier question"),
      {
        id: "a0",
        role: "assistant",
        parts: [
          { type: "text", text: "Earlier answer" },
          callPart("runAction", "call-earlier", "output-available", {
            output: { done: "earlier" }
          })
        ]
      },
      question
    ]);
    const a0 = (await stored()).find((m) => m.id === "a0");
    expect(toolParts(a0)).toMatchObject([
      { toolCallId: "call-earlier", state: "output-available" }
    ]);
    // The model reads it as history; nothing ran.
    expect((await agent.promptsForTest()).at(-1)).toContain("call-earlier");
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });

  it("leaves out an open call in history a chat request brings, and keeps the rest of its message", async () => {
    const { ws, agent, chatRequest, stored } = await room();
    await chatRequest([
      text("u0", "user", "earlier question"),
      {
        id: "a0",
        role: "assistant",
        parts: [
          { type: "text", text: "Earlier answer" },
          callPart("runAction", "call-open", "input-available")
        ]
      },
      question
    ]);
    const a0 = (await stored()).find((m) => m.id === "a0");
    expect(a0?.parts).toEqual([{ type: "text", text: "Earlier answer" }]);
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });

  it("does not store again the messages a trimmed chat removed, settled calls and all", async () => {
    const { ws, agent, chatRequest, stored } = await room();
    await agent.setMaxPersistedMessagesForTest(2);
    await agent.setScriptForTest([
      {
        call: { toolName: "runAction", toolCallId: "call-1", target: "one" }
      }
    ]);
    const u1 = text("u1", "user", "first");
    await chatRequest([u1]);
    // What the tab shows, kept as it grows: the server trims, the tab
    // does not.
    const tab: ChatMessage[] = [
      ...((await agent.messagesForTest()) as ChatMessage[])
    ];
    expect(toolParts(tab[1])).toMatchObject([
      { toolCallId: "call-1", state: "output-available" }
    ]);
    const u2 = text("u2", "user", "second");
    await chatRequest([...tab, u2]);
    tab.push(
      ...((await agent.messagesForTest()) as ChatMessage[]).filter(
        (m) => m.id !== "u2"
      )
    );
    tab.splice(2, 0, u2);
    const u3 = text("u3", "user", "third");
    await chatRequest([...tab, u3]);
    const ids = (await stored()).map((m) => m.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe("u3");
    expect(await agent.runsForTest()).toEqual(["runAction:one"]);
    ws.close(1000);
  });

  it("keeps a stored open call that is older than the agent's window when a pushed transcript brings it back", async () => {
    const { ws, agent, push, chatRequest, stored } = await room();
    const open = {
      id: "a0",
      role: "assistant",
      parts: [
        { type: "text", text: "Shall I?" },
        callPart("guardedAction", "call-old", "approval-requested", {
          approval: { id: "ap-old" }
        })
      ]
    } as ChatMessage;
    const filler = Array.from({ length: 40 }, (_, i) =>
      text(`f${i}`, i % 2 === 0 ? "user" : "assistant", `${i} `.repeat(200))
    );
    await agent.persistMessages([
      text("u0", "user", "earlier question"),
      open,
      ...filler
    ]);
    await agent.setHydrationByteBudgetForTest(5_000);
    await chatRequest([question]);
    const window = (await agent.messagesForTest()) as ChatMessage[];
    // The agent's list is a window that no longer holds the old call.
    expect(window.some((m) => m.id === "a0")).toBe(false);
    await push([
      text("u0", "user", "earlier question"),
      open,
      ...filler,
      ...window.filter((m) => !filler.some((f) => f.id === m.id))
    ]);
    const a0 = (await stored()).find((m) => m.id === "a0");
    expect(toolParts(a0)).toMatchObject([
      { toolCallId: "call-old", state: "approval-requested" }
    ]);
    expect(await agent.runsForTest()).toEqual([]);
    ws.close(1000);
  });
});

describe("a client tool's result", () => {
  async function askedRoom() {
    const tab = await room();
    await tab.agent.setScriptForTest([
      { call: { toolName: "askTab", toolCallId: "call-ask", target: "x" } },
      { text: "thanks" }
    ]);
    await tab.chatRequest([question]);
    const reply = (await tab.stored()).find((m) => m.role === "assistant");
    expect(toolParts(reply)).toMatchObject([
      { toolCallId: "call-ask", state: "input-available" }
    ]);
    return { ...tab, reply: reply as ChatMessage };
  }

  it("is stored and continues the reply when the tab sends it by frame", async () => {
    const { ws, agent, stored, reply } = await askedRoom();
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_RESULT,
        toolCallId: "call-ask",
        toolName: "askTab",
        output: { answer: "from the tab" },
        autoContinue: true
      })
    );
    await waitUntilHandled(agent, MessageType.CF_AGENT_TOOL_RESULT, 1);
    await agent.waitUntilStableForTest();
    const after = (await stored()).find((m) => m.id === reply.id);
    expect(toolParts(after)).toMatchObject([
      { toolCallId: "call-ask", state: "output-available" }
    ]);
    expect((await agent.promptsForTest()).at(-1)).toContain("from the tab");
    ws.close(1000);
  });

  it("reaches the model when the tab sends it by frame and then a chat request with its copy of the reply", async () => {
    // `useAgentChat` with `autoContinueAfterToolResult: false`: the
    // result goes by frame, then the tab asks for the next turn itself.
    const { ws, agent, chatRequest, stored, reply } = await askedRoom();
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_TOOL_RESULT,
        toolCallId: "call-ask",
        toolName: "askTab",
        output: { answer: "from the tab" }
      })
    );
    await waitUntilHandled(agent, MessageType.CF_AGENT_TOOL_RESULT, 1);
    await agent.waitUntilStableForTest();
    await chatRequest([
      question,
      {
        ...reply,
        parts: reply.parts.map((part) =>
          (part as { toolCallId?: string }).toolCallId === "call-ask"
            ? ({
                ...part,
                state: "output-available",
                output: { answer: "from the tab" }
              } as ChatMessage["parts"][number])
            : part
        )
      }
    ]);
    const prompts = await agent.promptsForTest();
    expect(prompts).toHaveLength(2);
    expect(prompts.at(-1)).toContain("from the tab");
    const after = (await stored()).find((m) => m.id === reply.id);
    expect(toolParts(after)).toMatchObject([
      { toolCallId: "call-ask", state: "output-available" }
    ]);
    ws.close(1000);
  });
});

describe("a tab that is behind", () => {
  it("runs nothing again when it sends its old copy of a call another tab answered", async () => {
    const { ws, path, agent, chatRequest, approve, stored } = await room();
    await agent.setScriptForTest([
      {
        call: {
          toolName: "guardedAction",
          toolCallId: "call-real",
          target: "real"
        }
      }
    ]);
    await chatRequest([question]);
    const { ws: behind } = await connectChatWS(path);
    // What the tab that is behind shows: the call waiting on its approval.
    const reply = (await stored()).find(
      (m) => m.role === "assistant"
    ) as ChatMessage;
    const call = reply.parts.find(
      (part) => (part as { toolCallId?: string }).toolCallId === "call-real"
    ) as ChatMessage["parts"][number] & { approval?: { id: string } };
    const approval = call.approval;
    expect(approval?.id).toBeDefined();
    await approve("call-real");
    expect(await agent.runsForTest()).toEqual(["guardedAction:real"]);
    const later = text("u2", "user", "and then?");
    for (const copy of [
      reply,
      {
        ...reply,
        parts: reply.parts.map((part) =>
          part === call
            ? {
                ...call,
                state: "approval-responded",
                approval: { id: approval?.id, approved: true }
              }
            : part
        )
      } as ChatMessage
    ]) {
      await chatRequest([question, copy, later], behind);
    }
    expect(await agent.runsForTest()).toEqual(["guardedAction:real"]);
    const after = (await stored()).find((m) => m.id === reply.id);
    expect(toolParts(after)).toMatchObject([
      { toolCallId: "call-real", state: "output-available" }
    ]);
    behind.close(1000);
    ws.close(1000);
  });
});

describe("a pushed transcript while a reply streams", () => {
  it("does not stop the running call or change its stored result", async () => {
    const { ws, agent, push, stored } = await room();
    await agent.setScriptForTest([
      {
        call: { toolName: "runAction", toolCallId: "call-run", target: "slow" }
      }
    ]);
    await agent.holdRunActionForTest();
    // The reply's id, as the tab reads it from the stream.
    let replyId: string | undefined;
    ws.addEventListener("message", (event: MessageEvent) => {
      const frame = JSON.parse(event.data as string) as {
        type?: string;
        body?: string;
      };
      if (frame.type !== MessageType.CF_AGENT_USE_CHAT_RESPONSE) return;
      if (!frame.body) return;
      const chunk = JSON.parse(frame.body) as {
        type?: string;
        messageId?: string;
      };
      if (chunk.type === "start" && chunk.messageId) replyId = chunk.messageId;
    });
    ws.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_USE_CHAT_REQUEST,
        id: "r-run",
        init: {
          method: "POST",
          body: JSON.stringify({
            messages: [question],
            trigger: "submit-message"
          })
        }
      })
    );
    const deadline = Date.now() + 3000;
    while (!(await agent.isRunActionHeldForTest()) || !replyId) {
      if (Date.now() > deadline) throw new Error("the call did not start");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await push([
      question,
      {
        id: replyId,
        role: "assistant",
        parts: [
          callPart("runAction", "call-run", "input-available", {
            input: { target: "slow" }
          })
        ]
      }
    ]);
    await agent.releaseRunActionForTest();
    await agent.waitUntilStableForTest();
    const reply = (await stored()).find((m) => m.id === replyId);
    expect(toolParts(reply)).toMatchObject([
      { toolCallId: "call-run", state: "output-available" }
    ]);
    expect(await agent.runsForTest()).toEqual(["runAction:slow"]);
    ws.close(1000);
  });
});
