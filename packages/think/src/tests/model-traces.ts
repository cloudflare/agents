import { expect } from "vitest";

/**
 * Compare one recorded run of the real code with the trace the model is
 * checked against, `design/models/traces/<name>.jsonl`: JSON Lines, a state
 * or an action per line. `vitest -u` records it again.
 */
export async function recorded(
  name: string,
  trace: string | readonly unknown[]
): Promise<void> {
  const steps =
    typeof trace === "string" ? (JSON.parse(trace) as unknown[]) : trace;
  const lines = steps.map((step) => JSON.stringify(step)).join("\n");
  await expect(`${lines}\n`).toMatchFileSnapshot(
    `../../../../design/models/traces/${name}.jsonl`
  );
}
