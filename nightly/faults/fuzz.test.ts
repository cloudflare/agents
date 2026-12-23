// The reset fuzz: one object, four tabs, a seeded random mix of requests
// (each with a fault tag the scripted model acts on), cancels, clears, client
// tool answers (some sent twice, some never), approvals and denials, tab
// reconnects and resets of the object, for a fixed time. Then the room
// settles and the fault suite's invariants, plus the fuzz's own, must hold.
//
// The seed is printed at the start; `FUZZ_SEED=<n>` replays each tab's and
// the resetter's choices (the server's timing, and so what a choice lands
// on, still varies; tool answers are drawn per call id, which the server
// makes up). A red run prints the
// seed, the violations and the last of the driver's trace.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, inject, it } from "vitest";
import { violations } from "./invariants";
import type { Run } from "./scenarios";
import {
  CLIENT_TOOLS,
  MT,
  Tab,
  ctl,
  isResp,
  rid,
  settle,
  transcriptShape,
  user,
  type Cls,
  type Frame
} from "../shared/probe";

const MINUTES = Number(process.env.FUZZ_MINUTES ?? 6);
const TABS = 4;
// A tab tries an open this many times (a real tab keeps trying), and a room
// may see this many failed opens in all. One was seen in about one room in
// thirty before they were counted; the bound is a first guess to be tightened
// once a night's counts are known.
const OPEN_ATTEMPTS = 3;
const REFUSED_OPENS_MOST = 2;
const SEED = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 1e9));
console.log(`fuzz seed ${SEED} (replay with FUZZ_SEED=${SEED})`);

/** xorshift32: the same seed gives the same choices. */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1_000_000) / 1_000_000;
  };
}

/** Fault tags the scripted model acts on, with their weights. */
const TAGS: [string, number][] = [
  ["", 30],
  ["[client]", 18],
  ["[server]", 10],
  ["[approve]", 8],
  ["[midtool]", 10],
  ["[slow]", 12],
  ["[stall]", 6],
  ["[error]", 5],
  ["[cstall]", 5],
  ["[429]", 4],
  ["[overflow]", 3]
];
/** A stable number for a string (FNV-1a), to seed a choice by an id. */
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++)
    h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) % 1_000_000;
}

function pick<T>(r: () => number, weighted: [T, number][]): T {
  const total = weighted.reduce((a, [, w]) => a + w, 0);
  let x = r() * total;
  for (const [v, w] of weighted) if ((x -= w) < 0) return v;
  return weighted[0][0];
}

/** The fuzz's clock: a think time between a person's actions (a timer that must elapse). */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Body = {
  type?: string;
  toolName?: string;
  toolCallId?: string;
  approvalId?: string;
};
const bodyOf = (f: Frame): Body | null => {
  try {
    return JSON.parse(f.body ?? "") as Body;
  } catch {
    return null;
  }
};

const OPEN = new Set([
  "input-streaming",
  "input-available",
  "approval-requested",
  "approval-responded"
]);

async function fuzzRoom(cls: Cls, mode: string, seed: number) {
  // Each actor draws from its own stream, so its choices do not depend on
  // how the others' interleave: a tab's sends, cancels, clears and
  // reconnects, and the resetter's times, replay with the seed. A tool
  // answer's choices come from the seed and the call's id, which the server
  // makes up, so those differ between runs.
  const actor = (n: number) => rng(seed * 7919 + n);
  const room = rid(`fz-${cls}-${mode}`);
  const trace: string[] = [];
  const t0 = Date.now();
  const log = (s: string) =>
    trace.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
  const cfg = {
    stallMs: 2000,
    maxAttempts: 3,
    stableTimeoutMs: 5000,
    concurrency: mode,
    classify: "rate_limit",
    maxRetries: 0,
    overflow: true
  };
  const c = await ctl(cls, room, "probeSetConfig", cfg);
  if (!c.ok) throw new Error(`config: ${c.error}`);

  // Each slot is one person's tab; a reconnect replaces the tab in its slot.
  const slots: Tab[][] = [];
  const sent: { id: string; uid: string; slot: number; tag: string }[] = [];
  const handled = new Set<string>();
  const timers: ReturnType<typeof setTimeout>[] = [];
  let stopped = false;
  const current = (slot: number) => slots[slot].at(-1) as Tab;
  const doneOnSlot = (slot: number, id: string) =>
    slots[slot].some((t) =>
      t.frames.some((f) => isResp(f) && f.id === id && f.done)
    );
  const openIds = (slot: number) =>
    sent
      .filter((q) => q.slot === slot && !doneOnSlot(slot, q.id))
      .slice(-8)
      .map((q) => q.id);

  // A person answers the client tools and approvals their tabs are shown.
  const react = (tab: Tab) =>
    tab.onFrame((f) => {
      if (stopped || !isResp(f)) return;
      const b = bodyOf(f);
      if (!b?.toolCallId) return;
      if (
        b.type === "tool-input-available" &&
        CLIENT_TOOLS.some((t) => t.name === b.toolName)
      ) {
        if (handled.has(b.toolCallId)) return;
        handled.add(b.toolCallId);
        const r = actor(hash(b.toolCallId));
        if (r() < 0.1) return void log(`ignore ${b.toolName}`);
        const frame = {
          type: MT.TOOL_RESULT,
          toolCallId: b.toolCallId,
          toolName: b.toolName,
          output: { city: "Lisbon" },
          autoContinue: true,
          clientTools: CLIENT_TOOLS
        };
        const slot = Math.floor(r() * TABS);
        const twice = r() < 0.15;
        timers.push(
          setTimeout(
            () => {
              if (stopped) return;
              current(slot).send(frame);
              log(`answer ${b.toolName} on ${slot}${twice ? " (twice)" : ""}`);
              if (twice) current((slot + 1) % TABS).send(frame);
            },
            100 + Math.floor(r() * 3000)
          )
        );
      }
      if (b.type === "tool-approval-request") {
        const key = `ap:${b.approvalId ?? b.toolCallId}`;
        if (handled.has(key)) return;
        handled.add(key);
        const r = actor(hash(key));
        if (r() < 0.1) return void log("ignore approval");
        const approved = r() < 0.7;
        const slot = Math.floor(r() * TABS);
        timers.push(
          setTimeout(
            () => {
              if (stopped) return;
              current(slot).send({
                type: MT.TOOL_APPROVAL,
                toolCallId: b.toolCallId,
                approvalId: b.approvalId,
                approved,
                autoContinue: true
              });
              log(`${approved ? "approve" : "deny"} on ${slot}`);
            },
            200 + Math.floor(r() * 2500)
          )
        );
      }
    });

  // A real tab (the hook's socket) tries again when an open fails; the
  // driver gave up at once and lost the room with no word of why. It now
  // tries as a tab does, and every failed open is kept: more than
  // REFUSED_OPENS_MOST of them in a room fails it, so a build that refuses
  // opens cannot pass by being retried.
  const refused: string[] = [];
  const openTab = async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await new Tab(cls, room).open();
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        refused.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${why}`);
        log(`open failed (attempt ${attempt}): ${why}`);
        if (attempt === OPEN_ATTEMPTS) {
          // The room ends here, before its result file is written: leave
          // the failed opens and the trace where a red run's files are kept.
          const dir = path.join(import.meta.dirname, "results");
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            path.join(dir, `fuzz-${room}.json`),
            JSON.stringify({ seed, refused, trace }, null, 2)
          );
          throw new Error(
            `${OPEN_ATTEMPTS} opens in a row failed in room ${room}:\n${refused.join("\n")}\nlast of the trace:\n${trace.slice(-60).join("\n")}`
          );
        }
        await wait(250 * attempt);
      }
    }
  };
  const reopen = async (slot: number) => {
    const tab = await openTab();
    react(tab);
    tab.send({ type: MT.RESUME_REQUEST, requestIds: openIds(slot) });
    slots[slot].push(tab);
    return tab;
  };
  for (let i = 0; i < TABS; i++) {
    const tab = await openTab();
    react(tab);
    slots.push([tab]);
  }

  const deadline = Date.now() + MINUTES * 60_000;
  let submits = 0;
  let resets = 0;
  const person = async (slot: number) => {
    const r = actor(slot + 1);
    while (Date.now() < deadline) {
      // Every step makes the same draws whatever the socket did, so a close
      // the server caused does not shift this tab's later choices.
      const leave = r() < 0.03;
      const think = 300 + Math.floor(r() * 2200);
      const x = r();
      const tag = pick(r, TAGS);
      const which = r();
      let tab = current(slot);
      if (tab.closed || leave) {
        tab.close();
        tab = await reopen(slot);
        log(`reconnect ${slot}`);
      }
      await wait(think);
      if (Date.now() >= deadline || tab.closed) continue;
      if (x < 0.62) {
        const id = rid(`q${slot}`);
        const m = user(`${tag} msg ${submits++}`);
        tab.request(id, [m], { clientTools: CLIENT_TOOLS });
        sent.push({ id, uid: m.id, slot, tag });
        log(`send ${id} ${tag} on ${slot}`);
      } else if (x < 0.8) {
        const mine = sent.filter((q) => q.slot === slot).slice(-3);
        const target = mine[Math.floor(which * mine.length)];
        if (target) {
          tab.send({ type: MT.CANCEL, id: target.id });
          log(`cancel ${target.id} on ${slot}`);
        }
      } else if (x < 0.83) {
        tab.send({ type: MT.CLEAR });
        log(`clear on ${slot}`);
      } else if (x < 0.88) {
        // The last request this tab saw stream that has not ended on it.
        const ended = new Set(
          tab.frames.filter((f) => isResp(f) && f.done).map((f) => f.id)
        );
        const streaming = [...tab.frames]
          .reverse()
          .find((f) => isResp(f) && !f.done && !ended.has(f.id));
        if (streaming?.id) {
          tab.send({ type: MT.CANCEL, id: streaming.id });
          log(`cancel streaming ${streaming.id} on ${slot}`);
        }
      }
    }
  };
  const resetter = async () => {
    const r = actor(100);
    for (;;) {
      await wait(30_000 + Math.floor(r() * 60_000));
      if (Date.now() >= deadline - 20_000) return;
      await ctl(cls, room, "probeAbort");
      resets++;
      log("reset");
    }
  };
  await Promise.all([...slots.map((_, i) => person(i)), resetter()]);

  // Every person comes back once more, so a replayed end can reach them.
  for (let i = 0; i < TABS; i++) if (current(i).closed) await reopen(i);
  stopped = true;
  for (const t of timers) clearTimeout(t);
  log("stop");

  const state = await settle(cls, room, { quietMs: 6000, maxMs: 150_000 });
  const late = await openTab();
  late.send({ type: MT.RESUME_REQUEST });
  const offer = await late
    .waitFor(
      (f) => f.type === MT.RESUME_NONE || f.type === MT.RESUMING,
      15_000,
      "resume reply"
    )
    .catch(() => undefined);
  if (offer?.type === MT.RESUMING)
    await late
      .waitFor(
        (f) =>
          isResp(f) &&
          f.id === offer.id &&
          Boolean(f.done) &&
          f.outcome !== "recovering",
        60_000,
        "the replay to end"
      )
      .catch(() => undefined);
  for (const slot of slots) for (const t of slot) t.close();
  late.close();

  // A request counts as accepted when the server answered it on some tab or
  // stored its message; one a reset cut before it arrived was never sent.
  const msgs = state.messages;
  const stored = new Set(msgs.map((m) => m.id));
  const answered = new Set(
    slots.flat().flatMap((t) => t.frames.filter(isResp).map((f) => f.id))
  );
  const accepted = sent.filter((q) => answered.has(q.id) || stored.has(q.uid));
  // The connections open at the end get the fault suite's per-tab checks:
  // every request they sent ends once, and a hand-off to recovery ends. On a
  // connection a reconnect replaced only "ends once" is checked (below): a
  // tab that comes back is not yet told how the requests it sent before it
  // went away ended (#3330 adds that; then those get checked too).
  const lastTabs = slots.map((slot) => slot.at(-1) as Tab);
  const tabs = lastTabs.map((t) => ({
    sent: t.sent.filter((id) => accepted.some((q) => q.id === id)),
    frames: t.frames
  }));

  // The fuzz's own invariants, from verify's driver.
  const checks: string[] = [];
  for (const t of slots.flat()) {
    if (lastTabs.includes(t)) continue;
    const ends = new Map<string, number>();
    for (const f of t.frames)
      if (isResp(f) && f.done && f.id && f.outcome !== "recovering")
        ends.set(f.id, (ends.get(f.id) ?? 0) + 1);
    for (const [id, n] of ends)
      if (n > 1)
        checks.push(`a replaced connection: request ${id} ended ${n} times`);
  }
  msgs.forEach((m, i) => {
    if (i === msgs.length - 1 || m.role !== "assistant") return;
    for (const p of m.parts as { type: string; state?: string }[])
      if (p.type.startsWith("tool-") && p.state && OPEN.has(p.state))
        checks.push(
          `message ${i}: ${p.type} left ${p.state} and the chat moved past it`
        );
  });
  const numOf = (m: (typeof msgs)[number]) =>
    [
      ...m.parts
        .map((p) => (p.type === "text" ? p.text : ""))
        .join(" ")
        .matchAll(/msg (\d+)/g)
    ].at(-1)?.[1];
  let lastUser: string | undefined;
  const users: string[] = [];
  msgs.forEach((m, i) => {
    if (m.role === "user") {
      lastUser = numOf(m);
      if (lastUser) users.push(lastUser);
      return;
    }
    for (const p of m.parts)
      if (p.type === "text")
        for (const [, tag] of p.text.matchAll(/\[re:(\d+)\]/g))
          if (lastUser !== undefined && tag !== lastUser)
            checks.push(
              `message ${i}: a reply to msg ${tag} after msg ${lastUser}`
            );
  });
  const dupUsers = users.filter((u, i) => users.indexOf(u) !== i);
  if (dupUsers.length)
    checks.push(`user messages stored twice: ${dupUsers.join(", ")}`);
  if (refused.length > REFUSED_OPENS_MOST)
    checks.push(
      `${refused.length} socket opens failed (at most ${REFUSED_OPENS_MOST}): ${refused.join(" | ")}`
    );

  const run: Run = { state, tabs, lateTab: late.frames, extra: {}, checks };
  const bad = violations(run);
  // The whole run, for whoever reads a red one: every request's frames on
  // every connection, the stored transcript's shape and the full trace.
  const dir = path.join(import.meta.dirname, "results");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `fuzz-${room}.json`),
    JSON.stringify(
      {
        seed,
        bad,
        refused,
        trace,
        requests: sent.map((q) => ({
          ...q,
          stored: stored.has(q.uid),
          frames: slots
            .flat()
            .map((t) =>
              t.frames
                .filter((f) => isResp(f) && f.id === q.id)
                .map(
                  (f) =>
                    `${f.done ? `done:${f.outcome ?? ""}` : "chunk"}${f.replay ? ":replay" : ""}`
                )
            )
        })),
        transcript: transcriptShape(msgs),
        // The tab opened after everything settled: what a returning client saw.
        lateTab: late.frames.map((f) => ({
          type: f.type,
          id: f.id,
          done: f.done,
          outcome: f.outcome,
          replay: f.replay
        })),
        events: state.events
      },
      null,
      1
    )
  );
  // Said for a passing room too (vitest drops a passing test's console).
  if (refused.length)
    process.stdout.write(
      `fuzz room ${room}: ${refused.length} failed socket open(s): ${refused.join(" | ")}\n`
    );
  return { room, seed, submits, resets, starts: state.starts, bad, trace };
}

const ROOMS: [Cls, string][] = [
  ["think", "queue"],
  ["think", "latest"],
  ["chat", "queue"],
  ["chat", "latest"]
];

/**
 * A request ended twice on one socket. The release did this (in a six
 * minute run think@0.24.0 ended 38 requests twice and ai-chat@0.12.3 51,
 * most of them on a connection a reconnect then replaced). A request now
 * ends once per socket: any is a failure.
 */
const ENDED_TWICE = /request \S+ ended \d+ times$/;
const ENDED_TWICE_CEILING: Record<string, number> = { think: 0, chat: 0 };
const endedTwice: Record<string, string[]> = { think: [], chat: [] };

/**
 * Room seeds that found a fault once, run every night beside the night's
 * own: `[class, mode, room seed, what it found]`.
 */
const PINNED: [Cls, string, number, string][] = [
  // 4 Dec: AIChatAgent left a client tool call open in the stored chat and
  // moved past it (the held message list, #3877).
  ["chat", "queue", 985727069, "NIGHTLY-FUZZ-1"],
  ["chat", "latest", 985727070, "NIGHTLY-FUZZ-1"]
];

describe.concurrent("reset fuzz", () => {
  const rooms: [Cls, string, number, string][] = [
    ...ROOMS.map(([cls, mode], i): [Cls, string, number, string] => [
      cls,
      mode,
      SEED + i,
      `FUZZ_SEED=${SEED}`
    ]),
    ...PINNED.map(([cls, mode, seed, row]): [Cls, string, number, string] => [
      cls,
      mode,
      seed,
      `pinned, ${row}`
    ])
  ];
  rooms.forEach(([cls, mode, seed, label]) => {
    // The seed is in the name, so a green run shows it too.
    it(`${cls}, ${mode} (${label}, room seed ${seed}): ${MINUTES} min of seeded actions and resets, then every invariant`, async () => {
      process.env.PROBE_URL = inject("probeUrl");
      process.env.PROBE_KEY = inject("probeKey");
      const res = await fuzzRoom(cls, mode, seed);
      expect(res.submits, "the fuzz sent nothing").toBeGreaterThan(0);
      expect(
        res.resets,
        "the fuzz never reset the object"
      ).toBeGreaterThanOrEqual(1);
      // The object restarted after a reset: it started more than once.
      expect(res.starts, "the object never restarted").toBeGreaterThan(1);
      endedTwice[cls].push(
        ...res.bad
          .filter((line) => ENDED_TWICE.test(line))
          .map((line) => `${cls}, ${mode} (room seed ${seed}): ${line}`)
      );
      const bad = res.bad.filter((line) => !ENDED_TWICE.test(line));
      expect(
        bad,
        `seed ${SEED} (room ${res.room}, room seed ${seed}, ${res.submits} requests, ${res.resets} resets)\n${bad.join("\n")}\nlast of the trace:\n${res.trace.slice(-60).join("\n")}`
      ).toEqual([]);
    });
  });
});

// After the rooms: their requests that ended twice, against the release's.
describe("reset fuzz: requests ended twice on one socket", () => {
  for (const [cls, ceiling] of Object.entries(ENDED_TWICE_CEILING)) {
    // The release's count is for six minutes.
    const most = Math.ceil((ceiling * MINUTES) / 6);
    it(`${cls}: no more than the release's ${most} (FUZZ_SEED=${SEED})`, () => {
      const lines = endedTwice[cls];
      console.log(
        `${cls}: ${lines.length} requests ended twice (at most ${most})`
      );
      expect(
        lines.length,
        `${cls}: ${lines.length} requests ended twice, the release ${most}\n${lines.join("\n")}`
      ).toBeLessThanOrEqual(most);
    });
  }
});
