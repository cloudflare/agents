/**
 * End-to-end check of `experimental_registerOpenTelemetry()` in workerd: runs
 * `fixtures/otel` under `cf dev` and reads the recorded native spans back from
 * Local Explorer. The fixture imports the built package, so build it first.
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cfDevServer } from "../../../../scripts/e2e/cf-dev";

const server = cfDevServer({
  fixtureDir: path.resolve(import.meta.dirname, "../../fixtures/otel"),
  port: 18790
});

type Row = {
  readonly trace_id: string;
  readonly span_id: string;
  readonly parent_id: string | null;
  readonly name: string;
  readonly attributes: Record<string, unknown>;
};

async function query(sql: string): Promise<Row[]> {
  const response = await fetch(
    `${server.url}/cdn-cgi/local/explorer/api/local/observability/query`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql })
    }
  );
  const payload = (await response.json()) as {
    success: boolean;
    result: { columns: string[]; rows: unknown[][] };
  };
  expect(payload.success, JSON.stringify(payload)).toBe(true);
  return payload.result.rows.map((row) => {
    const record = Object.fromEntries(
      payload.result.columns.map((column, i) => [column, row[i]])
    );
    return {
      ...record,
      attributes: JSON.parse(String(record.attributes ?? "{}"))
    } as Row;
  });
}

/** Clears recorded spans, requests `pathname`, and waits for `expected` span names. */
async function trace(pathname: string, expected: readonly string[]) {
  await fetch(
    `${server.url}/cdn-cgi/local/explorer/api/local/observability/clear`,
    {
      method: "POST"
    }
  );
  const response = await fetch(`${server.url}${pathname}`);
  const body = await response.text();
  expect(response.status, body).toBe(200);

  let rows: Row[] = [];
  for (let attempt = 0; attempt < 50; attempt++) {
    rows = await query(
      "select trace_id, span_id, parent_id, name, json(attributes) as attributes from spans order by start_ms"
    );
    const names = new Set(rows.map((row) => row.name));
    if (expected.every((name) => names.has(name))) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const byId = new Map(rows.map((row) => [row.span_id, row]));
  const spans = (name: string) => rows.filter((row) => row.name === name);
  const span = (name: string, filter: (row: Row) => boolean = () => true) => {
    const matches = spans(name).filter(filter);
    expect(
      matches,
      `${name} in ${JSON.stringify(rows.map((r) => r.name))}`
    ).toHaveLength(1);
    return matches[0];
  };
  const parentOf = (row: Row) =>
    row.parent_id === null ? undefined : byId.get(row.parent_id);
  const childrenOf = (row: Row) =>
    rows.filter((candidate) => candidate.parent_id === row.span_id);
  return { body, rows, span, spans, parentOf, childrenOf };
}

beforeAll(async () => {
  await server.clean();
  await server.start();
});

afterAll(() => server.clean());

describe("experimental_registerOpenTelemetry() in workerd", () => {
  it("records plain OTel spans with platform spans nested inside", async () => {
    const { span, parentOf, childrenOf } = await trace("/otel", [
      "user span",
      "manual span",
      "kv_get"
    ]);
    const request = span("GET");
    for (const name of ["user span", "manual span"]) {
      const otelSpan = span(name);
      expect(parentOf(otelSpan)?.span_id).toBe(request.span_id);
      expect(childrenOf(otelSpan).map((child) => child.name)).toEqual([
        "kv_get"
      ]);
    }
  });

  it("records AI SDK v6 experimental_telemetry spans", async () => {
    const { span, parentOf, childrenOf } = await trace("/ai-telemetry/v6", [
      "ai.generateText",
      "ai.generateText.doGenerate"
    ]);
    const top = span("ai.generateText");
    const call = span("ai.generateText.doGenerate");
    expect(parentOf(top)?.name).toBe("GET");
    expect(parentOf(call)?.span_id).toBe(top.span_id);
    expect(childrenOf(call).map((child) => child.name)).toEqual(["kv_get"]);
  });

  it("records AI SDK v7 spans from @ai-sdk/otel", async () => {
    const { span, parentOf, childrenOf } = await trace("/ai-telemetry/v7", [
      "invoke_agent mock-model-id",
      "chat mock-model-id"
    ]);
    const top = span("invoke_agent mock-model-id");
    const call = span("chat mock-model-id");
    expect(parentOf(top)?.name).toBe("GET");
    expect(parentOf(call)?.name).toBe("step 1");
    expect(parentOf(parentOf(call)!)?.span_id).toBe(top.span_id);
    expect(childrenOf(call).map((child) => child.name)).toEqual(["kv_get"]);
  });

  it.each(["v6", "v7"])(
    "nests Agents SDK spans and OTel spans in one tree (AI SDK %s)",
    async (version) => {
      const { span, parentOf, childrenOf } = await trace(
        `/agent-spans/${version}`,
        ["otel outer", "invoke_agent weather-agent", "model work"]
      );
      const outer = span("otel outer");
      const agent = span("invoke_agent weather-agent");
      const work = span("model work");
      expect(parentOf(outer)?.name).toBe("GET");
      expect(parentOf(agent)?.span_id).toBe(outer.span_id);
      expect(parentOf(work)?.name).toMatch(/^chat /);
      expect(parentOf(parentOf(work)!)?.span_id).toBe(agent.span_id);
      expect(childrenOf(work).map((child) => child.name)).toEqual(["kv_get"]);
    }
  );
});
