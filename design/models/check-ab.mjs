#!/usr/bin/env node
// Runs every model's configurations with everystate.
//   node check-ab.mjs            all models
//   node check-ab.mjs ReplyEnd   one model
// A real configuration must hold every rule (or break exactly the rule of an
// OPEN finding named here). A variant removes one guard and must break its
// named rule: it is run with that rule alone, so another rule cannot hide it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const here = import.meta.dirname;

const models = {
  ReplyEnd: {
    rules: [
      "AtMostOneEnd",
      "EveryShownSocketEnds",
      "ChunksInOrderOnce",
      "NothingAfterClear",
      "StopEndsTheStream"
    ],
    real: [
      // The root: the replay's reads are synchronous.
      { cfg: "ReplyEnd.cfg", breaks: [] },
      // A sub-agent, as the code is today: the turn and a clear run between
      // the replay's reads, and a tab mid-replay is left without its end
      // (open; measured on a deployment).
      {
        cfg: "ReplyEndFacet.cfg",
        breaks: ["EveryShownSocketEnds"],
        finding: "a tab mid-replay in a sub-agent is left without an end"
      },
      // The same with the replay looking again when it is done.
      { cfg: "ReplyEndFacetFixed.cfg", breaks: [] }
    ],
    // Each on ReplyEnd.cfg with one guard set FALSE (the last on the
    // sub-agent's fixed configuration).
    variants: {
      GHoldOffered: "ChunksInOrderOnce",
      // Since #3618 a socket is told an end once (GToldOnce), which alone
      // keeps AtMostOneEnd; the two older marks each keep it when that is off.
      "GEndMarksOffered+GToldOnce": "AtMostOneEnd",
      GRelease: "EveryShownSocketEnds",
      GAbortStops: "StopEndsTheStream",
      GOneOffer: "EveryShownSocketEnds",
      "GReplayOnce+GToldOnce": "AtMostOneEnd",
      GWipeTerminals: "NothingAfterClear",
      GClearEndsRetrying: "EveryShownSocketEnds",
      GToldOnce: "AtMostOneEnd",
      GReplayRechecks: ["EveryShownSocketEnds", "ReplyEndFacetFixed.cfg"]
    },
    base: "ReplyEnd.cfg",
    // Recorded runs of the real code (recorders/ReplyEnd.recorder.test.ts),
    // each with the exit status `everystate conform` must give per config:
    // 0 conforms, 12 the run breaks a rule, 20 not a behaviour of the spec.
    traces: {
      "join-mid-stream": { "ReplyEnd.cfg": 0 },
      "end-before-ack": { "ReplyEnd.cfg": 0 },
      "clear-during-retry": { "ReplyEnd.cfg": 0 },
      // A stop while the request waits out its retry, then the late
      // acknowledgement: one end (the finding this model made, fixed in #3618).
      "stop-during-retry-late-ack": { "ReplyEnd.cfg": 0 }
    }
  },
  ChildEvents: {
    rules: ["EveryStoredChunkShownOnce", "ChunksInOrder"],
    real: [
      // The code on main today: a socket accepted after a parent reset is
      // sent live frames before its replay (open; measured on a deployment).
      {
        cfg: "ChildEvents.cfg",
        breaks: ["ChunksInOrder"],
        finding: "chunks out of order after a parent reset"
      },
      // With a socket's events held until its replay is out.
      { cfg: "ChildEventsFixed.cfg", breaks: [] }
    ],
    variants: {
      GNumberByPlace: "EveryStoredChunkShownOnce",
      GHoldUntilReplay: "ChunksInOrder"
    },
    base: "ChildEventsFixed.cfg",
    // recorders/ChildEvents.recorder.test.ts; the run has nine frames, so it
    // is checked against a configuration with room for them.
    traces: { "progress-before-text": { "ChildEventsTrace.cfg": 0 } }
  },
  RecoveryIncident: {
    rules: [
      "DetectedFirstAndOnce",
      "OneEndAndNothingAfter",
      "NoRecoveryLeftOpen",
      "AttemptsWithinBudget",
      "OneResult",
      "HookThrowEndsTheTurn",
      "OneCallbackEnd",
      "InterruptedMeansStreamed"
    ],
    real: [{ cfg: "RecoveryIncident.cfg", breaks: [] }],
    variants: {
      GTerminalOnce: "OneEndAndNothingAfter",
      GStopSaysEnd: "NoRecoveryLeftOpen",
      GReportEndsRecovery: "NoRecoveryLeftOpen",
      GInterruptedBudget: "AttemptsWithinBudget",
      GTransientBudget: "AttemptsWithinBudget",
      GHookThrowGivesUp: "HookThrowEndsTheTurn",
      GDetectedAtFailure: "DetectedFirstAndOnce",
      GOnlyStreamedIsCut: "InterruptedMeansStreamed",
      GSilentAfterInterrupted: "OneCallbackEnd"
    },
    base: "RecoveryIncident.cfg",
    // The recorders log one or two steps of each run; up to six go unlogged between.
    hidden: 6,
    traces: Object.fromEntries(
      [
        "fail-then-recover",
        "stop-in-backoff",
        "hook-declines",
        "hook-throws",
        // What a caller of chat() heard (recorders/RecoveryIncident.callback.recorder.test.ts).
        "callback-interrupted",
        "callback-error",
        "callback-done"
      ].map((name) => [name, { "RecoveryIncident.cfg": 0 }])
    )
  }
};

function run(spec, cfgText) {
  const dir = mkdtempSync(path.join(tmpdir(), "models-"));
  const cfg = path.join(dir, "run.cfg");
  writeFileSync(cfg, cfgText);
  let out;
  try {
    out = execFileSync(
      "everystate",
      [path.join(here, `${spec}.tla`), "-config", cfg, "-workers", "auto"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch (error) {
    out = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  const broken = [...out.matchAll(/Invariant (\w+) is violated/g)].map(
    (m) => m[1]
  );
  const states = out.match(/(\d+) distinct states found/)?.[1];
  const ok = /No error has been found/.test(out);
  if (!ok && broken.length === 0)
    throw new Error(`${spec}: everystate failed\n${out.slice(-1500)}`);
  return { broken, states };
}

/** `cfg` with only `keep` (and TypeOK) as invariants. */
function only(cfgText, keep) {
  const [head, rest] = cfgText.split("INVARIANTS");
  const tail = rest.slice(rest.indexOf("CHECK_DEADLOCK"));
  return `${head}INVARIANTS\n  TypeOK\n${keep.map((r) => `  ${r}\n`).join("")}${tail}`;
}

let failed = 0;
const wanted = process.argv[2];
for (const [name, model] of Object.entries(models)) {
  if (wanted && wanted !== name) continue;
  for (const real of model.real) {
    const text = readFileSync(path.join(here, real.cfg), "utf8");
    // Every rule on its own, so one break cannot hide another.
    const broken = model.rules.filter((rule) =>
      run(name, only(text, [rule])).broken.includes(rule)
    );
    const same = JSON.stringify(broken) === JSON.stringify(real.breaks);
    const { states } =
      real.breaks.length === 0 ? run(name, text) : { states: undefined };
    console.log(
      `${same ? "ok  " : "FAIL"} ${real.cfg}: ${broken.length ? `breaks ${broken.join(", ")}` : `every rule holds (${states} states)`}` +
        (real.finding ? ` [open: ${real.finding}]` : "") +
        (same ? "" : ` (expected: ${real.breaks.join(", ") || "none"})`)
    );
    if (!same) failed++;
  }
  const base = readFileSync(path.join(here, model.base), "utf8");
  for (const [key, spec] of Object.entries(model.variants)) {
    // A variant is a rule, or [rule, the configuration it is built on].
    const [rule, baseText] = Array.isArray(spec)
      ? [spec[0], readFileSync(path.join(here, spec[1]), "utf8")]
      : [spec, base];
    // "A+B": the two guards removed together (each alone is covered by the other).
    const guards = key.split("+");
    const guard = guards.join(" and ");
    let text = baseText;
    for (const g of guards) {
      text = text.replace(
        new RegExp(`${g} = (TRUE|FALSE)`),
        (m, v) => `${g} = ${v === "TRUE" ? "FALSE" : "TRUE"}`
      );
    }
    const { broken } = run(name, only(text, [rule]));
    const ok = broken.includes(rule);
    console.log(
      `${ok ? "ok  " : "FAIL"} ${name} without ${guard}: ${ok ? `breaks ${rule}` : `does NOT break ${rule}`}`
    );
    if (!ok) failed++;
  }
  for (const [trace, expected] of Object.entries(model.traces ?? {})) {
    for (const [cfg, want] of Object.entries(expected)) {
      let status = 0;
      try {
        execFileSync(
          "everystate",
          [
            "conform",
            ...(model.hidden ? ["-hidden", String(model.hidden)] : []),
            "-trace",
            path.join(here, "traces", `${name}-${trace}.jsonl`),
            "-config",
            path.join(here, cfg),
            path.join(here, `${name}.tla`)
          ],
          { stdio: "ignore" }
        );
      } catch (error) {
        status = error.status ?? 1;
      }
      const ok = status === want;
      const says =
        { 0: "conforms", 12: "breaks a rule", 20: "is not a behaviour" }[
          status
        ] ?? `exit ${status}`;
      console.log(
        `${ok ? "ok  " : "FAIL"} trace ${trace} on ${cfg}: ${says}${ok ? "" : ` (expected exit ${want})`}`
      );
      if (!ok) failed++;
    }
  }
}
process.exit(failed ? 1 : 0);
