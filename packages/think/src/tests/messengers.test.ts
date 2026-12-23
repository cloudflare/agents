import { env } from "cloudflare:workers";
import type { FiberRecoveryResult } from "agents";
import { getAgentByName, getSubAgentByName } from "agents";
import { Chat } from "chat";
import type { Adapter } from "chat";
import { subscribe } from "agents/observability";
import { describe, expect, it, vi } from "vitest";
import {
  chatSdkMessenger,
  defaultChatSdkEvent,
  defaultConversationName,
  resolveSelfMention,
  deliverMessengerReply,
  EMPTY_MESSENGER_RESPONSE,
  ERROR_MESSENGER_RESPONSE,
  INTERRUPTED_MESSENGER_RESPONSE,
  idempotencyKeyForEvent,
  messengerReplyFailureMode,
  messengerReplyRecoveryMode,
  normalizeMessengers,
  serializableMessengerEvent,
  TextStreamCallback,
  ThinkMessengerRuntime,
  toMessengerAttachment,
  toMessengerUserMessage,
  type MessengerEvent,
  type MessengerMessage,
  type MessengerThinkHost
} from "../messengers";
import { ThinkMessengerDeliveryTestAgent } from "./agents/messengers";
import { reviveMessengerEvent } from "../messengers/delivery";
import { mentionsBot, withMessengerQueueTtl } from "../messengers/chat-sdk";
import telegramMessenger, {
  isExpectedTelegramFinalEditNoop,
  isTelegramIgnorableDeliveryError,
  shardTelegramStateKey,
  splitTelegramMessageText,
  telegramSecretTokenVerifier
} from "../messengers/telegram";

const baseEvent: MessengerEvent = {
  capabilities: { canStream: true },
  kind: "mention",
  message: {
    attachments: [
      {
        mediaType: "text/plain",
        name: "notes.txt",
        size: 12,
        url: "https://example.com/notes.txt"
      }
    ],
    author: {
      fullName: "Ada Lovelace",
      userId: "telegram:user",
      userName: "ada"
    },
    id: "message-1",
    isMention: true,
    providerMessageId: "message-1",
    text: "summarize this"
  },
  messengerId: "telegram",
  provider: "telegram",
  thread: {
    id: "telegram:-100123:42",
    isDirectMessage: false,
    providerThreadId: "telegram:-100123:42",
    title: "General"
  }
};

describe("think messengers core", () => {
  it("normalizes inferred defaults", () => {
    const adapter = {} as never;
    const [definition] = normalizeMessengers({
      fake: chatSdkMessenger({
        adapter,
        provider: "fake",
        userName: "fake_bot",
        verifyWebhook: false
      })
    });

    expect(definition?.path).toBe("/messengers/fake/webhook");
    expect(definition?.respondTo).toEqual(["direct-message", "mention"]);
    expect(definition?.subscribeOnMention).toBe(true);
  });

  it("rejects invalid and duplicate paths", () => {
    const adapter = {} as never;
    expect(() =>
      normalizeMessengers({
        bad: chatSdkMessenger({
          adapter,
          path: "relative",
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook: false
        })
      })
    ).toThrow('path must start with "/"');

    expect(() =>
      normalizeMessengers({
        one: chatSdkMessenger({
          adapter,
          adapterName: "one",
          path: "/same",
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook: false
        }),
        two: chatSdkMessenger({
          adapter,
          adapterName: "two",
          path: "/same",
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook: false
        })
      })
    ).toThrow("Duplicate messenger path");
  });

  it("rejects duplicate adapter names before creating a shared Chat runtime", () => {
    const adapter = {} as never;
    expect(() =>
      normalizeMessengers({
        one: chatSdkMessenger({
          adapter,
          adapterName: "shared",
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook: false
        }),
        two: chatSdkMessenger({
          adapter,
          adapterName: "shared",
          provider: "other",
          userName: "other_bot",
          verifyWebhook: false
        })
      })
    ).toThrow("Duplicate messenger adapter name");
  });

  it("requires an explicit webhook verification posture", () => {
    const adapter = {} as never;
    expect(() =>
      normalizeMessengers({
        insecure: chatSdkMessenger({
          adapter,
          provider: "fake",
          userName: "fake_bot"
        })
      })
    ).toThrow("requires verifyWebhook");
  });

  it("honors custom webhook verifier responses before Chat SDK handling", async () => {
    const runtime = new ThinkMessengerRuntime(
      {
        fake: chatSdkMessenger({
          adapter: fakeAdapter(),
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook() {
            return new Response("blocked", { status: 403 });
          }
        })
      },
      fakeHost([])
    );
    runtime.initialize();

    const response = await runtime.handleRequest(
      new Request("https://example.com/messengers/fake/webhook", {
        method: "POST"
      })
    );

    expect(response?.status).toBe(403);
    await expect(response?.text()).resolves.toBe("blocked");
  });

  it("rejects webhook requests when custom verification returns false", async () => {
    const runtime = new ThinkMessengerRuntime(
      {
        fake: chatSdkMessenger({
          adapter: fakeAdapter(),
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook() {
            return false;
          }
        })
      },
      fakeHost([])
    );
    runtime.initialize();

    const response = await runtime.handleRequest(
      new Request("https://example.com/messengers/fake/webhook", {
        method: "POST"
      })
    );

    expect(response?.status).toBe(401);
  });

  it("lets custom webhook verification read the body without consuming adapter input", async () => {
    const runtime = new ThinkMessengerRuntime(
      {
        fake: chatSdkMessenger({
          adapter: fakeAdapter({
            async handleWebhook(request?: Request) {
              return new Response(await request?.text());
            }
          }),
          provider: "fake",
          userName: "fake_bot",
          async verifyWebhook(request) {
            return (await request.text()) === "payload";
          }
        })
      },
      fakeHost([])
    );
    runtime.initialize();

    const response = await runtime.handleRequest(
      new Request("https://example.com/messengers/fake/webhook", {
        body: "payload",
        method: "POST"
      })
    );

    await expect(response?.text()).resolves.toBe("payload");
  });

  it("derives stable conversation and idempotency keys", () => {
    expect(defaultConversationName(baseEvent)).toBe(
      "messenger:telegram:telegram:-100123:42"
    );
    expect(idempotencyKeyForEvent(baseEvent)).toBe(
      "messenger:telegram:message:telegram:-100123:42:message-1"
    );

    const actionEvent: MessengerEvent = {
      ...baseEvent,
      kind: "action",
      message: undefined,
      action: {
        actionId: "approve",
        messageId: "source-message",
        user: { userId: "user-1" },
        value: "ship-it"
      }
    };
    expect(idempotencyKeyForEvent(actionEvent)).toBe(
      "messenger:telegram:message:telegram:-100123:42:action:source-message:approve:user-1:ship-it"
    );
    expect(
      idempotencyKeyForEvent({
        ...actionEvent,
        action: {
          ...actionEvent.action!,
          user: { userId: "user-2" }
        }
      })
    ).not.toBe(idempotencyKeyForEvent(actionEvent));
  });

  it("converts messenger events to Think user messages with attachments", () => {
    const message = toMessengerUserMessage(baseEvent);
    expect(message.id).toBe("telegram:message-1");
    expect(message.role).toBe("user");
    expect(message.parts).toEqual([
      {
        type: "text",
        text: [
          "Ada Lovelace: summarize this",
          "",
          "Attachments:",
          "- notes.txt (text/plain, 12 bytes, https://example.com/notes.txt)"
        ].join("\n")
      }
    ]);
  });

  describe("messages folded by the concurrency strategy (#2312)", () => {
    const ada = { fullName: "Ada Lovelace", userId: "u-ada", userName: "ada" };
    const bob = { fullName: "Bob Babbage", userId: "u-bob", userName: "bob" };

    function line(
      id: string,
      text: string,
      author = ada,
      attachments: MessengerMessage["attachments"] = []
    ): MessengerMessage {
      return { attachments, author, id, providerMessageId: id, text };
    }

    function burst(
      skipped: MessengerMessage[],
      message: MessengerMessage,
      isDirectMessage = false
    ): MessengerEvent {
      return {
        ...baseEvent,
        message,
        skipped,
        thread: { ...baseEvent.thread, isDirectMessage }
      };
    }

    function text(event: MessengerEvent) {
      return toMessengerUserMessage(event).parts;
    }

    it("carries skipped messages on the event, oldest first, resolving self-mentions in each", () => {
      const [definition] = normalizeMessengers({
        slack: chatSdkMessenger({
          adapter: fakeAdapter({ botUserId: "U0BD9EYL52S" }),
          provider: "slack",
          userName: "think_bot",
          verifyWebhook: false
        })
      });

      const event = defaultChatSdkEvent(definition!, {
        eventKind: "mention",
        message: fakeMessage("and keep it short"),
        skipped: [
          fakeMessage("<@U0BD9EYL52S> summarize the thread"),
          fakeMessage("for me")
        ],
        thread: fakeThread("slack:C123")
      });

      expect(event.skipped?.map((entry) => entry.text)).toEqual([
        "@think_bot summarize the thread",
        "for me"
      ]);
      expect(event.message?.text).toBe("and keep it short");
    });

    it("leaves `skipped` off the event when nothing was folded", () => {
      const [definition] = normalizeMessengers({
        slack: chatSdkMessenger({
          adapter: fakeAdapter(),
          provider: "slack",
          userName: "think_bot",
          verifyWebhook: false
        })
      });

      const event = defaultChatSdkEvent(definition!, {
        eventKind: "mention",
        message: fakeMessage("hello"),
        skipped: [],
        thread: fakeThread("slack:C123")
      });

      expect("skipped" in event).toBe(false);
    });

    it("renders one sender's burst under a single speaker label", () => {
      const event = burst(
        [line("1", "summarize the thread"), line("2", "for me")],
        line("3", "and keep it short")
      );

      expect(text(event)).toEqual([
        {
          type: "text",
          text: "Ada Lovelace: summarize the thread\nfor me\nand keep it short"
        }
      ]);
    });

    it("keeps each speaker's own label when a burst mixes senders", () => {
      const event = burst(
        [line("1", "is the deploy done?", bob), line("2", "hold on", ada)],
        line("3", "@think_bot what changed?", ada)
      );

      expect(text(event)).toEqual([
        {
          type: "text",
          text: "Bob Babbage: is the deploy done?\nAda Lovelace: hold on\n@think_bot what changed?"
        }
      ]);
    });

    it("renders a direct-message burst without speaker labels", () => {
      const event = burst(
        [line("1", "summarize the thread"), line("2", "for me")],
        line("3", "and keep it short"),
        true
      );

      expect(text(event)).toEqual([
        {
          type: "text",
          text: "summarize the thread\nfor me\nand keep it short"
        }
      ]);
    });

    it("lists attachments from skipped messages before the answered message's own", () => {
      const photo = { mediaType: "image/jpeg", name: "photo.jpg" };
      const notes = { mediaType: "text/plain", name: "notes.txt" };
      const event = burst(
        [line("1", "", ada, [photo])],
        line("2", "what is this?", ada, [notes]),
        true
      );

      expect(text(event)).toEqual([
        {
          type: "text",
          text: [
            "what is this?",
            "",
            "Attachments:",
            "- photo.jpg (image/jpeg)",
            "- notes.txt (text/plain)"
          ].join("\n")
        }
      ]);
    });

    it("drops an attachment-only run's empty speaker line", () => {
      const event = burst(
        [line("1", "", bob, [{ name: "chart.png" }])],
        line("2", "thoughts?", ada)
      );

      expect(text(event)[0]).toEqual({
        type: "text",
        text: "Ada Lovelace: thoughts?\n\nAttachments:\n- chart.png"
      });
    });

    it("keeps the answered message's id so idempotency is unchanged", () => {
      const event = burst([line("1", "first")], line("2", "second"));

      expect(toMessengerUserMessage(event).id).toBe("telegram:2");
      expect(idempotencyKeyForEvent(event)).toBe(
        idempotencyKeyForEvent({ ...event, skipped: undefined })
      );
    });

    it("serializes skipped messages without live-only fields", () => {
      const event = burst(
        [
          {
            ...line("1", "first", ada, [
              {
                fetch: () => Promise.resolve(new ArrayBuffer(0)),
                fetchMetadata: { fileId: "f1" },
                name: "a.png",
                raw: {}
              }
            ]),
            raw: { platform: "payload" }
          }
        ],
        line("2", "second")
      );

      const cloned = JSON.parse(
        JSON.stringify(serializableMessengerEvent(event))
      );

      expect(cloned.skipped).toHaveLength(1);
      expect(cloned.skipped[0].raw).toBeUndefined();
      expect(cloned.skipped[0].text).toBe("first");
      expect(cloned.skipped[0].attachments[0]).toEqual({
        fetchMetadata: { fileId: "f1" },
        name: "a.png"
      });
    });
  });

  it("prefixes channel messages with the default fullName cascade", () => {
    const event: MessengerEvent = {
      ...baseEvent,
      message: {
        ...baseEvent.message!,
        attachments: [],
        author: {
          fullName: "Ada Lovelace",
          userId: "telegram:user",
          userName: "ada"
        },
        text: "hello channel"
      },
      thread: { ...baseEvent.thread, isDirectMessage: false }
    };

    expect(toMessengerUserMessage(event).parts).toEqual([
      { type: "text", text: "Ada Lovelace: hello channel" }
    ]);
  });

  it("falls back through fullName || userName || userId for the default label", () => {
    const noFullName: MessengerEvent = {
      ...baseEvent,
      message: {
        ...baseEvent.message!,
        attachments: [],
        author: { userId: "telegram:user", userName: "ada" },
        text: "hello"
      }
    };
    expect(toMessengerUserMessage(noFullName).parts).toEqual([
      { type: "text", text: "ada: hello" }
    ]);

    const idOnly: MessengerEvent = {
      ...baseEvent,
      message: {
        ...baseEvent.message!,
        attachments: [],
        author: { userId: "telegram:user" },
        text: "hello"
      }
    };
    expect(toMessengerUserMessage(idOnly).parts).toEqual([
      { type: "text", text: "telegram:user: hello" }
    ]);
  });

  it("accepts a custom channelSpeakerLabel formatter", () => {
    const event: MessengerEvent = {
      ...baseEvent,
      message: {
        ...baseEvent.message!,
        attachments: [],
        author: {
          fullName: "Ada Lovelace",
          userId: "telegram:user",
          userName: "ada"
        },
        text: "hello"
      }
    };

    expect(
      toMessengerUserMessage(event, (author) => `@${author.userName}`).parts
    ).toEqual([{ type: "text", text: "@ada: hello" }]);

    // Returning null/empty suppresses the prefix for that author.
    expect(toMessengerUserMessage(event, () => null).parts).toEqual([
      { type: "text", text: "hello" }
    ]);
  });

  it("never prefixes direct messages regardless of channelSpeakerLabel", () => {
    const dmEvent: MessengerEvent = {
      ...baseEvent,
      message: {
        ...baseEvent.message!,
        attachments: [],
        text: "hello dm"
      },
      thread: { ...baseEvent.thread, isDirectMessage: true }
    };

    expect(toMessengerUserMessage(dmEvent).parts).toEqual([
      { type: "text", text: "hello dm" }
    ]);
    expect(
      toMessengerUserMessage(dmEvent, (author) => author.fullName ?? null).parts
    ).toEqual([{ type: "text", text: "hello dm" }]);
  });

  it("prefixes channel actions with the resolved speaker label", () => {
    const channelActionEvent: MessengerEvent = {
      ...baseEvent,
      action: {
        actionId: "approve",
        messageId: "source-message",
        user: {
          fullName: "Ada Lovelace",
          userId: "telegram:user",
          userName: "ada"
        },
        value: "ship-it"
      },
      kind: "action",
      message: undefined,
      thread: { ...baseEvent.thread, isDirectMessage: false }
    };

    expect(toMessengerUserMessage(channelActionEvent).parts).toEqual([
      {
        type: "text",
        text: [
          "Ada Lovelace: Action selected: approve",
          "Value: ship-it",
          "Source message: source-message"
        ].join("\n")
      }
    ]);

    expect(
      toMessengerUserMessage(
        channelActionEvent,
        (author) => `@${author.userName}`
      ).parts
    ).toEqual([
      {
        type: "text",
        text: [
          "@ada: Action selected: approve",
          "Value: ship-it",
          "Source message: source-message"
        ].join("\n")
      }
    ]);
  });

  it("never prefixes direct message actions", () => {
    const dmActionEvent: MessengerEvent = {
      ...baseEvent,
      action: {
        actionId: "approve",
        messageId: "source-message",
        user: {
          fullName: "Ada Lovelace",
          userId: "telegram:user",
          userName: "ada"
        },
        value: "ship-it"
      },
      kind: "action",
      message: undefined,
      thread: { ...baseEvent.thread, isDirectMessage: true }
    };

    const expected = [
      {
        type: "text",
        text: [
          "Action selected: approve",
          "Value: ship-it",
          "Source message: source-message"
        ].join("\n")
      }
    ];

    expect(toMessengerUserMessage(dmActionEvent).parts).toEqual(expected);
    // A custom label cannot re-introduce a prefix in DMs.
    expect(
      toMessengerUserMessage(dmActionEvent, (author) => author.fullName ?? null)
        .parts
    ).toEqual(expected);
  });

  it("converts messenger actions to Think user messages", () => {
    const event = defaultChatSdkEvent(
      normalizeMessengers({
        fake: chatSdkMessenger({
          adapter: fakeAdapter(),
          capabilities: { supportsActions: true },
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook: false
        })
      })[0]!,
      {
        action: {
          actionId: "approve",
          adapter: fakeAdapter(),
          messageId: "source-message",
          raw: { callback: true },
          thread: null,
          threadId: "fake:thread",
          user: {
            fullName: "Ada Lovelace",
            isBot: false,
            isMe: false,
            userId: "fake:user",
            userName: "ada"
          },
          value: "ship-it"
        } as never,
        eventKind: "action",
        thread: fakeThread("fake:thread")
      }
    );

    expect(event.action).toMatchObject({
      actionId: "approve",
      messageId: "source-message",
      value: "ship-it"
    });
    expect(toMessengerUserMessage(event).parts).toEqual([
      {
        type: "text",
        text: [
          "Ada Lovelace: Action selected: approve",
          "Value: ship-it",
          "Source message: source-message"
        ].join("\n")
      }
    ]);
  });

  it("rewrites the bot's own self-mention to the bot handle", () => {
    expect(
      resolveSelfMention("@U0BD9EYL52S hi friend", "U0BD9EYL52S", "think_bot")
    ).toBe("@think_bot hi friend");
    expect(
      resolveSelfMention("hey <@U0BD9EYL52S> there", "U0BD9EYL52S", "think_bot")
    ).toBe("hey @think_bot there");
    expect(
      resolveSelfMention(
        "hey <@!U0BD9EYL52S> there",
        "U0BD9EYL52S",
        "think_bot"
      )
    ).toBe("hey @think_bot there");
  });

  it("leaves other users' resolved mentions untouched", () => {
    expect(
      resolveSelfMention(
        "@U0BD9EYL52S ask @Ada about it",
        "U0BD9EYL52S",
        "think_bot"
      )
    ).toBe("@think_bot ask @Ada about it");
  });

  it("is a no-op when the adapter exposes no botUserId", () => {
    expect(resolveSelfMention("@U0BD9EYL52S hi", undefined, "think_bot")).toBe(
      "@U0BD9EYL52S hi"
    );
  });

  it("resolves the self-mention in default events using the bot handle", () => {
    const [definition] = normalizeMessengers({
      slack: chatSdkMessenger({
        adapter: fakeAdapter({ botUserId: "U0BD9EYL52S" }),
        provider: "slack",
        userName: "think_bot",
        verifyWebhook: false
      })
    });

    const event = defaultChatSdkEvent(definition!, {
      eventKind: "mention",
      message: fakeMessage("@U0BD9EYL52S hi friend"),
      thread: fakeThread("slack:C123")
    });

    expect(event.message?.text).toBe("@think_bot hi friend");
    expect(toMessengerUserMessage(event).parts).toEqual([
      { type: "text", text: "Ada Lovelace: @think_bot hi friend" }
    ]);
  });

  it("creates serializable recovery snapshots without live raw data", () => {
    const event = serializableMessengerEvent({
      ...baseEvent,
      raw: { providerPayload: true },
      message: {
        ...baseEvent.message!,
        attachments: [
          {
            data: new ArrayBuffer(1),
            fetch: () => Promise.resolve(new ArrayBuffer(1)),
            fetchMetadata: { fileId: "AgACAgIfileid" },
            mediaType: "text/plain",
            name: "notes.txt",
            raw: { providerFile: true },
            url: "https://example.com/notes.txt"
          }
        ],
        raw: { providerMessage: true }
      }
    });
    const snapshot = {
      event,
      thread: {
        _type: "chat:Thread",
        adapterName: "fake",
        channelId: "fake:thread",
        id: "fake:thread",
        isDM: false
      }
    };
    const cloned = JSON.parse(JSON.stringify(snapshot));

    expect(cloned.event.raw).toBeUndefined();
    expect(cloned.event.message.raw).toBeUndefined();
    expect(cloned.event.message.attachments[0].raw).toBeUndefined();
    expect(cloned.event.message.attachments[0].data).toBeUndefined();
    expect(cloned.event.message.attachments[0].fetch).toBeUndefined();
    expect(cloned.event.message.attachments[0].fetchMetadata).toEqual({
      fileId: "AgACAgIfileid"
    });
    expect(cloned.thread._type).toBe("chat:Thread");
  });

  it("preserves attachment fetchMetadata and backfills id when converting", () => {
    const attachment = toMessengerAttachment({
      fetchData: () => Promise.resolve(Buffer.from("hello")),
      fetchMetadata: { fileId: "AgACAgItelegram" },
      mimeType: "image/jpeg",
      name: "photo.jpg",
      size: 1024,
      type: "image",
      url: "https://example.com/photo.jpg"
    });

    expect(attachment.fetchMetadata).toEqual({ fileId: "AgACAgItelegram" });
    expect(attachment.id).toBe("AgACAgItelegram");
    expect(attachment.raw).toBeDefined();
  });

  describe("attachment fetch", () => {
    function fetched(fetchData: () => Promise<unknown>) {
      return toMessengerAttachment({
        // `chat@4.31` types this as `Promise<Buffer>`; later releases inside
        // the declared range widen it to `Promise<Buffer | ArrayBuffer>`.
        fetchData: fetchData as () => Promise<Buffer>,
        mimeType: "text/plain",
        name: "hi.txt",
        type: "file"
      }).fetch?.();
    }

    it("copies only a Buffer view's own bytes out of its backing store", async () => {
      const pool = new Uint8Array([0, 0, 104, 105, 0, 0]);
      const data = await fetched(() =>
        Promise.resolve(Buffer.from(pool.buffer, 2, 2))
      );

      expect(data).toBeInstanceOf(ArrayBuffer);
      expect(new TextDecoder().decode(data)).toBe("hi");
      pool[2] = 0;
      expect(new TextDecoder().decode(data)).toBe("hi");
    });

    it("returns an ArrayBuffer from the adapter unchanged", async () => {
      const bytes = new TextEncoder().encode("hello").buffer;
      const data = await fetched(() => Promise.resolve(bytes));

      expect(data).toBe(bytes);
      expect(new TextDecoder().decode(data)).toBe("hello");
    });

    it.skipIf(typeof SharedArrayBuffer === "undefined")(
      "copies a view backed by a SharedArrayBuffer instead of dropping it",
      async () => {
        const shared = new Uint8Array(new SharedArrayBuffer(3));
        shared.set([104, 105, 33]);
        const data = await fetched(() => Promise.resolve(shared));

        expect(data).toBeInstanceOf(ArrayBuffer);
        expect(new TextDecoder().decode(data)).toBe("hi!");
      }
    );

    it("returns an empty ArrayBuffer when the adapter resolves nothing", async () => {
      const data = await fetched(() => Promise.resolve(undefined));

      expect(data).toBeInstanceOf(ArrayBuffer);
      expect(data?.byteLength).toBe(0);
    });

    it("returns a view's own buffer without copying when the view spans all of it", async () => {
      const bytes = new TextEncoder().encode("whole");
      const data = await fetched(() => Promise.resolve(bytes));

      expect(data).toBe(bytes.buffer);
    });
  });

  describe("inline attachment data", () => {
    function inline(data: unknown) {
      return toMessengerAttachment({
        data: data as Buffer,
        mimeType: "text/plain",
        name: "hi.txt",
        type: "file"
      });
    }

    it("maps Buffer data and fetches it when the adapter has no fetchData", async () => {
      const attachment = inline(Buffer.from("hi"));

      expect(new TextDecoder().decode(attachment.data)).toBe("hi");
      expect(new TextDecoder().decode(await attachment.fetch?.())).toBe("hi");
    });

    it("maps ArrayBuffer and Uint8Array data", async () => {
      const buffer = new TextEncoder().encode("ab").buffer;
      expect(inline(buffer).data).toBe(buffer);
      expect(
        new TextDecoder().decode(inline(new TextEncoder().encode("cd")).data)
      ).toBe("cd");
    });

    it("fetches Blob data through arrayBuffer()", async () => {
      const attachment = inline(new Blob(["blob"]));

      expect(attachment.data).toBeUndefined();
      expect(new TextDecoder().decode(await attachment.fetch?.())).toBe("blob");
    });

    it("prefers the adapter's fetchData over inline data", async () => {
      const attachment = toMessengerAttachment({
        data: Buffer.from("inline"),
        fetchData: () => Promise.resolve(Buffer.from("fetched")),
        mimeType: "text/plain",
        name: "hi.txt",
        type: "file"
      });

      expect(new TextDecoder().decode(await attachment.fetch?.())).toBe(
        "fetched"
      );
    });
  });

  it("keeps raw payloads and attachment bytes out of persisted message metadata", () => {
    const event: MessengerEvent = {
      ...baseEvent,
      raw: { payload: "raw-event" },
      message: {
        ...baseEvent.message!,
        attachments: [
          {
            data: new ArrayBuffer(4),
            fetch: () => Promise.resolve(new ArrayBuffer(4)),
            mediaType: "text/plain",
            name: "notes.txt",
            raw: { payload: "raw-file" }
          }
        ],
        raw: { payload: "raw-message" }
      },
      skipped: [
        {
          ...baseEvent.message!,
          id: "message-0",
          raw: { payload: "raw-skipped" }
        }
      ]
    };

    const metadata = JSON.stringify(toMessengerUserMessage(event).metadata);

    expect(metadata).not.toContain("raw-");
    expect(metadata).not.toContain('"data"');
    expect(metadata).toContain("notes.txt");
  });

  it("detects mentions on messages the adapter did not flag", () => {
    const definition = {
      adapter: fakeAdapter({ botUserId: "U123" } as Partial<Adapter>),
      userName: "fake_bot"
    };

    expect(mentionsBot(definition, { text: "hey @Fake_Bot, status?" })).toBe(
      true
    );
    expect(mentionsBot(definition, { text: "ping <@U123>" })).toBe(true);
    expect(mentionsBot(definition, { text: "ping @U123" })).toBe(true);
    expect(mentionsBot(definition, { text: "no mention here" })).toBe(false);
    expect(
      mentionsBot(definition, { isMention: true, text: "no mention here" })
    ).toBe(true);
  });

  it("gives queued messages a TTL that outlasts a slow turn", () => {
    const thirtyMinutes = 30 * 60 * 1000;

    expect(withMessengerQueueTtl("queue")).toEqual({
      queueEntryTtlMs: thirtyMinutes,
      strategy: "queue"
    });
    expect(
      withMessengerQueueTtl({ debounceMs: 10, strategy: "burst" })
    ).toEqual({
      debounceMs: 10,
      queueEntryTtlMs: thirtyMinutes,
      strategy: "burst"
    });
    expect(
      withMessengerQueueTtl({ queueEntryTtlMs: 5, strategy: "queue" })
    ).toEqual({ queueEntryTtlMs: 5, strategy: "queue" });
  });

  it("leaves attachment id undefined when fetchMetadata has no known id key", () => {
    const attachment = toMessengerAttachment({
      fetchMetadata: { region: "us-east" },
      mimeType: "image/jpeg",
      name: "photo.jpg",
      type: "image",
      url: "https://example.com/photo.jpg"
    });

    expect(attachment.fetchMetadata).toEqual({ region: "us-east" });
    expect(attachment.id).toBeUndefined();
  });

  it("classifies what a reply cut off at each stage does next", () => {
    expect(messengerReplyRecoveryMode("accepted")).toBe("answer");
    expect(messengerReplyRecoveryMode("streaming")).toBe("apologize");
    expect(messengerReplyRecoveryMode("completed")).toBeNull();
  });

  it("gives an event kept as JSON its messages' dates back", () => {
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const event = {
      ...baseEvent,
      message: { ...baseEvent.message!, createdAt },
      skipped: [{ ...baseEvent.message!, createdAt }]
    };
    const revived = reviveMessengerEvent(JSON.parse(JSON.stringify(event)));
    expect(revived.message?.createdAt).toEqual(createdAt);
    expect(revived.skipped?.[0]?.createdAt).toEqual(createdAt);
  });

  it("apologizes for a reply a reset cut off while it streamed", async () => {
    const posted: string[] = [];
    const resolved: FiberRecoveryResult[] = [];
    const runtime = new ThinkMessengerRuntime(
      {
        fake: chatSdkMessenger({
          adapter: fakeAdapter({
            postMessage(_threadId, message) {
              posted.push(String(message));
              return Promise.resolve({
                id: "posted",
                raw: {},
                threadId: "fake:thread"
              });
            }
          }),
          delivery: { interruptedResponseText: "interrupted" },
          provider: "fake",
          userName: "fake_bot",
          verifyWebhook: false
        })
      },
      fakeHost(resolved)
    );
    runtime.initialize();

    const fakeEvent: MessengerEvent = {
      ...baseEvent,
      messengerId: "fake",
      provider: "fake",
      thread: {
        ...baseEvent.thread,
        id: "fake:thread",
        providerThreadId: "fake:thread"
      }
    };
    const stages: string[] = [];
    await runtime.recoverReply(
      {
        event: fakeEvent,
        thread: {
          _type: "chat:Thread",
          adapterName: "fake",
          channelId: "fake:thread",
          id: "fake:thread",
          isDM: false
        }
      },
      "streaming",
      (stage) => stages.push(stage)
    );

    expect(posted).toEqual(["interrupted"]);
    expect(stages).toEqual(["completed"]);
  });

  describe("streamed replies on adapters without native streaming", () => {
    function recordingRuntime(
      overrides: Partial<Adapter> = {},
      deltas = ["Hello", " there"],
      beforeDelivery?: () => void
    ) {
      const calls: Array<{ kind: "post" | "edit"; text: string }> = [];
      const text = (message: unknown) =>
        typeof message === "string"
          ? message
          : String((message as { markdown?: string }).markdown);
      const host: MessengerThinkHost = {
        ...fakeHost([]),
        chat(_message, callback) {
          for (const delta of deltas) {
            callback.onEvent(JSON.stringify({ type: "text-delta", delta }));
          }
          return Promise.resolve();
        }
      };
      const runtime = new ThinkMessengerRuntime(
        {
          fake: chatSdkMessenger({
            adapter: fakeAdapter({
              editMessage(threadId, _messageId, message) {
                calls.push({ kind: "edit", text: text(message) });
                return Promise.resolve({ id: "reply", raw: {}, threadId });
              },
              postMessage(threadId, message) {
                calls.push({ kind: "post", text: text(message) });
                return Promise.resolve({ id: "reply", raw: {}, threadId });
              },
              startTyping() {
                return Promise.resolve();
              },
              ...overrides
            }),
            conversation: async () => {
              await Promise.resolve();
              beforeDelivery?.();
              return { target: "self" as const };
            },
            provider: "fake",
            userName: "fake_bot",
            verifyWebhook: false
          })
        },
        host
      );
      runtime.initialize();
      return { calls, runtime };
    }

    function answerReply(runtime: ThinkMessengerRuntime) {
      const event: MessengerEvent = {
        ...baseEvent,
        messengerId: "fake",
        provider: "fake",
        thread: {
          ...baseEvent.thread,
          id: "fake:thread",
          providerThreadId: "fake:thread"
        }
      };
      return runtime
        .recoverReply(
          {
            event,
            thread: {
              _type: "chat:Thread",
              adapterName: "fake",
              channelId: "fake:thread",
              id: "fake:thread",
              isDM: false
            }
          },
          "accepted",
          () => {}
        )
        .then(() => true);
    }

    it("posts real reply text first instead of a `...` placeholder (#2310)", async () => {
      const { calls, runtime } = recordingRuntime();

      await expect(answerReply(runtime)).resolves.toBe(true);

      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0].kind).toBe("post");
      expect(calls[0].text).toContain("Hello");
      expect(calls.map((call) => call.text)).not.toContain("...");
      expect(calls.at(-1)?.text).toBe("Hello there");
    });

    it("posts the empty-response text, not a blank message, when a turn produces no text", async () => {
      const { calls, runtime } = recordingRuntime({}, []);

      await expect(answerReply(runtime)).resolves.toBe(true);

      expect(calls).toEqual([{ kind: "post", text: EMPTY_MESSENGER_RESPONSE }]);
    });

    it("recovers a reply through its own adapter after another runtime registered its Chat", async () => {
      const { calls, runtime } = recordingRuntime();
      const other = recordingRuntime();
      await expect(answerReply(other.runtime)).resolves.toBe(true);
      other.calls.length = 0;

      await expect(answerReply(runtime)).resolves.toBe(true);

      expect(calls.at(-1)?.text).toBe("Hello there");
      expect(other.calls).toEqual([]);
    });

    it("keeps its own adapter when another runtime registers its Chat mid-recovery", async () => {
      let other: ReturnType<typeof recordingRuntime> | undefined;
      const { calls, runtime } = recordingRuntime({}, undefined, () => {
        other = recordingRuntime();
      });

      await expect(answerReply(runtime)).resolves.toBe(true);

      expect(other).toBeDefined();
      expect(calls.at(-1)?.text).toBe("Hello there");
      expect(other?.calls).toEqual([]);
    });

    it("posts a live webhook reply's text first instead of a `...` placeholder (#2310)", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        "placeholder-live"
      );

      const response = await agent.fetch(
        "https://example.com/messengers/fake/webhook",
        {
          body: JSON.stringify({
            id: "m1",
            text: "hello",
            threadId: "fake:dm-1"
          }),
          method: "POST"
        }
      );
      await expect(response.text()).resolves.toBe("ok");

      const calls = await agent.getAdapterCalls();
      expect(calls[0]).toEqual({ kind: "post", content: "Got" });
      expect(calls.map((call) => call.content)).not.toContain("...");
      expect(calls.at(-1)?.content).toBe("Got it");
    });

    it("publishes channel:delivered for a turn that ran on a messenger", async () => {
      const name = `delivered-${crypto.randomUUID()}`;
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        name
      );
      const delivered: Array<Record<string, unknown>> = [];
      const unsubscribe = subscribe("channel", (event) => {
        if (event.name === name && event.type === "channel:delivered") {
          delivered.push(event.payload as Record<string, unknown>);
        }
      });
      try {
        const response = await agent.fetch(
          "https://example.com/messengers/fake/webhook",
          {
            body: JSON.stringify({
              id: "m1",
              text: "hello",
              threadId: "fake:dm-1"
            }),
            method: "POST"
          }
        );
        await expect(response.text()).resolves.toBe("ok");
        expect(delivered).toEqual([
          { channel: "fake", kind: "final", turnEnded: true }
        ]);
      } finally {
        unsubscribe();
      }
    });

    it("answers a webhook its platform sent twice once", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        "twice-sent"
      );
      for (let i = 0; i < 2; i++) {
        const response = await agent.fetch(
          "https://example.com/messengers/fake/webhook",
          {
            body: JSON.stringify({
              id: "d1",
              text: "hello",
              threadId: "fake:dm"
            }),
            method: "POST"
          }
        );
        await response.text();
      }
      expect(await agent.getRecorded("prompt")).toEqual(["hello"]);
      expect(await agent.getPostThreadsForTest()).toEqual(["fake:dm"]);
    });

    it("posts each reply only to the thread that asked", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        "two-threads"
      );
      for (const threadId of ["fake:dm-a", "fake:dm-b"]) {
        const response = await agent.fetch(
          "https://example.com/messengers/fake/webhook",
          {
            body: JSON.stringify({
              id: `m-${threadId}`,
              text: "hello",
              threadId
            }),
            method: "POST"
          }
        );
        await response.text();
      }
      expect(await agent.getPostThreadsForTest()).toEqual([
        "fake:dm-a",
        "fake:dm-b"
      ]);
      // Nor through another messenger.
      expect(await agent.getOtherPostsForTest()).toEqual([]);
      // Two webhooks, each answered before it returns: 10.6 s once on a
      // loaded runner, both posts right.
    }, 30_000);

    it("leaves native streaming untouched", async () => {
      const streamed: string[] = [];
      const { calls, runtime } = recordingRuntime({
        async stream(threadId, textStream) {
          for await (const chunk of textStream) {
            streamed.push(typeof chunk === "string" ? chunk : "");
          }
          return { id: "native", raw: {}, threadId };
        }
      });

      await expect(answerReply(runtime)).resolves.toBe(true);

      expect(streamed.join("")).toBe("Hello there");
      expect(calls).toEqual([]);
    });
  });

  describe("a reply whose post the provider rejects once", () => {
    for (const conversation of ["self", "thread"] as const) {
      it(`tells the thread once that it could not be answered (conversation: ${conversation})`, async () => {
        const name = `${conversation === "thread" ? "threads-" : ""}post-fails-${crypto.randomUUID()}`;
        const agent = await getAgentByName(
          env.ThinkMessengerDeliveryTestAgent,
          name
        );
        await agent.failPostOnceForTest("Got");
        const response = await agent.fetch(
          "https://example.com/messengers/fake/webhook",
          {
            body: JSON.stringify({
              id: "m1",
              text: "hello",
              threadId: "fake:dm-post-fails"
            }),
            method: "POST"
          }
        );
        await expect(response.text()).resolves.toBe("ok");
        // The reply's first post is rejected. It is not posted again (the
        // provider may have taken it): the thread is told once, in the
        // messenger's error text, wherever the reply ran.
        const posts = async () =>
          (await agent.getAdapterCalls()).map(
            (call) => `${call.kind}:${call.content}`
          );
        await vi.waitFor(
          async () =>
            expect(await posts()).toEqual([`post:${ERROR_MESSENGER_RESPONSE}`]),
          { timeout: 10_000, interval: 50 }
        );
        // And nothing follows it.
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await posts()).toEqual([`post:${ERROR_MESSENGER_RESPONSE}`]);
      });
    }
  });

  describe("a failure notice that is still being posted", () => {
    it("holds only its own thread: another thread's next message is answered meanwhile", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `notice-own-thread-${crypto.randomUUID()}`
      );
      const send = async (id: string, text: string, threadId: string) => {
        const response = await agent.fetch(
          "https://example.com/messengers/fake/webhook",
          { body: JSON.stringify({ id, text, threadId }), method: "POST" }
        );
        await expect(response.text()).resolves.toBe("ok");
      };
      // A reply of the test model is two posts.
      const answeredTwice = ["Got", "Got it", "Got", "Got it"];
      const posts = async () =>
        (await agent.getAdapterCalls()).map((call) => call.content);
      // Thread A's reply is rejected, and its failure notice is held on
      // its way to the provider.
      await agent.failPostOnceForTest("Got");
      await agent.holdPostForTest(ERROR_MESSENGER_RESPONSE);
      // Its webhook waits for the notice: not awaited until it is let go.
      let threadAReturned = false;
      const threadA = send("a1", "hello", "fake:dm-a").then(() => {
        threadAReturned = true;
      });
      try {
        await vi.waitFor(
          async () => expect(await agent.heldPostReachedForTest()).toBe(true),
          { timeout: 10_000, interval: 20 }
        );

        // Thread B is answered twice meanwhile: its first message's handler
        // lets the thread go without waiting for thread A's notice. A
        // webhook that did wait would not return: bounded, so the gate
        // below is still let go.
        const bounded = (sent: Promise<void>) =>
          Promise.race([
            sent,
            new Promise<never>((_resolve, reject) =>
              setTimeout(
                () => reject(new Error("thread B's webhook did not return")),
                10_000
              )
            )
          ]);
        await bounded(send("b1", "one", "fake:dm-b"));
        await bounded(send("b2", "two", "fake:dm-b"));
        await vi.waitFor(
          async () => expect(await posts()).toEqual(answeredTwice),
          { timeout: 10_000, interval: 50 }
        );
        // Both replies went to thread B, and thread A's webhook still
        // waits for its notice.
        expect(await agent.getPostThreadsForTest()).toEqual([
          "fake:dm-b",
          "fake:dm-b"
        ]);
        expect(threadAReturned).toBe(false);
      } finally {
        await agent.releaseHeldPostForTest();
      }
      await threadA;
      await vi.waitFor(
        async () =>
          expect(await posts()).toEqual([
            ...answeredTwice,
            ERROR_MESSENGER_RESPONSE
          ]),
        { timeout: 10_000, interval: 50 }
      );
      // The notice went to thread A.
      expect(await agent.getPostThreadsForTest()).toEqual([
        "fake:dm-b",
        "fake:dm-b",
        "fake:dm-a"
      ]);
    }, 40_000);
  });

  describe("recovered replies reach the thread (#2106)", () => {
    async function sendAndSettle(name: string, expectedLast: string) {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        name
      );
      const response = await agent.fetch(
        "https://example.com/messengers/fake/webhook",
        {
          body: JSON.stringify({
            id: "m1",
            text: "hello",
            threadId: "fake:dm-recover"
          }),
          method: "POST"
        }
      );
      await expect(response.text()).resolves.toBe("ok");
      const deadline = Date.now() + 10_000;
      let posted: string[] = [];
      while (Date.now() < deadline) {
        posted = (await agent.getAdapterCalls()).map((call) => call.content);
        if (posted.at(-1) === expectedLast) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      return (await agent.getAdapterCalls()).map((call) => call.content);
    }

    it.each(["self", "thread"])(
      "posts the recovered answer instead of the apology (conversation: %s)",
      async (mode) => {
        const posted = await sendAndSettle(
          `recover-${mode}-${crypto.randomUUID()}`,
          "it"
        );

        expect(posted).toEqual(["Got", "it"]);
        expect(posted).not.toContain(INTERRUPTED_MESSENGER_RESPONSE);
      }
    );

    it("posts every recovered attempt's text after a second interruption", async () => {
      const posted = await sendAndSettle(
        `recover-twice-${crypto.randomUUID()}`,
        "it was successful"
      );

      expect(posted).toEqual(["Got", "it was successful"]);
    }, 20_000);

    it("posts the recovered reply, not a newer message, to the thread", async () => {
      const posted = await sendAndSettle(
        `recover-later-${crypto.randomUUID()}`,
        "it"
      );

      expect(posted).toEqual(["Got", "it"]);
    });

    it("releases the reply with its outcome before recovery reports completion", async () => {
      const name = `recover-self-${crypto.randomUUID()}`;
      await sendAndSettle(name, "it");
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        name
      );

      expect(["completed", "delivered"]).toContain(
        await agent.getStagedOutcomeAtCompletionForTest()
      );
    });

    it("keeps a pending reply on start while its incident is still recovering", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `orphan-active-${crypto.randomUUID()}`
      );

      expect(
        await agent.replayOrphanedMessengerDeliveryForTest({
          activeIncident: true
        })
      ).toBe(false);
      expect(await agent.getAdapterCalls()).toEqual([]);
    });

    it("holds a migrated reply whose incident still recovers, so recovery's release delivers it", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `orphan-release-${crypto.randomUUID()}`
      );

      expect(
        await agent.releaseMigratedRecoveringReplyForTest("recovered answer")
      ).toEqual({ heldAfterStart: true, delivered: true });
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual(["recovered answer"]);
    });

    it("apologizes on start for a pending reply whose incident is gone", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `orphan-${crypto.randomUUID()}`
      );

      expect(await agent.replayOrphanedMessengerDeliveryForTest()).toBe(true);
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual([INTERRUPTED_MESSENGER_RESPONSE]);
    });

    it("posts the empty-response text when recovery completes without text", async () => {
      const posted = await sendAndSettle(
        `recover-empty-${crypto.randomUUID()}`,
        EMPTY_MESSENGER_RESPONSE
      );

      expect(posted.at(-1)).toBe(EMPTY_MESSENGER_RESPONSE);
      expect(
        posted.filter((text) => text === EMPTY_MESSENGER_RESPONSE)
      ).toHaveLength(1);
      expect(posted).not.toContain(INTERRUPTED_MESSENGER_RESPONSE);
    });

    it("posts the answer a stalled call's retry completed, not the empty-response text", async () => {
      const posted = await sendAndSettle(`stall-${crypto.randomUUID()}`, "it");

      expect(posted).toEqual(["Got it"]);
    }, 30_000);

    it("posts the apology once when recovery is exhausted", async () => {
      const posted = await sendAndSettle(
        `recover-exhaust-${crypto.randomUUID()}`,
        INTERRUPTED_MESSENGER_RESPONSE
      );

      expect(posted).toEqual(["Got", INTERRUPTED_MESSENGER_RESPONSE]);
    });

    it("resumes a multi-post recovered reply after its last checkpoint", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `split-replay-${crypto.randomUUID()}`
      );
      const result = await agent.deliverSettledRecoveryForTest({
        text: "one|two|three",
        posted: 1,
        replay: true
      });

      expect(result.delivered).toBe(true);
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual(["two", "three"]);
    });

    it("retries a recovered reply whose live delivery fails, never re-sending a rejected post, and tells the thread once", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `split-live-${crypto.randomUUID()}`
      );
      const result = await agent.deliverSettledRecoveryForTest({
        text: "one|two|three",
        failPost: "two"
      });

      expect(result.retrying).toBe(true);
      expect(result.posted).toBe(2);
      expect(await agent.awaitRecoveredReplyForTest(result.incidentId)).toBe(
        true
      );
      // "two" is not sent again (it may have landed): the thread is told,
      // after the rest, that something could not be sent.
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual(["one", "three", ERROR_MESSENGER_RESPONSE]);
    });

    it("tells the thread once when a recovered reply's only post fails", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `single-lost-${crypto.randomUUID()}`
      );
      const result = await agent.deliverSettledRecoveryForTest({
        text: "one",
        failPost: "one"
      });

      expect(await agent.awaitRecoveredReplyForTest(result.incidentId)).toBe(
        true
      );
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual([ERROR_MESSENGER_RESPONSE]);
    });

    /** Seed a reply think@0.24.0 kept, restart, and wait for `expected`. */
    async function afterRestart(
      name: string,
      reply: Record<string, unknown>,
      expected: string[],
      failPost?: string
    ): Promise<string[]> {
      const agent = () =>
        getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
      await (await agent()).seedReleasedRecoveryForTest(reply, failPost);
      await (await agent()).restartForTest().catch(() => undefined);
      // A reset stub stays broken: each call takes a new one.
      const deadline = Date.now() + 20_000;
      let posted: string[] = [];
      while (Date.now() < deadline) {
        posted = ((await (await agent()).getAdapterCalls()) ?? []).map(
          (call) => call.content
        );
        if (posted.length >= expected.length) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return posted;
    }

    it("apologizes after a restart for a reply think@0.24.0 left unsettled", async () => {
      expect(
        await afterRestart(
          `orphan-restart-${crypto.randomUUID()}`,
          { threadId: "fake:dm-orphan" },
          [INTERRUPTED_MESSENGER_RESPONSE]
        )
      ).toEqual([INTERRUPTED_MESSENGER_RESPONSE]);
    });

    it("posts the rest of a reply think@0.24.0 settled, from its cursor, after a restart", async () => {
      expect(
        await afterRestart(
          `split-restart-${crypto.randomUUID()}`,
          { outcome: "completed", text: "one|two|three", posted: 1 },
          ["two", "three"]
        )
      ).toEqual(["two", "three"]);
    });

    it("apologizes for a reply think@0.24.0 held when its recovery job runs after a restart", async () => {
      const name = `orphan-job-${crypto.randomUUID()}`;
      const agent = () =>
        getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
      await (await agent()).seedReleasedRecoveryJobForTest();
      await (await agent()).restartForTest().catch(() => undefined);
      let posted: string[] = [];
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        posted = (await (await agent()).getAdapterCalls()).map(
          (call) => call.content
        );
        if (posted.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(posted).toEqual([INTERRUPTED_MESSENGER_RESPONSE]);
    }, 30_000);

    it("never posts again a part of a reply think@0.24.0 settled that was rejected, and tells the thread once", async () => {
      expect(
        await afterRestart(
          `split-reject-${crypto.randomUUID()}`,
          { outcome: "completed", text: "one|two|three" },
          ["one", "three", ERROR_MESSENGER_RESPONSE],
          "two"
        )
      ).toEqual(["one", "three", ERROR_MESSENGER_RESPONSE]);
    }, 30_000);

    it("posts each chunk once when overlapping deliveries share a recovered reply", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `split-overlap-${crypto.randomUUID()}`
      );

      expect(
        await agent.deliverRecoveryConcurrentlyForTest("one|two|three")
      ).toBe(true);
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual(["one", "two", "three"]);
    });
  });

  describe("burst replies end to end (#2312)", () => {
    type Webhook = import("./agents/messengers").FakeMessengerWebhook;

    async function sendBurst(name: string, webhooks: Webhook[]) {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        name
      );
      const res = await agent.fetch(
        "https://example.com/messengers/fake/webhook",
        { body: JSON.stringify({ burst: webhooks }), method: "POST" }
      );
      await res.text();
      return agent;
    }

    it('answers each thread in its own conversation (conversation: "thread")', async () => {
      const name = `threads-${crypto.randomUUID()}`;
      await sendBurst(name, [
        { id: "a1", text: "alpha one", threadId: "fake:dm-a" }
      ]);
      await sendBurst(name, [
        { id: "b1", text: "beta one", threadId: "fake:dm-b" }
      ]);
      const agent = await sendBurst(name, [
        { id: "a2", text: "alpha two", threadId: "fake:dm-a" }
      ]);

      // Each thread is its own sub-agent, named for the thread, as on Think;
      // the root answers none of them itself.
      expect(await agent.getRecorded("prompt")).toEqual([]);
      expect(
        await agent.getThreadRecordedForTest(
          "messenger:fake:fake:dm-a",
          "prompt"
        )
      ).toEqual(["alpha one", "alpha two"]);
      expect(
        await agent.getThreadRecordedForTest(
          "messenger:fake:fake:dm-b",
          "prompt"
        )
      ).toEqual(["beta one"]);
      // A thread's second turn sees its own history and not the other's.
      expect(
        (
          await agent.getThreadRecordedForTest(
            "messenger:fake:fake:dm-a",
            "history"
          )
        ).at(-1)
      ).toBe("alpha one|alpha two");
    });

    it("answers a resolver's target of a class with no messengers, and posts its reply from here", async () => {
      const agent = await sendBurst(`other-thread-${crypto.randomUUID()}`, [
        { id: "o1", text: "hello other", threadId: "fake:dm-other" }
      ]);

      expect(
        await agent.getOtherThreadRecordedForTest("other:fake:dm-other")
      ).toEqual(["hello other"]);
      expect(await agent.getRecorded("prompt")).toEqual([]);
      // The reply reaches the thread once, through this agent's messenger.
      const posted = (await agent.getAdapterCalls()).map(
        (call) => call.content
      );
      expect(posted.at(-1)).toBe("Other reply");
      expect(new Set(await agent.getPostThreadsForTest())).toEqual(
        new Set(["fake:dm-other"])
      );
    });

    it("answers a direct-message burst once, with every line in order", async () => {
      const agent = await sendBurst("burst-dm", [
        { id: "b1", text: "summarize the thread", threadId: "fake:dm-burst" },
        { id: "b2", text: "for me", threadId: "fake:dm-burst" },
        { id: "b3", text: "and keep it short", threadId: "fake:dm-burst" }
      ]);

      expect(await agent.getRecorded("prompt")).toEqual([
        "summarize the thread\nfor me\nand keep it short"
      ]);
      expect(await agent.getRecorded("post")).toEqual(["Got"]);
    });

    it("answers the first message at once under a configured queue strategy (#2313)", async () => {
      const agent = await sendBurst("queue-dm", [
        { id: "q1", text: "summarize the thread", threadId: "fake:dm-queue" },
        { id: "q2", text: "for me", threadId: "fake:dm-queue" },
        { id: "q3", text: "and keep it short", threadId: "fake:dm-queue" }
      ]);

      const prompts = await agent.getRecorded("prompt");
      expect(prompts[0]).toBe("summarize the thread");
      expect(prompts.flatMap((prompt) => prompt.split("\n")).sort()).toEqual([
        "and keep it short",
        "for me",
        "summarize the thread"
      ]);
      expect(await agent.getRecorded("post")).toHaveLength(prompts.length);
    });

    it("answers a messenger declared in configureChannels()", async () => {
      const agent = await sendBurst(`configured-${crypto.randomUUID()}`, [
        { id: "c1", text: "hello", threadId: "fake:dm" }
      ]);
      expect(await agent.getRecorded("prompt")).toEqual(["hello"]);
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content).at(-1)
      ).toBe("Got it");
    });

    it("starts with an async configureChannels() that reads a private field", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `async-config-${crypto.randomUUID()}`
      );
      await expect(agent.getAdapterCalls()).resolves.toEqual([]);
    });

    it("gives a messenger's turn its thread as the messenger context", async () => {
      const agent = await sendBurst(`context-${crypto.randomUUID()}`, [
        { id: "t1", text: "hello", threadId: "fake:dm-context" }
      ]);
      expect(await agent.getTurnThreadsForTest()).toEqual(["fake:dm-context"]);
    });

    // #3749: the live turn's context names the author, as the context
    // stored on the user message does.
    it("gives a messenger's live turn the author of its message in beforeTurn", async () => {
      const agent = await sendBurst(`author-${crypto.randomUUID()}`, [
        {
          author: { fullName: "Lin", userId: "user-lin" },
          id: "au1",
          text: "hello",
          threadId: "fake:dm-author"
        }
      ]);
      expect(await agent.getTurnAuthorsForTest()).toEqual(["user-lin"]);
    });

    it("gives a thread's own conversation the author of its message in beforeTurn", async () => {
      const agent = await sendBurst(`threads-author-${crypto.randomUUID()}`, [
        {
          author: { fullName: "Lin", userId: "user-lin" },
          id: "ta1",
          text: "hello",
          threadId: "fake:dm-ta"
        }
      ]);
      expect(
        await agent.getThreadTurnAuthorsForTest("messenger:fake:fake:dm-ta")
      ).toEqual(["user-lin"]);
    });

    it("gives an action's live turn the user who pressed it as the author in beforeTurn", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `action-author-${crypto.randomUUID()}`
      );
      await agent.runActionTurnForTest("user-grace");
      expect(await agent.getTurnAuthorsForTest()).toEqual(["user-grace"]);
    });

    it("gives a messenger turn's channel context and response hook its thread", async () => {
      const agent = await sendBurst(`context-hooks-${crypto.randomUUID()}`, [
        { id: "h1", text: "hello", threadId: "fake:dm-hooks" }
      ]);
      expect(await agent.getContextThreadsForTest()).toEqual({
        channel: ["fake:dm-hooks"],
        response: ["fake:dm-hooks"]
      });
    });

    it("posts a response hook's notice to the turn's thread", async () => {
      const agent = await sendBurst(`notice-hook-${crypto.randomUUID()}`, [
        { id: "n1", text: "hello", threadId: "fake:dm-notice" }
      ]);
      await vi.waitFor(
        async () =>
          expect(await agent.getAdapterCalls()).toContainEqual({
            kind: "post",
            content: "hook notice"
          }),
        { timeout: 5000, interval: 20 }
      );
      expect(new Set(await agent.getPostThreadsForTest())).toEqual(
        new Set(["fake:dm-notice"])
      );
    });

    it("posts a tool's notice to the turn's thread", async () => {
      const agent = await sendBurst(`notice-tool-${crypto.randomUUID()}`, [
        { id: "n1", text: "hello", threadId: "fake:dm-tool" }
      ]);
      await vi.waitFor(
        async () =>
          expect(
            (await agent.getAdapterCalls()).map((call) => call.content)
          ).toContain("Got it"),
        { timeout: 5000, interval: 20 }
      );
      expect(await agent.getAdapterCalls()).toContainEqual({
        kind: "post",
        content: "tool notice"
      });
      expect(new Set(await agent.getPostThreadsForTest())).toEqual(
        new Set(["fake:dm-tool"])
      );
    });

    it("runs a messenger's turn on its channel", async () => {
      const agent = await sendBurst(`channel-${crypto.randomUUID()}`, [
        { id: "m1", text: "hello", threadId: "fake:dm" }
      ]);
      expect(await agent.getTurnChannelsForTest()).toEqual(["fake"]);
    });

    it("labels a group speaker with the messenger's channelSpeakerLabel", async () => {
      const agent = await sendBurst("label-group", [
        {
          author: { fullName: "Ada", userId: "user-ada" },
          id: "l1",
          isMention: true,
          text: "@fake_bot hi",
          threadId: "fake:group"
        }
      ]);
      expect(await agent.getRecorded("prompt")).toEqual([
        "Speaker Ada: @fake_bot hi"
      ]);
    });

    it("keeps each sender's label when a group burst mixes senders", async () => {
      const bob = { fullName: "Bob", userId: "user-bob" };
      const ada = { fullName: "Ada", userId: "user-ada" };
      const agent = await sendBurst("burst-group", [
        {
          author: bob,
          id: "g1",
          isMention: true,
          text: "@fake_bot is the deploy done?",
          threadId: "fake:group"
        },
        {
          author: ada,
          id: "g2",
          isMention: true,
          text: "@fake_bot what changed?",
          threadId: "fake:group"
        }
      ]);

      expect(await agent.getRecorded("prompt")).toEqual([
        "Bob: @fake_bot is the deploy done?\nAda: @fake_bot what changed?"
      ]);
    });

    it("answers a subscribed-thread burst whose mention is not the newest message", async () => {
      const threadId = "fake:group-subscribed";
      const agent = await sendBurst("burst-subscribed", [
        { id: "s0", isMention: true, text: "@fake_bot hi", threadId }
      ]);
      const res = await agent.fetch(
        "https://example.com/messengers/fake/webhook",
        {
          body: JSON.stringify({
            burst: [
              {
                id: "s1",
                isMention: true,
                text: "@fake_bot deploy status?",
                threadId
              },
              { id: "s2", text: "please keep it short", threadId }
            ]
          }),
          method: "POST"
        }
      );
      await res.text();

      expect(await agent.getRecorded("prompt")).toEqual([
        "Ada: @fake_bot hi",
        "Ada: @fake_bot deploy status?\nplease keep it short"
      ]);
    });

    it("finds a skipped mention the adapter did not flag (#2325)", async () => {
      const threadId = "fake:group-unflagged";
      const agent = await sendBurst("burst-unflagged", [
        { id: "u0", isMention: true, text: "@fake_bot hi", threadId }
      ]);
      const res = await agent.fetch(
        "https://example.com/messengers/fake/webhook",
        {
          body: JSON.stringify({
            burst: [
              { id: "u1", text: "@fake_bot deploy status?", threadId },
              { id: "u2", text: "please keep it short", threadId }
            ]
          }),
          method: "POST"
        }
      );
      await res.text();

      expect(await agent.getRecorded("prompt")).toEqual([
        "Ada: @fake_bot hi",
        "Ada: @fake_bot deploy status?\nplease keep it short"
      ]);
    });

    it("answers and subscribes an unsubscribed-thread burst whose mention is not the newest message (#2325)", async () => {
      const threadId = "fake:group-unsubscribed";
      const agent = await sendBurst("burst-unsubscribed", [
        { id: "n1", text: "@fake_bot deploy status?", threadId },
        { id: "n2", text: "please keep it short", threadId }
      ]);

      expect(await agent.getRecorded("prompt")).toEqual([
        "Ada: @fake_bot deploy status?\nplease keep it short"
      ]);
      expect(await agent.isSubscribedForTest(threadId)).toBe(true);
    });

    it("keeps the thread locked through a turn that outlives the lock TTL", async () => {
      const threadId = "fake:dm-slow";
      const send = (id: string, text: string) =>
        agent
          .fetch("https://example.com/messengers/fake/webhook", {
            body: JSON.stringify({ id, text, threadId }),
            method: "POST"
          })
          .then((res) => res.text());
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `slow-dm-${crypto.randomUUID()}`
      );
      const first = send("l1", "first");
      await vi.waitFor(
        async () =>
          expect((await agent.getModelLog()).length).toBeGreaterThan(0),
        { timeout: 5000, interval: 50 }
      );
      // Past the lock's TTL while the first turn's model call is held: the
      // heartbeat extends the lock every third of its TTL, so four
      // extensions mean it has been held longer than the TTL itself.
      await vi.waitFor(
        async () =>
          expect(await agent.lockExtensionsForTest()).toBeGreaterThanOrEqual(4),
        { timeout: 20_000, interval: 50 }
      );
      await send("l2", "second");
      // Queued behind the running turn, not handled under a lock of its own.
      expect(await agent.queueDepthForTest(threadId)).toBe(1);
      await agent.releaseSlowModelForTest();
      await first;

      expect(await agent.getModelLog()).toEqual([
        { content: "first", kind: "prompt" },
        { content: "first", kind: "stream-end" },
        { content: "second", kind: "prompt" },
        { content: "second", kind: "stream-end" }
      ]);
    }, 30_000);

    it("apologizes for a reply think@0.24.0 left streaming", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `released-apology-${crypto.randomUUID()}`
      );
      expect(await agent.replayReleasedReplyForTest("streaming")).toBe(true);
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual([INTERRUPTED_MESSENGER_RESPONSE]);
    }, 20_000);

    it("tells the thread once when the apology for a reply think@0.24.0 left streaming fails to post", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `released-apology-failed-${crypto.randomUUID()}`
      );
      await agent.failPostOnceForTest(INTERRUPTED_MESSENGER_RESPONSE);
      expect(await agent.replayReleasedReplyForTest("streaming")).toBe(true);
      expect(
        (await agent.getAdapterCalls()).map((call) => call.content)
      ).toEqual([ERROR_MESSENGER_RESPONSE]);
    }, 20_000);

    it("keeps a reply think@0.24.0 left as completed when a reset cuts the error text's post, so the retry does not apologize again", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `released-apology-reset-${crypto.randomUUID()}`
      );
      await agent.failPostOnceForTest(INTERRUPTED_MESSENGER_RESPONSE);
      await agent.resetOnPostForTest(ERROR_MESSENGER_RESPONSE);

      await agent.replayReleasedReplyForTest("streaming");

      // The snapshot is still there, for the retry to find the thread whose
      // queue it answers; a completed one posts nothing more (the test
      // below this group's "completed" case).
      expect(await agent.releasedReplyStagesForTest()).toEqual(["completed"]);
      expect(await agent.getAdapterCalls()).toEqual([]);
      // The cut was the armed reset, at the error text's post.
      expect(await agent.resetOnPostArmedForTest()).toBe(false);

      // The retry: no second apology, and the snapshot goes at its end.
      await agent.retryReleasedRepliesForTest();
      expect(await agent.releasedReplyStagesForTest()).toEqual([]);
      expect(await agent.getAdapterCalls()).toEqual([]);
    }, 20_000);

    it("answers a reply run think@0.24.0 left interrupted, from its stored snapshot", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `released-${crypto.randomUUID()}`
      );
      expect(await agent.replayReleasedReplyForTest()).toBe(true);
      // The released run became a reply delivery, answered on its own wake.
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if ((await agent.openReplyRunsForTest()) === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(await agent.openReplyRunsForTest()).toBe(0);
      expect(await agent.getRecorded("prompt")).toContain("released hello");
      // One message, edited as the answer streamed.
      expect(await agent.getAdapterCalls()).toEqual([
        { kind: "post", content: "Got" },
        { kind: "edit", content: "Got it" }
      ]);
    });

    it("keeps nothing of a reply's asker once a turn a reset cut settled", async () => {
      const name = `reset-${crypto.randomUUID()}`;
      // A reset stub stays broken: each call takes a new one.
      const agent = () =>
        getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
      await (
        await agent()
      )
        .fetch("https://example.com/messengers/fake/webhook", {
          body: JSON.stringify({
            id: "k1",
            text: "hello",
            threadId: "fake:dm"
          }),
          method: "POST"
        })
        .catch(() => undefined);
      let kept = -1;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        kept = await (await agent()).askersKeptForTest().catch(() => -1);
        const prompts = await (
          await agent()
        )
          .getRecorded("prompt")
          .catch(() => [] as string[]);
        // Settled once the rerun asked the model again.
        if (kept === 0 && prompts.length > 1) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(kept).toBe(0);
    }, 30_000);

    it("answers a webhook reply once after the object reset mid-reply", async () => {
      const name = `reset-${crypto.randomUUID()}`;
      // A reset stub stays broken: each call takes a new one.
      const agent = () =>
        getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
      await (
        await agent()
      )
        .fetch("https://example.com/messengers/fake/webhook", {
          body: JSON.stringify({
            id: "x1",
            text: "hello",
            threadId: "fake:dm"
          }),
          method: "POST"
        })
        .catch(() => undefined);
      let posted: Array<{ kind: string; content: string }> = [];
      let open = 1;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const stub = await agent();
        // Settled first: posts read after it are all there will be.
        open = await stub.openReplyRunsForTest();
        posted = await stub.getAdapterCalls();
        if (open === 0 && posted.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(open).toBe(0);
      // One message, edited as the answer streamed.
      expect(posted).toEqual([
        { kind: "post", content: "Got" },
        { kind: "edit", content: "Got it" }
      ]);
      expect(
        (await (await agent()).getRecorded("prompt")).filter((prompt) =>
          prompt.includes("hello")
        ).length
      ).toBeGreaterThan(1);
    }, 30_000);

    // Successor of think-session's "keeps a messenger reply pending while
    // the platform re-runs recovery": the recovery attempt for a reply a
    // reset cut is itself cut by a reset while onChatRecovery runs; the reply
    // stays pending (nothing failed is posted) and is answered once.
    it("answers a webhook reply once when a reset also cuts its recovery", async () => {
      const name = `reset-${crypto.randomUUID()}`;
      // A reset stub stays broken: each call takes a new one.
      const agent = () =>
        getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
      await (await agent()).holdRecoveryOnceForTest();
      await (
        await agent()
      )
        .fetch("https://example.com/messengers/fake/webhook", {
          body: JSON.stringify({
            id: "p1",
            text: "hello",
            threadId: "fake:dm"
          }),
          method: "POST"
        })
        .catch(() => undefined);
      // The first reset (mid-reply) is the agent's own; its recovery holds.
      const heldBy = Date.now() + 20_000;
      while (
        !(await (await agent()).recoveryHeldForTest().catch(() => false))
      ) {
        if (Date.now() > heldBy) throw new Error("recovery never held");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // The platform cuts the recovery attempt.
      await (await agent()).resetIsolateForTest().catch(() => undefined);

      let posted: Array<{ kind: string; content: string }> = [];
      let open = 1;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const stub = await agent();
        open = await stub.openReplyRunsForTest().catch(() => 1);
        posted = await stub.getAdapterCalls().catch(() => []);
        if (open === 0 && posted.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(open).toBe(0);
      // Read again after the barrier: what was posted is all there is.
      posted = await (await agent()).getAdapterCalls();
      // Nothing failed was posted: one message, edited as the answer
      // streamed.
      expect(posted).toEqual([
        { kind: "post", content: "Got" },
        { kind: "edit", content: "Got it" }
      ]);
    }, 45_000);

    it("finds the private Chat SDK queue methods the recovery drain relies on", () => {
      // The drain feature-checks these at runtime and silently skips when a
      // `chat` release drops or renames them; this fails the upgrade instead.
      const internals = Chat.prototype as unknown as Record<string, unknown>;
      expect(typeof internals.getLockKey).toBe("function");
      expect(typeof internals.drainQueue).toBe("function");
      expect((internals.getLockKey as () => unknown).length).toBe(2);
      expect((internals.drainQueue as () => unknown).length).toBe(4);
    });

    it("keeps no message text in a delivery once the reply is answered", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `private-delivery-${crypto.randomUUID()}`
      );
      const response = await agent.fetch(
        "https://example.com/messengers/fake/webhook",
        {
          body: JSON.stringify({
            id: "p2",
            text: "my address is 42 Main Street",
            threadId: "fake:dm-private"
          }),
          method: "POST"
        }
      );
      await response.text();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const asked = (await agent.getRecorded("prompt")).length > 0;
        if (asked && (await agent.openReplyRunsForTest()) === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await agent.getAdapterCalls()).toEqual([
        { kind: "post", content: "Got" },
        { kind: "edit", content: "Got it" }
      ]);
      expect(await agent.deliveryRowsHoldForTest("42 Main Street")).toBe(false);
    });

    it("answers a repeated reply id once, after the first was answered", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `repeat-${crypto.randomUUID()}`
      );
      expect(await agent.sendReplyTwiceForTest()).toBe(1);
    });

    it("lets a completed reply think@0.24.0 left open post nothing more", async () => {
      const agent = await getAgentByName(
        env.ThinkMessengerDeliveryTestAgent,
        `released-done-${crypto.randomUUID()}`
      );
      expect(await agent.replayReleasedReplyForTest("completed")).toBe(true);
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if ((await agent.openReplyRunsForTest()) === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(await agent.openReplyRunsForTest()).toBe(0);
      expect(await agent.getAdapterCalls()).toEqual([]);
    });

    it("answers a message queued behind a reply a reset cut off", async () => {
      const name = `queue-slowreset-${crypto.randomUUID()}`;
      // A reset stub stays broken: each call takes a new one.
      const agent = () =>
        getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
      const send = async (id: string, text: string) =>
        (await agent())
          .fetch("https://example.com/messengers/fake/webhook", {
            body: JSON.stringify({ id, text, threadId: "fake:dm" }),
            method: "POST"
          })
          .catch(() => undefined);
      const first = send("q1", "hello");
      // The first reply holds its model call; the second message queues.
      let prompts: string[] = [];
      for (let i = 0; i < 100 && prompts.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        prompts = await (await agent()).getRecorded("prompt");
      }
      expect(prompts).toEqual(["hello"]);
      await send("q2", "follow up");
      // Released, the first reply's turn resets mid-reply.
      await (await agent()).releaseSlowModelForTest();
      await first;
      // Drained once the cut-off reply's thread lock expires (30 s).
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        prompts = await (await agent()).getRecorded("prompt");
        if (prompts.includes("follow up")) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(prompts).toContain("follow up");
    }, 60_000);
  });

  it("separates text segments across tool-call boundaries (#1841)", async () => {
    const callback = new TextStreamCallback();

    for (const chunk of [
      { type: "text-delta", id: "before", delta: "Before." },
      { type: "tool-call", toolCallId: "tool", toolName: "example" },
      { type: "tool-result", toolCallId: "tool", toolName: "example" },
      { type: "text-delta", id: "after", delta: "After." }
    ]) {
      callback.onEvent(JSON.stringify(chunk));
    }
    callback.close();

    await expect(collectText(callback.stream())).resolves.toEqual([
      "Before.",
      " ",
      "After."
    ]);
    expect(callback.textSoFar()).toBe("Before. After.");
  });

  it("streams visible text while retaining overflow", async () => {
    const callback = new TextStreamCallback({ visibleSoftLimit: 5 });
    const chunks = collectText(callback.stream());
    callback.onEvent(JSON.stringify({ type: "text-delta", delta: "hello" }));
    callback.onEvent(JSON.stringify({ type: "text-delta", delta: " world" }));
    callback.close();

    await expect(chunks).resolves.toEqual(["hello"]);
    expect(callback.remainingText()).toBe(" world");
    expect(callback.visibleLimitReached()).toBe(true);
  });

  it("marks messenger reply fibers as streaming only when visible text starts", async () => {
    const stages: string[] = [];
    const posts: string[] = [];

    await deliverMessengerReply({
      event: baseEvent,
      onStage: (stage) => {
        stages.push(stage);
      },
      surface: {
        async post(message) {
          if (isAsyncIterable(message)) {
            posts.push(...(await collectText(message)));
          }
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat(_message, callback) {
          expect(stages).toEqual([]);
          callback.onEvent(
            JSON.stringify({ type: "text-delta", delta: "hello" })
          );
          return Promise.resolve();
        }
      }
    });

    expect(posts).toEqual(["hello"]);
    expect(stages).toEqual(["streaming", "completed"]);
  });

  it("surfaces the interrupted apology, not a truncated final reply, when the model turn is interrupted by recovery (#1644)", async () => {
    const posts: string[] = [];
    const stages: string[] = [];

    await deliverMessengerReply({
      event: baseEvent,
      onStage: (stage) => {
        stages.push(stage);
      },
      surface: {
        async post(message) {
          if (isAsyncIterable(message)) {
            posts.push(...(await collectText(message)));
            return;
          }
          posts.push(typeof message === "string" ? message : message.markdown);
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat(_message, callback) {
          callback.onStart({ requestId: "req-interrupted" });
          callback.onEvent(
            JSON.stringify({ type: "text-delta", delta: "partial answer" })
          );
          // The attempt is interrupted and routed into bounded recovery; the
          // real answer is produced later by the continuation (WS only). A
          // clean resolve must NOT be treated as completion.
          callback.onInterrupted?.();
          return Promise.resolve();
        }
      }
    });

    // The user is told the reply was interrupted (so they can retry) rather
    // than receiving the truncated partial as the final answer...
    expect(posts).toContain(INTERRUPTED_MESSENGER_RESPONSE);
    // ...and the "empty response" fallback must NOT fire (the turn wasn't a
    // completed-with-no-text turn — it was interrupted).
    expect(posts).not.toContain(EMPTY_MESSENGER_RESPONSE);
    // The one-shot delivery is checkpointed completed (recovery owns the WS
    // answer; this surface won't receive it).
    expect(stages).toContain("completed");
  });

  it("posts only the apology, never an empty stream, when an interrupted turn has no text", async () => {
    const posts: string[] = [];

    await deliverMessengerReply({
      event: baseEvent,
      surface: {
        post(message) {
          posts.push(
            isAsyncIterable(message)
              ? "<stream>"
              : typeof message === "string"
                ? message
                : message.markdown
          );
          return Promise.resolve();
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat(_message, callback) {
          callback.onInterrupted?.();
          return Promise.resolve();
        }
      }
    });

    expect(posts).toEqual([INTERRUPTED_MESSENGER_RESPONSE]);
  });

  it("skips the apology when the target delivers the recovered reply itself (#2106)", async () => {
    const posts: string[] = [];
    const stages: string[] = [];

    await deliverMessengerReply({
      event: baseEvent,
      onStage: (stage) => {
        stages.push(stage);
      },
      surface: {
        async post(message) {
          if (isAsyncIterable(message)) {
            posts.push(...(await collectText(message)));
            return;
          }
          posts.push(typeof message === "string" ? message : message.markdown);
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat(_message, callback) {
          callback.onStart({ requestId: "req-recovering" });
          callback.onEvent(
            JSON.stringify({ type: "text-delta", delta: "partial answer" })
          );
          callback.onInterrupted?.({ deliversRecoveredReply: true });
          return Promise.resolve();
        }
      }
    });

    expect(posts).toEqual(["partial answer"]);
    expect(stages.at(-1)).toBe("completed");
  });

  it("reposts the partial when the stream post rejected before the target delivers the rest (#2106)", async () => {
    const posts: string[] = [];

    await deliverMessengerReply({
      event: baseEvent,
      policy: { splitText: (text) => (text ? [text] : []) },
      surface: {
        async post(message) {
          if (isAsyncIterable(message)) {
            await collectText(message);
            throw new Error("provider rejected the stream");
          }
          posts.push(typeof message === "string" ? message : message.markdown);
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat(_message, callback) {
          callback.onStart({ requestId: "req-recovering" });
          callback.onEvent(
            JSON.stringify({ type: "text-delta", delta: "partial answer" })
          );
          callback.onInterrupted?.({ deliversRecoveredReply: true });
          return Promise.resolve();
        }
      }
    });

    expect(posts).toEqual(["partial answer"]);
  });

  it("posts text past the visible limit before the target delivers the rest (#2106)", async () => {
    const posts: string[] = [];

    await deliverMessengerReply({
      event: baseEvent,
      policy: {
        visibleSoftLimit: 7,
        splitText: (text) => (text ? [text] : [])
      },
      surface: {
        async post(message) {
          if (isAsyncIterable(message)) {
            posts.push((await collectText(message)).join(""));
            return;
          }
          posts.push(typeof message === "string" ? message : message.markdown);
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat(_message, callback) {
          callback.onStart({ requestId: "req-recovering" });
          callback.onEvent(
            JSON.stringify({ type: "text-delta", delta: "partial answer" })
          );
          callback.onInterrupted?.({ deliversRecoveredReply: true });
          return Promise.resolve();
        }
      }
    });

    expect(posts.join("")).toBe("partial answer");
    expect(posts).toHaveLength(2);
  });

  it.each([
    ["interrupted", INTERRUPTED_MESSENGER_RESPONSE],
    ["failed after text", INTERRUPTED_MESSENGER_RESPONSE],
    ["failed before text", ERROR_MESSENGER_RESPONSE]
  ])(
    "checkpoints completed before posting the terminal reply when %s (#1842)",
    async (outcome, reply) => {
      const log: string[] = [];

      await deliverMessengerReply({
        event: baseEvent,
        onStage: (stage) => {
          log.push(`stage:${stage}`);
        },
        surface: {
          async post(message) {
            if (isAsyncIterable(message)) {
              await collectText(message);
              return;
            }
            log.push(
              `post:${typeof message === "string" ? message : message.markdown}`
            );
          }
        },
        target: {
          cancelChat() {
            return Promise.resolve(false);
          },
          chat(_message, callback) {
            callback.onStart({ requestId: "req-terminal" });
            if (outcome !== "failed before text") {
              callback.onEvent(
                JSON.stringify({ type: "text-delta", delta: "partial" })
              );
            }
            if (outcome === "interrupted") {
              callback.onInterrupted?.();
              return Promise.resolve();
            }
            return Promise.reject(new Error("model failed"));
          }
        }
      });

      const completed = log.indexOf("stage:completed");
      expect(completed).toBeGreaterThanOrEqual(0);
      expect(log.indexOf(`post:${reply}`)).toBeGreaterThan(completed);
    }
  );

  it("delivers successful replies with active messenger context and overflow chunks", async () => {
    const posts: string[] = [];
    let seenContext: MessengerEvent | undefined;

    await deliverMessengerReply({
      event: baseEvent,
      policy: {
        splitText(text) {
          return text ? [text] : [];
        },
        visibleSoftLimit: 2
      },
      surface: {
        async post(message) {
          if (isAsyncIterable(message)) {
            posts.push(...(await collectText(message)));
            return;
          }
          posts.push(typeof message === "string" ? message : message.markdown);
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat() {
          throw new Error("chatWithMessengerContext should be preferred");
        },
        chatWithMessengerContext(_message, callback, context) {
          seenContext = context;
          callback.onEvent(
            JSON.stringify({ type: "text-delta", delta: "hello" })
          );
          return Promise.resolve();
        }
      }
    });

    expect(seenContext?.thread.id).toBe(baseEvent.thread.id);
    expect(posts).toEqual(["he", "llo"]);
  });

  it("does not leak internal error details into messenger replies", async () => {
    const posts: unknown[] = [];
    await deliverMessengerReply({
      event: baseEvent,
      surface: {
        post(message) {
          posts.push(message);
          return Promise.resolve();
        }
      },
      target: {
        cancelChat() {
          return Promise.resolve(false);
        },
        chat() {
          throw new Error("secret database hostname");
        }
      }
    });

    expect(posts.at(-1)).toEqual({ markdown: ERROR_MESSENGER_RESPONSE });
    expect(JSON.stringify(posts)).not.toContain("secret database hostname");
  });

  it("preserves delivery errors when cancelling local self targets", async () => {
    const policyErrors: string[] = [];
    const posts: unknown[] = [];

    await deliverMessengerReply({
      event: baseEvent,
      policy: {
        isExpectedDeliveryCompletion(error) {
          policyErrors.push(
            error instanceof Error ? error.message : String(error)
          );
          return false;
        }
      },
      surface: {
        async post(message) {
          if (isAsyncIterable(message)) {
            for await (const chunk of message) {
              posts.push(chunk);
            }
            throw new Error("delivery failed");
          }
          posts.push(message);
        }
      },
      target: {
        cancelChat() {
          return undefined;
        },
        chat(_message, callback) {
          callback.onStart({ requestId: "request-1" });
          callback.onEvent(
            JSON.stringify({ type: "text-delta", delta: "hello" })
          );
          return Promise.resolve();
        }
      }
    });

    expect(policyErrors).toEqual(["delivery failed", "delivery failed"]);
    expect(posts).toEqual(["hello", { markdown: ERROR_MESSENGER_RESPONSE }]);
  });

  it("classifies messenger delivery failures", () => {
    expect(messengerReplyFailureMode(false)).toBe("error");
    expect(messengerReplyFailureMode(true)).toBe("apologize");
    expect(messengerReplyFailureMode(true, true)).toBe("error");
    expect(messengerReplyFailureMode(true, true, true)).toBeNull();
  });

  it("handles Think internal, messenger, and fallback request precedence", async () => {
    const agent = await getAgentByName(
      env.ThinkMessengerRouteTestAgent,
      "route-precedence"
    );

    const messages = await agent.fetch("https://example.com/get-messages");
    expect(messages.headers.get("content-type")).toContain("application/json");

    const messenger = await agent.fetch(
      "https://example.com/messengers/fake/webhook",
      { method: "POST" }
    );
    await expect(messenger.text()).resolves.toBe("messenger");

    const fallback = await agent.fetch("https://example.com/custom");
    await expect(fallback.text()).resolves.toBe("fallback");
  });

  it("leaves a webhook sent to a sub-agent to its own onRequest", async () => {
    const agent = await getAgentByName(
      env.ThinkMessengerRouteTestAgent,
      "route-facet"
    );
    await expect(agent.webhookOnSubAgentForTest()).resolves.toBe("fallback");
  });

  it("refuses a webhook its messenger's verification rejects", async () => {
    const agent = await getAgentByName(
      env.ThinkMessengerRouteTestAgent,
      "route-verify"
    );

    const response = await agent.fetch(
      "https://example.com/messengers/guarded/webhook",
      { method: "POST" }
    );
    expect(response.status).toBe(401);
    expect(await agent.getGuardedWebhooksForTest()).toBe(0);
  });
});

describe("telegram messenger provider", () => {
  it("requires explicit webhook verification posture", () => {
    expect(() =>
      telegramMessenger({
        token: "token",
        userName: "fake_bot"
      })
    ).toThrow("requires secretToken");

    expect(() =>
      telegramMessenger({
        token: "token",
        userName: "fake_bot",
        verifyWebhook: false
      })
    ).not.toThrow();

    expect(() =>
      telegramMessenger({
        token: "token",
        userName: "fake_bot",
        verifyWebhook() {
          return true;
        }
      })
    ).not.toThrow();
  });

  it("supports distinct Telegram adapter names and rejects duplicate defaults", () => {
    expect(() =>
      normalizeMessengers({
        first: telegramMessenger({
          secretToken: "secret",
          token: "token-1",
          userName: "first_bot"
        }),
        second: telegramMessenger({
          secretToken: "secret",
          token: "token-2",
          userName: "second_bot"
        })
      })
    ).toThrow("Duplicate messenger adapter name: telegram");

    const definitions = normalizeMessengers({
      first: telegramMessenger({
        adapterName: "telegram-first",
        secretToken: "secret",
        token: "token-1",
        userName: "first_bot"
      }),
      second: telegramMessenger({
        adapterName: "telegram-second",
        secretToken: "secret",
        token: "token-2",
        userName: "second_bot"
      })
    });

    expect(definitions.map((definition) => definition.adapterName)).toEqual([
      "telegram-first",
      "telegram-second"
    ]);
    expect(definitions[0]?.shardKey?.("telegram:123:456")).toBe(
      "telegram-first:telegram:123"
    );
    expect(
      shardTelegramStateKey("dedupe:telegram:123:456", definitions[0]?.shardKey)
    ).toBe("telegram-first:telegram:123");
  });

  it("verifies Telegram secret token headers", () => {
    const verify = telegramSecretTokenVerifier("secret");
    expect(
      verify?.(
        new Request("https://example.com", {
          headers: { "x-telegram-bot-api-secret-token": "secret" }
        })
      )
    ).toBe(true);
    expect(verify?.(new Request("https://example.com"))).toBe(false);
  });

  it("classifies Telegram no-op edit errors", () => {
    const error = {
      code: "VALIDATION_ERROR",
      message: "Bad Request: message is not modified"
    };
    expect(isTelegramIgnorableDeliveryError(error)).toBe(true);
    expect(
      isExpectedTelegramFinalEditNoop(error, {
        visibleLimitReached: () => true
      })
    ).toBe(true);
    expect(
      isExpectedTelegramFinalEditNoop(error, {
        visibleLimitReached: () => false
      })
    ).toBe(false);
  });

  it("splits long Telegram follow-up text without dropping content", () => {
    const text = "alpha beta\n\ngamma delta epsilon";
    const chunks = splitTelegramMessageText(text, 12);
    expect(chunks.every((chunk) => chunk.length <= 12)).toBe(true);
    expect(chunks.join("")).toBe(text);
  });
});

async function collectText(stream: AsyncIterable<string>): Promise<string[]> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<string> {
  return (
    typeof value === "object" && value !== null && Symbol.asyncIterator in value
  );
}

function fakeHost(resolved: FiberRecoveryResult[]): MessengerThinkHost {
  return {
    cancelChat() {
      return Promise.resolve(true);
    },
    chat() {
      return Promise.resolve();
    },
    constructor: { name: "FakeHost" },
    name: "fake-host",
    parentPath: [],
    resolveFiber(_id, result) {
      resolved.push(result);
      return Promise.resolve(true);
    },
    startFiber() {
      throw new Error("startFiber is not used by this test");
    },
    _sendMessengerReply() {
      throw new Error("_sendMessengerReply is not used by this test");
    },
    subAgent() {
      throw new Error("subAgent is not used by this test");
    }
  };
}

function fakeAdapter(overrides: Partial<Adapter> = {}): Adapter {
  return {
    addReaction() {
      return Promise.resolve();
    },
    channelIdFromThreadId(threadId) {
      return threadId;
    },
    decodeThreadId(threadId) {
      return threadId;
    },
    deleteMessage() {
      return Promise.resolve();
    },
    editMessage(_threadId, _messageId, _message) {
      return Promise.resolve({ id: "edited", raw: {}, threadId: "fake" });
    },
    encodeThreadId(threadId) {
      return String(threadId);
    },
    fetchMessages() {
      return Promise.resolve({ messages: [] });
    },
    fetchThread(threadId) {
      return Promise.resolve({
        channelId: threadId,
        id: threadId,
        isDM: false,
        metadata: {}
      });
    },
    handleWebhook() {
      return Promise.resolve(new Response("messenger"));
    },
    initialize() {
      return Promise.resolve();
    },
    name: "fake",
    parseMessage() {
      throw new Error("parseMessage is not used by this test");
    },
    postMessage(threadId, message) {
      return Promise.resolve({ id: String(message), raw: {}, threadId });
    },
    removeReaction() {
      return Promise.resolve();
    },
    userName: "fake_bot",
    ...overrides
  } as Adapter;
}

function fakeMessage(text: string) {
  return {
    attachments: [],
    author: {
      fullName: "Ada Lovelace",
      isBot: false,
      isMe: false,
      userId: "slack:user",
      userName: "ada"
    },
    id: "message-1",
    isMention: true,
    metadata: { dateSent: new Date(0), edited: false },
    raw: {},
    text
  } as never;
}

function fakeThread(id: string) {
  return {
    channel: { name: "Fake" },
    channelId: id,
    id,
    isDM: false
  } as never;
}

// Think reads getMessengers() and configureChannels() when it starts, never
// while it is being constructed: both are the subclass's, whose own fields
// are not set until Think's constructor has returned.
describe("messengers declared by what the subclass sets up", () => {
  it("starts when getMessengers() reads a private field of the subclass", async () => {
    const agent = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      `field-${crypto.randomUUID()}`
    );
    await expect(agent.getAdapterCalls()).resolves.toEqual([]);
  });

  it("reads them once, after the session, the workspace, the context and the transcript exist", async () => {
    const name = `reads-${crypto.randomUUID()}`;
    const agent = () =>
      getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
    // The first start: every read worked, and the override ran once.
    expect(await (await agent()).messengerReadsForTest()).toEqual([
      {
        session: "string",
        workspace: "object",
        blocks: expect.any(Number),
        messages: 0
      }
    ]);
    // After a restart the transcript it reads is the stored one.
    await (await agent()).storeUserMessageForTest("u-before-restart", "hello");
    await (await agent()).resetIsolateForTest().catch(() => undefined);
    expect(await (await agent()).messengerReadsForTest()).toEqual([
      expect.objectContaining({ messages: 1 })
    ]);
  });

  it("costs an agent without messengers nothing: no table, no row", async () => {
    const without = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      // `configured-` declares its messenger in configureChannels() and
      // none in getMessengers(); `none-` declares none at all.
      `none-${crypto.randomUUID()}`
    );
    const withOne = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      `configured-${crypto.randomUUID()}`
    );
    // The messengers' stream tables exist only where a messenger mounted.
    expect(await without.messengerTablesForTest()).toEqual([]);
    expect((await withOne.messengerTablesForTest()).length).toBeGreaterThan(0);
  });

  it("starts a sub-agent without reading its messengers", async () => {
    const parent = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      `parent-${crypto.randomUUID()}`
    );
    // The sub-agent's getMessengers() throws when it is read there.
    const child = await getSubAgentByName(
      parent,
      ThinkMessengerDeliveryTestAgent,
      `rootonly-${crypto.randomUUID()}`
    );
    await expect(child.getAdapterCalls()).resolves.toEqual([]);
  });

  // The fixture's configureChannels() is a native `async` method, which the
  // Agent wraps to wait for the agent's start: called before the start had
  // entered its own scope, a cold start waited on itself for good.
  it("starts cold when an async configureChannels() returns a messenger", async () => {
    const agent = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      `async-msgr-${crypto.randomUUID()}`
    );
    await expect(agent.getAdapterCalls()).resolves.toEqual([]);
  }, 10_000);
});
