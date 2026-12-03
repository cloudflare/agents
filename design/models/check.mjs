#!/usr/bin/env node
// Checks every model in this directory with everystate (a TLC-compatible TLA+
// model checker): each real configuration must pass every rule, each variant (one
// guard set FALSE) must break the rule named for it, each recorded run in
// traces/<Model>.<scenario>.jsonl must be a behaviour of its model, and each made-up
// run in traces/negative.<Model>.*.jsonl must not be.
//
//   node check.mjs            every model
//   node check.mjs Admission  one model
//
// Models with their own runner (check-<name>.mjs beside this file) are run after
// the ones listed here.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const here = import.meta.dirname;
const models = {
  ReplyPlacement: {
    constants: { MaxIds: 6, Chunks: 2, MaxOps: 3, MaxResets: 2, MaxClears: 1 },
    rules: [
      "TypeOK",
      "OneReplyOneMessage",
      "NeverOverwritten",
      "NoReplyWithoutQuestion",
      "StreamedIsStored",
      "NothingLost",
      "NoAnswerAfterStored",
      "RegenerateIsSibling"
    ],
    variants: {
      KeepStored: "NeverOverwritten",
      ContinuationExtends: "OneReplyOneMessage",
      RecoverySameMessage: "OneReplyOneMessage",
      CutoverAtomic: "NoAnswerAfterStored",
      HonoursCheckpoint: "NoAnswerAfterStored",
      ClearedWritesNothing: "NoReplyWithoutQuestion",
      TellsStoredId: "StreamedIsStored",
      LogDurable: "NothingLost",
      RegenUnderQuestion: "RegenerateIsSibling"
    }
  },
  DurablePause: {
    constants: {
      Calls: "{1, 2}",
      Callers: "{1, 2}",
      MaxResets: 2,
      MaxMessages: 1
    },
    rules: [
      "TypeOK",
      "AtMostOnce",
      "NothingStuck",
      "ContinuationReadsNew",
      "NoOutcomeLost",
      "ParkedSurvives",
      "RemovedActionNeverRuns"
    ],
    variants: {
      ClaimOnce: "AtMostOnce",
      NoRerunAfterReset: "AtMostOnce",
      ResumesDecision: "NothingStuck",
      DedupeContinuation: "ContinuationReadsNew",
      OwedDurable: "NoOutcomeLost",
      PauseSurvives: "ParkedSurvives",
      SweepKeepsFresh: "ParkedSurvives",
      RemovedRunsNothing: "RemovedActionNeverRuns"
    }
  },
  Admission: {
    constants: { N: 3, MaxResets: 1, MaxCancels: 1 },
    matrix: { Policy: ['"queue"', '"latest"', '"merge"', '"drop"'] },
    rules: [
      "TypeOK",
      "OneOutcome",
      "NoRequestLost",
      "InOrder",
      "NothingRunTwice",
      "FoldedMessagesKept",
      "NoInternalWord"
    ],
    variants: {
      FIFO: "InOrder",
      CancelRemoves: "OneOutcome",
      LaneDurable: "NoRequestLost",
      CompletedNotRerun: "NothingRunTwice",
      FoldsReplaced: "FoldedMessagesKept",
      MapsInternal: "NoInternalWord"
    },
    // the policy each variant is checked under (a rule may need a policy to be reachable)
    variantPolicy: {
      FIFO: '"queue"',
      CancelRemoves: '"queue"',
      LaneDurable: '"queue"',
      CompletedNotRerun: '"queue"',
      FoldsReplaced: '"latest"',
      MapsInternal: '"queue"'
    }
  }
};
const config = (m, off, rules) =>
  [
    "SPECIFICATION Spec",
    "CONSTANTS",
    ...Object.entries(m.constants).map(([k, v]) => `  ${k} = ${v}`),
    ...Object.keys(m.variants).map(
      (g) => `  ${g} = ${g === off ? "FALSE" : "TRUE"}`
    ),
    ...rules.map((r) => `INVARIANT ${r}`)
  ].join("\n") + "\n";
const es = (args) => {
  try {
    return JSON.parse(
      execFileSync("everystate", args, { encoding: "utf8", maxBuffer: 1 << 28 })
    );
  } catch (e) {
    return JSON.parse(e.stdout);
  }
};
let failed = 0;
const say = (ok, text) => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
};
for (const [name, m] of Object.entries(models)) {
  if (process.argv[2] && process.argv[2] !== name) continue;
  const tla = path.join(here, `${name}.tla`),
    cfg = path.join(here, `${name}.cfg`);
  const axis = m.matrix ? Object.entries(m.matrix)[0] : undefined;
  const withAxis = (value) =>
    axis ? { ...m, constants: { ...m.constants, [axis[0]]: value } } : m;
  for (const value of axis ? axis[1] : [undefined]) {
    writeFileSync(cfg, config(withAxis(value), undefined, m.rules));
    const real = es([
      tla,
      "-config",
      cfg,
      "-deadlock",
      "-workers",
      "auto",
      "-json"
    ]);
    say(
      real.status === "ok",
      `${name} (real${axis ? `, ${axis[0]} = ${value}` : ""}): ${real.status}${real.name ? " " + real.name : ""}, ${real.distinct} states`
    );
  }
  for (const [guard, rule] of Object.entries(m.variants)) {
    const v = path.join(mkdtempSync(path.join(tmpdir(), "models-")), "v.cfg");
    writeFileSync(
      v,
      config(withAxis(m.variantPolicy?.[guard] ?? axis?.[1][0]), guard, [rule])
    );
    const res = es([
      tla,
      "-config",
      v,
      "-deadlock",
      "-workers",
      "auto",
      "-json"
    ]);
    say(
      res.status === "invariant" && res.name === rule,
      `${name} without ${guard}: ${res.status === "invariant" ? `breaks ${res.name} in ${res.trace?.length} steps` : res.status} (must break ${rule})`
    );
  }
  if (axis)
    writeFileSync(cfg, config(withAxis(axis[1][0]), undefined, m.rules));
  for (const file of readdirSync(path.join(here, "traces"))
    .filter(
      (f) =>
        f.endsWith(".jsonl") &&
        f.replace(/^negative\./, "").startsWith(name + ".")
    )
    .sort()) {
    // A trace named after a policy (Admission.latest.jsonl) is checked under that policy.
    const scenario = file.replace(/^negative\./, "").split(".")[1];
    if (axis)
      writeFileSync(
        cfg,
        config(
          withAxis(
            axis[1].includes(`"${scenario}"`) ? `"${scenario}"` : axis[1][0]
          ),
          undefined,
          m.rules
        )
      );
    const res = es([
      "conform",
      "-trace",
      path.join(here, "traces", file),
      "-config",
      cfg,
      "-hidden",
      "8",
      "-json",
      tla
    ]);
    const want = file.startsWith("negative.") ? "mismatch" : "conforms";
    say(res.status === want, `conform ${file}: ${res.status}`);
  }
}
for (const runner of readdirSync(here)
  .filter((f) => /^check-.+\.mjs$/.test(f))
  .sort()) {
  const run = spawnSync(
    "node",
    [path.join(here, runner), ...process.argv.slice(2)],
    { stdio: "inherit" }
  );
  if (run.status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
