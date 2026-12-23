import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import {
  ERROR_MESSENGER_RESPONSE,
  INTERRUPTED_MESSENGER_RESPONSE
} from "../messengers";

/**
 * Recorded-webhook replay: Telegram updates as the Bot API posts them,
 * through Think's real Telegram messenger, with the Bot API faked by the
 * test config's outbound service. The outbound calls are the contract: the
 * same list on the base and on this change.
 */

type BotCall = { method: string; body: Record<string, unknown> };

/** A direct message in chat `chat`: each test has its own chat. */
const dm = (text: string, chat: number) => ({
  update_id: 1,
  message: {
    message_id: 11,
    date: 1767225600,
    chat: { id: chat, type: "private", first_name: "Ada" },
    from: { id: 7, is_bot: false, first_name: "Ada", username: "ada" },
    text
  }
});

/** The sub-agent Think answers `chat` in by default (`conversation: "thread"`). */
const threadOf = (chat: number) => `messenger:telegram:telegram:${chat}`;

let chats = 1000;

/**
 * Post a direct message, in a chat of its own, to agent `name`, and return
 * what reached the chat: from the agent or the chat's sub-agent, whichever
 * answers it (each talks to the fake Bot API under its own name).
 */
async function replay(
  name: string,
  text: string
): Promise<{ calls: BotCall[]; chat: string }> {
  const chat = ++chats;
  const agent = () => getAgentByName(env.ThinkMessengerDeliveryTestAgent, name);
  await (
    await agent()
  )
    .fetch("https://example.com/messengers/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(dm(text, chat))
    })
    .catch(() => undefined);
  const callsOf = async (bot: string) =>
    (await (
      await fetch(
        `https://fake-telegram.test/__calls?bot=${encodeURIComponent(bot)}`
      )
    ).json()) as BotCall[];
  // What reaches a chat: posts and edits, not typing or drafts (previews
  // whose number follows the adapter's pacing).
  const posted = async () =>
    [...(await callsOf(name)), ...(await callsOf(threadOf(chat)))]
      .filter(
        ({ method }) =>
          method !== "getMe" &&
          method !== "sendChatAction" &&
          !method.endsWith("Draft")
      )
      .map(({ method, body }) => ({
        method,
        body: {
          chat_id: body.chat_id,
          text:
            (body.rich_message as { markdown?: string } | undefined)
              ?.markdown ?? body.text
        }
      }));
  // The adapter answers after the webhook returns: the reply has reached
  // the chat and no reply run is left open (a reset's rerun included).
  await vi.waitFor(
    async () => {
      expect((await posted()).length).toBeGreaterThan(0);
      expect(await (await agent()).openReplyRunsForTest()).toBe(0);
    },
    { timeout: 20_000, interval: 100 }
  );
  return { calls: await posted(), chat: String(chat) };
}

const gotIt = (chat: string) => [
  { method: "sendRichMessage", body: { chat_id: chat, text: "Got it" } }
];

describe("Telegram messenger replies (recorded webhooks)", () => {
  it("answers a direct message with one post after its drafts", async () => {
    const { calls, chat } = await replay(
      `tg-dm-${crypto.randomUUID()}`,
      "hello"
    );
    expect(calls).toEqual(gotIt(chat));
  }, 30_000);

  for (const where of ["self", "thread"] as const) {
    it(`tells the chat once that it could not be answered when Telegram fails the reply's post (conversation: ${where})`, async () => {
      const name = `tg-${where === "self" ? "self-" : ""}failpost-${crypto.randomUUID()}`;
      const { calls, chat } = await replay(name, "hello");
      // The reply was streamed as drafts, and its post was answered 500.
      // It is not posted again (Telegram may have taken it): the chat
      // gets the messenger's error text, once.
      await vi.waitFor(
        async () =>
          expect(
            (
              (await await fetch(
                `https://fake-telegram.test/__calls?bot=${encodeURIComponent(where === "self" ? name : threadOf(Number(chat)))}`
              ).then((response) => response.json())) as BotCall[]
            )
              .concat(
                where === "self"
                  ? []
                  : ((await fetch(
                      `https://fake-telegram.test/__calls?bot=${encodeURIComponent(name)}`
                    ).then((response) => response.json())) as BotCall[])
              )
              .filter(
                ({ method }) =>
                  method !== "getMe" &&
                  method !== "sendChatAction" &&
                  !method.endsWith("Draft")
              )
              .map(
                ({ body }) =>
                  (body.rich_message as { markdown?: string } | undefined)
                    ?.markdown ?? body.text
              )
          ).toEqual(["Got it", ERROR_MESSENGER_RESPONSE]),
        { timeout: 15_000, interval: 100 }
      );
      expect(calls.length).toBeGreaterThan(0);
    }, 30_000);
  }

  it("answers a direct message once after a reset mid-reply", async () => {
    const { calls, chat } = await replay(
      `tg-reset-${crypto.randomUUID()}`,
      "hello"
    );
    expect(calls).toEqual(gotIt(chat));
  }, 30_000);

  it("answers a direct message once after a reset mid-answer", async () => {
    const { calls, chat } = await replay(
      `tg-resetmid-${crypto.randomUUID()}`,
      "hello"
    );
    expect(calls).toEqual([
      // Think answers a chat in its own sub-agent; a reset after a draft
      // reached the chat ends the reply as interrupted.
      {
        method: "sendMessage",
        body: { chat_id: chat, text: INTERRUPTED_MESSENGER_RESPONSE }
      }
    ]);
  }, 30_000);

  it("answers a chat in its own conversation, a sub-agent per thread (the default)", async () => {
    const name = `tg-dm-${crypto.randomUUID()}`;
    const { calls, chat } = await replay(name, "hello");
    expect(calls).toEqual(gotIt(chat));
    const agent = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      name
    );
    expect(
      await agent.getThreadRecordedForTest(threadOf(Number(chat)), "prompt")
    ).toEqual(["hello"]);
    expect(await agent.getRecorded("prompt")).toEqual([]);
  }, 30_000);

  it.each(["tg-configured-", "tg-configured-reset-"])(
    "answers the same when the messenger comes from configureChannels() (%s)",
    async (prefix) => {
      const { calls, chat } = await replay(
        `${prefix}${crypto.randomUUID()}`,
        "hello"
      );
      expect(calls).toEqual(gotIt(chat));
    },
    30_000
  );

  it("posts a notice before any webhook, once and without an error", async () => {
    const name = `tg-notice-${crypto.randomUUID()}`;
    const agent = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      name
    );
    const transcript = await agent.deliverNoticeForTest("17. done", {
      channel: "telegram",
      thread: "telegram:42",
      informModel: true
    });
    expect(transcript).toEqual([
      "[Delivered to the user out of band] 17. done"
    ]);
    const calls = (await (
      await fetch(`https://fake-telegram.test/__calls?bot=${name}`)
    ).json()) as Array<{ method: string }>;
    expect(calls.filter(({ method }) => method.startsWith("send")).length).toBe(
      1
    );
  }, 30_000);

  it("posts a notice to the surface deliverMessengerReply binds", async () => {
    const agent = await getAgentByName(
      env.ThinkMessengerDeliveryTestAgent,
      `tg-bound-${crypto.randomUUID()}`
    );
    expect(await agent.noticeThroughBoundSurfaceForTest("on its way")).toEqual([
      "on its way"
    ]);
  });
});
