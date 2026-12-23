import type { CodeOutput } from "./shared";
import type { Executor, ResolvedProvider, ConnectorBinding } from "./executor";
import { normalizeCode } from "./normalize";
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
    // The error and the console output share one budget. The error gets at most
    // half, so a huge one (a thrown response body) leaves room for the logs.
    const error = truncateResponse(executeResult.error, {
      maxChars: MAX_MODEL_OUTPUT_CHARS / 2
    });
    const logCtx = executeResult.logs?.length
      ? `\n\nConsole output:\n${truncateResponse(
          executeResult.logs.join("\n"),
          { maxChars: MAX_MODEL_OUTPUT_CHARS - error.length }
        )}`
      : "";
    throw new Error(`Code execution failed: ${error}${logCtx}`);
  }

  return executeResult.logs?.length
    ? { result: executeResult.result, logs: executeResult.logs }
    : { result: executeResult.result };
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
