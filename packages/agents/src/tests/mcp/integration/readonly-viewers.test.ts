import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MessageType } from "../../../types";
import {
  agentName,
  eventually,
  followCallback,
  newAgent,
  useOAuthMcpServer
} from "./harness";
import { CLIENT_ORIGIN, MCP_URL } from "./oauth-mcp-server";

const server = useOAuthMcpServer();

type ServerFrame = { state: string; auth_url: string | null };
type ServersMessage = {
  type: string;
  mcp?: { servers: Record<string, ServerFrame> };
};

/**
 * Open a browser's WebSocket to the agent, as a viewer (`readonly`) or an
 * editor, and collect the MCP server lists it is sent.
 */
async function openBrowser(
  name: string,
  {
    readonly,
    id = crypto.randomUUID(),
    child
  }: { readonly: boolean; id?: string; child?: string }
) {
  const path = `/agents/mcp-integration-agent/${name}${
    child ? `/sub/mcp-integration-agent/${child}` : ""
  }`;
  const url = new URL(`${CLIENT_ORIGIN}${path}`);
  url.searchParams.set("_pk", id);
  if (readonly) url.searchParams.set("readonly", "true");
  const response = await exports.default.fetch(url, {
    headers: { Upgrade: "websocket" }
  });
  const ws = response.webSocket;
  if (!ws) throw new Error(`No WebSocket: ${response.status}`);
  ws.accept();
  const lists: Record<string, ServerFrame>[] = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data as string) as ServersMessage;
    if (message.type === MessageType.CF_AGENT_MCP_SERVERS && message.mcp) {
      lists.push(message.mcp.servers);
    }
  });
  return {
    id,
    ws,
    /** Every MCP server list the browser was sent, oldest first. */
    lists,
    /** The latest view of one server. */
    latest(serverId: string): ServerFrame | undefined {
      return lists.at(-1)?.[serverId];
    },
    /** Every authorization link the browser was ever sent. */
    linksSeen(): string[] {
      return lists.flatMap((servers) =>
        Object.values(servers)
          .map((s) => s.auth_url)
          .filter((link): link is string => link !== null)
      );
    }
  };
}

describe("MCP authorization links and readonly connections", () => {
  it("sends the link to an editor but not to a viewer connected while the flow starts", async () => {
    const agent = await newAgent();
    const name = agentName(agent);
    const editor = await openBrowser(name, { readonly: false });
    const viewer = await openBrowser(name, { readonly: true });
    await eventually(async () => editor.lists.length > 0);
    await eventually(async () => viewer.lists.length > 0);

    const added = await agent.connectServer(MCP_URL, {
      callbackHost: CLIENT_ORIGIN
    });
    if (added.state !== "authenticating") throw new Error("expected a link");

    await eventually(
      async () => editor.latest(added.id)?.auth_url === added.authUrl
    );
    await eventually(
      async () => viewer.latest(added.id)?.state === "authenticating"
    );
    // The viewer sees the server waiting for authorization, but no link.
    expect(viewer.latest(added.id)).toMatchObject({
      state: "authenticating",
      auth_url: null
    });

    // The editor completes it; both see the ready server.
    await followCallback(server.authorize(added.authUrl));
    await agent.settle();
    await eventually(async () => viewer.latest(added.id)?.state === "ready");
    expect(viewer.linksSeen()).toEqual([]);
    editor.ws.close();
    viewer.ws.close();
  });

  it("does not send a pending link to a viewer that connects during the flow", async () => {
    const agent = await newAgent();
    const added = await agent.connectServer(MCP_URL, {
      callbackHost: CLIENT_ORIGIN
    });
    if (added.state !== "authenticating") throw new Error("expected a link");

    const viewer = await openBrowser(agentName(agent), { readonly: true });
    await eventually(async () => viewer.lists.length > 0);
    expect(viewer.lists[0][added.id]).toMatchObject({
      state: "authenticating",
      auth_url: null
    });

    const editor = await openBrowser(agentName(agent), { readonly: false });
    await eventually(async () => editor.lists.length > 0);
    expect(editor.lists[0][added.id]?.auth_url).toBe(added.authUrl);
    editor.ws.close();
    viewer.ws.close();
  });

  it("sends a pending link to a viewer once it is made writable", async () => {
    const agent = await newAgent();
    const added = await agent.connectServer(MCP_URL, {
      callbackHost: CLIENT_ORIGIN
    });
    if (added.state !== "authenticating") throw new Error("expected a link");
    const viewer = await openBrowser(agentName(agent), { readonly: true });
    await eventually(async () => viewer.lists.length > 0);
    expect(viewer.linksSeen()).toEqual([]);

    expect(await agent.setReadonly(viewer.id, false)).toBe(true);
    await eventually(
      async () => viewer.latest(added.id)?.auth_url === added.authUrl
    );
    viewer.ws.close();
  });

  it("sends a sub-agent's link to its editors but not to its viewers", async () => {
    const parent = await newAgent();
    const name = agentName(parent);
    const child = crypto.randomUUID();
    const editor = await openBrowser(name, { readonly: false, child });
    const viewer = await openBrowser(name, { readonly: true, child });
    await eventually(async () => editor.lists.length > 0);
    await eventually(async () => viewer.lists.length > 0);

    const added = await parent.childConnectServer(child, MCP_URL, {
      callbackHost: CLIENT_ORIGIN
    });
    if (added.state !== "authenticating") throw new Error("expected a link");
    await eventually(
      async () => editor.latest(added.id)?.auth_url === added.authUrl
    );
    await eventually(
      async () => viewer.latest(added.id)?.state === "authenticating"
    );
    expect(viewer.linksSeen()).toEqual([]);

    // A viewer connecting now.
    const late = await openBrowser(name, { readonly: true, child });
    await eventually(async () => late.lists.length > 0);
    expect(late.lists[0][added.id]).toMatchObject({
      state: "authenticating",
      auth_url: null
    });

    editor.ws.close();
    viewer.ws.close();
    late.ws.close();
  });
});
