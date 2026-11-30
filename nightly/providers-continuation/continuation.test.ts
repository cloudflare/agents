// Do the models continue a reply a reset cut off, from the kept partial?
//
// For each model and each cut point: a tab asks for a long, checkable answer,
// the suite resets the object after N streamed text chunks, and the chat
// module's recovery continues the turn from the partial it kept (the same
// request id, one done frame). The suite then reads the partial recovery was
// handed and what the continuation's model call streamed, and measures the
// seam: does the continuation repeat the partial, start again from the top,
// or carry on where it stopped?
//
// What it asserts is only what verify measured to hold on Workers AI
// (RUNTIME-FACTS.md, "Do the AI providers continue a cut-off reply from the
// kept partial?"):
// - every continuation request is accepted: the continuation's model call
//   runs to its finish;
// - Think, which asks the model to continue in a user message after the
//   partial, gets a continuation and not a restart on gpt-oss-120b, and the
//   continuation repeats nothing the partial kept (class Think: 15 of 15);
// - a cut inside the reasoning, before any text, is answered again from the
//   question and the reply is clean (AIChatAgent on gpt-oss-120b and
//   glm-4.7-flash, Think on gpt-oss-120b; re-run 14 of 14).
// Everything else (AIChatAgent's bare partial, llama, glm's continuations)
// is printed, not asserted: there the models mostly restart, so the reply
// holds the content twice, and that is a ruling for the lead, not a test.
//
// Workers AI only (the account's binding). Another provider joins only if
// Matt adds that provider's secret to CI himself; no gateway token goes in
// the repository or the CI config.

import type { UIMessage } from "ai";
import { describe, expect, inject, it } from "vitest";
import { MT, Tab, ctl, rid, sleep, user } from "../shared/probe";

type Cls = "chat" | "think";
type Call = {
  instance: string;
  last_role: string;
  last_text: string;
  text: string;
  usage: string | null;
  /** How the call's stream ended: `finish`, `error: …`, or null if it never did. */
  ended: string | null;
};
type State = {
  messages: UIMessage[];
  calls: Call[];
  recoveries: { kind: string; partial: string }[];
};

/** The models Think's docs name. */
const WORKERS_AI = [
  "@cf/openai/gpt-oss-120b",
  "@cf/zai-org/glm-4.7-flash",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
];
/** Where the reset falls: at the end of the line the Nth text chunk is in, or after N reasoning chunks with no text yet. */
type Cut = { kind: "text" | "reasoning"; n: number };
const TEXT_CUTS: Cut[] = [5, 40, 120].map((n) => ({ kind: "text", n }));
const REASONING_CUT: Cut = { kind: "reasoning", n: 3 };
/** The models verify saw reason before they write text. */
const REASONING = ["@cf/openai/gpt-oss-120b", "@cf/zai-org/glm-4.7-flash"];
/** Until `pred` holds, checking every half second. */
async function until(pred: () => boolean, timeoutMs: number, label: string) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${label}`);
    await sleep(500);
  }
}

const PROMPT = "List the numbers 1 to 200, one per line, and nothing else.";

async function probe(cls: Cls, room: string): Promise<State> {
  const r = await ctl(cls as never, room, "probeState");
  if (!r.ok) throw new Error(`probeState ${cls}/${room}: ${r.error}`);
  return r.value as State;
}

const textOf = (m: UIMessage) =>
  m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");

/** The numbers a reply lists, in order. */
const numbers = (s: string) =>
  (s.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= 200);

/** How the continuation joins the partial. */
function seam(partial: string, continuation: string) {
  const p = numbers(partial);
  const c = numbers(continuation);
  const lastKept = p.at(-1) ?? 0;
  return {
    partialChars: partial.length,
    continuationChars: continuation.length,
    lastNumberKept: lastKept,
    firstNumberContinued: c[0] ?? null,
    restartsFromTop: c[0] === 1 && lastKept > 1,
    repeatsKept: c.filter((n) => n <= lastKept).length,
    // The whole reply as the user sees it: 1..200, each once, in order?
    partialTail: JSON.stringify(partial.slice(-40)),
    continuationHead: JSON.stringify(continuation.slice(0, 40))
  };
}

async function cutAndContinue(cls: Cls, model: string, cut: Cut) {
  const room = `pc-${cls}-${model.replace(/\W+/g, "-")}-${cut.kind}${cut.n}-${Date.now()}`;
  await ctl(cls as never, room, "probeModel", model);
  await ctl(cls as never, room, "probeCut", cut);
  const tab = await new Tab(cls as never, room).open();
  await tab.waitFor((f) => f.type === MT.IDENTITY, 30_000, "identity");
  tab.request(rid("req"), [user(PROMPT)]);
  // The object resets itself at the cut; the socket closes with it.
  await until(
    () => tab.closed,
    180_000,
    `the reset after ${cut.n} ${cut.kind} chunks`
  ).catch(async (e) => {
    throw new Error(
      `${String(e)}: ${JSON.stringify({ ...(await probe(cls, room)), messages: undefined }).slice(0, 2000)}`
    );
  });

  // Recovery continues the turn on its own; read until the reply settles.
  const start = Date.now();
  let last = "";
  let since = Date.now();
  let state: State;
  for (;;) {
    state = await probe(cls, room);
    const sig = JSON.stringify(state);
    if (sig !== last) {
      last = sig;
      since = Date.now();
    } else if (
      Date.now() - since >= 15_000 &&
      state.recoveries.length > 0 &&
      // The continuation's call has ended (it can reason for a while
      // without a text chunk, which this read would not see change).
      state.calls.some(
        (c) => c.instance !== state.calls[0]?.instance && c.ended !== null
      )
    ) {
      break;
    }
    if (Date.now() - start > 420_000) {
      throw new Error(
        `${cls}/${model}/${cut.kind}${cut.n}: never settled: ${sig.slice(0, 2000)}`
      );
    }
    await sleep(2000);
  }
  const partial = state.recoveries[0].partial;
  // The continuation is the first model call the object made after the reset.
  const continuation = state.calls.find(
    (c) => c.instance !== state.calls[0].instance
  ) as Call;
  const reply = state.messages
    .filter((m) => m.role === "assistant")
    .map(textOf)
    .join("\n");
  const listed = numbers(reply);
  return {
    cls,
    model,
    cut,
    recoveryKind: state.recoveries[0].kind,
    continuationSentLast: continuation.last_role,
    ...seam(partial, continuation.text),
    reply: {
      assistantMessages: state.messages.filter((m) => m.role === "assistant")
        .length,
      listsAllInOrder:
        listed.length === 200 && listed.every((n, i) => n === i + 1),
      duplicates: listed.length - new Set(listed).size
    },
    usage: state.calls.map((c) => c.usage),
    continuationEnded: continuation.ended,
    // The continuation's model call ran to its finish: it was accepted.
    continuationFinished: continuation.ended === "finish"
  };
}

// The cases: AIChatAgent on each model; Think on gpt-oss-120b, the model
// verify measured it on (Think adds workspace tools, and the other models
// reached for them instead of answering).
const CASES: { cls: Cls; model: string }[] = [
  ...WORKERS_AI.map((model) => ({ cls: "chat" as const, model })),
  { cls: "think", model: "@cf/openai/gpt-oss-120b" }
];

describe.concurrent("a reply a reset cut off, continued by the model", () => {
  const setup = () => {
    process.env.PROBE_URL = inject("probeUrl");
    process.env.PROBE_KEY = inject("probeKey");
  };
  for (const { cls, model } of CASES) {
    for (const cut of TEXT_CUTS) {
      it(`${model} via ${cls}, cut after ${cut.n} text chunks`, async () => {
        setup();
        const m = await cutAndContinue(cls, model, cut);
        console.log(`providers-continuation ${JSON.stringify(m)}`);
        expect(m.continuationFinished, JSON.stringify(m)).toBe(true);
        if (cls === "think") {
          // Think asks the model to continue in a user message after the
          // partial: gpt-oss-120b continues and repeats nothing.
          expect(m.continuationSentLast, JSON.stringify(m)).toBe("user");
          expect(m.restartsFromTop, JSON.stringify(m)).toBe(false);
          // On the seam: the continuation repeats nothing the partial kept.
          // (The whole reply's duplicate count is printed, not asserted: the
          // kept partial can end inside a line, "1" then "2\n3…".)
          expect(m.repeatsKept, JSON.stringify(m)).toBe(0);
        }
      });
    }
  }
  for (const { cls, model } of CASES.filter((c) =>
    REASONING.includes(c.model)
  )) {
    it(`${model} via ${cls}, cut inside its reasoning`, async () => {
      setup();
      const m = await cutAndContinue(cls, model, REASONING_CUT);
      console.log(`providers-continuation ${JSON.stringify(m)}`);
      // Nothing but reasoning was kept: the turn is answered again from the
      // question, and the reply is clean.
      expect(m.continuationFinished, JSON.stringify(m)).toBe(true);
      expect(m.reply.listsAllInOrder, JSON.stringify(m)).toBe(true);
    });
  }
});
