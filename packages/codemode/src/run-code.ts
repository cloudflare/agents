import type { CodeOutput } from "./shared";
import type { Executor, ResolvedProvider, ConnectorBinding } from "./executor";
import { normalizeCode, withoutWrapperToken } from "./normalize";
import {
  MAX_MODEL_OUTPUT_CHARS,
  truncateResponse,
  truncateResult
} from "./truncate";

export async function runCode({
  code,
  executor,
  providers,
  connectors
}: {
  code: string;
  executor: Executor;
  providers: ResolvedProvider[];
  connectors?: ConnectorBinding[];
}): Promise<CodeOutput> {
  const executeResult = await executor.execute(
    normalizeCode(code),
    providers,
    connectors?.length ? { connectors } : undefined
  );

  if (executeResult.error !== undefined) {
    throw new Error(
      failureMessage(
        withoutWrapperToken(executeResult.error, code),
        executeResult.logs?.length ? executeResult.logs.join("\n") : undefined
      )
    );
  }

  return executeResult.logs?.length
    ? { result: executeResult.result, logs: executeResult.logs }
    : { result: executeResult.result };
}

function formatFailure(error: string, logs: string | undefined): string {
  const logCtx = logs === undefined ? "" : `\n\nConsole output:\n${logs}`;
  return `Code execution failed: ${error}${logCtx}`;
}

/** Truncate `text` so the result, notice included, is at most `room` chars. */
function fitText(text: string, room: number): string {
  if (text.length <= room) return text;
  // The notice depends only on the input's length: measure it, then make room.
  const notice = truncateResponse(text, { maxChars: 0 }).length;
  return truncateResponse(text, { maxChars: Math.max(0, room - notice) });
}

/**
 * The failure message for the model: the error and the console output share
 * one budget. A message that fits is kept whole. Otherwise the error gets at
 * least half the room, so a huge one (a thrown response body) leaves room for
 * the logs.
 */
function failureMessage(error: string, logs: string | undefined): string {
  const whole = formatFailure(error, logs);
  if (whole.length <= MAX_MODEL_OUTPUT_CHARS) return whole;
  // What is left for the error and the logs once the labels are in.
  const room =
    MAX_MODEL_OUTPUT_CHARS -
    formatFailure("", logs === undefined ? undefined : "").length;
  if (logs === undefined) return formatFailure(fitText(error, room), logs);
  const fittedError = fitText(
    error,
    Math.max(Math.floor(room / 2), room - logs.length)
  );
  return formatFailure(fittedError, fitText(logs, room - fittedError.length));
}

/**
 * `runCode` with its output bounded for the model: `result` and `logs` are
 * truncated structurally to a shared budget, with `--- TRUNCATED ---` markers
 * where content was cut. Small outputs pass through unchanged.
 */
export async function runCodeForModel(
  options: Parameters<typeof runCode>[0]
): Promise<CodeOutput> {
  const output = await runCode(options);
  const bounded = truncateResult(output, {
    maxChars: MAX_MODEL_OUTPUT_CHARS
  }) as CodeOutput;
  // Truncation round-trips through JSON, which drops an `undefined` result;
  // keep the key so the output still matches `{ result, logs? }`.
  return bounded === output ? output : { ...bounded, result: bounded.result };
}
