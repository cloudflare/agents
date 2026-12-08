/**
 * `routeAgentRequest()` reads the prefix, binding and name from fixed
 * positions of the pathname, so a check in front of it that reads the same
 * positions agrees with it about which Agent a request reaches. A path with
 * an empty segment in those positions does not match.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { routeAgentRequest, type AgentOptions } from "..";

const OWNER = "path-segments-owner";

function closeWs(res: Response) {
  if (res.webSocket) {
    res.webSocket.accept();
    res.webSocket.close();
  }
}

/**
 * A check in front of the router that reads the raw pathname: nobody may
 * reach the Agent named `OWNER`.
 */
async function guardedFetch(
  path: string,
  init: RequestInit = {},
  options?: AgentOptions<Cloudflare.Env>,
  prefix = "/agents/"
): Promise<Response> {
  const request = new Request(`http://example.com${path}`, init);
  const url = new URL(request.url);
  if (url.pathname.startsWith(prefix)) {
    const offset = prefix.split("/").length - 1;
    const name = url.pathname.split("/")[offset + 1];
    if (name === OWNER) return new Response("Forbidden", { status: 403 });
  }
  return (
    (await routeAgentRequest(request, env, options)) ??
    new Response("Not found", { status: 404 })
  );
}

const websocket = { headers: { Upgrade: "websocket" } };

describe("routeAgentRequest path segments", () => {
  const spellings = [
    `//agents/test-state-agent/${OWNER}/state`,
    `///agents/test-state-agent/${OWNER}/state`,
    `/agents//test-state-agent/${OWNER}/state`,
    `/agents/test-state-agent//${OWNER}/state`,
    `//agents//test-state-agent//${OWNER}/state`,
    `/\\agents/test-state-agent/${OWNER}/state`
  ];

  it.each(spellings)("does not route HTTP %s", async (path) => {
    const res = await guardedFetch(path);
    expect(res.status).toBe(404);
  });

  it.each(spellings)("does not route a WebSocket upgrade %s", async (path) => {
    const res = await guardedFetch(path, websocket);
    expect(res.status).toBe(404);
    expect(res.webSocket).toBeNull();
  });

  it("does not decode percent-encoded slashes into segments", async () => {
    const encodedPrefix = await guardedFetch(
      `/agents%2Ftest-state-agent/${OWNER}/state`
    );
    expect(encodedPrefix.status).toBe(404);

    // The guard and the router both read `test-state-agent%2F...` as the
    // binding, which does not exist.
    const encodedBinding = await guardedFetch(
      `/agents/test-state-agent%2F${OWNER}/state`
    );
    expect(encodedBinding.status).toBe(400);
  });

  it("denies the owner path through the guard", async () => {
    const http = await guardedFetch(`/agents/test-state-agent/${OWNER}/state`);
    expect(http.status).toBe(403);

    const ws = await guardedFetch(`/agents/test-state-agent/${OWNER}`, {
      ...websocket
    });
    expect(ws.status).toBe(403);
  });

  it("routes ordinary paths as before", async () => {
    const http = await guardedFetch("/agents/test-state-agent/someone/state");
    expect(http.status).toBe(200);
    expect(await http.json()).toHaveProperty("state");

    const trailingSlash = await routeAgentRequest(
      new Request("http://example.com/agents/test-state-agent/someone/"),
      env,
      {
        onBeforeRequest: (_request, { name }) =>
          new Response(name, { status: 202 })
      }
    );
    expect(trailingSlash?.status).toBe(202);
    expect(await trailingSlash?.text()).toBe("someone");

    // Empty segments after the name belong to the Agent's own path.
    const afterName = await guardedFetch(
      "/agents/test-state-agent/someone//state"
    );
    expect(afterName.status).toBe(200);

    const ws = await guardedFetch(
      "/agents/test-state-agent/someone",
      websocket
    );
    expect(ws.status).toBe(101);
    closeWs(ws);
  });

  it("keeps missing segments unmatched", async () => {
    for (const path of [
      "/agents",
      "/agents/",
      "/agents/test-state-agent",
      "/agents/test-state-agent/"
    ]) {
      const res = await guardedFetch(path);
      expect(res.status, path).toBe(404);
    }
  });

  describe("with a prefix", () => {
    const options = { prefix: "api/agents" };
    const guard = "/api/agents/";

    it.each([
      `//api/agents/test-state-agent/${OWNER}/state`,
      `/api//agents/test-state-agent/${OWNER}/state`,
      `/api/agents//test-state-agent/${OWNER}/state`,
      `/api/agents/test-state-agent//${OWNER}/state`
    ])("does not route %s", async (path) => {
      const http = await guardedFetch(path, {}, options, guard);
      expect(http.status).toBe(404);

      const ws = await guardedFetch(path, websocket, options, guard);
      expect(ws.status).toBe(404);
    });

    it("routes the canonical path", async () => {
      const owner = await guardedFetch(
        `/api/agents/test-state-agent/${OWNER}/state`,
        {},
        options,
        guard
      );
      expect(owner.status).toBe(403);

      const other = await guardedFetch(
        "/api/agents/test-state-agent/someone/state",
        {},
        options,
        guard
      );
      expect(other.status).toBe(200);
    });
  });

  it("passes the matched binding and name to the hooks", async () => {
    const seen: Array<{ hook: string; className: string; name: string }> = [];
    const options: AgentOptions<Cloudflare.Env> = {
      onBeforeRequest: (_request, { className, name }) => {
        seen.push({ hook: "request", className, name });
        return new Response("Forbidden", { status: 403 });
      },
      onBeforeConnect: (_request, { className, name }) => {
        seen.push({ hook: "connect", className, name });
        return new Response("Forbidden", { status: 403 });
      }
    };

    const http = await routeAgentRequest(
      new Request(`http://example.com/agents/test-state-agent/${OWNER}/state`),
      env,
      options
    );
    expect(http?.status).toBe(403);

    const ws = await routeAgentRequest(
      new Request(`http://example.com/agents/test-state-agent/${OWNER}`, {
        ...websocket
      }),
      env,
      options
    );
    expect(ws?.status).toBe(403);

    expect(seen).toEqual([
      { hook: "request", className: "TestStateAgent", name: OWNER },
      { hook: "connect", className: "TestStateAgent", name: OWNER }
    ]);
  });
});
