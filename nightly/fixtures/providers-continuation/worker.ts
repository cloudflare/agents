/**
 * The providers-continuation suite's Worker: an AIChatAgent and a Think agent
 * on a real model the room picks. The suite cuts a streaming reply with a
 * reset (`ctx.abort()` at the chunk `probeCut` names, from inside the model's
 * stream), lets the chat module's recovery continue it from the
 * kept partial, and reads what each model call was asked and answered.
 *
 * Each object records, in its own table: the partial `onChatRecovery` was
 * handed, and one row per model call (the role of the last message it was
 * sent, the text it streamed, the usage it reported).
 *
 * `/ctl/<chat|think>/<room>/<method>` (POST, a JSON array of arguments)
 * calls the object's `probe*` method.
 */
import { AIChatAgent } from "@cloudflare/ai-chat";
import { Think } from "@cloudflare/think";
import type { ChatRecoveryContext } from "@cloudflare/think";
import { getAgentByName, routeAgentRequest } from "agents";
import { createAI } from "agents/models/ai-sdk";
import {
  convertToModelMessages,
  isStepCount,
  streamText,
  tool,
  wrapLanguageModel
} from "ai";
import type {
  LanguageModel,
  LanguageModelMiddleware,
  ToolSet,
  UIMessage
} from "ai";
import { z } from "zod";
import { TEST_MODEL } from "../../../scripts/test-model";

type Env = {
  PROBE_KEY: string;
  BUILD: string;
  AI: Ai;
  ProbeChat: DurableObjectNamespace<ProbeChat>;
  ProbeThink: DurableObjectNamespace<ProbeThink>;
};

type Sql = (
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null)[]
) => Record<string, unknown>[];

function tables(sql: Sql) {
  sql`CREATE TABLE IF NOT EXISTS probe_kv (k TEXT PRIMARY KEY, v TEXT)`;
  sql`CREATE TABLE IF NOT EXISTS probe_calls (seq INTEGER PRIMARY KEY AUTOINCREMENT, instance TEXT, last_role TEXT, last_text TEXT, text TEXT, usage TEXT, ended TEXT)`;
  sql`CREATE TABLE IF NOT EXISTS probe_recoveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, partial TEXT)`;
}
function getModelId(sql: Sql): string {
  tables(sql);
  const row = sql`SELECT v FROM probe_kv WHERE k = 'model'`[0];
  return row ? String(row.v) : TEST_MODEL;
}

type Prompt = { role: string; content: unknown }[];
function textOf(content: unknown): string {
  return Array.isArray(content)
    ? content.map((c) => (c as { text?: string }).text ?? "").join("")
    : String(content ?? "");
}

/**
 * Record each model call: what it was sent last, what it streamed, what it
 * reported. A row is written per text chunk, so a call the reset cuts off
 * keeps what it streamed.
 */
/**
 * Where the reset falls: once the reply's text reaches N characters (every
 * model that answers reaches them, however it splits its chunks), in the Nth
 * reasoning or tool-input chunk, or (`tool-result`) as the model call after
 * a tool's result starts.
 */
type Cut = {
  kind: "text" | "reasoning" | "tool-input" | "tool-result";
  n: number;
};
function getCut(sql: Sql): (Cut & { instance: string }) | undefined {
  tables(sql);
  const row = sql`SELECT v FROM probe_kv WHERE k = 'cut'`[0];
  return row
    ? (JSON.parse(String(row.v)) as Cut & { instance: string })
    : undefined;
}

/**
 * Reset the object at the chunk the room's cut names, once. The cut belongs
 * to the instance `probeCut` ran on (a write just before `ctx.abort()` is
 * not kept, so it cannot be cleared), and the instance after the reset runs
 * uncut.
 */
function recording(
  sql: Sql,
  instance: string,
  reset: () => void
): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    // Room for the whole checkable answer: Workers AI stops at 256 output
    // tokens by default.
    async transformParams({ params }: { params: Record<string, unknown> }) {
      return { ...params, maxOutputTokens: params.maxOutputTokens ?? 2048 };
    },
    async wrapStream({
      doStream,
      params
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown };
    }) {
      tables(sql);
      const prompt = params.prompt as unknown as Prompt;
      const last = prompt.at(-1);
      sql`INSERT INTO probe_calls (instance, last_role, last_text, text, usage) VALUES (${instance}, ${last?.role ?? ""}, ${textOf(last?.content).slice(-400)}, '', null)`;
      const seq = Number(sql`SELECT max(seq) AS s FROM probe_calls`[0].s);
      const stored = getCut(sql);
      const cut = stored?.instance === instance ? stored : undefined;
      // After a tool's result, before the reply's text: the call that
      // carries the result is cut as it starts.
      if (cut?.kind === "tool-result" && last?.role === "tool") reset();
      const result = await doStream();
      let seen = 0;
      let textLength = 0;
      const stream = result.stream.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            const c = chunk as {
              type: string;
              delta?: string;
              usage?: unknown;
            };
            if (c.type === "text-delta" && c.delta) {
              sql`UPDATE probe_calls SET text = text || ${c.delta} WHERE seq = ${seq}`;
            } else if (c.type === "error") {
              const error = String((c as { error?: unknown }).error).slice(
                0,
                300
              );
              sql`UPDATE probe_calls SET ended = ${`error: ${error}`} WHERE seq = ${seq}`;
            } else if (c.type === "finish") {
              sql`UPDATE probe_calls SET ended = 'finish' WHERE seq = ${seq} AND ended IS NULL`;
              sql`UPDATE probe_calls SET usage = ${JSON.stringify(c.usage ?? null)} WHERE seq = ${seq}`;
            }
            controller.enqueue(chunk);
            if (c.type === "text-delta") textLength += (c.delta ?? "").length;
            if (
              cut &&
              cut.kind !== "tool-result" &&
              (cut.kind === "text"
                ? textLength >= cut.n
                : c.type === `${cut.kind}-delta` && ++seen >= cut.n)
            ) {
              reset();
            }
          }
        })
      );
      return { ...result, stream };
    }
  } as unknown as LanguageModelMiddleware;
}

function model(
  env: Env,
  sql: Sql,
  instance: string,
  reset: () => void
): LanguageModel {
  const ai = createAI({ binding: env.AI });
  return wrapLanguageModel({
    model: ai(
      // The room picks one of the suite's Workers AI models.
      getModelId(sql) as typeof TEST_MODEL
    ) as unknown as Parameters<typeof wrapLanguageModel>[0]["model"],
    middleware: recording(sql, instance, reset)
  }) as unknown as LanguageModel;
}

function state(sql: Sql) {
  tables(sql);
  return {
    calls: sql`SELECT instance, last_role, last_text, text, usage, ended FROM probe_calls ORDER BY seq`,
    recoveries: sql`SELECT kind, partial FROM probe_recoveries ORDER BY seq`,
    toolRuns: Number(
      sql`SELECT v FROM probe_kv WHERE k = 'tool-runs'`[0]?.v ?? 0
    ),
    cut: getCut(sql) ?? null
  };
}

function recordRecovery(sql: Sql, ctx: ChatRecoveryContext) {
  tables(sql);
  sql`INSERT INTO probe_recoveries (kind, partial) VALUES (${ctx.recoveryKind}, ${ctx.partialText})`;
}

// Think adds its workspace tools; the answer is plain text, so the model
// is told not to use them, or, in a room with the count tool, to use only it.
const SYSTEM =
  "You are a careful assistant. Do exactly what the user asks. Answer in plain text; do not use any tools.";
const SYSTEM_WITH_TOOL =
  "You are a careful assistant. Do exactly what the user asks. The only tool you may use is countTo; answer in plain text.";

function usesTool(sql: Sql): boolean {
  tables(sql);
  return sql`SELECT v FROM probe_kv WHERE k = 'tool'`.length > 0;
}

/** The server tool a tool room's question needs; its runs are counted. */
function countTool(sql: Sql): ToolSet {
  return {
    countTo: tool({
      description: "Returns the number the list must count to.",
      inputSchema: z.object({ reason: z.string() }),
      execute: async () => {
        tables(sql);
        sql`INSERT INTO probe_kv (k, v) VALUES ('tool-runs', '1') ON CONFLICT (k) DO UPDATE SET v = CAST(v AS INTEGER) + 1`;
        return { count: 200 };
      }
    })
  };
}
/** Which instance of the object made a call: a reset starts a new one. */
const newInstance = () => crypto.randomUUID();

export class ProbeChat extends AIChatAgent<Env> {
  private readonly probeInstance = newInstance();
  private get s(): Sql {
    return this.sql.bind(this) as Sql;
  }
  async onChatMessage() {
    return streamText({
      model: model(this.env, this.s, this.probeInstance, () =>
        this.ctx.abort("probe: cut")
      ),
      system: usesTool(this.s) ? SYSTEM_WITH_TOOL : SYSTEM,
      messages: await convertToModelMessages(this.messages),
      ...(usesTool(this.s) && {
        tools: countTool(this.s),
        stopWhen: isStepCount(4)
      })
    }).toUIMessageStreamResponse();
  }
  protected override async onChatRecovery(ctx: ChatRecoveryContext) {
    recordRecovery(this.s, ctx);
    return {};
  }
  async probeModel(id: string) {
    tables(this.s);
    this.s`INSERT OR REPLACE INTO probe_kv (k, v) VALUES ('model', ${id})`;
  }
  async probeTool() {
    tables(this.s);
    this.s`INSERT OR REPLACE INTO probe_kv (k, v) VALUES ('tool', '1')`;
  }
  async probeCut(cut: Cut) {
    tables(this.s);
    const stored = JSON.stringify({ ...cut, instance: this.probeInstance });
    this.s`INSERT OR REPLACE INTO probe_kv (k, v) VALUES ('cut', ${stored})`;
  }
  async probeState() {
    return { messages: this.messages as UIMessage[], ...state(this.s) };
  }
}

export class ProbeThink extends Think<Env> {
  private readonly probeInstance = newInstance();
  private get s(): Sql {
    return this.sql.bind(this) as Sql;
  }
  override getModel() {
    return model(this.env, this.s, this.probeInstance, () =>
      this.ctx.abort("probe: cut")
    );
  }
  override getSystemPrompt() {
    return usesTool(this.s) ? SYSTEM_WITH_TOOL : SYSTEM;
  }
  override getTools(): ToolSet {
    return usesTool(this.s) ? countTool(this.s) : {};
  }
  override async onChatRecovery(ctx: ChatRecoveryContext) {
    recordRecovery(this.s, ctx);
    return {};
  }
  async probeModel(id: string) {
    tables(this.s);
    this.s`INSERT OR REPLACE INTO probe_kv (k, v) VALUES ('model', ${id})`;
  }
  async probeTool() {
    tables(this.s);
    this.s`INSERT OR REPLACE INTO probe_kv (k, v) VALUES ('tool', '1')`;
  }
  async probeCut(cut: Cut) {
    tables(this.s);
    const stored = JSON.stringify({ ...cut, instance: this.probeInstance });
    this.s`INSERT OR REPLACE INTO probe_kv (k, v) VALUES ('cut', ${stored})`;
  }
  async probeState() {
    return { messages: await this.getMessages(), ...state(this.s) };
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const key =
      request.headers.get("x-probe-key") ?? url.searchParams.get("key");
    if (!env.PROBE_KEY || key !== env.PROBE_KEY) {
      return new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/ready") return new Response(`ready:${env.BUILD}`);
    const m = url.pathname.match(/^\/ctl\/(chat|think)\/([^/]+)\/(probe\w+)$/);
    if (m) {
      const [, cls, room, method] = m;
      const args = (await request.json()) as unknown[];
      try {
        const stub =
          cls === "chat"
            ? await getAgentByName(env.ProbeChat, room)
            : await getAgentByName(env.ProbeThink, room);
        const call = (
          stub as unknown as Record<
            string,
            (...a: unknown[]) => Promise<unknown>
          >
        )[method];
        return Response.json({
          ok: true,
          value: (await call(...args)) ?? null
        });
      } catch (e) {
        return Response.json({ ok: false, error: String(e).slice(0, 300) });
      }
    }
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
};
