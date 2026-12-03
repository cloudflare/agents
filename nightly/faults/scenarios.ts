// The fault scenarios, from verify's tc-faults probe. Each sets the room's
// script, drives one or more tabs (or RPC calls) through a fault and returns
// what the invariants read. A scenario orders its own actions on what the
// object reports: a frame on the tab, or a recovery event, note or model
// call in the room's recorded state. It never orders them by time. `finish`
// then waits until nothing changes.

import { violations } from "./invariants";
import {
  CLIENT_TOOLS,
  MT,
  Tab,
  ctl,
  isResp,
  isThink,
  rid,
  settle,
  sleep,
  state,
  user,
  type Cls,
  type CtlResult,
  type Frame,
  type ProbeState
} from "../shared/probe";

/** One scenario's outcome: the settled state and every frame each tab saw. */
export type Run = {
  state: ProbeState & { unsettled: boolean };
  tabs: { sent: string[]; frames: Frame[] }[];
  /** A tab opened after everything settled: what a returning client sees. */
  lateTab: Frame[];
  extra: Record<string, unknown>;
  /** The scenario's own expectations that did not hold. */
  checks: string[];
};

type Step = Record<string, unknown>;

async function setup(cls: Cls, cfg: Record<string, unknown>) {
  const room = rid(cls);
  const r = await ctl(cls, room, "probeSetConfig", cfg);
  if (!r.ok) throw new Error(`config: ${r.error}`);
  const tab = await openTab(cls, room);
  return { room, tab };
}

/** A tab that has had the server's greeting, so the object has accepted it. */
async function openTab(cls: Cls, room: string): Promise<Tab> {
  const tab = await new Tab(cls, room).open();
  await tab.waitFor((f) => f.type === MT.IDENTITY, 30_000, "identity");
  return tab;
}

/** Poll the room's recorded state until `pred` holds. */
async function until(
  cls: Cls,
  room: string,
  pred: (s: ProbeState) => boolean,
  label: string,
  timeoutMs = 60_000
): Promise<ProbeState> {
  const start = Date.now();
  for (;;) {
    const s = await state(cls, room);
    if (pred(s)) return s;
    if (Date.now() - start > timeoutMs)
      throw new Error(`timeout waiting for ${label}`);
    await sleep(300);
  }
}

const events = (s: ProbeState, type: string) =>
  s.events.filter((e) => e.type === type).length;
const hasNote = (s: ProbeState, key: string) => s.notes.some((n) => key in n);

/** The scenario's fault was made: the probe noted it. */
function faultMade(run: Run, key: string): Run {
  if (!hasNote(run.state, key))
    run.checks.push(`the fault was not made: no ${key} note`);
  return run;
}

/** Until `n` recovery events of `type` are recorded. */
function untilEvent(cls: Cls, room: string, type: string, n = 1) {
  return until(cls, room, (s) => events(s, type) >= n, `${n} x ${type}`);
}

/** Every request the tab sent has ended (a hand-off to recovery is not an end). */
function tabSettled(tab: Tab): boolean {
  let handedOff = false;
  const done = new Set<string>();
  for (const f of tab.frames) {
    if (f.type !== MT.RESPONSE || !f.done || !f.id) continue;
    done.add(f.id);
    handedOff = f.outcome === "recovering";
  }
  return !handedOff && tab.sent.every((id) => done.has(id));
}

/**
 * The model call after the first `step` call waited at least `minMs` (the
 * delay the provider asked for). When `retried`, that call must exist:
 * Think retries a classified 429; AIChatAgent ends the request.
 */
function waitedAfter(
  run: Run,
  step: string,
  minMs: number,
  retried: boolean
): Run {
  const calls = run.state.calls.filter((c) => c.step);
  const i = calls.findIndex((c) => c.step === step);
  const next = i >= 0 ? calls[i + 1] : undefined;
  if (retried && !next) run.checks.push(`no model call after ${step}`);
  // Workers clocks move in steps: allow 10%.
  if (next && next.at - calls[i].at < minMs * 0.9) {
    run.checks.push(
      `the call after ${step} came ${next.at - calls[i].at} ms later, not the ${minMs} ms asked for`
    );
  }
  return run;
}

/**
 * A response frame of the tab's `n`th recovery attempt or a later one, whose
 * body holds `marker`. Each attempt opens with a `start` chunk, whichever
 * request id carries it: a recovery may continue under the request's own id
 * or under a new one, so the id does not tell the attempts apart.
 */
function inAttempt(tab: Tab, n: number, marker = "") {
  return (f: Frame) => {
    if (!isResp(f) || !(f.body ?? "").includes(marker)) return false;
    const i = tab.frames.indexOf(f);
    const seen = i >= 0 ? tab.frames.slice(0, i + 1) : [...tab.frames, f];
    const starts = seen.filter(
      (x) => isResp(x) && /"type":"start"[,}]/.test(x.body ?? "")
    ).length;
    return starts - 1 >= n;
  };
}

/** A response frame of request `id` whose text reached `marker`. */
function chunkOf(id: string | undefined, marker: string) {
  return (f: Frame) =>
    isResp(f) && f.id === id && f.body !== undefined && f.body.includes(marker);
}

async function finish(
  cls: Cls,
  room: string,
  tabs: Tab[],
  extra: Record<string, unknown> = {},
  settleOpts?: { quietMs?: number; maxMs?: number }
): Promise<Run> {
  const settled = await settle(cls, room, settleOpts);
  // The frames that end the tabs' requests may still be on the wire; the
  // invariants judge what has not arrived within the bound.
  const deadline = Date.now() + 10_000;
  while (!tabs.every(tabSettled) && Date.now() < deadline) await sleep(200);
  // Read the room again, so the state is not older than those frames.
  const s = { ...(await state(cls, room)), unsettled: settled.unsettled };
  const late = await openTab(cls, room);
  late.send({ type: MT.RESUME_REQUEST });
  const offer = await late
    .waitFor(
      (f) => f.type === MT.RESUME_NONE || f.type === MT.RESUMING,
      15_000,
      "resume reply"
    )
    .catch(() => undefined);
  // An offered stream (a settled one is replayed) ends with its done frame.
  if (offer?.type === MT.RESUMING) {
    await late
      .waitFor(
        // A replayed `recovering` hand-off is not the end: the terminal
        // may follow it.
        (f) =>
          isResp(f) &&
          f.id === offer.id &&
          f.done === true &&
          f.outcome !== "recovering",
        15_000,
        "replayed end"
      )
      .catch(() => undefined);
  }
  late.close();
  for (const t of tabs) t.close();
  return {
    state: s,
    tabs: tabs.map((t) => ({ sent: t.sent, frames: t.frames })),
    lateTab: late.frames,
    extra,
    checks: []
  };
}

function toolResult(
  toolCallId: string,
  toolName: string,
  output: unknown = { city: "Lisbon" }
) {
  return {
    type: MT.TOOL_RESULT,
    toolCallId,
    toolName,
    output,
    autoContinue: true,
    clientTools: CLIENT_TOOLS
  };
}

async function waitToolInput(
  tab: Tab,
  name: string,
  timeout = 30_000
): Promise<{ toolCallId: string }> {
  const f = await tab.waitFor(
    (x: Frame) =>
      isResp(x) &&
      x.body !== undefined &&
      x.body.includes('"tool-input-available"') &&
      x.body.includes(name),
    timeout,
    `tool-input ${name}`
  );
  return JSON.parse(f.body ?? "{}") as { toolCallId: string };
}

/** Until the approval the action asked for is listed as pending. */
async function untilPending(cls: Cls, room: string): Promise<CtlResult> {
  const start = Date.now();
  for (;;) {
    const r = await ctl(cls, room, "probePending");
    if (Array.isArray(r.value) && r.value.length > 0) return r;
    if (Date.now() - start > 30_000) return r;
    await sleep(300);
  }
}

/** The request (or continuation) `id` ended with `outcome` on the first tab. */
function endedAs(run: Run, id: string | undefined, outcome: string): Run {
  const end = [...(run.tabs[0]?.frames ?? [])]
    .reverse()
    .find(
      (f) =>
        isResp(f) &&
        f.id === id &&
        f.done === true &&
        f.outcome !== "recovering"
    );
  if (end?.outcome !== outcome) {
    run.checks.push(`${id} ended ${end?.outcome ?? "never"}, not ${outcome}`);
  }
  return run;
}

/** The transcript's roles, `u` and `a`, in order. */
function roles(run: Run, expected: string): Run {
  const got = run.state.messages.map((m) => m.role[0]).join("");
  if (got !== expected)
    run.checks.push(`transcript roles ${got}, not ${expected}`);
  return run;
}

/**
 * Every user message is followed by an assistant message, and when
 * `finalText` is given the last reply carries it (the recovered turn's
 * text, not only what streamed before the reset).
 */
function answered(run: Run, finalText?: string): Run {
  const got = run.state.messages.map((m) => m.role[0]).join("");
  if (!got || /u(?!a)/.test(got))
    run.checks.push(`a user message has no reply: ${got || "(empty)"}`);
  const last = run.state.messages[run.state.messages.length - 1];
  const text = (last?.parts ?? [])
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("")
    .trimEnd();
  if (finalText && !text.endsWith(finalText)) {
    run.checks.push(
      `the last reply does not end "${finalText}": ${text.slice(-80)}`
    );
  }
  return run;
}

/** The object restarted: the reset the scenario asked for happened. */
function restarted(run: Run): Run {
  // An older Worker reports no count: that is not a restart either.
  if (!(run.state.starts >= 2)) {
    run.checks.push(`the object started ${run.state.starts} time(s): no reset`);
  }
  return run;
}

/**
 * The approval was found, the approved action ran, and the continuation it
 * started ended with `continuation` (`completed`, or `aborted` when stopped).
 */
function approvedRan(run: Run, approved: CtlResult, continuation: string): Run {
  const cont = run.state.responses.filter((r) => r.continuation);
  if (cont.length !== 1 || cont[0].status !== continuation) {
    run.checks.push(
      `approval continuation: ${JSON.stringify(cont.map((r) => r.status))}, not one ${continuation}`
    );
  }
  const out = (approved.value as { out?: string } | null)?.out;
  if (!out?.includes("paused-exec")) {
    run.checks.push(
      `the approval did not run the action: ${JSON.stringify(approved).slice(0, 160)}`
    );
  }
  return run;
}

function firstExecutionId(pending: CtlResult): string | undefined {
  return Array.isArray(pending.value)
    ? (pending.value[0] as { executionId?: string } | undefined)?.executionId
    : undefined;
}

const TEXT = (n = 6, delayMs = 20): Step => ({
  kind: "text",
  tokens: n,
  delayMs
});
const STALL = (after = 5): Step => ({
  kind: "text",
  tokens: 30,
  delayMs: 30,
  stallAfter: after
});

export const SCENARIOS: Record<string, (cls: Cls) => Promise<Run>> = {
  // ── 1. stall watchdog ──
  async stall(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(5), TEXT(8)]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async stallPendingClientAnswered(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [
        {
          kind: "tool",
          name: "getUserLocation",
          textBefore: 2,
          stallAfterTool: true
        },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("where am I")], {
      clientTools: CLIENT_TOOLS
    });
    const input = await waitToolInput(tab, "getUserLocation");
    // Answer once the watchdog has called the stall and recovery has begun.
    await untilEvent(cls, room, "chat:recovery:detected");
    tab.send(toolResult(input.toolCallId, "getUserLocation"));
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  // A tab's answer to a client tool call arrives after the stalled reply
  // that asked for it was cut and before it is tried again: no attempt is
  // running then. The answer is stored, the reply continues once from it,
  // and the chat comes to rest. (Lost, the chat waited for good.)
  //
  // That window is some tens of milliseconds wide, so the answer is aimed
  // at it: sent a set time after the call reached the tab, around the
  // moment the stall is called (the call reaches the tab a few hundred
  // milliseconds after the model's last chunk). Several rooms, each a
  // little later, so some land inside; every room must hold wherever its
  // answer landed. The result records where each landed.
  async stallAnswerBetweenCutAndRetry(cls: Cls) {
    const STALL_MS = 3000;
    const checks: string[] = [];
    const landed: Array<{
      sentAfterMs: number;
      afterTheCutMs: number | null;
    }> = [];
    // The run whose frames and transcript are kept: the first room that
    // broke a rule, else the last room.
    let kept: Run | undefined;
    let keptBroke = false;
    for (const offset of [-380, -320, -260, -200, -140, -80, -20, 40]) {
      const { room, tab } = await setup(cls, {
        stallMs: STALL_MS,
        script: [
          {
            kind: "tool",
            name: "getUserLocation",
            textBefore: 2,
            stallAfterTool: true
          },
          TEXT(8)
        ]
      });
      tab.request(rid("req"), [user("where am I")], {
        clientTools: CLIENT_TOOLS
      });
      const input = await waitToolInput(tab, "getUserLocation");
      await sleep(STALL_MS + offset);
      tab.send(toolResult(input.toolCallId, "getUserLocation"));
      const run = await finish(cls, room, [tab]);
      const at = (type: string) =>
        run.state.events.find((e) => e.type === type)?.at ?? null;
      const cutAt = at("chat:recovery:scheduled");
      const answerAt = at("tool:result");
      landed.push({
        sentAfterMs: STALL_MS + offset,
        afterTheCutMs:
          cutAt === null || answerAt === null ? null : answerAt - cutAt
      });
      const before = checks.length;
      const say = (what: string) =>
        checks.push(
          `answer sent ${STALL_MS + offset} ms after the call: ${what}`
        );
      for (const broken of violations(run)) say(broken);
      const parts = run.state.messages
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.parts as Array<Record<string, unknown>>);
      const call = parts.find((part) => part.toolCallId === input.toolCallId);
      if (
        call?.state !== "output-available" ||
        JSON.stringify(call.output) !== JSON.stringify({ city: "Lisbon" })
      ) {
        say(
          `the tab's answer is not stored: the call is ${String(call?.state)} with ${JSON.stringify(call?.output)}`
        );
      }
      // The model is asked twice: the reply that stalled, and one call that
      // reads the answer.
      const modelCalls = run.state.calls.filter(
        (c) => c.step !== undefined
      ).length;
      if (modelCalls !== 2) say(`the model was asked ${modelCalls} times`);
      // Text the model wrote after the call: the two words before it do
      // not count.
      const after = call ? parts.slice(parts.indexOf(call) + 1) : [];
      if (!after.some((part) => part.type === "text" && part.text)) {
        say("the reply has no text after the tool's answer");
      }
      const broke = checks.length > before;
      if (!keptBroke) {
        kept = run;
        keptBroke = broke;
      }
    }
    if (!kept) throw new Error("no room ran");
    // The aim is only an aim: a night where no answer arrived soon after
    // the cut proved nothing about the window, and says so.
    if (
      !landed.some(
        (room) =>
          room.afterTheCutMs !== null &&
          room.afterTheCutMs >= 0 &&
          room.afterTheCutMs <= 300
      )
    ) {
      checks.push(
        `no answer landed within 300 ms after the cut: ${JSON.stringify(landed)}`
      );
    }
    return { ...kept, extra: { landed }, checks };
  },
  async stallPendingClientUnanswered(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      stableTimeoutMs: 6000,
      script: [
        {
          kind: "tool",
          name: "getUserLocation",
          textBefore: 2,
          stallAfterTool: true
        },
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("where am I")], {
      clientTools: CLIENT_TOOLS
    });
    await waitToolInput(tab, "getUserLocation");
    return finish(cls, room, [tab]);
  },
  async stallInContinuation(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [
        { kind: "tool", name: "getUserLocation", textBefore: 1 },
        STALL(3),
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("where am I")], {
      clientTools: CLIENT_TOOLS
    });
    const input = await waitToolInput(tab, "getUserLocation");
    await tab.done(id, 20000);
    tab.send(toolResult(input.toolCallId, "getUserLocation"));
    return finish(cls, room, [tab]);
  },

  async stallSave(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(5), TEXT(8)]
    });
    const r = await ctl(cls, room, "probeSave", "hello");
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async stallChatRpc(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(5), TEXT(8)]
    });
    const r = await ctl(cls, room, "probeRpcChat", "hello", {});
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async stallChatRpcDeclined(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      recoveryContinue: false,
      script: [STALL(5), TEXT(8)]
    });
    const r = await ctl(cls, room, "probeRpcChat", "hello", {});
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async stallDeclined(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      recoveryContinue: false,
      script: [STALL(5), TEXT(8)]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.done(id, 20000).catch(() => {});
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async stallDeclinedAway(cls: Cls) {
    // the client leaves before the stall; a later tab must learn the outcome
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      recoveryContinue: false,
      script: [STALL(5), TEXT(8)]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    // Leave once the reply has started, before the stall.
    await tab.waitFor(chunkOf(id, "w1 "), 20000, "w1");
    tab.close();
    return finish(cls, room, []);
  },

  // ── 2. 429 ──
  async rl429RetryAfter(cls: Cls) {
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      maxRetries: 0,
      script: [
        { kind: "status", status: 429, headers: { "retry-after": "7" } },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    return waitedAfter(
      await finish(cls, room, [tab], { reqId: id.slice(0, 14) }),
      "status-429",
      7000,
      isThink(cls)
    );
  },
  async rl429RetryAfterMs(cls: Cls) {
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      maxRetries: 0,
      script: [
        { kind: "status", status: 429, headers: { "retry-after-ms": "5500" } },
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
    return waitedAfter(
      await finish(cls, room, [tab]),
      "status-429",
      5500,
      isThink(cls)
    );
  },
  async rl429Transient(cls: Cls) {
    const { room, tab } = await setup(cls, {
      classify: "transient",
      maxRetries: 0,
      script: [
        { kind: "status", status: 429, headers: { "retry-after": "7" } },
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
    return waitedAfter(
      await finish(cls, room, [tab]),
      "status-429",
      7000,
      isThink(cls)
    );
  },
  async rl429SdkRetries(cls: Cls) {
    // default AI SDK maxRetries (2): it retries twice itself, then throws RetryError
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      script: [
        { kind: "status", status: 429, headers: { "retry-after": "1" } },
        { kind: "status", status: 429, headers: { "retry-after": "1" } },
        { kind: "status", status: 429, headers: { "retry-after": "9" } },
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
    return finish(cls, room, [tab]);
  },
  async rl429MidTurn(cls: Cls) {
    // a 429 on the second step of a turn (after a server tool ran)
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      maxRetries: 0,
      script: [
        { kind: "tool", name: "getWeather", args: { city: "Paris" } },
        { kind: "status", status: 429, headers: { "retry-after": "6" } },
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("weather")], { clientTools: CLIENT_TOOLS });
    return waitedAfter(
      await finish(cls, room, [tab]),
      "status-429",
      6000,
      isThink(cls)
    );
  },

  // ── 3. context overflow (Think) ──
  async ovClient(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [TEXT(), TEXT(), { kind: "overflow" }, TEXT(8)]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    const id = tab.request(rid("req"), [user("three")]);
    await tab.done(id, 30000).catch(() => {});
    return finish(cls, room, [tab]);
  },
  async ovSave(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [TEXT(), TEXT(), { kind: "overflow" }, TEXT(8)]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    const r = await ctl(cls, room, "probeSave", "three");
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async ovChat(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [TEXT(), TEXT(), { kind: "overflow" }, TEXT(8)]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    const r = await ctl(cls, room, "probeRpcChat", "three", {});
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async ovContinueLast(cls: Cls) {
    // second reply stopped mid-text, then continueLastTurn overflows
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [
        TEXT(),
        { kind: "text", tokens: 40, delayMs: 60 },
        { kind: "overflow" },
        TEXT(8)
      ]
    });
    const a = tab.request(rid("req"), [user("one")]);
    await tab.done(a, 20000);
    const b = tab.request(rid("req"), [user("two")]);
    await tab.waitFor(
      (f: Frame) => isResp(f) && f.id === b && f.body?.includes("w3 "),
      20000,
      "w3"
    );
    tab.send({ type: MT.CANCEL, id: b });
    await tab.done(b, 20000);
    const r = await ctl(cls, room, "probeContinue");
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async ovContinuation(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [
        TEXT(),
        { kind: "tool", name: "getUserLocation", textBefore: 1 },
        { kind: "overflow" },
        TEXT(8)
      ]
    });
    const a = tab.request(rid("req"), [user("one")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.done(a, 20000);
    const b = tab.request(rid("req"), [user("where")], {
      clientTools: CLIENT_TOOLS
    });
    const input = await waitToolInput(tab, "getUserLocation");
    await tab.done(b, 20000);
    tab.send(toolResult(input.toolCallId, "getUserLocation"));
    return finish(cls, room, [tab]);
  },
  async ovRecoveryRetry(cls: Cls) {
    // the turn stalls before any part, recovery retries, the retry overflows
    const { room, tab } = await setup(cls, {
      overflow: true,
      stallMs: 3000,
      script: [
        TEXT(),
        TEXT(),
        { kind: "text", tokens: 10, stallAfter: 0 },
        { kind: "overflow" },
        TEXT(8)
      ]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    tab.request(rid("req"), [user("three")]);
    return finish(cls, room, [tab]);
  },
  async ovRecoveryContinue(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      stallMs: 3000,
      script: [TEXT(), TEXT(), STALL(4), { kind: "overflow" }, TEXT(8)]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    tab.request(rid("req"), [user("three")]);
    return finish(cls, room, [tab]);
  },
  async ovUnrecoverableClient(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [TEXT(), TEXT()]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    await ctl(cls, room, "probeSetConfig", {
      overflow: true,
      overflowOverChars: 10
    });
    const id = tab.request(rid("req"), [user("three")]);
    await tab.done(id, 30000).catch(() => {});
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async ovUnrecoverableChat(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [TEXT(), TEXT()]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    await ctl(cls, room, "probeSetConfig", {
      overflow: true,
      overflowOverChars: 10
    });
    const r = await ctl(cls, room, "probeRpcChat", "three", {});
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async ovUnrecoverableSave(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [TEXT(), TEXT()]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    await ctl(cls, room, "probeSetConfig", {
      overflow: true,
      overflowOverChars: 10
    });
    const r = await ctl(cls, room, "probeSave", "three");
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async ovUnrecoverableContinuation(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [
        TEXT(),
        { kind: "tool", name: "getUserLocation", textBefore: 1 },
        { kind: "overflow" },
        { kind: "overflow" },
        { kind: "overflow" }
      ]
    });
    const a = tab.request(rid("req"), [user("one")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.done(a, 20000);
    const b = tab.request(rid("req"), [user("where")], {
      clientTools: CLIENT_TOOLS
    });
    const input = await waitToolInput(tab, "getUserLocation");
    await tab.done(b, 20000);
    tab.send(toolResult(input.toolCallId, "getUserLocation"));
    return finish(cls, room, [tab]);
  },

  async ovUnrecoverableRecovery(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      stallMs: 3000,
      script: [
        TEXT(),
        TEXT(),
        STALL(4),
        { kind: "overflow" },
        { kind: "overflow" },
        { kind: "overflow" },
        { kind: "overflow" }
      ]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    tab.request(rid("req"), [user("three")]);
    return finish(cls, room, [tab]);
  },
  async ovUnrecoverableContinueLast(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      script: [
        TEXT(),
        { kind: "text", tokens: 40, delayMs: 60 },
        { kind: "overflow" },
        { kind: "overflow" },
        { kind: "overflow" }
      ]
    });
    const a = tab.request(rid("req"), [user("one")]);
    await tab.done(a, 20000);
    const b = tab.request(rid("req"), [user("two")]);
    await tab.waitFor(
      (f: Frame) => isResp(f) && f.id === b && f.body?.includes("w3 "),
      20000,
      "w3"
    );
    tab.send({ type: MT.CANCEL, id: b });
    await tab.done(b, 20000);
    const r = await ctl(cls, room, "probeContinue");
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },
  async ovStopDuringCompaction(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      compactionDelayMs: 5000,
      script: [TEXT(), TEXT(), { kind: "overflow" }, TEXT(8)]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    const id = tab.request(rid("req"), [user("three")]);
    // Stop while the compaction runs (it is held for 5 s).
    await until(cls, room, (s) => hasNote(s, "compaction"), "compaction start");
    tab.send({ type: MT.CANCEL, id });
    await tab.done(id, 20000).catch(() => {});
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async ovStopDuringCompactionChat(cls: Cls) {
    const { room, tab } = await setup(cls, {
      overflow: true,
      compactionDelayMs: 5000,
      script: [TEXT(), TEXT(), { kind: "overflow" }, TEXT(8)]
    });
    for (const q of ["one", "two"]) {
      const i = tab.request(rid("req"), [user(q)]);
      await tab.done(i, 20000);
    }
    const r = await ctl(cls, room, "probeRpcChat", "three", {
      stopOnCompaction: true
    });
    return finish(cls, room, [tab], { returned: r.value ?? r.error });
  },

  // ── 4. recovery fault paths ──
  async recThrows(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      throwInOnChatRecovery: true,
      script: [STALL(5), TEXT(8)]
    });
    tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
    const run = faultMade(
      await finish(cls, room, [tab], {}, { maxMs: 60000 }),
      "threwInOnChatRecovery"
    );
    // A recovery whose hook throws is given up, not run again.
    if (events(run.state, "chat:recovery:exhausted") !== 1)
      run.checks.push("the recovery did not end exhausted");
    return run;
  },
  async recBudget(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 2500,
      maxAttempts: 2,
      script: [STALL(3), STALL(3), STALL(3), STALL(3), STALL(3), STALL(3)]
    });
    tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
    return finish(cls, room, [tab], {}, { maxMs: 60000 });
  },
  async recBudgetNoProgress(cls: Cls) {
    // every attempt stalls before any text: no progress at all
    const { room, tab } = await setup(cls, {
      stallMs: 2500,
      maxAttempts: 2,
      script: [
        STALL(3),
        ...Array.from({ length: 8 }, () => ({
          kind: "text",
          tokens: 10,
          stallAfter: 0
        }))
      ]
    });
    tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
    return finish(cls, room, [tab], {}, { maxMs: 60000 });
  },
  async recStopOwnId(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(3), { kind: "text", tokens: 60, delayMs: 80 }, TEXT(8)]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    // wait for a text chunk of the recovered turn
    const f = await tab.waitFor(
      inAttempt(tab, 1, '"text-delta"'),
      30000,
      "recovered text"
    );
    // Stop mid-reply: once the recovered turn is a few chunks in.
    await tab.waitFor(inAttempt(tab, 1, "w5 "), 30000, "recovered w5");
    tab.send({ type: MT.CANCEL, id: f.id });
    const run = await finish(cls, room, [tab], {
      reqId: id.slice(0, 14),
      recoveredId: f.id?.slice(0, 14)
    });
    return endedAs(run, f.id, "aborted");
  },
  async recStopOrigDuringStream(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(3), { kind: "text", tokens: 60, delayMs: 80 }, TEXT(8)]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    const f = await tab.waitFor(
      inAttempt(tab, 1, '"text-delta"'),
      30000,
      "recovered text"
    );
    await tab.waitFor(inAttempt(tab, 1, "w5 "), 30000, "recovered w5");
    tab.send({ type: MT.CANCEL, id });
    // Stopping the original request stops the recovered turn that carries it.
    const run = await finish(cls, room, [tab], {
      reqId: id.slice(0, 14),
      recoveredId: f.id?.slice(0, 14)
    });
    return endedAs(run, f.id, "aborted");
  },
  async recStopDuringBackoff(cls: Cls) {
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      maxRetries: 0,
      stallMs: 3000,
      script: [
        { kind: "status", status: 429, headers: { "retry-after": "10" } },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    // Stop inside the 10 s backoff the 429 asked for.
    await untilEvent(cls, room, "chat:recovery:scheduled");
    tab.send({ type: MT.CANCEL, id });
    // The stop closes the incident at once; stay quiet past the 10 s the
    // backoff asked for, so a retry that ignored the stop is seen.
    return finish(
      cls,
      room,
      [tab],
      { reqId: id.slice(0, 14) },
      { quietMs: 12_000 }
    );
  },
  // #3241: a request sent while a recovery waits out its backoff is answered after the recovered reply.
  async recNewDuringBackoff(cls: Cls) {
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      maxRetries: 0,
      stallMs: 3000,
      script: [
        { kind: "status", status: 429, headers: { "retry-after": "10" } },
        TEXT(8),
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("first question")], {
      clientTools: CLIENT_TOOLS
    });
    // Think waits out the 429's 10 s backoff; AIChatAgent ends the request.
    if (isThink(cls)) await untilEvent(cls, room, "chat:recovery:scheduled");
    else await tab.done(id, 20000);
    const id2 = tab.request(rid("req"), [user("second question")], {
      clientTools: CLIENT_TOOLS
    });
    const run = await finish(cls, room, [tab], {
      reqId: id.slice(0, 14),
      reqId2: id2.slice(0, 14)
    });
    // Think answers the recovered request before the one sent during its
    // backoff. AIChatAgent ended the first with an error.
    return roles(run, isThink(cls) ? "uaua" : "uua");
  },
  // Upgrade probes (D2): a recovery is live when the caller deploys a new version about 6 s after the start.
  async recStopDuringBackoffStall(cls: Cls) {
    // AIChatAgent has no backoff for stalls; a second stall inside a recovery
    // is chained. Stop by the original id just after the first stall.
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(3), { kind: "text", tokens: 60, delayMs: 80 }]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.waitFor(
      (x: Frame) => isResp(x) && x.id === id && x.body?.includes("w3 "),
      20000,
      "w3"
    );
    // Stop by the original id once the watchdog has called the stall.
    await untilEvent(cls, room, "chat:recovery:detected");
    tab.send({ type: MT.CANCEL, id });
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async recStopDuringStableWait(cls: Cls) {
    // stall with a client call pending: the attempt waits for stable state
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      stableTimeoutMs: 15000,
      script: [
        {
          kind: "tool",
          name: "getUserLocation",
          textBefore: 2,
          stallAfterTool: true
        },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("where am I")], {
      clientTools: CLIENT_TOOLS
    });
    await waitToolInput(tab, "getUserLocation");
    // The attempt is scheduled and then waits for the client's answer; no
    // event marks the wait itself.
    await untilEvent(cls, room, "chat:recovery:scheduled");
    tab.send({ type: MT.CANCEL, id });
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async recStopDuringStableWaitThenAnswer(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      stableTimeoutMs: 15000,
      script: [
        {
          kind: "tool",
          name: "getUserLocation",
          textBefore: 2,
          stallAfterTool: true
        },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("where am I")], {
      clientTools: CLIENT_TOOLS
    });
    const input = await waitToolInput(tab, "getUserLocation");
    // The attempt is scheduled and then waits for the client's answer; no
    // event marks the wait itself.
    await untilEvent(cls, room, "chat:recovery:scheduled");
    tab.send({ type: MT.CANCEL, id });
    // Answer after the stop has ended the request.
    await tab.waitFor(
      (f) =>
        isResp(f) &&
        f.id === id &&
        f.done === true &&
        f.outcome !== "recovering",
      20000,
      "stopped"
    );
    tab.send(toolResult(input.toolCallId, "getUserLocation"));
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },

  // ── verification round: new recovery rules ──
  async vTransientRunsAgain(cls: Cls) {
    return transientRunsAgain(cls);
  },
  // The same platform error as a failed SQL query wraps it (#1730).
  async vTransientSqlWrapped(cls: Cls) {
    return transientRunsAgain(cls, "sql-wrapped");
  },
  // An error the platform flags `retryable`, whatever its message.
  async vTransientRetryableFlag(cls: Cls) {
    return transientRunsAgain(cls, "retryable");
  },

  async vTransientThenStopOrig(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(3), { kind: "transient" }, TEXT(8)]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    // Stop once the attempt has thrown its transient error. The stop races
    // the attempt's re-run, so either may end the request: the rules every
    // scenario is held to (one end, nothing left open) are the check.
    await until(
      cls,
      room,
      (s) => hasNote(s, "threwTransient"),
      "transient thrown"
    );
    tab.send({ type: MT.CANCEL, id });
    return finish(
      cls,
      room,
      [tab],
      { reqId: id.slice(0, 14) },
      { maxMs: 90000 }
    );
  },
  async vResetDuringRecoveredTurn(cls: Cls) {
    // a reset cuts off the recovery attempt's own turn: the Task redelivers schedule 1 and the wake schedules again
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [
        STALL(3),
        { kind: "text", tokens: 40, delayMs: 80 },
        TEXT(8),
        TEXT(8),
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.waitFor(inAttempt(tab, 1, "w5 "), 30000, "recovered text");
    await ctl(cls, room, "probeAbort");
    tab.close();
    const tab2 = await openTab(cls, room);
    tab2.send({ type: MT.RESUME_REQUEST });
    // The request the reset cut off is still answered.
    // Recovery's next turn is the script's TEXT(8).
    return answered(
      restarted(await finish(cls, room, [tab2], {}, { maxMs: 120000 })),
      "w8"
    );
  },
  async vResetDuringBackoff(cls: Cls) {
    // Think: a 429 schedules a recovery with a 10 s backoff; a reset during the wait, then a second interruption detected on restart
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      maxRetries: 0,
      stallMs: 3000,
      script: [
        { kind: "tool", name: "getWeather", args: { city: "Paris" } },
        { kind: "status", status: 429, headers: { "retry-after": "10" } },
        TEXT(8),
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("weather")], {
      clientTools: CLIENT_TOOLS
    });
    // Reset inside Think's 10 s backoff; AIChatAgent ends the request first.
    if (isThink(cls)) await untilEvent(cls, room, "chat:recovery:scheduled");
    else await tab.done(id, 20000);
    await ctl(cls, room, "probeAbort");
    tab.close();
    const tab2 = await openTab(cls, room);
    tab2.send({ type: MT.RESUME_REQUEST });
    // The request the reset cut off is still answered.
    // Think retries after its backoff; AIChatAgent ends the turn on the 429.
    return answered(
      restarted(await finish(cls, room, [tab2], {}, { maxMs: 120000 })),
      isThink(cls) ? "w8" : undefined
    );
  },
  async vDeclineInAttempt(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      declineFromCall: 2,
      script: [STALL(3), STALL(3), TEXT(8)]
    });
    tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
    return finish(cls, room, [tab]);
  },
  async vStopR1DuringSecondWait(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      stableTimeoutMs: 15000,
      script: [
        STALL(3),
        {
          kind: "tool",
          name: "getUserLocation",
          textBefore: 1,
          stallAfterTool: true
        },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    const f = await tab.waitFor(
      inAttempt(tab, 1, "tool-input-available"),
      30000,
      "R1 tool"
    );
    // R1 stalls too, and the next attempt waits on the client's answer.
    await untilEvent(cls, room, "chat:recovery:attempt", 2);
    tab.send({ type: MT.CANCEL, id: f.id });
    return finish(cls, room, [tab], {
      reqId: id.slice(0, 14),
      r1: f.id?.slice(0, 14)
    });
  },
  async vStopR2Own(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(3), STALL(3), { kind: "text", tokens: 60, delayMs: 80 }]
    });
    tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.waitFor(inAttempt(tab, 1, '"text-delta"'), 30000, "R1");
    const r2 = await tab.waitFor(
      inAttempt(tab, 2, '"text-delta"'),
      30000,
      "R2"
    );
    await tab.waitFor(inAttempt(tab, 2, "w3 "), 30000, "R2 w3");
    tab.send({ type: MT.CANCEL, id: r2.id });
    return endedAs(
      await finish(cls, room, [tab], { r2: r2.id?.slice(0, 14) }),
      r2.id,
      "aborted"
    );
  },
  async vStopR1DuringR2(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(3), STALL(3), { kind: "text", tokens: 60, delayMs: 80 }]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    const r1 = await tab.waitFor(
      inAttempt(tab, 1, '"text-delta"'),
      30000,
      "R1"
    );
    await tab.waitFor(inAttempt(tab, 2, '"text-delta"'), 30000, "R2");
    await tab.waitFor(inAttempt(tab, 2, "w3 "), 30000, "R2 w3");
    // Where a recovery keeps the request's id, R1's id is the request's: the
    // stop is one of the request, and R2 ends aborted with it.
    tab.send({ type: MT.CANCEL, id: r1.id });
    const run = await finish(cls, room, [tab], { r1: r1.id?.slice(0, 14) });
    return r1.id === id ? endedAs(run, id, "aborted") : run;
  },
  async vStopOrigDuringR2(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      script: [STALL(3), STALL(3), { kind: "text", tokens: 60, delayMs: 80 }]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.waitFor(inAttempt(tab, 1, '"text-delta"'), 30000, "R1");
    await tab.waitFor(inAttempt(tab, 2, '"text-delta"'), 30000, "R2");
    await tab.waitFor(inAttempt(tab, 2, "w3 "), 30000, "R2 w3");
    tab.send({ type: MT.CANCEL, id });
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async vStopR1DuringBackoff(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 3000,
      classify: "rate_limit",
      maxRetries: 0,
      script: [
        STALL(3),
        { kind: "status", status: 429, headers: { "retry-after": "10" } },
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    const f = await tab.waitFor(inAttempt(tab, 1), 30000, "R1 frame");
    // R1's model call got the 429: stop R1 inside its backoff.
    await untilEvent(cls, room, "chat:recovery:scheduled", 2);
    tab.send({ type: MT.CANCEL, id: f.id });
    // As above: quiet past the 10 s backoff.
    return finish(
      cls,
      room,
      [tab],
      { r1: f.id?.slice(0, 14) },
      { quietMs: 12_000 }
    );
  },

  // ── 5. D32, D21, connection-less continuation ──
  async d32StopWaitingContinuation(cls: Cls) {
    const { room, tab } = await setup(cls, {
      script: [
        {
          kind: "tool",
          name: "getUserLocation",
          textBefore: 2,
          textAfter: 40,
          delayMs: 60
        },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("where")], {
      clientTools: CLIENT_TOOLS
    });
    const input = await waitToolInput(tab, "getUserLocation");
    tab.send(toolResult(input.toolCallId, "getUserLocation"));
    // Stop while the step still streams its text after the call, so the
    // continuation is waiting.
    await tab.waitFor(chunkOf(id, "a3 "), 20000, "a3");
    tab.send({ type: MT.CANCEL, id });
    await tab.done(id, 20000).catch(() => {});
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async d32ResultAfterStop(cls: Cls) {
    const { room, tab } = await setup(cls, {
      script: [
        {
          kind: "tool",
          name: "getUserLocation",
          textBefore: 2,
          textAfter: 40,
          delayMs: 60
        },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("where")], {
      clientTools: CLIENT_TOOLS
    });
    const input = await waitToolInput(tab, "getUserLocation");
    await tab.waitFor(chunkOf(id, "a3 "), 20000, "a3");
    tab.send({ type: MT.CANCEL, id });
    await tab.done(id, 20000);
    tab.send(toolResult(input.toolCallId, "getUserLocation"));
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async d21AbortAllNoSignal(cls: Cls) {
    const { room, tab } = await setup(cls, {
      abortAllInOnChatMessageMs: 300,
      passSignal: false,
      script: [{ kind: "text", tokens: 40, delayMs: 60 }]
    });
    const id = tab.request(rid("req"), [user("hello")]);
    await tab.done(id, 20000).catch(() => {});
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async d21AbortAllSignal(cls: Cls) {
    const { room, tab } = await setup(cls, {
      abortAllInOnChatMessageMs: 300,
      script: [{ kind: "text", tokens: 40, delayMs: 60 }]
    });
    const id = tab.request(rid("req"), [user("hello")]);
    await tab.done(id, 20000).catch(() => {});
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async d21AbortAllRpcDuring(cls: Cls) {
    // abortAllRequests() over RPC while the stream runs (not inside onChatMessage)
    const { room, tab } = await setup(cls, {
      passSignal: false,
      script: [{ kind: "text", tokens: 40, delayMs: 60 }]
    });
    const id = tab.request(rid("req"), [user("hello")]);
    await tab.waitFor(
      (f: Frame) => isResp(f) && f.id === id && f.body?.includes("w3 "),
      20000,
      "w3"
    );
    await ctl(cls, room, "probeAbortAll");
    await tab.done(id, 20000).catch(() => {});
    return finish(cls, room, [tab], { reqId: id.slice(0, 14) });
  },
  async approveRpc(cls: Cls) {
    const { room, tab } = await setup(cls, {
      script: [
        { kind: "tool", name: "pauseAction", args: { message: "hi" } },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("pause please")]);
    await tab.done(id, 20000);
    const pending = await untilPending(cls, room);
    const execId = firstExecutionId(pending);
    tab.close();
    const approved = execId
      ? await ctl(cls, room, "probeApprove", execId)
      : { ok: false, error: "no pending" };
    return approvedRan(
      await finish(cls, room, [tab], {
        pending: pending.value ?? pending.error,
        approved: approved.value ?? approved.error
      }),
      approved,
      "completed"
    );
  },
  async approveRpcStop(cls: Cls) {
    // approve over RPC, then abortAllRequests while the connection-less continuation streams
    const { room, tab } = await setup(cls, {
      script: [
        { kind: "tool", name: "pauseAction", args: { message: "hi" } },
        TEXT(3),
        { kind: "text", tokens: 60, delayMs: 80 },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("pause please")]);
    await tab.done(id, 20000);
    const pending = await untilPending(cls, room);
    const execId = firstExecutionId(pending);
    // No tab: the approved action continues without a connection.
    tab.close();
    const approvedP = execId
      ? ctl(cls, room, "probeApprove", execId)
      : Promise.resolve<CtlResult>({ ok: false, error: "no pending" });
    // Stop while the continuation streams its slow reply (script step 2).
    await until(
      cls,
      room,
      (s) => s.calls.some((c) => c.idx === 2),
      "the slow reply"
    );
    await ctl(cls, room, "probeAbortAll");
    const approved = await approvedP;
    return approvedRan(
      await finish(cls, room, [tab], {
        approved: approved.value ?? approved.error
      }),
      approved,
      "aborted"
    );
  },
  // A request is retried after a 429 and waits out its backoff; the object
  // is reset inside that wait, so the run now waits to be woken. A returning
  // tab stops it: the tab and the app each hear one end, `aborted`, and the
  // model is not called again. (The release ended neither.)
  async stopWaitingRunAfterReset(cls: Cls) {
    const { room, tab } = await setup(cls, {
      classify: "rate_limit",
      maxRetries: 0,
      script: [
        { kind: "status", status: 429, headers: { "retry-after": "10" } },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    await untilEvent(cls, room, "chat:recovery:scheduled");
    await ctl(cls, room, "probeAbort");
    tab.close();
    const tab2 = await openTab(cls, room);
    await until(cls, room, (s) => s.starts >= 2, "the restart");
    tab2.send({ type: MT.RESUME_REQUEST });
    tab2.send({ type: MT.CANCEL, id });
    // Quiet past the 10 s the backoff asked for: a retry that ignored the
    // stop would call the model.
    return stoppedOnce(
      restarted(
        await finish(
          cls,
          room,
          [tab2],
          { reqId: id.slice(0, 14) },
          {
            quietMs: 12_000
          }
        )
      ),
      id,
      1
    );
  },
  // A reply is cut off by a reset mid-stream; a returning tab stops the
  // request as it reconnects: one end, `aborted`, to the tab and to the app.
  async stopAtReconnectAfterReset(cls: Cls) {
    const { room, tab } = await setup(cls, {
      // The recovered attempt streams for seconds too, so the stop reaches
      // the agent while a reply is still being written.
      script: [
        { kind: "text", tokens: 80, delayMs: 100 },
        { kind: "text", tokens: 80, delayMs: 100 },
        { kind: "text", tokens: 80, delayMs: 100 }
      ]
    });
    const id = tab.request(rid("req"), [user("hello")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.waitFor(
      (f: Frame) => isResp(f) && f.id === id && f.body?.includes("w3 "),
      20000,
      "w3"
    );
    await ctl(cls, room, "probeAbort");
    tab.close();
    const tab2 = await openTab(cls, room);
    tab2.send({ type: MT.RESUME_REQUEST });
    tab2.send({ type: MT.CANCEL, id });
    return stoppedOnce(
      restarted(
        await finish(
          cls,
          room,
          [tab2],
          { reqId: id.slice(0, 14) },
          {
            maxMs: 60000
          }
        )
      ),
      id
    );
  },
  // A long reply streams; a second tab connects and is sent the replay; the
  // first tab clears the chat while that replay is going out. Each tab is
  // told the request ended once, both get the clear, and nothing is stored.
  // (The release sent the second tab two or three ends.)
  async clearDuringReplay(cls: Cls) {
    const { room, tab } = await setup(cls, {
      stallMs: 600_000,
      // A sub-agent streams faster to its tab: a longer reply keeps it
      // streaming when the second tab arrives.
      script: [
        { kind: "text", tokens: cls.startsWith("f") ? 9000 : 2000, delayMs: 4 },
        TEXT(8)
      ]
    });
    const id = tab.request(rid("req"), [user("a very long reply")], {
      clientTools: CLIENT_TOOLS
    });
    const chunks = (t: Tab) =>
      t.frames.filter((f) => isResp(f) && f.id === id && f.done !== true)
        .length;
    // Enough of the reply for a replay worth interrupting. A sub-agent's
    // tab is sent a fast reply several times slower than a root's (600 to
    // 2,000 chunks in 20 s against 4,900, on the release too), so it waits
    // for fewer.
    const enough = cls.startsWith("f") ? 400 : 1500;
    const streamed = Date.now() + 30_000;
    while (chunks(tab) < enough && Date.now() < streamed) await sleep(25);
    const tab2 = await openTab(cls, room);
    tab2.send({ type: MT.RESUME_REQUEST });
    await sleep(5);
    const streamedBeforeTheClear = chunks(tab);
    const endedBeforeTheClear = tab.frames.some(
      (f) => isResp(f) && f.id === id && f.done === true
    );
    tab.send({ type: MT.CLEAR });
    // The second tab can run far behind the server while the first one is
    // sent thousands of chunks (seen 20 s behind in a sub-agent): the verdict
    // waits until it has been sent the clear, and the request's end if it
    // was sent any of the request. Only then is "no end" a finding.
    const drained = () => {
      const got = tab2.frames;
      const sentAny = got.some((f) => isResp(f) && f.id === id);
      const ended = got.some(
        (f) => isResp(f) && f.id === id && f.done === true
      );
      return got.some((f) => f.type === MT.CLEAR) && (!sentAny || ended);
    };
    const drainBy = Date.now() + 120_000;
    while (!drained() && Date.now() < drainBy) await sleep(100);
    const run = await finish(cls, room, [tab, tab2], {
      streamedBeforeTheClear,
      secondTabDrained: drained()
    });
    if (streamedBeforeTheClear < enough || endedBeforeTheClear) {
      run.checks.push(
        `the clear did not land mid-reply: ${streamedBeforeTheClear} chunks streamed, ended ${endedBeforeTheClear}`
      );
    }
    const ends = (frames: Frame[]) =>
      frames.filter((f) => isResp(f) && f.id === id && f.done === true).length;
    const first = run.tabs[0]?.frames ?? [];
    const second = run.tabs[1]?.frames ?? [];
    if (ends(first) !== 1) {
      run.checks.push(
        `the clearing tab was sent ${ends(first)} ends for ${id}`
      );
    }
    // A tab that was sent any of the request is told its end once, no more.
    const sentAny = second.some((f) => isResp(f) && f.id === id);
    // Whether this run did interrupt a replay: the rule above is for a tab
    // that was sent some of the request, and a run where the clear won the
    // race to the second tab proves less. Recorded, so runs can be counted.
    run.extra.replayInterrupted = sentAny;
    if (sentAny ? ends(second) !== 1 : ends(second) > 1) {
      run.checks.push(
        `the second tab was sent ${ends(second)} ends for ${id} (sent some of it: ${sentAny})`
      );
    }
    // (AIChatAgent does not send the clear back to the tab that sent it.)
    if (!second.some((f) => f.type === MT.CLEAR)) {
      run.checks.push("the second tab was not sent the clear");
    }
    if (run.state.messages.length !== 0) {
      run.checks.push(
        `${run.state.messages.length} message(s) stored after the clear`
      );
    }
    return run;
  },
  // One streaming turn is reset six times, each as soon as its recovery has
  // started the reply again: more interruptions than the recovery budget
  // allows. The turn is given up as `interrupted_attempts_exceeded`, the app
  // is told once, with an error, and nothing is left running.
  async resetsPastTheBudget(cls: Cls) {
    const { room, tab } = await setup(cls, {
      script: Array.from({ length: 12 }, () => ({
        kind: "text",
        tokens: 600,
        delayMs: 100
      }))
    });
    const id = tab.request(rid("req"), [user("a long reply")], {
      clientTools: CLIENT_TOOLS
    });
    await tab.waitFor(
      (f: Frame) => isResp(f) && f.id === id && f.body?.includes("w3 "),
      20000,
      "w3"
    );
    tab.close();
    const exhausted = (s: ProbeState) =>
      events(s, "chat:recovery:exhausted") > 0;
    let resets = 0;
    for (; resets < 6; resets++) {
      await ctl(cls, room, "probeAbort");
      // The read wakes the object; its recovery starts the reply again (or
      // gives the turn up). So this does not answer who wakes a sub-agent
      // left alone after several resets (PROBES P32's open question).
      const modelCalls = resets + 1;
      const next = await until(
        cls,
        room,
        (s) =>
          exhausted(s) ||
          s.calls.filter((c) => c.step !== undefined).length > modelCalls,
        `the attempt after reset ${resets + 1}`,
        60_000
      );
      if (exhausted(next)) {
        resets++;
        break;
      }
    }
    const run = await finish(cls, room, [], { resets }, { maxMs: 120000 });
    const given = run.state.events.filter(
      (e) => e.type === "chat:recovery:exhausted"
    );
    if (
      given.length !== 1 ||
      given[0].reason !== "interrupted_attempts_exceeded"
    ) {
      run.checks.push(
        `the turn was not given up once as interrupted_attempts_exceeded: ${JSON.stringify(given.map((e) => e.reason))} after ${resets} resets`
      );
    }
    const told = run.state.responses.map((r) => r.status);
    if (told.length !== 1 || told[0] !== "error") {
      run.checks.push(
        `the app's response hook ran ${JSON.stringify(told)}, not once with an error`
      );
    }
    return run;
  },
  // An approved action is cut off by a reset two seconds into its six, and
  // the app stops offering it before the retry. The call is settled as an
  // error that says so, and nothing stays pending. (The release left the
  // call "awaiting human approval" with nothing to approve, for good.)
  async approvedActionWithdrawnAfterReset(cls: Cls) {
    const script = [
      { kind: "tool", name: "pauseLong", args: { message: "hi" } },
      TEXT(8),
      TEXT(8),
      TEXT(8)
    ];
    const { room, tab } = await setup(cls, { script });
    const id = tab.request(rid("req"), [user("pause please")]);
    await tab.done(id, 20000);
    const pending = await untilPending(cls, room);
    const execId = firstExecutionId(pending);
    // Not awaited: the reset cuts the approval's own call.
    const approvedP = execId
      ? ctl(cls, room, "probeApprove", execId).catch((e): CtlResult => ({
          ok: false,
          error: String(e)
        }))
      : Promise.resolve<CtlResult>({ ok: false, error: "no pending" });
    await until(cls, room, (s) => hasNote(s, "longStart"), "the action runs");
    // The new config starts its script again: the turns after the reset
    // only write text.
    await ctl(cls, room, "probeSetConfig", {
      script: [TEXT(8), TEXT(8), TEXT(8)],
      hideActions: true
    });
    await ctl(cls, room, "probeAbort");
    tab.close();
    await approvedP;
    const tab2 = await openTab(cls, room);
    await until(cls, room, (s) => s.starts >= 2, "the restart");
    const run = restarted(
      await finish(cls, room, [tab2], {}, { maxMs: 90000 })
    );
    if (!execId) run.checks.push("the pause did not park");
    const calls = run.state.messages
      .flatMap((m) => m.parts)
      .filter((part) => part.type === "tool-pauseLong") as Array<{
      state?: string;
      output?: { status?: string; error?: string };
    }>;
    // The call's outcome is the action's error result.
    if (
      calls.length !== 1 ||
      calls[0].state !== "output-available" ||
      calls[0].output?.status !== "error" ||
      !calls[0].output.error?.includes("no longer registered")
    ) {
      run.checks.push(
        `the withdrawn call is not settled as an error that says so: ${JSON.stringify(calls).slice(0, 240)}`
      );
    }
    const left = await pendingCount(cls, room);
    if (left !== 0) run.checks.push(`${left} approval(s) still pending`);
    if (run.state.notes.filter((n) => "longEnd" in n).length !== 0) {
      run.checks.push("the withdrawn action ran to its end");
    }
    return run;
  },
  // A durable pause older than `actionPendingApprovalTtlMs` is gone after a
  // restart.
  async pauseTtlExpired(cls: Cls) {
    return pauseAfterRestart(cls, 3000, 0);
  },
  // One younger than it is still there to approve.
  async pauseTtlKept(cls: Cls) {
    return pauseAfterRestart(cls, 60_000, 1);
  },
  // A pause is approved while the step after it still streams, and the
  // object is reset the moment the approval is taken (the approval's own
  // call has not returned). A later turn is still answered, and the paused
  // call holds the action's outcome.
  async approveRaceReset(cls: Cls) {
    const { room, tab } = await setup(cls, {
      script: [
        { kind: "tool", name: "pauseAction", args: { message: "hi" } },
        { kind: "text", tokens: 60, delayMs: 100 },
        TEXT(8),
        TEXT(8),
        TEXT(8)
      ]
    });
    tab.request(rid("req"), [user("pause please")]);
    const pending = await untilPending(cls, room);
    const execId = firstExecutionId(pending);
    // Not awaited: the reset races the approval's return.
    const approvedP = execId
      ? ctl(cls, room, "probeApprove", execId).catch((e): CtlResult => ({
          ok: false,
          error: String(e)
        }))
      : Promise.resolve<CtlResult>({ ok: false, error: "no pending" });
    const taken = Date.now() + 30_000;
    let pendingAtReset = await pendingCount(cls, room);
    while (pendingAtReset !== 0 && Date.now() < taken) {
      await sleep(50);
      pendingAtReset = await pendingCount(cls, room);
    }
    await ctl(cls, room, "probeAbort");
    tab.close();
    await approvedP;
    const tab2 = await openTab(cls, room);
    await until(cls, room, (s) => s.starts >= 2, "the restart");
    const later = tab2.request(rid("req"), [user("what is the status?")]);
    const answeredLater = await tab2
      .done(later, 60_000)
      .then(() => true)
      .catch(() => false);
    const run = restarted(
      await finish(cls, room, [tab2], { answeredLater }, { maxMs: 120000 })
    );
    if (!execId) run.checks.push("the pause did not park");
    if (pendingAtReset !== 0) {
      run.checks.push(
        `the approval was not taken before the reset (${pendingAtReset} pending): no race`
      );
    }
    if (!answeredLater) {
      run.checks.push("the turn after the reset was not answered in 60 s");
    }
    const paused = run.state.messages
      .flatMap((m) => m.parts)
      .filter((part) => part.type === "tool-pauseAction") as Array<{
      state?: string;
      output?: unknown;
    }>;
    if (
      paused.length !== 1 ||
      paused[0].state !== "output-available" ||
      !JSON.stringify(paused[0].output ?? "").includes("paused-exec")
    ) {
      run.checks.push(
        `the paused call does not hold the action's outcome: ${JSON.stringify(paused).slice(0, 200)}`
      );
    }
    const left = await pendingCount(cls, room);
    if (left !== 0) run.checks.push(`${left} approval(s) still pending`);
    return run;
  }
};

/**
 * A stalled reply is recovered, and the recovery attempt's model call
 * throws a platform transient in `shape`: the attempt is run again and
 * answers.
 */
async function transientRunsAgain(
  cls: Cls,
  shape?: "sql-wrapped" | "retryable"
): Promise<Run> {
  const { room, tab } = await setup(cls, {
    stallMs: 3000,
    script: [STALL(3), { kind: "transient", ...(shape && { shape }) }, TEXT(8)]
  });
  tab.request(rid("req"), [user("hello")], { clientTools: CLIENT_TOOLS });
  return answered(
    faultMade(
      await finish(cls, room, [tab], {}, { maxMs: 90000 }),
      "threwTransient"
    ),
    "w8"
  );
}

/** How many approvals the room lists as pending, or the read's error. */
async function pendingCount(cls: Cls, room: string): Promise<number | string> {
  const r = await ctl(cls, room, "probePending");
  return Array.isArray(r.value)
    ? r.value.length
    : JSON.stringify(r.value ?? r.error).slice(0, 120);
}

/**
 * A durable pause parks with `actionPendingApprovalTtlMs` set to `ttlMs`;
 * five seconds later the object is reset. After the restart `left`
 * approvals are pending: none when the pause outlived its TTL, the one
 * when it did not.
 */
async function pauseAfterRestart(
  cls: Cls,
  ttlMs: number,
  left: number
): Promise<Run> {
  const { room, tab } = await setup(cls, {
    pauseTtlMs: ttlMs,
    script: [
      { kind: "tool", name: "pauseAction", args: { message: "hi" } },
      TEXT(8)
    ]
  });
  const id = tab.request(rid("req"), [user("pause please")]);
  await tab.done(id, 20000);
  const parked = await untilPending(cls, room);
  // The pause's age is what is measured: it has to pass in real time.
  await sleep(5000);
  await ctl(cls, room, "probeAbort");
  tab.close();
  // A tab wakes the object again; its start sweeps what is past its TTL.
  const tab2 = await openTab(cls, room);
  await until(cls, room, (s) => s.starts >= 2, "the restart");
  let after = await pendingCount(cls, room);
  const deadline = Date.now() + 30_000;
  while (after !== left && Date.now() < deadline) {
    await sleep(500);
    after = await pendingCount(cls, room);
  }
  const run = restarted(
    await finish(cls, room, [tab2], {
      parked: Array.isArray(parked.value) ? parked.value.length : parked.error,
      after
    })
  );
  if (!Array.isArray(parked.value) || parked.value.length !== 1) {
    run.checks.push(`the pause did not park: ${JSON.stringify(parked)}`);
  }
  if (after !== left) {
    run.checks.push(
      `after the restart ${after} approval(s) are pending, not ${left} (TTL ${ttlMs} ms)`
    );
  }
  return run;
}

/**
 * A stop the agent received before the reply ended ends it `aborted`: the
 * stopping tab hears one end for request `id`, and the app's response hook
 * runs once, both `aborted`. The order is read on the server: when the stop
 * reached the agent (the probe notes it) and when the model's last call
 * ended. A stop that reached the agent after the reply had ended is not a
 * failure: the tab hears the reply's own end. No end at all always is.
 * With `modelCalls`, the model was called that many times and no more.
 */
function stoppedOnce(run: Run, id: string, modelCalls?: number): Run {
  const ends = (run.tabs[0]?.frames ?? []).filter(
    (f) =>
      isResp(f) && f.id === id && f.done === true && f.outcome !== "recovering"
  );
  const told = run.state.responses.map((r) => r.status);
  const stop = run.state.notes.find((n) => n.stopReceived === id) as
    | { at: number }
    | undefined;
  const replyEnded = run.state.calls.filter((c) => c.end === "done").at(-1);
  run.extra.stopOrder = {
    stopReceivedAt: stop?.at ?? null,
    replyEndedAt: replyEnded?.at ?? null
  };
  if (ends.length !== 1) {
    run.checks.push(
      `the stopping tab heard ${ends.length} end(s) for ${id}: ${JSON.stringify(ends.map((f) => f.outcome ?? "done"))}`
    );
  }
  if (!stop) {
    run.checks.push(`the stop for ${id} never reached the agent`);
    return run;
  }
  const afterTheEnd = replyEnded !== undefined && replyEnded.at <= stop.at;
  if (!afterTheEnd) {
    if (ends[0]?.outcome !== "aborted") {
      run.checks.push(
        `a stop received before the reply ended did not abort it: the tab heard ${JSON.stringify(ends.map((f) => f.outcome ?? "done"))}`
      );
    }
    if (told.length !== 1 || told[0] !== "aborted") {
      run.checks.push(
        `a stop received before the reply ended: the app's response hook ran ${JSON.stringify(told)}, not once aborted`
      );
    }
  } else if (told.length !== 1 || told[0] === "aborted") {
    // The reply had ended: its own end stands, and the app is told once.
    run.checks.push(
      `a stop received after the reply ended: the app's response hook ran ${JSON.stringify(told)}, not once with the reply's own outcome`
    );
  }
  if (modelCalls !== undefined) {
    const made = run.state.calls.filter((c) => c.step !== undefined).length;
    if (made !== modelCalls) {
      run.checks.push(`${made} model call(s), not ${modelCalls}`);
    }
  }
  return run;
}

/** Scenarios only one class has the feature for. */
export const THINK_ONLY = new Set(
  Object.keys(SCENARIOS).filter(
    (k) =>
      k.startsWith("ov") ||
      k.startsWith("stallChatRpc") ||
      k.startsWith("approve") ||
      k === "recStopDuringBackoff" ||
      k === "vStopR1DuringBackoff" ||
      k.startsWith("rl429Transient") ||
      // A model call that throws a platform transient is run again on Think;
      // on AIChatAgent it is the turn's error.
      k === "vTransientRunsAgain" ||
      k === "vTransientSqlWrapped" ||
      k === "vTransientRetryableFlag" ||
      k === "vTransientThenStopOrig" ||
      // A 429 is retried after its wait on Think only.
      k === "stopWaitingRunAfterReset" ||
      // Durable pauses are Think's.
      k === "approvedActionWithdrawnAfterReset" ||
      k === "pauseTtlExpired" ||
      k === "pauseTtlKept" ||
      k === "approveRaceReset"
  )
);
export const CHAT_ONLY = new Set(["d21AbortAllNoSignal", "d21AbortAllSignal"]);
