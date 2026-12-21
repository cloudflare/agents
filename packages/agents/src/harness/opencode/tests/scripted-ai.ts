/**
 * A scripted Workers AI binding: answers chat completions in OpenAI's
 * streaming format, derived from the transcript alone, so a run replayed
 * after an eviction gets the same answer.
 *
 * - `fail` answers with a 400.
 * - `hold` calls the `hold` hook first, which a test uses to gate the run.
 * - `tool` calls the `shout` tool with `{ text: "hi" }`, then answers
 *   `tool said: <its output>`.
 * - `namespaces` answers `namespaces: <names>`, the Code Mode namespaces
 *   the request offers the model, in the order OpenCode lists them.
 * - anything else is echoed back as `echo: <prompt>`.
 *
 * OpenCode's restart notice is not a prompt: the script answers the user
 * message before it, as a model continuing the turn would.
 *
 * OpenCode's title requests (the ones without tools) answer `title`.
 */
export type ScriptedAI = {
  readonly binding: Ai;
  /** Models the binding was called with, in order. */
  readonly calls: string[];
};

function sse(text: string): Response {
  return new Response(chunks(text), {
    headers: { "content-type": "text/event-stream" }
  });
}

function chunks(text: string): string {
  return stream([
    { choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
    {
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }
  ]);
}

function stream(events: readonly unknown[]): string {
  return [...events.map((event) => JSON.stringify(event)), "[DONE]"]
    .map((data) => `data: ${data}\n\n`)
    .join("");
}

/** One call to the tool `name`, in OpenAI's streaming format. */
function toolCall(name: string, args: unknown): Response {
  const body = stream([
    {
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name, arguments: JSON.stringify(args) }
              }
            ]
          }
        }
      ]
    },
    {
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }
  ]);
  return new Response(body, {
    headers: { "content-type": "text/event-stream" }
  });
}

/** The last message's text, if it is a tool result. */
function toolResult(input: Record<string, unknown>): string | undefined {
  const messages: unknown[] = Array.isArray(input.messages)
    ? input.messages
    : [];
  const last = messages.at(-1);
  return typeof last === "object" &&
    last !== null &&
    "role" in last &&
    last.role === "tool" &&
    "content" in last
    ? textOf(last.content)
    : undefined;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) =>
      typeof part === "object" &&
      part !== null &&
      "text" in part &&
      typeof part.text === "string"
        ? part.text
        : ""
    )
    .join("");
}

/** OpenCode's note to the model when it resumes a turn after a restart. */
const RESTART_NOTICE = "The server restarted";

/** The last thing the user said, skipping OpenCode's restart notice. */
function lastUserText(input: Record<string, unknown>): string {
  const messages: unknown[] = Array.isArray(input.messages)
    ? input.messages
    : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (
      typeof message === "object" &&
      message !== null &&
      "role" in message &&
      message.role === "user" &&
      "content" in message
    ) {
      const text = textOf(message.content);
      if (!text.startsWith(RESTART_NOTICE)) return text;
    }
  }
  return "";
}

/**
 * The Code Mode namespaces a request offers, from OpenCode's catalog lines:
 * `- automation // …` (OpenCode 2.6.0 and later) or
 * `- automation (5 tools, 2 shown) // …` (earlier releases).
 */
function namespaces(input: Record<string, unknown>): string[] {
  const matches = JSON.stringify(input).matchAll(
    /(?:^|\\n)- ([A-Za-z_][\w-]*)(?: \(\d+ tools?\b[^)]*\))? \/\/ /g
  );
  return [...new Set([...matches].map((match) => match[1]))];
}

export function scriptedAI(
  hold: (signal: AbortSignal | undefined) => Promise<void> = async () => {}
): ScriptedAI {
  const calls: string[] = [];
  const binding = {
    aiGatewayLogId: null,
    async run(
      model: string,
      input: Record<string, unknown>,
      options?: { signal?: AbortSignal }
    ) {
      calls.push(model);
      // OpenCode's title requests carry no tools; answer them at once.
      if (input.stream !== true || !Array.isArray(input.tools)) {
        if (input.stream === true) return sse("title");
        return Response.json({
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "title" }
            }
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        });
      }
      const prompt = lastUserText(input);
      if (prompt === "fail") {
        return Response.json(
          { errors: [{ message: "scripted failure" }] },
          { status: 400 }
        );
      }
      if (prompt === "namespaces") {
        return sse(`namespaces: ${namespaces(input).join(", ")}`);
      }
      if (prompt === "hold") await hold(options?.signal);
      if (prompt === "tool") {
        const result = toolResult(input);
        return result === undefined
          ? toolCall("shout", { text: "hi" })
          : sse(`tool said: ${result}`);
      }
      return sse(`echo: ${prompt}`);
    }
  };
  // SAFETY: the fixture implements only `run`, the one method
  // agents/models/ai-sdk calls on the Workers AI path.
  return { binding: binding as unknown as Ai, calls };
}
