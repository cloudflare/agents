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
// The model is the one test model (`scripts/test-model.ts`) on Workers AI.
// It asserts what verify measured to hold (RUNTIME-FACTS.md, "Do the AI
// providers continue a cut-off reply from the kept partial?"):
// - every continuation request is accepted: the continuation's model call
//   runs to its finish;
// - Think, which asks the model to continue in a user message after the
//   partial, gets a continuation and not a restart, and the continuation
//   repeats nothing the partial kept;
// - a cut inside the reasoning, before any text, is answered again from the
//   question and the reply is clean, on both hosts.
// Everything else (AIChatAgent's seam, the tool cuts' seams) is printed.
//
// Workers AI only (the account's binding). Another provider joins only if
// Matt adds that provider's secret to CI himself; no gateway token goes in
// the repository or the CI config.

import type { UIMessage } from "ai";
import { afterAll, describe, expect, inject, it } from "vitest";
import { TEST_MODEL } from "../../scripts/test-model";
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
  toolRuns: number;
};

const MODEL = TEST_MODEL;
/** Where the reset falls: once the reply's text reaches N characters, after N reasoning chunks with no text yet, or at a tool call. */
type Cut = {
  kind: "text" | "reasoning" | "tool-input" | "tool-result";
  n: number;
};
// The list 1..200 is 692 characters: early, in the middle, near the end.
const TEXT_CUTS: Cut[] = [40, 340, 620].map((n) => ({ kind: "text", n }));
const REASONING_CUT: Cut = { kind: "reasoning", n: 3 };
/** Cuts in a room whose question needs the count tool first. */
const TOOL_CUTS: Cut[] = [
  { kind: "tool-input", n: 1 },
  { kind: "tool-result", n: 1 }
];
/** Until `pred` holds, checking every half second. */
async function until(pred: () => boolean, timeoutMs: number, label: string) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${label}`);
    await sleep(500);
  }
}

const TOOL_PROMPT =
  "Call the countTo tool, then list the numbers from 1 to the count it returns, one per line, and nothing else.";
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

/**
 * How the continuation joins the partial, read on the joined text as the
 * user sees it: a cut can end inside a number ("…12" then "3\n124…" is
 * 123), so the numbers are taken from `partial + continuation`, not from
 * each part apart.
 */
function seam(partial: string, continuation: string) {
  const kept = numbers(partial);
  const lastKept = kept.at(-1) ?? 0;
  // A partial that ends in a digit and a continuation that starts with one
  // can be read two ways: one number cut in two ("…11\n1" then "2\n13" is
  // 12), or two numbers with the line break between them missing ("…2\n3"
  // then "4\n5"). The number before the partial's last says which: the
  // reading whose next number follows it. Only the second gets its break
  // put back, and it is reported apart.
  const first = numbers(continuation)[0] ?? null;
  const tail = partial.match(/\d+$/)?.[0];
  const head = continuation.match(/^\d+/)?.[0];
  const before = tail === undefined ? lastKept : (kept.at(-2) ?? 0);
  const missingBreak =
    tail !== undefined &&
    head !== undefined &&
    Number(tail) === before + 1 &&
    Number(head) === before + 2 &&
    Number(tail + head) !== before + 1;
  const text = partial + (missingBreak ? "\n" : "") + continuation;
  const joined = numbers(text);
  const repeated = joined.filter((n, i) => joined.indexOf(n) !== i);
  const at = (n: number) => {
    const copies = [...text.matchAll(new RegExp(`(?<!\\d)${n}(?!\\d)`, "g"))];
    const second = copies[1]?.index ?? 0;
    return text.slice(Math.max(0, second - 30), second + 30);
  };
  return {
    partialChars: partial.length,
    continuationChars: continuation.length,
    lastNumberKept: lastKept,
    firstNumberContinued: first,
    // The list starts again: a second 1 after the first.
    restartsFromTop: joined.indexOf(1, joined.indexOf(1) + 1) > 0,
    // A number the joined text holds twice; which, and the text around the
    // second copy of the first of them.
    repeatsKept: repeated.length,
    repeated: repeated.slice(0, 5),
    aroundRepeat: repeated.length > 0 ? JSON.stringify(at(repeated[0])) : null,
    // The model went on with the next number and no line break after a
    // partial that ended in a digit: the reply shows the two as one number.
    seamMissingBreak: missingBreak,
    partialTail: JSON.stringify(partial.slice(-40)),
    continuationHead: JSON.stringify(continuation.slice(0, 40))
  };
}

async function cutAndContinue(cls: Cls, model: string, cut: Cut) {
  const room = `pc-${cls}-${model.replace(/\W+/g, "-")}-${cut.kind}${cut.n}-${Date.now()}`;
  await ctl(cls as never, room, "probeModel", model);
  const withTool = cut.kind === "tool-input" || cut.kind === "tool-result";
  if (withTool) await ctl(cls as never, room, "probeTool");
  await ctl(cls as never, room, "probeCut", cut);
  const tab = await new Tab(cls as never, room).open();
  await tab.waitFor((f) => f.type === MT.IDENTITY, 30_000, "identity");
  tab.request(rid("req"), [user(withTool ? TOOL_PROMPT : PROMPT)]);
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
      // Every model call after the reset has ended (finish or error): a
      // tool cut's turn runs the tool and then the call that answers.
      state.calls.some((c) => c.instance !== state.calls[0]?.instance) &&
      state.calls
        .filter((c) => c.instance !== state.calls[0]?.instance)
        .every((c) => c.ended !== null)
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
  // The continuation is the first model call the object made after the reset;
  // `after` is every call after the reset, the answering call last.
  const after = state.calls.filter(
    (c) => c.instance !== state.calls[0].instance
  );
  const continuation = after[0] as Call;
  const answer = after.at(-1) as Call;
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
    toolRuns: state.toolRuns,
    continuationEnded: continuation.ended,
    // Every model call after the reset ran to its finish: the continuation
    // was accepted, and so was each call of the turn after it.
    continuationFinished: after.every((c) => c.ended === "finish"),
    // The last call after the reset: for a tool cut, the call that was sent
    // the tool's result and answers the user.
    answerSentLast: answer.last_role,
    answerText: answer.text.length
  };
}

const CLASSES: Cls[] = ["chat", "think"];

/** Per cell: did the model go on with no line break after a digit. */
const seams: boolean[] = [];

afterAll(() => {
  // To stdout itself: vitest does not print a passing file's `console.log`.
  process.stdout.write(
    `providers-continuation: ${seams.filter(Boolean).length} of ${seams.length} cells had a continuation that began the next number with no line break\n`
  );
});

describe.concurrent("a reply a reset cut off, continued by the model", () => {
  const setup = () => {
    process.env.PROBE_URL = inject("probeUrl");
    process.env.PROBE_KEY = inject("probeKey");
  };
  const cuts: { cut: Cut; label: string }[] = [
    ...TEXT_CUTS.map((cut) => ({
      cut,
      label: `after ${cut.n} characters of text`
    })),
    { cut: REASONING_CUT, label: "inside its reasoning" },
    { cut: TOOL_CUTS[0], label: "inside the tool's input" },
    { cut: TOOL_CUTS[1], label: "after the tool's result" }
  ];
  for (const cls of CLASSES) {
    for (const { cut, label } of cuts) {
      it(`${MODEL} via ${cls}, cut ${label}`, async () => {
        setup();
        const m = await cutAndContinue(cls, MODEL, cut);
        console.log(`providers-continuation ${JSON.stringify(m)}`);
        seams.push(m.seamMissingBreak);
        expect(m.continuationFinished, JSON.stringify(m)).toBe(true);
        if (cls === "think" && cut.kind === "text") {
          // Think asks the model to continue in a user message after the
          // partial: the model continues and repeats nothing.
          expect(m.continuationSentLast, JSON.stringify(m)).toBe("user");
          expect(m.restartsFromTop, JSON.stringify(m)).toBe(false);
          // On the seam, read on the joined text: no number twice.
          expect(m.repeatsKept, JSON.stringify(m)).toBe(0);
        }
        if (cut.kind === "tool-input" || cut.kind === "tool-result") {
          // The turn's real end: the tool ran exactly once (a cut inside its
          // input runs it once after recovery; a cut after its result does
          // not run it again), and the call after its result answered the
          // user with text.
          expect(m.toolRuns, JSON.stringify(m)).toBe(1);
          expect(m.answerSentLast, JSON.stringify(m)).toBe("tool");
          expect(m.answerText, JSON.stringify(m)).toBeGreaterThan(0);
        }
        if (cut.kind === "reasoning") {
          // Nothing but reasoning was kept: the turn is answered again from
          // the question, and the reply is clean.
          expect(m.reply.listsAllInOrder, JSON.stringify(m)).toBe(true);
        }
      });
    }
  }
});
