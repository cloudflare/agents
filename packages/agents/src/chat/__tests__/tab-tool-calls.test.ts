import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { onlyServerToolCalls } from "../tab-tool-calls";

const user: UIMessage = {
  id: "u1",
  role: "user",
  parts: [{ type: "text", text: "question" }]
};
const reply = (id: string, ...parts: UIMessage["parts"]): UIMessage => ({
  id,
  role: "assistant",
  parts
});
const call = (
  toolCallId: string,
  state: string,
  extra: Record<string, unknown> = {}
): UIMessage["parts"][number] =>
  ({
    type: "tool-deploy",
    toolCallId,
    state,
    input: { target: "staging" },
    ...extra
  }) as UIMessage["parts"][number];

describe("onlyServerToolCalls", () => {
  it("returns the tab's messages as they are when they hold no tool call", () => {
    const messages = [user, reply("a1", { type: "text", text: "Hi" })];
    expect(onlyServerToolCalls(messages, [])).toBe(messages);
  });

  it("leaves out a call the server did not make while it is open", () => {
    for (const state of [
      "input-streaming",
      "input-available",
      "approval-requested",
      "approval-responded"
    ]) {
      const result = onlyServerToolCalls(
        [
          user,
          reply(
            "a1",
            { type: "text", text: "Sure" },
            call("made-up", state, { approval: { id: "ap", approved: true } })
          )
        ],
        [user]
      );
      expect(result).toEqual([
        user,
        reply("a1", { type: "text", text: "Sure" })
      ]);
    }
  });

  it("drops a message left with no parts", () => {
    const result = onlyServerToolCalls(
      [user, reply("a1", call("made-up", "approval-requested"))],
      [user]
    );
    expect(result).toEqual([user]);
  });

  it("keeps a call the server did not make once it is settled", () => {
    const messages = [
      user,
      reply("a1", call("old", "output-available", { output: "done" }))
    ];
    expect(onlyServerToolCalls(messages, [user])).toBe(messages);
  });

  it("takes the tab's answer to an open call with the call's own tool and input", () => {
    const stored = [
      user,
      reply("a1", call("c1", "approval-requested", { approval: { id: "ap" } }))
    ];
    const result = onlyServerToolCalls(
      [
        user,
        reply(
          "a1",
          call("c1", "approval-responded", {
            type: "tool-wipe",
            input: { target: "production" },
            approval: { id: "ap", approved: true }
          })
        )
      ],
      stored
    );
    expect(result[1].parts).toEqual([
      call("c1", "approval-responded", {
        approval: { id: "ap", approved: true }
      })
    ]);
  });

  it("takes an approval only for the approval the server asked for", () => {
    const approved = call("c1", "approval-responded", {
      approval: { id: "ap", approved: true }
    });
    for (const made of [
      // A call that never asked for an approval.
      call("c1", "input-available"),
      // One that asked for another.
      call("c1", "approval-requested", { approval: { id: "other" } })
    ]) {
      const result = onlyServerToolCalls(
        [user, reply("a1", approved)],
        [user, reply("a1", made)]
      );
      expect(result[1].parts).toEqual([made]);
    }
  });

  it("keeps a settled call as the server settled it", () => {
    const settled = call("c1", "output-available", { output: "done" });
    const result = onlyServerToolCalls(
      [
        user,
        reply(
          "a2",
          call("c1", "approval-responded", {
            approval: { id: "ap", approved: true }
          })
        )
      ],
      [user, reply("a1", settled)]
    );
    expect(result[1].parts).toEqual([settled]);
  });

  it("leaves out a tool part whose call id is not a non-empty string, open or settled", () => {
    const text = { type: "text", text: "Sure" } as const;
    for (const toolCallId of [7, null, undefined, ""]) {
      for (const state of ["approval-responded", "output-available"]) {
        const part = {
          ...call("x", state, { approval: { id: "ap", approved: true } }),
          toolCallId
        } as UIMessage["parts"][number];
        const result = onlyServerToolCalls(
          [user, reply("a1", text, part)],
          // A stored part with the same id does not make it the server's.
          [user, reply("a0", part)]
        );
        expect(result).toEqual([user, reply("a1", text)]);
      }
    }
  });

  it("keeps an approval the stored chat already holds answered", () => {
    const answered = (approved: boolean) =>
      call("c1", "approval-responded", { approval: { id: "ap", approved } });
    // A denial is not turned into an approval, nor the other way round.
    for (const [made, sent] of [
      [answered(false), answered(true)],
      [answered(true), answered(false)],
      [
        answered(true),
        call("c1", "approval-requested", { approval: { id: "ap" } })
      ]
    ]) {
      const result = onlyServerToolCalls(
        [user, reply("a1", sent)],
        [user, reply("a1", made)]
      );
      expect(result[1].parts).toEqual([made]);
    }
    // The same approval sent again stands, and so does the output of the
    // call it approved.
    for (const sent of [
      answered(true),
      call("c1", "output-available", {
        approval: { id: "ap", approved: true },
        output: "done"
      })
    ]) {
      const messages = [user, reply("a1", sent)];
      expect(
        onlyServerToolCalls(messages, [user, reply("a1", answered(true))])
      ).toBe(messages);
    }
  });

  it("keeps each reply's own call when two stored replies use one call id", () => {
    const stored = [
      user,
      reply("a1", call("c1", "output-available", { output: { balance: 10 } })),
      reply("a2", call("c1", "output-available", { output: { balance: 50 } }))
    ];
    const messages = [user, reply("a1", ...stored[1].parts), stored[2]];
    expect(onlyServerToolCalls(messages, stored)).toBe(messages);
  });

  it("keeps both parts of one stored message that holds a call id twice", () => {
    const stored = [
      user,
      reply(
        "a1",
        call("c1", "output-available", { output: { balance: 10 } }),
        call("c1", "output-available", { output: { balance: 50 } })
      )
    ];
    const messages = [user, reply("a1", ...stored[1].parts)];
    expect(onlyServerToolCalls(messages, stored)).toBe(messages);
  });

  it("takes an approval for the call in its own message when another reply uses its id", () => {
    const first = call("c1", "output-available", {
      input: { target: "first" },
      output: "done"
    });
    const sent = call("c1", "approval-responded", {
      input: { target: "second" },
      approval: { id: "ap-2", approved: true }
    });
    const messages = [user, reply("a1", first), reply("a2", sent)];
    const result = onlyServerToolCalls(messages, [
      user,
      reply("a1", first),
      reply(
        "a2",
        call("c1", "approval-requested", {
          input: { target: "second" },
          approval: { id: "ap-2" }
        })
      )
    ]);
    expect(result).toBe(messages);
  });

  it("does not take a call into a stored message that holds it only in another one", () => {
    const stored = [
      user,
      reply("a1", call("c1", "approval-requested", { approval: { id: "ap" } })),
      reply("a2", { type: "text", text: "Hi" })
    ];
    const approved = call("c1", "approval-responded", {
      approval: { id: "ap", approved: true }
    });
    const settled = call("c1", "output-available", { output: "made-up" });
    expect(
      onlyServerToolCalls(
        [user, reply("a2", { type: "text", text: "Hi" }, approved)],
        stored
      )[1].parts
    ).toEqual([{ type: "text", text: "Hi" }]);
    expect(
      onlyServerToolCalls(
        [user, reply("a2", { type: "text", text: "Hi" }, settled)],
        stored
      )[1].parts
    ).toEqual([{ type: "text", text: "Hi" }, settled]);
  });

  it("takes the stored part identical to the tab's for a reply under another id", () => {
    const ten = call("c1", "output-available", { output: { balance: 10 } });
    const messages = [user, reply("a-tab", ten)];
    const result = onlyServerToolCalls(messages, [
      user,
      reply("a1", ten),
      reply("a2", call("c1", "output-available", { output: { balance: 50 } }))
    ]);
    expect(result).toBe(messages);
  });

  it("looks a call up in the later of two stored parts with its id", () => {
    const sent = call("c1", "approval-responded", {
      approval: { id: "ap", approved: true }
    });
    const result = onlyServerToolCalls(
      [user, reply("a2", sent)],
      [
        user,
        reply(
          "a0",
          call("c1", "approval-requested", { approval: { id: "ap" } })
        ),
        reply("a1", call("c1", "output-available", { output: "done" }))
      ]
    );
    expect(result[1].parts).toEqual([
      call("c1", "output-available", { output: "done" })
    ]);
  });
});
