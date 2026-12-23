/**
 * The Worker that the React and client tests (`src/react-tests`) connect to.
 * It serves a few of the Workers suite's agents, so nothing it imports from
 * `src/tests` may import `cloudflare:test`.
 */
import { getAgentByName, routeAgentRequest } from "../../src/index.ts";
import type { TestStateAgent } from "../../src/tests/agents/state.ts";

export {
  TestAgentToolReplayAgent,
  TestAgentToolStubChild
} from "../../src/tests/agents/agent-tool-replay.ts";
export { TestCallableAgent } from "../../src/tests/agents/callable.ts";
export {
  TestResetAgent,
  TestSlowConnectAgent,
  TestStateAgent,
  TestStateAgentNoInitial
} from "../../src/tests/agents/state.ts";
export {
  CounterSubAgent,
  HookingSubAgentParent,
  TestSubAgentParent
} from "../../src/tests/agents/sub-agent.ts";
export { EventLogObject } from "../../src/tests/capabilities/event-log.ts";

type Env = { TestStateAgent: DurableObjectNamespace<TestStateAgent> };

/** The history `/get-messages` returns, for a chat socket at the site root. */
const SITE_ROOT_MESSAGES = [
  {
    id: "site-root-message",
    role: "user",
    parts: [{ type: "text", text: "hello from the site root" }]
  }
];

const CORS = { "Access-Control-Allow-Origin": "*" };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    // A custom basePath: /custom-state/{name} is the TestStateAgent `name`.
    if (pathname.startsWith("/custom-state/")) {
      const name = pathname.replace("/custom-state/", "");
      return (await getAgentByName(env.TestStateAgent, name)).fetch(request);
    }

    // A custom basePath where the server picks the instance, as it would from
    // the signed-in user.
    if (pathname === "/user") {
      const agent = await getAgentByName(env.TestStateAgent, "auth-user");
      return agent.fetch(request);
    }

    // The site root, for clients whose basePath is "/". A WebSocket goes to
    // the "site-root" TestStateAgent; any other request gets its path back.
    if (pathname === "/") {
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        const agent = await getAgentByName(env.TestStateAgent, "site-root");
        return agent.fetch(request);
      }
      return Response.json({ pathname }, { headers: CORS });
    }

    // The chat history for a socket at the site root: useAgentChat's default
    // loader adds /get-messages to the socket's path.
    if (pathname === "/get-messages") {
      return Response.json(SITE_ROOT_MESSAGES, { headers: CORS });
    }

    return (
      (await routeAgentRequest(request, env, { cors: true })) ??
      new Response("Not found", { status: 404 })
    );
  }
};
