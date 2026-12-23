import { env, exports } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker, { type TestOAuthAgent } from "../worker";
import { nanoid } from "nanoid";
import { MessageType } from "../../types";

async function createStateWithSetup(
  agentStub: DurableObjectStub<TestOAuthAgent>,
  serverId: string
): Promise<string> {
  const nonce = nanoid();
  await agentStub.saveStateForTest(nonce, serverId);
  return `${nonce}.${serverId}`;
}

async function connectToAgent(name: string): Promise<WebSocket> {
  const response = await exports.default.fetch(
    `http://example.com/agents/test-o-auth-agent/${name}`,
    { headers: { Upgrade: "websocket" } }
  );
  expect(response.status).toBe(101);
  const webSocket = response.webSocket as WebSocket;
  webSocket.accept();
  return webSocket;
}

function waitForMcpAuthUrl(
  webSocket: WebSocket,
  serverId: string,
  authUrl: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Timed out waiting for MCP server broadcast")),
      2000
    );
    const listener = (event: MessageEvent) => {
      const message = JSON.parse(event.data as string) as {
        type?: string;
        mcp?: { servers?: Record<string, { auth_url?: string | null }> };
      };
      if (
        message.type === MessageType.CF_AGENT_MCP_SERVERS &&
        message.mcp?.servers?.[serverId]?.auth_url === authUrl
      ) {
        clearTimeout(timeout);
        webSocket.removeEventListener("message", listener);
        resolve();
      }
    };
    webSocket.addEventListener("message", listener);
  });
}

async function restoreOAuthConnection(
  agentStub: DurableObjectStub<TestOAuthAgent>,
  agentName: string,
  serverId: string,
  serverUrl: string,
  authUrl: string
): Promise<void> {
  const callbackUrl = "http://example.com/oauth/callback";
  await agentStub.sql`
    CREATE TABLE IF NOT EXISTS cf_agents_mcp_servers (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      server_url TEXT NOT NULL,
      callback_url TEXT NOT NULL,
      client_id TEXT,
      auth_url TEXT,
      server_options TEXT
    )
  `;
  await agentStub.sql`
    INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
    VALUES (${serverId}, ${"test-oauth-server"}, ${serverUrl}, ${"test-client-id"}, ${authUrl}, ${callbackUrl}, ${null})
  `;
  await agentStub.__unsafe_ensureInitialized();
}

async function clearPersistedAuthUrl(
  agentStub: DurableObjectStub<TestOAuthAgent>,
  serverId: string
): Promise<void> {
  await agentStub.sql`
    UPDATE cf_agents_mcp_servers SET auth_url = ${null} WHERE id = ${serverId}
  `;
}

// Note: These tests use raw .idFromName()/.get() instead of getAgentByName() because
// they need the agent ID to construct callback URLs for OAuth testing.
describe("OAuth2 MCP Client - Hibernation", () => {
  it("should restore MCP connections from database on wake-up", async () => {
    const agentName = "test-oauth-hibernation";
    const agentId = env.TestOAuthAgent.idFromName(agentName);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const authUrl = "http://example.com/oauth/authorize";
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.sql`
      CREATE TABLE IF NOT EXISTS cf_agents_mcp_servers (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        server_url TEXT NOT NULL,
        callback_url TEXT NOT NULL,
        client_id TEXT,
        auth_url TEXT,
        server_options TEXT
      )
    `;

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test-oauth-server"}, ${"http://example.com/mcp"}, ${"test-client-id"}, ${authUrl}, ${callbackUrl}, ${null})
    `;

    await agentStub.__unsafe_ensureInitialized();

    expect(await agentStub.hasMcpConnection(serverId)).toBe(true);
  });

  it("should recognize callback URLs after hibernation", async () => {
    const agentName = "test-callback-recognition";
    const agentId = env.TestOAuthAgent.idFromName(agentName);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.sql`
      CREATE TABLE IF NOT EXISTS cf_agents_mcp_servers (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        server_url TEXT NOT NULL,
        callback_url TEXT NOT NULL,
        client_id TEXT,
        auth_url TEXT,
        server_options TEXT
      )
    `;

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.__unsafe_ensureInitialized();

    // Verify callback URL with valid state is recognized after restoration
    const callbackWithState = `${callbackUrl}?code=test&state=${nanoid()}.${serverId}`;
    expect(await agentStub.isCallbackUrlRegistered(callbackWithState)).toBe(
      true
    );
  });
});

describe("OAuth2 MCP Client - addMcpServer on restored connections", () => {
  it("returns authenticating with the persisted authUrl for a restored connection awaiting OAuth", async () => {
    const agentName = `test-add-mcp-server-after-wake-${nanoid(8)}`;
    const agentId = env.TestOAuthAgent.idFromName(agentName);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";
    const authUrl = "https://auth.example.com/oauth/authorize";

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      authUrl
    );
    expect(await agentStub.hasMcpConnection(serverId)).toBe(true);

    const result = await agentStub.testAddMcpServer(
      "test-oauth-server",
      serverUrl
    );

    expect(result).toEqual({
      id: serverId,
      state: "authenticating",
      authUrl
    });
    expect(result.state).toBe(await agentStub.testGetMcpServerState(serverId));
  });

  it("prefers the live authUrl during an in-flight OAuth flow", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    await agentStub.setupMockMcpConnection(
      serverId,
      "live-oauth-server",
      serverUrl,
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");
    await agentStub.sql`
      UPDATE cf_agents_mcp_servers
      SET auth_url = ${"https://stored.example.com/oauth/authorize"}
      WHERE id = ${serverId}
    `;

    const result = await agentStub.testAddMcpServer(
      "live-oauth-server",
      serverUrl
    );

    expect(result).toEqual({
      id: serverId,
      state: "authenticating",
      authUrl: "http://example.com/oauth/authorize"
    });
  });

  it("re-enters OAuth on reconnect without a servable URL and keeps the existing server id", async () => {
    const agentName = `test-add-mcp-server-reconnect-${nanoid(8)}`;
    const agentId = env.TestOAuthAgent.idFromName(agentName);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";
    const freshAuthUrl = "https://auth.example.com/oauth/fresh";

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.configureMcpReconnect(
      serverId,
      "authenticating",
      freshAuthUrl
    );

    const webSocket = await connectToAgent(agentName);
    const broadcast = waitForMcpAuthUrl(webSocket, serverId, freshAuthUrl);
    try {
      const result = await agentStub.testReconnectMcpServer(serverId);

      expect(result).toEqual({
        id: serverId,
        state: "authenticating",
        authUrl: freshAuthUrl
      });
      expect((await agentStub.getMcpServerFromDb(serverId))?.auth_url).toBe(
        freshAuthUrl
      );
      await broadcast;
    } finally {
      webSocket.close();
    }
  });

  it("discovers a restored connection with valid tokens before returning ready, on reconnect", async () => {
    const agentName = `test-add-mcp-server-connected-${nanoid(8)}`;
    const agentId = env.TestOAuthAgent.idFromName(agentName);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.seedStoredOAuthTokens(serverId);
    await agentStub.configureMcpReconnect(serverId, "connected");

    expect(await agentStub.testReconnectMcpServer(serverId)).toEqual({
      id: serverId,
      state: "ready",
      authUrl: undefined
    });
    expect(await agentStub.testGetMcpServerState(serverId)).toBe("ready");
  });

  it("surfaces a reconnect failure instead of returning ready", async () => {
    const agentName = `test-add-mcp-server-failed-${nanoid(8)}`;
    const agentId = env.TestOAuthAgent.idFromName(agentName);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.configureMcpReconnect(serverId, "failed");

    expect(await agentStub.testReconnectMcpServerExpectingError(serverId)).toBe(
      "Failed to connect to MCP server at http://example.com/mcp: test connection failure"
    );
  });

  it("rejects an incomplete authenticating reconnect result without an authUrl", async () => {
    const agentName = `test-add-mcp-server-incomplete-${nanoid(8)}`;
    const agentId = env.TestOAuthAgent.idFromName(agentName);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.configureMcpReconnect(
      serverId,
      "incomplete-authenticating"
    );

    expect(await agentStub.testReconnectMcpServerExpectingError(serverId)).toBe(
      "OAuth configuration incomplete: missing authUrl"
    );
  });

  it("returns a persisted auth URL as is, even after its state expired", async () => {
    const agentName = `test-stale-oauth-url-${nanoid(8)}`;
    const agentStub = env.TestOAuthAgent.getByName(agentName);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";
    const nonce = nanoid();
    const staleUrl = `https://auth.example.com/authorize?state=${nonce}.${serverId}`;
    const freshUrl = `https://auth.example.com/fresh/${serverId}`;

    // The restored flow waits for its callback; its link's state expires
    // before addMcpServer runs.
    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/authorize"
    );
    expect(await agentStub.testGetMcpServerState(serverId)).toBe(
      "authenticating"
    );
    await agentStub.sql`
      UPDATE cf_agents_mcp_servers SET auth_url = ${staleUrl}
      WHERE id = ${serverId}
    `;
    await agentStub.seedPersistedOAuthState(serverId, nonce, 11 * 60 * 1000);
    await agentStub.configureMcpReconnect(serverId, "authenticating", freshUrl);

    // Whether the link still works is the authorization server's call; the
    // user gets a new one by reconnecting.
    expect(
      await agentStub.testAddMcpServer("test-oauth-server", serverUrl)
    ).toEqual({
      id: serverId,
      state: "authenticating",
      authUrl: staleUrl
    });
    expect(await agentStub.testReconnectMcpServer(serverId)).toEqual({
      id: serverId,
      state: "authenticating",
      authUrl: freshUrl
    });
  });

  it("replaces unusable persisted auth URLs instead of returning them", async () => {
    const unusableAuthUrls = [
      "::::",
      "/oauth/authorize",
      "javascript:alert(1)",
      "ftp://auth.example.com/oauth/authorize"
    ];

    for (const persistedAuthUrl of unusableAuthUrls) {
      const agentName = `test-add-mcp-server-invalid-url-${nanoid(8)}`;
      const agentId = env.TestOAuthAgent.idFromName(agentName);
      const agentStub = env.TestOAuthAgent.get(agentId);
      const serverId = nanoid(8);
      const serverUrl = "http://example.com/mcp";
      const freshAuthUrl = `https://auth.example.com/oauth/fresh/${serverId}`;

      // Restore only keeps a flow whose link can work, so the unusable
      // value is written after the wake, as corrupted storage would be.
      await restoreOAuthConnection(
        agentStub,
        agentName,
        serverId,
        serverUrl,
        "https://auth.example.com/oauth/authorize"
      );
      await agentStub.sql`
        UPDATE cf_agents_mcp_servers SET auth_url = ${persistedAuthUrl}
        WHERE id = ${serverId}
      `;
      await agentStub.configureMcpReconnect(
        serverId,
        "authenticating",
        freshAuthUrl
      );

      expect(
        await agentStub.testAddMcpServer("test-oauth-server", serverUrl)
      ).toEqual({
        id: serverId,
        state: "authenticating",
        authUrl: freshAuthUrl
      });
    }
  });
});

describe("OAuth2 MCP Client - addMcpServer connection states", () => {
  it("returns authenticating when discovery needs authorization", async () => {
    const agentName = `test-add-mcp-server-discovery-auth-${nanoid(8)}`;
    const agentStub = env.TestOAuthAgent.getByName(agentName);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";
    const authUrl = `https://auth.example.com/discovery/${serverId}`;

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.configureMcpReconnect(
      serverId,
      "discovery-authenticating",
      authUrl
    );

    expect(await agentStub.testReconnectMcpServer(serverId)).toEqual({
      id: serverId,
      state: "authenticating",
      authUrl
    });
    expect(await agentStub.testGetMcpServerState(serverId)).toBe(
      "authenticating"
    );
    expect((await agentStub.getMcpServerFromDb(serverId))?.auth_url).toBe(
      authUrl
    );
  });

  it("waits for an in-flight connection instead of reporting it ready", async () => {
    const agentName = `test-add-mcp-server-in-flight-${nanoid(8)}`;
    const agentStub = env.TestOAuthAgent.getByName(agentName);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";
    const authUrl = `https://auth.example.com/in-flight/${serverId}`;

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.startTrackedAuthentication(serverId, authUrl);
    expect(await agentStub.testGetMcpServerState(serverId)).toBe("connecting");

    // Added again while the connection is in flight: the answer waits for
    // it, and the connection goes on only after the add was asked.
    const added = agentStub.testAddMcpServer("test-oauth-server", serverUrl);
    await agentStub.releaseTrackedAuthentication();
    expect(await added).toEqual({
      id: serverId,
      state: "authenticating",
      authUrl
    });
  });

  it("reports a failed server added again without retrying it, and reconnects it on request", async () => {
    const agentName = `test-add-mcp-server-failed-retry-${nanoid(8)}`;
    const agentStub = env.TestOAuthAgent.getByName(agentName);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.seedStoredOAuthTokens(serverId);
    await agentStub.configureMcpReconnect(serverId, "connected");
    await agentStub.setMcpConnectionState(serverId, "failed");

    expect(
      await agentStub.testAddMcpServerExpectingError(
        "test-oauth-server",
        serverUrl
      )
    ).toContain("reconnectMcpServer");
    expect(await agentStub.testGetMcpServerState(serverId)).toBe("failed");

    expect(await agentStub.testReconnectMcpServer(serverId)).toEqual({
      id: serverId,
      state: "ready",
      authUrl: undefined
    });
  });

  it("discovers a connected server instead of reporting it ready", async () => {
    const agentName = `test-add-mcp-server-connected-only-${nanoid(8)}`;
    const agentStub = env.TestOAuthAgent.getByName(agentName);
    const serverId = nanoid(8);
    const serverUrl = "http://example.com/mcp";

    await restoreOAuthConnection(
      agentStub,
      agentName,
      serverId,
      serverUrl,
      "https://auth.example.com/oauth/old"
    );
    await clearPersistedAuthUrl(agentStub, serverId);
    await agentStub.seedStoredOAuthTokens(serverId);
    await agentStub.configureMcpReconnect(serverId, "connected");
    await agentStub.setMcpConnectionState(serverId, "connected");

    expect(
      await agentStub.testAddMcpServer("test-oauth-server", serverUrl)
    ).toEqual({ id: serverId, state: "ready", authUrl: undefined });
    expect(await agentStub.testGetMcpServerState(serverId)).toBe("ready");
  });
});

describe("OAuth2 MCP Client - Callback Handling", () => {
  it("should process OAuth callback with valid connection", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client-id"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`)
    );

    expect(response.status).toBe(200);
  });

  it("should clear auth_url after successful OAuth", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const authUrl = "http://example.com/oauth/authorize";
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client-id"}, ${authUrl}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`)
    );

    const serverAfter = await agentStub.getMcpServerFromDb(serverId);
    expect(serverAfter?.auth_url).toBeNull();
  });
});

describe("OAuth2 MCP Client - Error Handling", () => {
  it("should redirect to origin on callback without code parameter", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?state=${state}`, { redirect: "manual" })
    );

    // Missing code triggers an auth error, surfaced via WebSocket not an error page
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://example.com/");
  });

  it("should not recognize callback without state parameter", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    const isCallback = await agentStub.testIsCallbackRequest(
      new Request(`${callbackUrl}?code=test-code`)
    );
    expect(isCallback).toBe(false);
  });
});

describe("OAuth2 MCP Client - Error Surfacing", () => {
  it("should redirect to origin when no callback config and auth fails", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    // No configureOAuthForTest — default behavior

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(
        `${callbackUrl}?error=access_denied&error_description=User%20denied%20access&state=${state}`,
        { redirect: "manual" }
      )
    );

    // Errors are surfaced via WebSocket broadcast (onMcpUpdate), not a server-rendered page
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://example.com/");
  });

  it("should redirect to origin when only successRedirect is configured and auth fails", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    await agentStub.configureOAuthForTest({ successRedirect: "/dashboard" });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?error=access_denied&state=${state}`, {
        redirect: "manual"
      })
    );

    // No errorRedirect configured, so falls through to default redirect.
    // Errors are surfaced via WebSocket broadcast (onMcpUpdate), not a server-rendered page.
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://example.com/");
  });

  it("should redirect to origin when connection is not in memory (not a raw 500)", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    // Insert server in DB but do NOT create in-memory connection
    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`, {
        redirect: "manual"
      })
    );

    // Should redirect to origin, not a raw 500. Errors reach the client via WebSocket.
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://example.com/");
  });

  it("should return proper error via customHandler when connection is not in memory", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    await agentStub.configureOAuthForTest({ useJsonHandler: true });

    // Insert server in DB but do NOT create in-memory connection
    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`)
    );

    // customHandler should receive the error, not a 500
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toBe("application/json");
    const body = (await response.json()) as {
      custom: boolean;
      error: string;
      success: boolean;
    };
    expect(body.custom).toBe(true);
    expect(body.success).toBe(false);
    expect(body.error).toContain(serverId);
  });

  it("should redirect to errorRedirect when both redirects configured and auth fails", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/oauth/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    await agentStub.configureOAuthForTest({
      successRedirect: "/dashboard",
      errorRedirect: "/error"
    });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?error=access_denied&state=${state}`, {
        redirect: "manual"
      })
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(
      /^http:\/\/example\.com\/error\?error=/
    );
  });

  it("should redirect to successRedirect when both redirects configured and auth succeeds", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/oauth/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    await agentStub.configureOAuthForTest({
      successRedirect: "/dashboard",
      errorRedirect: "/error"
    });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`, {
        redirect: "manual"
      })
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "http://example.com/dashboard"
    );
  });

  it("should redirect to origin on success when no callback config", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    // No configureOAuthForTest — default behavior

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`, {
        redirect: "manual"
      })
    );

    // Success with no config should still redirect to origin
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://example.com/");
  });
});

describe("OAuth2 MCP Client - Redirect Behavior", () => {
  it("should redirect to success URL after OAuth", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/oauth/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    await agentStub.configureOAuthForTest({ successRedirect: "/dashboard" });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`, {
        redirect: "manual"
      })
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "http://example.com/dashboard"
    );
  });

  it("should redirect to error URL on OAuth failure", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/oauth/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();
    await agentStub.configureOAuthForTest({ errorRedirect: "/error" });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?error=access_denied&state=${state}`, {
        redirect: "manual"
      })
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(
      /^http:\/\/example\.com\/error\?error=/
    );
  });
});

describe("OAuth2 MCP Client - Basic Functionality", () => {
  it("should handle non-callback requests normally", async () => {
    const ctx = createExecutionContext();
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);

    await agentStub.__unsafe_ensureInitialized();

    const response = await worker.fetch(
      new Request(
        `http://example.com/agents/test-o-auth-agent/${agentId.toString()}`
      ),
      env,
      ctx
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Test OAuth Agent");
  });
});

describe("OAuth2 MCP Client - Multiple Servers", () => {
  it("should route callbacks to correct server via state parameter", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);

    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;
    const serverIdA = nanoid(8);
    const serverIdB = nanoid(8);

    await agentStub.__unsafe_ensureInitialized();

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverIdA}, ${"server-a"}, ${"http://server-a.com/mcp"}, ${"client-a"}, ${"http://server-a.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverIdB}, ${"server-b"}, ${"http://server-b.com/mcp"}, ${"client-b"}, ${"http://server-b.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverIdA,
      "server-a",
      "http://server-a.com/mcp",
      callbackUrl,
      "client-a"
    );
    await agentStub.setupMockOAuthState(serverIdA, "code-a", "state-a");

    await agentStub.setupMockMcpConnection(
      serverIdB,
      "server-b",
      "http://server-b.com/mcp",
      callbackUrl,
      "client-b"
    );
    await agentStub.setupMockOAuthState(serverIdB, "code-b", "state-b");

    const stateB = await createStateWithSetup(agentStub, serverIdB);
    const responseB = await agentStub.fetch(
      new Request(`${callbackUrl}?code=code-b&state=${stateB}`)
    );

    expect(responseB.status).toBe(200);

    const serverBAfter = await agentStub.getMcpServerFromDb(serverIdB);
    expect(serverBAfter?.auth_url).toBeNull();

    const stateA = await createStateWithSetup(agentStub, serverIdA);
    const responseA = await agentStub.fetch(
      new Request(`${callbackUrl}?code=code-a&state=${stateA}`)
    );

    expect(responseA.status).toBe(200);

    const serverAAfter = await agentStub.getMcpServerFromDb(serverIdA);
    expect(serverAAfter?.auth_url).toBeNull();
  });

  it("should correctly identify callback requests by serverId in state", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);

    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;
    const serverIdA = nanoid(8);
    const nonExistentServerId = nanoid(8);

    await agentStub.__unsafe_ensureInitialized();

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverIdA}, ${"server-a"}, ${"http://server-a.com/mcp"}, ${"client-a"}, ${"http://server-a.com/auth"}, ${callbackUrl}, ${null})
    `;

    const stateA = await createStateWithSetup(agentStub, serverIdA);
    const isCallbackA = await agentStub.testIsCallbackRequest(
      new Request(`${callbackUrl}?code=test&state=${stateA}`)
    );
    expect(isCallbackA).toBe(true);

    const isCallbackNonExistent = await agentStub.testIsCallbackRequest(
      new Request(
        `${callbackUrl}?code=test&state=${nanoid()}.${nonExistentServerId}`
      )
    );
    expect(isCallbackNonExistent).toBe(false);

    const isCallbackNoState = await agentStub.testIsCallbackRequest(
      new Request(`${callbackUrl}?code=test`)
    );
    expect(isCallbackNoState).toBe(false);

    const isCallbackInvalidState = await agentStub.testIsCallbackRequest(
      new Request(`${callbackUrl}?code=test&state=invalid-no-dot`)
    );
    expect(isCallbackInvalidState).toBe(false);
  });
});

describe("OAuth2 MCP Client - State Security", () => {
  it("should treat reused state as stale success after auth is already complete", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    // Configure JSON handler to verify error responses
    await agentStub.configureOAuthForTest({ useJsonHandler: true });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client-id"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);

    const response1 = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`)
    );
    expect(response1.status).toBe(200);

    const response2 = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`)
    );
    expect(response2.status).toBe(200);
    const body = (await response2.json()) as { success: boolean };
    expect(body.success).toBe(true);
  });

  it("should reject state with mismatched serverId", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverIdA = nanoid(8);
    const serverIdB = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    // Configure JSON handler to verify error responses
    await agentStub.configureOAuthForTest({ useJsonHandler: true });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverIdA}, ${"server-a"}, ${"http://example.com/mcp"}, ${"client-id"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverIdB}, ${"server-b"}, ${"http://example.com/mcp"}, ${"client-id"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverIdA,
      "server-a",
      "http://example.com/mcp",
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverIdA, "test-code", "test-state");

    await agentStub.setupMockMcpConnection(
      serverIdB,
      "server-b",
      "http://example.com/mcp",
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverIdB, "test-code", "test-state");

    const nonce = nanoid();
    await agentStub.saveStateForTest(nonce, serverIdA);
    const tamperedState = `${nonce}.${serverIdB}`;

    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${tamperedState}`)
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("State serverId mismatch");
  });
});

describe("OAuth2 MCP Client - Custom Handler", () => {
  it("should use custom handler for OAuth callback response", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    // Configure custom JSON handler (functions can't cross DO boundary, so use flag)
    await agentStub.configureOAuthForTest({ useJsonHandler: true });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client-id"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    const response = await agentStub.fetch(
      new Request(`${callbackUrl}?code=test-code&state=${state}`)
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");

    const body = (await response.json()) as {
      custom: boolean;
      serverId: string;
      success: boolean;
    };
    expect(body.custom).toBe(true);
    expect(body.serverId).toBe(serverId);
    expect(body.success).toBe(true);
  });

  it("should use custom handler for OAuth error response", async () => {
    const agentId = env.TestOAuthAgent.idFromName(`oauth-test-${nanoid(8)}`);
    const agentStub = env.TestOAuthAgent.get(agentId);
    const serverId = nanoid(8);
    const callbackUrl = `http://example.com/agents/test-o-auth-agent/${agentId.toString()}/callback`;

    await agentStub.__unsafe_ensureInitialized();

    // Configure custom JSON handler
    await agentStub.configureOAuthForTest({ useJsonHandler: true });

    await agentStub.sql`
      INSERT INTO cf_agents_mcp_servers (id, name, server_url, client_id, auth_url, callback_url, server_options)
      VALUES (${serverId}, ${"test"}, ${"http://example.com/mcp"}, ${"client-id"}, ${"http://example.com/auth"}, ${callbackUrl}, ${null})
    `;

    await agentStub.setupMockMcpConnection(
      serverId,
      "test",
      "http://example.com/mcp",
      callbackUrl,
      "client-id"
    );
    await agentStub.setupMockOAuthState(serverId, "test-code", "test-state");

    const state = await createStateWithSetup(agentStub, serverId);
    // Send OAuth error
    const response = await agentStub.fetch(
      new Request(
        `${callbackUrl}?error=access_denied&error_description=User%20denied&state=${state}`
      )
    );

    expect(response.status).toBe(401);
    const body = (await response.json()) as { custom: boolean; error: string };
    expect(body.custom).toBe(true);
    expect(body.error).toBe("User denied");
  });
});
