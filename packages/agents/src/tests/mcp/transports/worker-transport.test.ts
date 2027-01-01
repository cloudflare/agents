import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  WorkerTransport,
  type TransportState,
  type WorkerTransportOptions
} from "../../../mcp/server/worker-transport";
import { z } from "zod";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { DurableObjectEventStore } from "../../../mcp/server/event-store";

/**
 * Tests for WorkerTransport, focusing on CORS and protocol version handling
 */
describe("WorkerTransport", () => {
  const createTestServer = () => {
    const server = new McpServer(
      { name: "test-server", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );

    server.registerTool(
      "test-tool",
      {
        description: "A test tool",
        inputSchema: { message: z.string().describe("Test message") }
      },
      async ({ message }) => {
        return { content: [{ text: `Echo: ${message}`, type: "text" }] };
      }
    );

    return server;
  };

  const setupTransport = async (
    server: McpServer,
    options?: WorkerTransportOptions
  ) => {
    const transport = new WorkerTransport(options);
    // server.connect() will call transport.start() internally
    await server.connect(transport);
    return transport;
  };

  describe("CORS - OPTIONS preflight requests", () => {
    it("should handle OPTIONS request with custom CORS options", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        corsOptions: {
          origin: "https://example.com",
          methods: "GET, POST",
          headers: "Content-Type, Accept"
        }
      });

      const request = new Request("http://example.com/", {
        method: "OPTIONS"
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
        "https://example.com"
      );
      expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
        "GET, POST"
      );
      expect(response.headers.get("Access-Control-Allow-Headers")).toBe(
        "Content-Type, Accept"
      );
    });

    it("should use default CORS values when not configured", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const request = new Request("http://example.com/", {
        method: "OPTIONS"
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
        "GET, POST, DELETE, OPTIONS"
      );
      expect(response.headers.get("Access-Control-Allow-Headers")).toBe(
        "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version"
      );
      expect(response.headers.get("Access-Control-Max-Age")).toBe("86400");
    });

    it("should not include Authorization when origin is explicitly set to non-wildcard", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        corsOptions: {
          origin: "https://example.com",
          headers: "Content-Type, Accept, mcp-session-id"
        }
      });

      const request = new Request("http://example.com/", {
        method: "OPTIONS"
      });

      const response = await transport.handleRequest(request);
      const headers = response.headers.get("Access-Control-Allow-Headers")!;
      expect(headers).not.toContain("Authorization");
    });

    it("should merge custom options with defaults", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        corsOptions: {
          maxAge: 3600
        }
      });

      const request = new Request("http://example.com/", {
        method: "OPTIONS"
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      // Should use custom maxAge
      expect(response.headers.get("Access-Control-Max-Age")).toBe("3600");
      // Should use default origin
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    });
  });

  describe("CORS - Headers on actual responses", () => {
    it("should only include origin and expose-headers on POST responses", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        corsOptions: {
          origin: "https://example.com",
          methods: "POST",
          headers: "Content-Type"
        }
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);

      // Only origin and expose-headers for actual responses
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
        "https://example.com"
      );
      expect(response.headers.get("Access-Control-Expose-Headers")).toBe(
        "mcp-session-id"
      );
      // These should NOT be on actual responses, only OPTIONS
      expect(response.headers.get("Access-Control-Allow-Methods")).toBeNull();
      expect(response.headers.get("Access-Control-Allow-Headers")).toBeNull();
      expect(response.headers.get("Access-Control-Max-Age")).toBeNull();
    });

    it("should use custom exposeHeaders on actual responses", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        corsOptions: {
          exposeHeaders: "X-Custom-Header, mcp-session-id"
        }
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);

      expect(response.headers.get("Access-Control-Expose-Headers")).toBe(
        "X-Custom-Header, mcp-session-id"
      );
    });
  });

  describe("CORS - Headers on error responses", () => {
    it("should add CORS headers to error responses", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        corsOptions: {
          origin: "https://example.com"
        }
      });

      // Send invalid JSON to trigger parse error
      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: "invalid json"
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(400);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(
        "https://example.com"
      );
      expect(response.headers.get("Access-Control-Expose-Headers")).toBe(
        "mcp-session-id"
      );
    });
  });

  describe("Protocol Version - Initialization", () => {
    it("should capture protocol version from initialize request", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      const response = await transport.handleRequest(request);

      // Should accept the version without error
      expect(response.status).toBe(200);
    });

    it("should default to 2025-03-26 when version not specified", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" }
            // No protocolVersion
          }
        })
      });

      const response = await transport.handleRequest(request);

      // Should accept and default to 2025-03-26
      expect(response.status).toBe(200);
    });
  });

  describe("Protocol Version - Validation on subsequent requests", () => {
    it("should accept missing header (defaults to negotiated version)", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize with 2025-06-18
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Subsequent request WITHOUT MCP-Protocol-Version header
      const followupRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      const response = await transport.handleRequest(followupRequest);

      // Should accept - defaults to negotiated version
      expect(response.status).toBe(202);
    });

    it("should accept negotiated version header", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize with 2025-06-18
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Subsequent request WITH correct MCP-Protocol-Version header
      const followupRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session",
          "MCP-Protocol-Version": "2025-06-18"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      const response = await transport.handleRequest(followupRequest);

      expect(response.status).toBe(202);
    });

    it("should accept any supported version header regardless of negotiated version", async () => {
      // NOTE: The transport does not enforce version consistency after negotiation.
      // We only validate that the version header, if present, is in SUPPORTED_PROTOCOL_VERSIONS.
      // The SDK handles version semantics - the transport just rejects unknown versions.
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize with 2025-03-26
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Subsequent request with a different but supported version
      const followupRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session",
          "MCP-Protocol-Version": "2025-06-18"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      const response = await transport.handleRequest(followupRequest);

      // Should accept - we only check if version is in supported list, not if it matches negotiated
      expect(response.status).toBe(202);
    });

    it("should reject unsupported version header", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Subsequent request with unsupported version (valid format but not in supported list)
      const followupRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session",
          "MCP-Protocol-Version": "1999-01-01"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      const response = await transport.handleRequest(followupRequest);

      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        error: { message: string };
      };
      expect(body.error.message).toContain("Unsupported protocol version");
      expect(body.error.message).toContain("1999-01-01");
    });
  });

  describe("Protocol Version - Validation on GET requests", () => {
    it("should accept GET request without version header (defaults to negotiated)", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        enableJsonResponse: true
      });

      // Initialize with 2025-06-18
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      const initResponse = await transport.handleRequest(initRequest);
      await initResponse.json();

      // GET request without version header - should accept
      const getRequest = new Request("http://example.com/", {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": "test-session"
        }
      });

      const response = await transport.handleRequest(getRequest);

      // Should accept - missing header defaults to negotiated version
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    });

    it("should reject GET request with unsupported version header", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        enableJsonResponse: true
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      const initResponse = await transport.handleRequest(initRequest);
      await initResponse.json();

      // GET request with unsupported version header
      const getRequest = new Request("http://example.com/", {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": "test-session",
          "MCP-Protocol-Version": "1999-01-01"
        }
      });

      const response = await transport.handleRequest(getRequest);

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain("Unsupported protocol version");
    });
  });

  describe("Protocol Version - Validation on DELETE requests", () => {
    it("should accept DELETE request without version header (defaults to negotiated)", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        enableJsonResponse: true
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      const initResponse = await transport.handleRequest(initRequest);
      await initResponse.json();

      // DELETE request without version header - should accept
      const deleteRequest = new Request("http://example.com/", {
        method: "DELETE",
        headers: {
          "mcp-session-id": "test-session"
        }
      });

      const response = await transport.handleRequest(deleteRequest);

      // Should accept - missing header defaults to negotiated version
      expect(response.status).toBe(200);
    });

    it("should reject DELETE request with unsupported version header", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        enableJsonResponse: true
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      const initResponse = await transport.handleRequest(initRequest);
      await initResponse.json();

      // DELETE request with unsupported version header
      const deleteRequest = new Request("http://example.com/", {
        method: "DELETE",
        headers: {
          "mcp-session-id": "test-session",
          "MCP-Protocol-Version": "1999-01-01"
        }
      });

      const response = await transport.handleRequest(deleteRequest);

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain("Unsupported protocol version");
    });
  });

  describe("Storage API - State Persistence", () => {
    it("should persist session state to storage", async () => {
      const server = createTestServer();
      let storedState: TransportState | undefined;

      const mockStorage = {
        get: async () => storedState,
        set: async (state: TransportState) => {
          storedState = state;
        }
      };

      // Use enableJsonResponse to get a proper JSON response instead of SSE stream
      // This ensures the SDK response is fully processed before the promise resolves
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "persistent-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      // Wait for the response to complete - this ensures the SDK has
      // processed the request and sent its response through transport.send()
      const response = await transport.handleRequest(request);
      await response.json(); // Wait for response to be fully processed

      expect(storedState).toBeDefined();
      expect(storedState?.sessionId).toBe("persistent-session");
      expect(storedState?.initialized).toBe(true);
    });

    it("persists state once on initialize, not on every subsequent request", async () => {
      const server = createTestServer();
      let storedState: TransportState | undefined;
      let setCalls = 0;

      const mockStorage = {
        get: async () => storedState,
        set: async (state: TransportState) => {
          setCalls++;
          storedState = state;
        }
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "persistent-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      // Initialize — this is the only point session state changes, so it's
      // the only request that should write to storage.
      const initResponse = await transport.handleRequest(
        new Request("http://example.com/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            method: "initialize",
            params: {
              capabilities: {},
              clientInfo: { name: "test", version: "1.0" },
              protocolVersion: "2025-06-18"
            }
          })
        })
      );
      await initResponse.json();

      expect(setCalls).toBe(1);

      // A subsequent notification must not trigger another storage write.
      await transport.handleRequest(
        new Request("http://example.com/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": "persistent-session"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized"
          })
        })
      );

      expect(setCalls).toBe(1);
    });

    it("should negotiate down to latest supported version when client requests unsupported version", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        enableJsonResponse: true
      });

      // Client requests a future unsupported version
      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2099-01-01" // Unsupported future version
          }
        })
      });

      const response = await transport.handleRequest(request);
      const body = (await response.json()) as {
        result?: { protocolVersion: string };
      };

      // Server should respond with latest supported version
      expect(body.result?.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
    });

    it("should restore session state from storage", async () => {
      const server = createTestServer();
      const existingState = {
        sessionId: "restored-session",
        initialized: true
      };

      const mockStorage = {
        get: async () => existingState,
        set: async () => {}
      };

      const transport = await setupTransport(server, {
        storage: mockStorage
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "restored-session",
          "MCP-Protocol-Version": "2025-06-18"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      const response = await transport.handleRequest(request);

      expect(transport.sessionId).toBe("restored-session");
      expect(response.status).toBe(202);
    });

    it("should not make storage-only transports require mcp-session-id", async () => {
      const server = createTestServer();
      const mockStorage = {
        get: async () => ({
          sessionId: "restored-session",
          initialized: true
        }),
        set: async () => {}
      };

      const transport = await setupTransport(server, {
        storage: mockStorage
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(202);
    });

    it("should handle storage with no existing state", async () => {
      const server = createTestServer();
      const mockStorage = {
        get: async () => undefined,
        set: async () => {}
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "new-session",
        storage: mockStorage
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBe("new-session");
    });

    it("should only restore state once", async () => {
      const server = createTestServer();
      let getCalls = 0;

      const mockStorage = {
        get: async () => {
          getCalls++;
          return {
            sessionId: "restored-session",
            initialized: true
          };
        },
        set: async () => {}
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "restored-session",
        storage: mockStorage
      });

      // Make multiple requests
      const createRequest = () =>
        new Request("http://example.com/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": "restored-session"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized"
          })
        });

      await transport.handleRequest(createRequest());
      await transport.handleRequest(createRequest());

      expect(getCalls).toBe(1);
    });

    // Behaviour change introduced by extending the SDK transport: the SDK
    // refuses to reuse a *stateless* transport (no `sessionIdGenerator`)
    // across requests, because reuse causes JSON-RPC id collisions between
    // clients. The pre-refactor hand-rolled WorkerTransport silently allowed
    // it. `createMcpHandler` is unaffected (it builds a transport per
    // request); this only bites callers that hold a single stateless
    // transport and call `handleRequest` more than once.
    it("throws when a stateless transport is reused across requests", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        enableJsonResponse: true
      });

      const createInitRequest = () =>
        new Request("http://example.com/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            method: "initialize",
            params: {
              capabilities: {},
              clientInfo: { name: "test", version: "1.0" },
              protocolVersion: "2025-03-26"
            }
          })
        });

      const first = await transport.handleRequest(createInitRequest());
      expect(first.status).toBe(200);

      await expect(
        transport.handleRequest(createInitRequest())
      ).rejects.toThrow("Stateless transport cannot be reused across requests");
    });

    it("retries restoreState after a transient storage read failure", async () => {
      const server = createTestServer();
      let getCalls = 0;

      const mockStorage = {
        get: async () => {
          getCalls++;
          if (getCalls === 1) {
            throw new Error("transient storage error");
          }
          return {
            sessionId: "restored-session",
            initialized: true
          };
        },
        set: async () => {}
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "restored-session",
        storage: mockStorage
      });

      const createRequest = () =>
        new Request("http://example.com/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": "restored-session"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized"
          })
        });

      // First request: storage.get() throws, the error propagates and the
      // restore guard is cleared so a later request can try again.
      await expect(transport.handleRequest(createRequest())).rejects.toThrow(
        "transient storage error"
      );

      // Second request: restore is retried and succeeds.
      const response = await transport.handleRequest(createRequest());
      expect(response.status).toBe(202);
      expect(transport.sessionId).toBe("restored-session");
      expect(getCalls).toBe(2);
    });
  });

  describe("Client Capabilities Persistence (Serverless Restart)", () => {
    it("should persist initializeParams when client sends capabilities", async () => {
      const server = createTestServer();
      let storedState: TransportState | undefined;

      const mockStorage = {
        get: async () => storedState,
        set: async (state: TransportState) => {
          storedState = state;
        }
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {
              elicitation: { form: {} }
            },
            clientInfo: { name: "test-client", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      const response = await transport.handleRequest(request);
      await response.json();

      expect(response.status).toBe(200);
      expect(storedState).toBeDefined();
      expect(storedState?.initializeParams).toBeDefined();
      expect(
        storedState?.initializeParams?.capabilities?.elicitation?.form
      ).toBeDefined();
      expect(storedState?.initializeParams?.clientInfo).toEqual({
        name: "test-client",
        version: "1.0"
      });
      expect(storedState?.initializeParams?.protocolVersion).toBe("2025-06-18");
    });

    it("should restore client capabilities on Server instance after restart", async () => {
      // Phase 1: Initialize with capabilities
      let storedState: TransportState | undefined;
      const mockStorage = {
        get: async () => storedState,
        set: async (state: TransportState) => {
          storedState = state;
        }
      };

      const server1 = createTestServer();
      const transport1 = await setupTransport(server1, {
        sessionIdGenerator: () => "test-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {
              elicitation: { form: {} }
            },
            clientInfo: { name: "test-client", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      await transport1.handleRequest(initRequest);

      // Verify server1 has capabilities
      expect(
        server1.server.getClientCapabilities()?.elicitation?.form
      ).toBeDefined();

      // Phase 2: Simulate serverless restart with NEW instances
      const server2 = createTestServer();
      const transport2 = await setupTransport(server2, {
        sessionIdGenerator: () => "test-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      // Trigger state restoration by making a request
      const listRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "2",
          method: "tools/list",
          params: {}
        })
      });

      await transport2.handleRequest(listRequest);

      // Verify capabilities were restored on server2
      expect(transport2.sessionId).toBe("test-session");
      expect(server2.server.getClientCapabilities()).toBeDefined();
      expect(
        server2.server.getClientCapabilities()?.elicitation?.form
      ).toBeDefined();
    });

    it("should restore clientInfo on Server instance after restart", async () => {
      let storedState: TransportState | undefined;
      const mockStorage = {
        get: async () => storedState,
        set: async (state: TransportState) => {
          storedState = state;
        }
      };

      const server1 = createTestServer();
      const transport1 = await setupTransport(server1, {
        sessionIdGenerator: () => "test-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "my-client", version: "2.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      await transport1.handleRequest(initRequest);

      // Simulate restart
      const server2 = createTestServer();
      const transport2 = await setupTransport(server2, {
        sessionIdGenerator: () => "test-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      const listRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "2",
          method: "tools/list",
          params: {}
        })
      });

      await transport2.handleRequest(listRequest);

      // Verify clientInfo was restored
      expect(server2.server.getClientVersion()).toEqual({
        name: "my-client",
        version: "2.0"
      });
    });

    it("should handle old storage format without initializeParams (backward compatibility)", async () => {
      // Simulate old stored state without initializeParams field
      const oldState: TransportState = {
        sessionId: "old-session",
        initialized: true
        // No initializeParams - simulating old storage format
      };

      const mockStorage = {
        get: async () => oldState,
        set: async () => {}
      };

      const server = createTestServer();
      const transport = await setupTransport(server, {
        storage: mockStorage,
        enableJsonResponse: true
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "old-session"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "tools/list",
          params: {}
        })
      });

      // Should not throw
      const response = await transport.handleRequest(request);
      expect(response.status).toBe(200);

      // Session restored but capabilities not available (no initializeParams)
      expect(transport.sessionId).toBe("old-session");
      expect(server.server.getClientCapabilities()).toBeUndefined();
    });

    it("should persist initializeParams with empty capabilities", async () => {
      const server = createTestServer();
      let storedState: TransportState | undefined;

      const mockStorage = {
        get: async () => storedState,
        set: async (state: TransportState) => {
          storedState = state;
        }
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        storage: mockStorage,
        enableJsonResponse: true
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {}, // Empty but present
            clientInfo: { name: "test-client", version: "1.0" },
            protocolVersion: "2025-06-18"
          }
        })
      });

      const response = await transport.handleRequest(request);
      await response.json();

      expect(response.status).toBe(200);
      expect(storedState?.initializeParams).toBeDefined();
      expect(storedState?.initializeParams?.capabilities).toEqual({});
    });
  });

  describe("Session Management", () => {
    it("should use custom sessionIdGenerator", async () => {
      const server = createTestServer();
      let generatorCalled = false;

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => {
          generatorCalled = true;
          return "custom-generated-id";
        }
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      expect(generatorCalled).toBe(true);
      expect(response.headers.get("mcp-session-id")).toBe(
        "custom-generated-id"
      );
      expect(transport.sessionId).toBe("custom-generated-id");
    });

    it("should fire onsessioninitialized callback", async () => {
      const server = createTestServer();
      let callbackSessionId: string | undefined;
      let callbackCalled = false;

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "callback-test-session",
        onsessioninitialized: (sessionId: string) => {
          callbackCalled = true;
          callbackSessionId = sessionId;
        }
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(request);

      expect(callbackCalled).toBe(true);
      expect(callbackSessionId).toBe("callback-test-session");
    });

    it("should only call onsessioninitialized once per session", async () => {
      const server = createTestServer();
      let callbackCount = 0;

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "single-callback-session",
        onsessioninitialized: () => {
          callbackCount++;
        }
      });

      // First request - initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      const followupRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "single-callback-session"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      await transport.handleRequest(followupRequest);

      expect(callbackCount).toBe(1);
    });
  });

  describe("JSON Response Mode", () => {
    it("should return JSON response when enableJsonResponse is true", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        enableJsonResponse: true
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");

      const body = await response.json();
      expect(body).toBeDefined();
      expect((body as JSONRPCRequest).jsonrpc).toBe("2.0");
    });

    it("should return SSE stream when enableJsonResponse is false", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        enableJsonResponse: false
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    });

    it("should return JSON when enableJsonResponse is true regardless of Accept header order", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        enableJsonResponse: true
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/json");
    });
  });

  describe("relatedRequestId Routing", () => {
    let transport: WorkerTransport;
    let postStreamController: ReadableStreamDefaultController<Uint8Array>;
    let getStreamController: ReadableStreamDefaultController<Uint8Array>;
    type WriterSink = { write: (chunk: Uint8Array) => void };
    let postStreamWriter: WriterSink & { write: ReturnType<typeof vi.fn> };
    let getStreamWriter: WriterSink & { write: ReturnType<typeof vi.fn> };
    let postStreamData: string[] = [];
    let getStreamData: string[] = [];

    // Type for accessing private properties during testing (whitebox testing).
    // These map directly onto the SDK's `_streamMapping` /
    // `_requestToStreamMapping` fields, so the test helpers below remain in
    // lock-step with the SDK transport that `WorkerTransport` extends.
    type TransportInternal = {
      _streamMapping: Map<string, unknown>;
      _requestToStreamMapping: Map<string | number, string>;
    };

    /**
     * Helper to set up mock streams on the transport for testing.
     * This is whitebox testing that accesses private fields via type assertion.
     *
     * The SDK transport stores streams as `{ controller, encoder }` where
     * `controller` is a `ReadableStreamDefaultController`. The mock controller
     * we build captures `enqueue` calls so tests can inspect the bytes that
     * the transport tried to send.
     */
    const setupMockStream = (
      transport: WorkerTransport,
      streamId: string,
      sink: WriterSink,
      encoder: TextEncoder,
      data: string[]
    ) => {
      const controller = {
        enqueue: (chunk: Uint8Array) => {
          data.push(new TextDecoder().decode(chunk));
          sink.write(chunk);
        },
        close: vi.fn(),
        error: vi.fn(),
        desiredSize: 1
      } as unknown as ReadableStreamDefaultController<Uint8Array>;
      const transportInternal = transport as unknown as TransportInternal;
      transportInternal._streamMapping.set(streamId, {
        controller,
        encoder,
        cleanup: vi.fn()
      });
      return controller;
    };

    /**
     * Helper to map a request ID to a stream ID for testing.
     */
    const mapRequestToStream = (
      transport: WorkerTransport,
      requestId: string | number,
      streamId: string
    ) => {
      const transportInternal = transport as unknown as TransportInternal;
      transportInternal._requestToStreamMapping.set(requestId, streamId);
    };

    /**
     * Helper to delete a stream from the transport for testing.
     */
    const deleteStream = (transport: WorkerTransport, streamId: string) => {
      const transportInternal = transport as unknown as TransportInternal;
      transportInternal._streamMapping.delete(streamId);
    };

    beforeEach(() => {
      // Reset data arrays
      postStreamData = [];
      getStreamData = [];

      // Create transport
      transport = new WorkerTransport({
        sessionIdGenerator: () => "test-session"
      });
      // The SDK refuses to route messages until the transport's `_started`
      // flag is set (normally set by `Server.connect()` -> `start()`).
      (transport as unknown as { _started: boolean })._started = true;

      const postEncoder = new TextEncoder();
      const getEncoder = new TextEncoder();

      postStreamWriter = {
        write: vi.fn() as unknown as WriterSink["write"] &
          ReturnType<typeof vi.fn>
      };
      getStreamWriter = {
        write: vi.fn() as unknown as WriterSink["write"] &
          ReturnType<typeof vi.fn>
      };

      postStreamController = setupMockStream(
        transport,
        "post-stream-1",
        postStreamWriter,
        postEncoder,
        postStreamData
      );
      getStreamController = setupMockStream(
        transport,
        "_GET_stream",
        getStreamWriter,
        getEncoder,
        getStreamData
      );
      void postStreamController;
      void getStreamController;
      mapRequestToStream(transport, "req-1", "post-stream-1");
    });

    describe("Server-to-client requests with relatedRequestId", () => {
      it("should route messages with relatedRequestId through the POST stream", async () => {
        const elicitationRequest: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "elicit-1",
          method: "elicitation/create",
          params: {
            message: "What is your name?",
            mode: "form",
            requestedSchema: {
              type: "object",
              properties: {
                name: { type: "string" }
              }
            }
          }
        };

        // Send with relatedRequestId pointing to req-1 (which maps to post-stream-1)
        await transport.send(elicitationRequest, { relatedRequestId: "req-1" });

        // Should go through POST stream
        expect(postStreamWriter.write).toHaveBeenCalled();
        expect(postStreamData.length).toBe(1);
        expect(postStreamData[0]).toContain("elicitation/create");
        expect(postStreamData[0]).toContain("What is your name?");

        // Should NOT go through GET stream
        expect(getStreamWriter.write).not.toHaveBeenCalled();
        expect(getStreamData.length).toBe(0);
      });

      it("should route multiple messages to their respective streams based on relatedRequestId", async () => {
        // Add another POST stream
        const postStreamWriter2 = { write: vi.fn() };
        const postStreamData2: string[] = [];
        const postEncoder2 = new TextEncoder();

        setupMockStream(
          transport,
          "post-stream-2",
          postStreamWriter2,
          postEncoder2,
          postStreamData2
        );
        mapRequestToStream(transport, "req-2", "post-stream-2");

        const message1: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "msg-1",
          method: "elicitation/create",
          params: { message: "Message for stream 1" }
        };

        const message2: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "msg-2",
          method: "elicitation/create",
          params: { message: "Message for stream 2" }
        };

        // Send to different streams
        await transport.send(message1, { relatedRequestId: "req-1" });
        await transport.send(message2, { relatedRequestId: "req-2" });

        // Each stream should receive its own message
        expect(postStreamWriter.write).toHaveBeenCalledTimes(1);
        expect(postStreamWriter2.write).toHaveBeenCalledTimes(1);
        expect(getStreamWriter.write).not.toHaveBeenCalled();
      });
    });

    describe("Server-to-client requests without relatedRequestId", () => {
      it("should route messages without relatedRequestId through the standalone GET stream", async () => {
        const notification: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "notif-1",
          method: "notifications/message",
          params: {
            level: "info",
            data: "Server notification"
          }
        };

        // Send without relatedRequestId
        await transport.send(notification);

        // Should go through GET stream
        expect(getStreamWriter.write).toHaveBeenCalled();
        expect(getStreamData.length).toBe(1);
        expect(getStreamData[0]).toContain("notifications/message");

        // Should NOT go through POST stream
        expect(postStreamWriter.write).not.toHaveBeenCalled();
        expect(postStreamData.length).toBe(0);
      });

      it("should not fail when standalone GET stream is not available", async () => {
        // Remove the GET stream
        deleteStream(transport, "_GET_stream");

        const notification: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "notif-2",
          method: "notifications/message",
          params: { level: "info", data: "Test" }
        };

        // Should not throw
        await expect(transport.send(notification)).resolves.toBeUndefined();
      });
    });

    describe("Response routing", () => {
      it("should route responses based on their message.id (overriding relatedRequestId)", async () => {
        const response = {
          jsonrpc: "2.0" as const,
          id: "req-1",
          result: { content: [{ type: "text" as const, text: "Response" }] }
        };

        // Even if we provide a different relatedRequestId, response should use message.id
        await transport.send(response, { relatedRequestId: "something-else" });

        // Should go through POST stream (because message.id="req-1" maps to post-stream-1)
        expect(postStreamWriter.write).toHaveBeenCalled();
        expect(postStreamData.length).toBeGreaterThan(0);
      });
    });

    describe("Error handling", () => {
      it("should throw error when relatedRequestId has no mapped stream", async () => {
        const message: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "msg-1",
          method: "elicitation/create",
          params: {}
        };

        await expect(
          transport.send(message, { relatedRequestId: "non-existent-id" })
        ).rejects.toThrow(/No connection established/);
      });

      it("should not send responses to standalone stream when requestId is not mapped", async () => {
        const response = {
          jsonrpc: "2.0" as const,
          id: "unknown-request",
          result: { content: [] }
        };

        // Should throw because the requestId is not mapped to any stream
        await expect(transport.send(response)).rejects.toThrow(
          /No connection established for request ID/
        );
      });
    });

    describe("Edge cases", () => {
      it("should use message.id for responses even when relatedRequestId matches a different mapped request", async () => {
        // Set up: req-1 -> post-stream-1, req-2 -> post-stream-2
        const postStreamWriter2 = { write: vi.fn() };
        const postStreamData2: string[] = [];
        setupMockStream(
          transport,
          "post-stream-2",
          postStreamWriter2,
          new TextEncoder(),
          postStreamData2
        );
        mapRequestToStream(transport, "req-2", "post-stream-2");

        // Send a response with id="req-2" but relatedRequestId="req-1"
        const response = {
          jsonrpc: "2.0" as const,
          id: "req-2",
          result: { content: [{ type: "text" as const, text: "Response" }] }
        };

        await transport.send(response, { relatedRequestId: "req-1" });

        // Should go through post-stream-2 (based on message.id="req-2")
        // NOT post-stream-1 (based on relatedRequestId="req-1")
        expect(postStreamWriter2.write).toHaveBeenCalled();
        expect(postStreamWriter.write).not.toHaveBeenCalled();
      });

      it("should handle multiple concurrent server-to-client requests with the same relatedRequestId", async () => {
        // Both elicitations reference the same originating request
        const elicitation1: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "elicit-1",
          method: "elicitation/create",
          params: { message: "First elicitation" }
        };

        const elicitation2: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "elicit-2",
          method: "elicitation/create",
          params: { message: "Second elicitation" }
        };

        // Both use the same relatedRequestId
        await transport.send(elicitation1, { relatedRequestId: "req-1" });
        await transport.send(elicitation2, { relatedRequestId: "req-1" });

        // Both should go through the same POST stream
        expect(postStreamWriter.write).toHaveBeenCalledTimes(2);
        expect(postStreamData.length).toBe(2);
        expect(postStreamData[0]).toContain("First elicitation");
        expect(postStreamData[1]).toContain("Second elicitation");
      });

      it("should handle relatedRequestId that points to a closed stream differently than missing stream", async () => {
        // Map req-2 to a stream id, but never register the stream itself
        // (simulating a connection that was closed mid-flight).
        mapRequestToStream(transport, "req-2", "closed-stream");

        const message: JSONRPCRequest = {
          jsonrpc: "2.0",
          id: "msg-1",
          method: "elicitation/create",
          params: {}
        };

        // The SDK's contract: silently drop the message when the stream is
        // gone but the request id mapping survived. This is a deliberate
        // change from the old hand-rolled WorkerTransport, which threw — the
        // SDK opted for resilience against the inherent close-during-send race.
        await expect(
          transport.send(message, { relatedRequestId: "req-2" })
        ).resolves.toBeUndefined();
        expect(postStreamWriter.write).not.toHaveBeenCalled();
        expect(getStreamWriter.write).not.toHaveBeenCalled();
      });
    });
  });

  describe("Resumability - EventStore", () => {
    it("should accept eventStore option", async () => {
      const server = createTestServer();

      const eventStore = {
        storeEvent: vi.fn(async () => "event-id"),
        replayEventsAfter: vi.fn(async () => "_GET_stream")
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        eventStore
      });

      expect(transport).toBeDefined();
    });

    it("should call replayEventsAfter when Last-Event-ID is provided on GET request", async () => {
      const server = createTestServer();
      let replayWasCalled = false;
      // The SDK scopes stream IDs to the session before they reach the event
      // store, so the store must hand back the ID it was given.
      let storedStreamId: string | undefined;

      const eventStore = {
        storeEvent: vi.fn(async (streamId: string) => {
          storedStreamId = streamId;
          return `${streamId}_100`;
        }),
        getStreamIdForEventId: vi.fn(async () => storedStreamId ?? ""),
        replayEventsAfter: vi.fn(async () => {
          replayWasCalled = true;
          return storedStreamId ?? "";
        })
      };

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        eventStore
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Open the standalone stream and store an event on it, then drop it
      const firstGet = await transport.handleRequest(
        new Request("http://example.com/", {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            "mcp-session-id": "test-session"
          }
        })
      );
      expect(firstGet.status).toBe(200);
      await transport.send({
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level: "info", data: "hello" }
      });
      expect(storedStreamId).toBeDefined();
      await firstGet.body?.cancel();

      // Reconnect with Last-Event-ID - this should trigger replayEventsAfter
      const reconnectRequest = new Request("http://example.com/", {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": "test-session",
          "Last-Event-ID": `${storedStreamId}_100`
        }
      });

      const response = await transport.handleRequest(reconnectRequest);
      expect(response.status).toBe(200);

      // Verify replayEventsAfter was called
      expect(replayWasCalled).toBe(true);
      expect(eventStore.replayEventsAfter).toHaveBeenCalledWith(
        `${storedStreamId}_100`,
        expect.objectContaining({ send: expect.any(Function) })
      );
    });

    it("replays standalone stream events from DurableObjectEventStore after the transport is recreated", async () => {
      const stub = env.TestOAuthAgent.get(
        env.TestOAuthAgent.idFromName(`event-store-${crypto.randomUUID()}`)
      );
      await runInDurableObject(stub, async (_instance, ctx) => {
        const stateKey = "worker-transport-state";
        const createTransport = async () =>
          setupTransport(createTestServer(), {
            sessionIdGenerator: () => "persisted-session",
            eventStore: new DurableObjectEventStore(ctx.storage),
            storage: {
              get: () => ctx.storage.get<TransportState>(stateKey),
              set: (state: TransportState) => ctx.storage.put(stateKey, state)
            }
          });

        const readEvents = async (response: Response, count: number) => {
          const reader = response.body!.getReader();
          const decoder = new TextDecoder();
          let text = "";
          const events: { id: string; data: string }[] = [];
          while (events.length < count) {
            const { value, done } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
            let end: number;
            while ((end = text.indexOf("\n\n")) !== -1) {
              const block = text.slice(0, end);
              text = text.slice(end + 2);
              const id = /^id: (.*)$/m.exec(block)?.[1];
              const data = /^data: (.*)$/m.exec(block)?.[1];
              if (id && data) events.push({ id, data });
            }
          }
          await reader.cancel();
          return events;
        };

        const getRequest = (lastEventId?: string) =>
          new Request("http://example.com/", {
            method: "GET",
            headers: {
              Accept: "text/event-stream",
              "mcp-session-id": "persisted-session",
              ...(lastEventId ? { "Last-Event-ID": lastEventId } : {})
            }
          });

        const notification = (data: string) => ({
          jsonrpc: "2.0" as const,
          method: "notifications/message",
          params: { level: "info" as const, data }
        });

        const first = await createTransport();
        const initResponse = await first.handleRequest(
          new Request("http://example.com/", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream"
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: "1",
              method: "initialize",
              params: {
                capabilities: {},
                clientInfo: { name: "test", version: "1.0" },
                protocolVersion: "2025-03-26"
              }
            })
          })
        );
        expect(initResponse.status).toBe(200);
        await initResponse.body?.cancel();

        const stream = await first.handleRequest(getRequest());
        expect(stream.status).toBe(200);
        await first.send(notification("first"));
        await first.send(notification("second"));
        const [firstEvent, secondEvent] = await readEvents(stream, 2);
        expect(JSON.parse(firstEvent.data).params.data).toBe("first");
        expect(JSON.parse(secondEvent.data).params.data).toBe("second");

        // A new transport over the same storage, as after hibernation
        const second = await createTransport();
        const replay = await second.handleRequest(getRequest(firstEvent.id));
        expect(replay.status).toBe(200);
        const [replayed] = await readEvents(replay, 1);
        expect(replayed.id).toBe(secondEvent.id);
        expect(JSON.parse(replayed.data).params.data).toBe("second");
      });
    });
  });

  describe("Standalone GET SSE Stream", () => {
    it("should allow one GET SSE stream per session", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // First GET should succeed
      const getRequest1 = new Request("http://example.com/", {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": "test-session"
        }
      });

      const response1 = await transport.handleRequest(getRequest1);
      expect(response1.status).toBe(200);

      // Second GET should fail with 409 Conflict
      const getRequest2 = new Request("http://example.com/", {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "mcp-session-id": "test-session"
        }
      });

      const response2 = await transport.handleRequest(getRequest2);
      expect(response2.status).toBe(409);

      const body = (await response2.json()) as { error: { message: string } };
      expect(body.error.message).toContain("Only one SSE stream");
    });

    it("should reject GET without Accept: text/event-stream", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // GET without proper Accept header
      const getRequest = new Request("http://example.com/", {
        method: "GET",
        headers: {
          Accept: "application/json",
          "mcp-session-id": "test-session"
        }
      });

      const response = await transport.handleRequest(getRequest);
      expect(response.status).toBe(406);

      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain("must accept text/event-stream");
    });
  });

  describe("DELETE Request and onsessionclosed", () => {
    it("should handle DELETE request and close session", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // DELETE to close session
      const deleteRequest = new Request("http://example.com/", {
        method: "DELETE",
        headers: {
          "mcp-session-id": "test-session"
        }
      });

      const response = await transport.handleRequest(deleteRequest);
      expect(response.status).toBe(200);
    });

    it("should fire onsessionclosed callback on DELETE", async () => {
      const server = createTestServer();
      let closedSessionId: string | undefined;
      let callbackCalled = false;

      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "close-test-session",
        onsessionclosed: (sessionId: string) => {
          callbackCalled = true;
          closedSessionId = sessionId;
        }
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // DELETE to close session
      const deleteRequest = new Request("http://example.com/", {
        method: "DELETE",
        headers: {
          "mcp-session-id": "close-test-session"
        }
      });

      await transport.handleRequest(deleteRequest);

      expect(callbackCalled).toBe(true);
      expect(closedSessionId).toBe("close-test-session");
    });

    it("keeps a deleted session deleted after a restart", async () => {
      let stored: TransportState | undefined;
      let writes = 0;
      const storage = {
        get: () => stored,
        set: (state: TransportState) => {
          writes++;
          stored = state;
        }
      };
      const options = { sessionIdGenerator: () => "test-session", storage };
      const sessionHeaders = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": "test-session",
        "MCP-Protocol-Version": "2025-03-26"
      };
      const listTools = () =>
        new Request("http://example.com/", {
          method: "POST",
          headers: sessionHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "2",
            method: "tools/list"
          })
        });

      const transport = await setupTransport(createTestServer(), options);
      await transport.handleRequest(
        new Request("http://example.com/", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            method: "initialize",
            params: {
              capabilities: {},
              clientInfo: { name: "test", version: "1.0" },
              protocolVersion: "2025-03-26"
            }
          })
        })
      );

      // A restart before the DELETE restores the session.
      const restarted = await setupTransport(createTestServer(), options);
      expect((await restarted.handleRequest(listTools())).status).toBe(200);

      const deleted = await restarted.handleRequest(
        new Request("http://example.com/", {
          method: "DELETE",
          headers: sessionHeaders
        })
      );
      expect(deleted.status).toBe(200);

      // A repeated DELETE is refused and stores nothing more.
      const writesAfterDelete = writes;
      const repeated = await restarted.handleRequest(
        new Request("http://example.com/", {
          method: "DELETE",
          headers: sessionHeaders
        })
      );
      expect(repeated.status).toBe(404);
      expect(writes).toBe(writesAfterDelete);

      // A restart after it does not.
      const afterDelete = await setupTransport(createTestServer(), options);
      const response = await afterDelete.handleRequest(listTools());
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain("Session not found");
    });

    it("does not store a DELETE on a transport without sessions", async () => {
      let stored: TransportState | undefined;
      const storage = {
        get: () => stored,
        set: (state: TransportState) => {
          stored = state;
        }
      };

      const transport = await setupTransport(createTestServer(), { storage });
      const deleted = await transport.handleRequest(
        new Request("http://example.com/", { method: "DELETE" })
      );
      expect(deleted.status).toBe(200);
      expect(stored).toBeUndefined();
    });

    it("should reject DELETE with wrong session ID", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // DELETE with wrong session ID
      const deleteRequest = new Request("http://example.com/", {
        method: "DELETE",
        headers: {
          "mcp-session-id": "wrong-session"
        }
      });

      const response = await transport.handleRequest(deleteRequest);
      expect(response.status).toBe(404);

      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain("Session not found");
    });
  });

  describe("closeSSEStream method", () => {
    it("should close SSE stream for specific request ID", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Make a tool call request to establish a stream
      const toolRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "tool-1",
          method: "tools/call",
          params: { name: "test-tool", arguments: { message: "test" } }
        })
      });

      const response = await transport.handleRequest(toolRequest);
      expect(response.status).toBe(200);

      // Close the stream for this request
      transport.closeSSEStream("tool-1");

      // The stream should be closed - subsequent operations on this request should fail
      // (The actual behavior depends on timing, but the stream cleanup should have been triggered)
    });

    it("silently swallows sends arriving after closeSSEStream() (race resilience)", async () => {
      // Regression test: when a request's stream has been deliberately torn
      // down via `closeSSEStream`, any send() the protocol layer still has
      // in-flight should noop rather than throw "No connection established".
      // The pre-refactor `WorkerTransport` returned silently in this case;
      // the SDK base class throws — we restore the silent behaviour in our
      // wrapper so the late send doesn't bubble as an unhandled rejection.
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "close-race-session"
      });

      transport.closeSSEStream("orphan-request");

      // Result responses and notifications keyed to the closed id are
      // both swallowed, regardless of whether the id arrives via
      // `message.id` or `relatedRequestId`.
      await expect(
        transport.send({
          jsonrpc: "2.0",
          id: "orphan-request",
          result: { content: [] }
        })
      ).resolves.toBeUndefined();

      await expect(
        transport.send(
          {
            jsonrpc: "2.0",
            id: "unrelated-notification-id",
            method: "notifications/progress",
            params: {}
          } as unknown as JSONRPCRequest,
          { relatedRequestId: "orphan-request" }
        )
      ).resolves.toBeUndefined();
    });
  });

  describe("Unsupported HTTP Methods", () => {
    it("should return 405 for unsupported methods", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const putRequest = new Request("http://example.com/", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({})
      });

      const response = await transport.handleRequest(putRequest);
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET, POST, DELETE, OPTIONS");
    });

    it("should return 405 for PATCH method", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const patchRequest = new Request("http://example.com/", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({})
      });

      const response = await transport.handleRequest(patchRequest);
      expect(response.status).toBe(405);
    });
  });

  describe("Batch Requests", () => {
    it("should handle batch JSON-RPC requests", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session",
        enableJsonResponse: true
      });

      // Initialize first
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Send batch request
      const batchRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session"
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: "batch-1",
            method: "tools/list",
            params: {}
          },
          {
            jsonrpc: "2.0",
            id: "batch-2",
            method: "prompts/list",
            params: {}
          }
        ])
      });

      const response = await transport.handleRequest(batchRequest);
      expect(response.status).toBe(200);
    });

    it("should reject batch containing initialize request with other messages", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const batchRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: "1",
            method: "initialize",
            params: {
              capabilities: {},
              clientInfo: { name: "test", version: "1.0" },
              protocolVersion: "2025-03-26"
            }
          },
          {
            jsonrpc: "2.0",
            id: "2",
            method: "tools/list",
            params: {}
          }
        ])
      });

      const response = await transport.handleRequest(batchRequest);
      expect(response.status).toBe(400);

      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain(
        "Only one initialization request is allowed"
      );
    });
  });

  describe("Notification Handling", () => {
    it("should return 202 for notification-only requests", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        sessionIdGenerator: () => "test-session"
      });

      // Initialize first
      const initRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      await transport.handleRequest(initRequest);

      // Send notification (no id field)
      const notificationRequest = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": "test-session"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      });

      const response = await transport.handleRequest(notificationRequest);
      expect(response.status).toBe(202);
    });
  });

  describe("Content-Type Validation", () => {
    it("should reject POST with wrong Content-Type", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Accept: "application/json, text/event-stream"
        },
        body: "not json"
      });

      const response = await transport.handleRequest(request);
      expect(response.status).toBe(415);

      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain(
        "Content-Type must be application/json"
      );
    });

    it("should reject POST missing Accept header for both JSON and SSE", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json" // Missing text/event-stream
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        })
      });

      const response = await transport.handleRequest(request);
      expect(response.status).toBe(406);

      const body = (await response.json()) as { error: { message: string } };
      expect(body.error.message).toContain(
        "must accept both application/json and text/event-stream"
      );
    });
  });

  describe("Parsed body handling", () => {
    it("should accept the SDK handleRequest(request, { parsedBody }) signature", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server, {
        enableJsonResponse: true
      });

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        }
      });

      const response = await transport.handleRequest(request, {
        parsedBody: {
          jsonrpc: "2.0",
          id: "1",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
            protocolVersion: "2025-03-26"
          }
        }
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result?: { protocolVersion: string };
      };
      expect(body.result?.protocolVersion).toBeDefined();
    });
  });

  describe("Invalid JSON Handling", () => {
    it("should return parse error for invalid JSON body", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: "{ invalid json }"
      });

      const response = await transport.handleRequest(request);
      expect(response.status).toBe(400);

      const body = (await response.json()) as { error: { code: number } };
      expect(body.error.code).toBe(-32700); // Parse error
    });

    it("should return error for invalid JSON-RPC message structure", async () => {
      const server = createTestServer();
      const transport = await setupTransport(server);

      const request = new Request("http://example.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({ invalid: "message" }) // Missing jsonrpc field
      });

      const response = await transport.handleRequest(request);
      expect(response.status).toBe(400);

      const body = (await response.json()) as { error: { code: number } };
      expect(body.error.code).toBe(-32700);
    });
  });
});
