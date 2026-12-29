/**
 * E2E for issue #1685.
 *
 * `ThinkWorkflow.step.prompt({ output })` must return a schema-shaped object on
 * every provider Think supports. Before the fix, Think streamed the structured
 * turn through the AI SDK `output`/`response_format` path, which Workers AI
 * rejects with `AiError 5023: JSON Schema mode is not supported with stream
 * mode`. The fix runs the structured turn as a full agentic turn that
 * terminates by calling a synthetic `final_answer` tool — plain tool-calling
 * that streams on every provider.
 *
 * It runs on the one test model (`scripts/test-model.ts`), on Workers AI, the
 * provider that originally broke. Other providers are covered by verify's
 * deployed checks, not here: CI holds no provider key.
 */
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import path from "node:path";
import { cfDevServer } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/e2e"),
  port: 18799
});

const AGENT_SLUG = "test-structured-agent";

type StructuredResult = {
  status: string;
  output?: Record<string, unknown> | null;
  error?: string;
};

const GREETING_PROMPT =
  "Return a short, friendly greeting in the `greeting` field.";
// Forces real (workspace) tool use before answering, exercising the multi-step
// toolChoice:"required" path that terminates with the synthetic final-answer
// tool.
const TOOL_PROMPT =
  "Use the write tool to create the file /secret.txt with the exact contents " +
  '"banana". Then use the read tool to read /secret.txt and return its exact ' +
  "contents in the `word` field.";

/** Call a @callable method on the agent via WebSocket RPC. */
async function callAgent(
  room: string,
  method: string,
  args: unknown[] = [],
  timeoutMs = 110_000
): Promise<unknown> {
  const url = `${server.url}/agents/${AGENT_SLUG}/${room}`;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const id = crypto.randomUUID();

    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`RPC call ${method} timed out`));
    }, timeoutMs);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "rpc", id, method, args }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data as string);
        if (msg.type === "rpc" && msg.id === id) {
          clearTimeout(timeout);
          ws.close();
          if (msg.success) resolve(msg.result);
          else reject(new Error(msg.error || "RPC failed"));
        }
      } catch {
        // ignore non-RPC messages
      }
    };

    ws.onerror = (err) => {
      clearTimeout(timeout);
      reject(err);
    };
  });
}

async function runStructuredPrompt(
  mode: "greeting" | "tool" = "greeting"
): Promise<StructuredResult> {
  const room = `e2e-structured-${mode}-${Date.now()}`;
  const prompt = mode === "tool" ? TOOL_PROMPT : GREETING_PROMPT;
  return (await callAgent(room, "runStructuredPrompt", [
    prompt,
    mode
  ])) as StructuredResult;
}

describe("think e2e — step.prompt structured output (#1685)", () => {
  beforeAll(async () => {
    await server.clean();
    await server.start();
  });

  afterAll(() => server.clean());

  it("step.prompt returns a schema-shaped object", async () => {
    const result = await runStructuredPrompt();
    expect(result.error).toBeFalsy();
    expect(result.status).toBe("complete");
    expect(result.output).toBeTruthy();
    const greeting = result.output?.greeting;
    expect(typeof greeting).toBe("string");
    expect((greeting as string).length).toBeGreaterThan(0);
  });

  // Multi-step agentic path: the model must call real (workspace) tools before
  // producing the structured answer via the final-answer tool.
  it("step.prompt runs a tool-using turn then returns structured output", async () => {
    const result = await runStructuredPrompt("tool");
    expect(result.error).toBeFalsy();
    expect(result.status).toBe("complete");
    const word = result.output?.word;
    expect(typeof word).toBe("string");
    expect((word as string).toLowerCase()).toContain("banana");
  });
});
