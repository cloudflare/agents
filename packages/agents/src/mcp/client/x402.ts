/**
 * X402 MCP Integration (v2)
 *
 * Based on:
 * - Coinbase's x402 (Apache 2.0): https://github.com/coinbase/x402
 * - @ethanniser and his work at https://github.com/ethanniser/x402-mcp
 */

import type {
  McpServer,
  RegisteredTool,
  ToolCallback
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolRequest,
  CallToolRequestOptions,
  Client as MCPClient
} from "@modelcontextprotocol/client";
import type {
  CallToolResult as V2CallToolResult,
  McpServer as V2McpServer,
  RegisteredTool as V2RegisteredTool,
  ServerContext as V2ServerContext
} from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ToolAnnotations
} from "@modelcontextprotocol/sdk/types.js";
import type {
  CallToolSchemaOrOptions,
  LegacyCallToolResultSchema
} from "./invoker";
import { bindMcpClient, type CompatibleMcpClient } from "./invoker-compat";
import type { z, ZodRawShape } from "zod";

// v2 imports from @x402/core
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import type { FacilitatorConfig, ResourceConfig } from "@x402/core/server";
import { x402Client } from "@x402/core/client";
import type {
  PaymentPayload,
  PaymentRequirements,
  PaymentRequired,
  Network
} from "@x402/core/types";

// v2 imports from @x402/evm
import { registerExactEvmScheme as registerServerEvmScheme } from "@x402/evm/exact/server";
import { registerExactEvmScheme as registerClientEvmScheme } from "@x402/evm/exact/client";
import type { ClientEvmSigner } from "@x402/evm";
import * as x402Evm from "@x402/evm";

// Re-export commonly used types for consumer convenience
export type {
  PaymentRequirements,
  PaymentRequired,
  Network
} from "@x402/core/types";
export type { FacilitatorConfig } from "@x402/core/server";
export type { ClientEvmSigner } from "@x402/evm";

/**
 * Map of legacy v1 network names to CAIP-2 identifiers.
 * Allows backward compatibility with v1 config.
 */
const LEGACY_NETWORK_MAP: Record<string, string> = {
  "base-sepolia": "eip155:84532",
  base: "eip155:8453",
  ethereum: "eip155:1",
  sepolia: "eip155:11155111"
};

/**
 * Normalize a network identifier to CAIP-2 format.
 * Accepts both legacy v1 names ("base-sepolia") and CAIP-2 ("eip155:84532").
 */
export function normalizeNetwork(network: string): Network {
  return (LEGACY_NETWORK_MAP[network] ?? network) as Network;
}

/*
  ======= SERVER SIDE =======
*/

export type X402Config = {
  /**
   * Network identifier.
   * Accepts both legacy names ("base-sepolia") and CAIP-2 format ("eip155:84532").
   */
  network: string;
  /** Payment recipient address */
  recipient: `0x${string}`;
  /** Facilitator configuration. Defaults to https://x402.org/facilitator */
  facilitator?: FacilitatorConfig;
  /** @deprecated No longer used in v2. The protocol version is determined automatically. */
  version?: number;
};

/**
 * The tool body passed to `paidTool`. On an SDK v1 server it is the v1
 * `ToolCallback`; on an SDK v2 server it receives the v2 `ServerContext`.
 */
export type PaidToolCallback<
  Args extends ZodRawShape,
  Server extends McpServer | V2McpServer = McpServer
> = Server extends V2McpServer
  ? (
      args: z.infer<z.ZodObject<Args>>,
      ctx: V2ServerContext
    ) => V2CallToolResult | Promise<V2CallToolResult>
  : ToolCallback<Args>;

export interface X402AugmentedServer<
  Server extends McpServer | V2McpServer = McpServer
> {
  paidTool<Args extends ZodRawShape>(
    name: string,
    description: string,
    priceUSD: number,
    paramsSchema: Args,
    annotations: ToolAnnotations,
    cb: PaidToolCallback<Args, Server>
  ): Server extends V2McpServer ? V2RegisteredTool : RegisteredTool;
}

type RequestMeta = Record<string, unknown>;
type HeaderGetter = { get(name: string): string | null };
type HeaderRecord = Record<string, string | string[] | undefined>;

/**
 * The parts of a tool handler's second argument that x402 reads. SDK v1
 * passes `{ _meta, requestInfo: { headers } }`, where headers is a plain
 * object (every SDK v1 transport lowercases the keys). SDK v2 passes
 * `{ mcpReq: { _meta }, http: { req } }`, where `req` is the web `Request`.
 */
type ToolHandlerContext = {
  _meta?: RequestMeta;
  requestInfo?: { headers?: HeaderGetter | HeaderRecord };
  mcpReq?: { _meta?: RequestMeta };
  http?: { req?: { headers?: HeaderGetter } };
};

function readHeader(
  headers: HeaderGetter | HeaderRecord | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    return (headers as HeaderGetter).get(name) ?? undefined;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as HeaderRecord)) {
    if (key.toLowerCase() !== wanted) continue;
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string") return first;
  }
  return undefined;
}

/**
 * Read the x402 payment token from a tool handler context of either SDK
 * generation. Request `_meta` wins over headers, and header names match
 * case-insensitively. `PAYMENT-SIGNATURE` is x402 v2; `X-PAYMENT` is v1.
 */
function readPaymentToken(extra: unknown): unknown {
  const ctx = (extra ?? {}) as ToolHandlerContext;
  const meta = ctx.mcpReq?._meta ?? ctx._meta;
  const headers = ctx.http?.req?.headers ?? ctx.requestInfo?.headers;
  return (
    meta?.["x402/payment"] ??
    readHeader(headers, "PAYMENT-SIGNATURE") ??
    readHeader(headers, "X-PAYMENT")
  );
}

/**
 * Add `paidTool` to an MCP server. Accepts an SDK v1 `McpServer`
 * (`@modelcontextprotocol/sdk`) or an SDK v2 `McpServer`
 * (`@modelcontextprotocol/server`).
 */
export function withX402<T extends V2McpServer>(
  server: T,
  cfg: X402Config
): T & X402AugmentedServer<V2McpServer>;
// The SDK v1 overload is last so `ReturnType<typeof withX402>` and generic
// v1 callers resolve to exactly the pre-v2 types.
export function withX402<T extends McpServer>(
  server: T,
  cfg: X402Config
): T & X402AugmentedServer;
export function withX402(
  server: McpServer | V2McpServer,
  cfg: X402Config
): (McpServer | V2McpServer) & X402AugmentedServer<McpServer | V2McpServer> {
  const network = normalizeNetwork(cfg.network);
  const facilitatorConfig: FacilitatorConfig = cfg.facilitator ?? {
    url: "https://x402.org/facilitator"
  };

  // Create v2 resource server with facilitator client
  const facilitatorClient = new HTTPFacilitatorClient(facilitatorConfig);
  const resourceServer = new x402ResourceServer(facilitatorClient);
  registerServerEvmScheme(resourceServer);

  // Lazy initialization: fetch supported kinds from facilitator on first use
  let initPromise: Promise<void> | null = null;
  function ensureInitialized(): Promise<void> {
    if (!initPromise) {
      initPromise = resourceServer.initialize().catch((err) => {
        initPromise = null; // allow retry on failure
        throw err;
      });
    }
    return initPromise;
  }

  function paidTool<Args extends ZodRawShape>(
    name: string,
    description: string,
    priceUSD: number,
    paramsSchema: Args,
    annotations: ToolAnnotations,
    toolCb: PaidToolCallback<Args, McpServer | V2McpServer>
  ) {
    // Both SDK generations accept a raw Zod shape and call the handler as
    // (args, ctx), so one registration serves either server. The public
    // callback type is enforced by X402AugmentedServer; internally the
    // context is opaque and forwarded to the tool body unchanged.
    const cb = toolCb as unknown as (
      args: unknown,
      extra: unknown
    ) => CallToolResult | Promise<CallToolResult>;
    return (server as McpServer).registerTool(
      name,
      {
        description,
        inputSchema: paramsSchema,
        annotations,
        _meta: {
          "agents-x402/paymentRequired": true,
          "agents-x402/priceUSD": priceUSD
        }
      },
      (async (args, extra) => {
        await ensureInitialized();

        // Build v2 payment requirements for this tool call
        const resourceConfig: ResourceConfig = {
          scheme: "exact",
          payTo: cfg.recipient,
          price: priceUSD,
          network,
          maxTimeoutSeconds: 300
        };

        let requirements: PaymentRequirements[];
        try {
          requirements =
            await resourceServer.buildPaymentRequirements(resourceConfig);
        } catch {
          const payload = { x402Version: 2, error: "PRICE_COMPUTE_FAILED" };
          return {
            isError: true,
            _meta: { "x402/error": payload },
            content: [{ type: "text", text: JSON.stringify(payload) }]
          } as const;
        }

        const resourceInfo = {
          url: `x402://${name}`,
          description,
          mimeType: "application/json"
        };

        const token = readPaymentToken(extra);

        const paymentRequired = (
          reason = "PAYMENT_REQUIRED",
          extraFields: Record<string, unknown> = {}
        ) => {
          const payload = {
            x402Version: 2,
            error: reason,
            resource: resourceInfo,
            accepts: requirements,
            ...extraFields
          };
          return {
            isError: true,
            _meta: { "x402/error": payload },
            content: [{ type: "text", text: JSON.stringify(payload) }]
          } as const;
        };

        if (!token || typeof token !== "string") return paymentRequired();

        // Decode the payment payload (base64-encoded JSON)
        let paymentPayload: PaymentPayload;
        try {
          paymentPayload = JSON.parse(decodePaymentToken(token));
        } catch {
          return paymentRequired("INVALID_PAYMENT");
        }

        // Find matching requirements for this payment
        const matchingReq = resourceServer.findMatchingRequirements(
          requirements,
          paymentPayload
        );
        if (!matchingReq) {
          return paymentRequired("INVALID_PAYMENT");
        }

        // Verify payment with facilitator
        try {
          const vr = await resourceServer.verifyPayment(
            paymentPayload,
            matchingReq
          );
          if (!vr.isValid) {
            return paymentRequired(vr.invalidReason ?? "INVALID_PAYMENT", {
              payer: vr.payer
            });
          }
        } catch {
          return paymentRequired("INVALID_PAYMENT");
        }

        // Execute the tool callback
        let result: CallToolResult;
        let failed = false;
        try {
          result = await cb(args, extra);
          if (
            result &&
            typeof result === "object" &&
            "isError" in result &&
            result.isError
          ) {
            failed = true;
          }
        } catch (e) {
          failed = true;
          result = {
            isError: true,
            content: [
              { type: "text", text: `Tool execution failed: ${String(e)}` }
            ]
          };
        }

        // Settle payment only on success
        if (!failed) {
          try {
            const s = await resourceServer.settlePayment(
              paymentPayload,
              matchingReq
            );
            if (s.success) {
              result._meta ??= {};
              result._meta["x402/payment-response"] = {
                success: true,
                transaction: s.transaction,
                network: s.network,
                payer: s.payer
              };
            } else {
              return paymentRequired(s.errorReason ?? "SETTLEMENT_FAILED");
            }
          } catch {
            return paymentRequired("SETTLEMENT_FAILED");
          }
        }

        return result;
      }) as ToolCallback<Args>
    );
  }

  Object.defineProperty(server, "paidTool", {
    value: paidTool,
    writable: false,
    enumerable: false,
    configurable: true
  });

  // Tell TS the object now also has the paidTool method
  return server as (McpServer | V2McpServer) &
    X402AugmentedServer<McpServer | V2McpServer>;
}

/*
  ======= CLIENT SIDE =======
*/

export interface X402AugmentedClient {
  callTool(
    x402ConfirmationCallback:
      | ((payment: PaymentRequirements[]) => Promise<boolean>)
      | null,
    params: CallToolRequest["params"],
    options?: CallToolRequestOptions
  ): Promise<CallToolResult>;
  /**
   * @deprecated Prefer the request-options overload. Explicit legacy result
   * schemas remain honored through the SDK v2 request funnel.
   */
  callTool(
    x402ConfirmationCallback:
      | ((payment: PaymentRequirements[]) => Promise<boolean>)
      | null,
    params: CallToolRequest["params"],
    resultSchema: LegacyCallToolResultSchema,
    options?: CallToolRequestOptions
  ): Promise<CallToolResult>;
}

export type X402ClientConfig = {
  /**
   * EVM account/signer for signing payment authorizations.
   * Use `privateKeyToAccount()` from viem/accounts to create one.
   */
  account: ClientEvmSigner;
  /**
   * Preferred network identifier (optional).
   * Accepts both legacy names ("base-sepolia") and CAIP-2 format ("eip155:84532").
   * When set, the client prefers payment requirements matching this network.
   * If omitted, the client automatically selects from available requirements.
   */
  network?: string;
  /** Maximum payment value in atomic units (default: 0.10 USDC = 100000) */
  maxPaymentValue?: bigint;
  /** @deprecated No longer used in v2. The protocol version is determined automatically. */
  version?: number;
  /** Confirmation callback for payment approval */
  confirmationCallback?: (payment: PaymentRequirements[]) => Promise<boolean>;
};

// Tokens are base64 of UTF-8 JSON. Clients before UTF-8 encoding sent base64
// of Latin-1 JSON, which is not valid UTF-8 when it has non-ASCII characters.
function decodePaymentToken(token: string): string {
  const binary = atob(token);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(binary, (c) => c.charCodeAt(0))
    );
  } catch {
    return binary;
  }
}

// Default stablecoins of @x402/evm before 2.23 (`DEFAULT_STABLECOINS` in
// 2.17), for versions that do not export the table. See `withX402Client`.
const LEGACY_EVM_DEFAULT_STABLECOINS: Record<string, { address: string }> = {
  "eip155:8453": { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  "eip155:84532": { address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
  "eip155:4326": { address: "0xFAfDdbb3FC7688494971a79cc65DCa3EF82079E7" },
  "eip155:143": { address: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603" },
  "eip155:988": { address: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736" },
  "eip155:2201": { address: "0x78Cf24370174180738C5B8E352B6D14c83a6c9A9" },
  "eip155:137": { address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" },
  "eip155:42161": { address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" },
  "eip155:421614": { address: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d" },
  "eip155:31612": { address: "0xdD468A1DDc392dcdbEf6db6e34E89AA338F9F186" },
  "eip155:31611": { address: "0x118917a40FAF1CD7a13dB0Ef56C86De7973Ac503" },
  "eip155:723487": { address: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" },
  "eip155:72344": { address: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb" },
  "eip155:36900": { address: "0x9cb8142aEBBcdc60AF7c97Af897A67A8f3CA71C2" },
  "eip155:190415": { address: "0x401eCb1D350407f13ba348573E5630B83638E30D" },
  "eip155:181228": { address: "0x401eCb1D350407f13ba348573E5630B83638E30D" },
  "eip155:50": { address: "0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1" },
  "eip155:51": { address: "0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4" }
};

class PaymentCapError extends Error {}
// Thrown when the selected requirement cannot be cap-checked; the caller
// returns the server's original 402 result, as before the hook existed.
class PaymentPassthroughError extends Error {}

export function withX402Client<T extends CompatibleMcpClient>(
  client: T,
  x402Config: X402ClientConfig
): X402AugmentedClient & T {
  const invoker = bindMcpClient(client);
  const { account } = x402Config;

  const maxPaymentValue = x402Config.maxPaymentValue ?? BigInt(100_000); // 0.10 USDC

  // Create v2 x402 payment client with EVM scheme support
  const paymentClient = new x402Client();
  registerClientEvmScheme(paymentClient, { signer: account });
  // @x402/core 2.23+ applies default spend controls (a $1 per-payment cap and
  // a default-asset allowlist) before selection. This client enforces
  // `maxPaymentValue` itself, so drop only the USD cap and keep the asset
  // allowlist: the cap compares atomic units, which mean different values in
  // different tokens. Older versions lack the method.
  // The allowlist asks the EVM scheme for its default assets, which
  // @x402/evm before 2.23 cannot answer, so it would reject every offer.
  // List the default stablecoins explicitly: the table @x402/evm exports in
  // some versions (2.17 does), plus a copy of it for older versions such as
  // 2.10 that keep it private.
  // Newer versions no longer export the table and answer the lookup themselves.
  const legacyDefaults = {
    ...LEGACY_EVM_DEFAULT_STABLECOINS,
    ...(
      x402Evm as {
        DEFAULT_STABLECOINS?: Record<string, { address: string }>;
      }
    ).DEFAULT_STABLECOINS
  };
  (
    paymentClient as {
      setSpendControls?: (controls: {
        maxAmountPerPayment: false;
        allowedAssets?: { network: string; asset: string }[];
      }) => unknown;
    }
  ).setSpendControls?.({
    maxAmountPerPayment: false,
    allowedAssets: Object.entries(legacyDefaults).map(
      ([network, { address }]) => ({ network, asset: address })
    )
  });

  // Payment requests whose selection reached the hook below. x402 selects a
  // requirement before it runs any hook, so a request that failed without
  // getting here offered nothing this client can sign.
  const selected = new WeakSet<PaymentRequired>();

  // Selection applies scheme support and network preference before this hook.
  // Enforce the cap on the requirement that will actually be signed. We throw
  // rather than return `{ abort: true }` because @x402/core rewraps an abort in
  // a plain Error, which would lose the typed errors the catch below relies on.
  paymentClient.onBeforePaymentCreation(
    async ({ paymentRequired, selectedRequirements }) => {
      selected.add(paymentRequired);
      const { scheme, amount } = selectedRequirements;
      if (scheme !== "exact") throw new PaymentPassthroughError();
      let value: bigint;
      try {
        value = BigInt(amount);
      } catch {
        throw new PaymentPassthroughError(); // malformed amount
      }
      if (value < 0n) throw new PaymentPassthroughError();
      if (value > maxPaymentValue) {
        throw new PaymentCapError(
          `Payment exceeds client cap: ${value} > ${maxPaymentValue}`
        );
      }
    }
  );

  // If a preferred network is specified, register a policy to prefer it
  if (x402Config.network) {
    const preferredNetwork = normalizeNetwork(x402Config.network);
    paymentClient.registerPolicy((_version, reqs) => {
      const matching = reqs.filter((r) => r.network === preferredNetwork);
      return matching.length > 0 ? matching : reqs;
    });
  }

  // Prefer offers within the cap, so an expensive first offer does not hide an
  // affordable one. With none, keep them all and let the hook above reject.
  paymentClient.registerPolicy((_version, reqs) => {
    const affordable = reqs.filter((r) => {
      if (r.scheme !== "exact" || !/^\d+$/.test(r.amount)) return false;
      return BigInt(r.amount) <= maxPaymentValue;
    });
    return affordable.length > 0 ? affordable : reqs;
  });

  const listTools = async (
    params?: Parameters<MCPClient["listTools"]>[0],
    options?: Parameters<MCPClient["listTools"]>[1]
  ) => {
    const toolsRes = await invoker.listTools(params, options);
    return {
      ...toolsRes,
      tools: toolsRes.tools.map((tool) => {
        let description = tool.description;
        // Check _meta for payment information (agents-x402/ is our extension for pre-advertising prices)
        if (tool._meta?.["agents-x402/paymentRequired"]) {
          const cost = tool._meta?.["agents-x402/priceUSD"]
            ? `$${tool._meta?.["agents-x402/priceUSD"]}`
            : "an unknown amount";
          description += ` (This is a paid tool, you will be charged ${cost} for its execution)`;
        }
        return {
          ...tool,
          description
        };
      })
    };
  };

  const callToolWithPayment = async (
    x402ConfirmationCallback:
      | ((payment: PaymentRequirements[]) => Promise<boolean>)
      | null,
    params: CallToolRequest["params"],
    schemaOrOptions?: CallToolSchemaOrOptions,
    options?: CallToolRequestOptions
  ): ReturnType<MCPClient["callTool"]> => {
    const invoke = (callParams: CallToolRequest["params"]) =>
      invoker.callTool(callParams, schemaOrOptions, options);
    const res = await invoke(params);

    // Check for x402 payment required error in response metadata
    const maybeX402Error = res._meta?.["x402/error"] as
      | (PaymentRequired & Record<string, unknown>)
      | undefined;

    if (
      res.isError &&
      maybeX402Error &&
      maybeX402Error.accepts &&
      Array.isArray(maybeX402Error.accepts) &&
      maybeX402Error.accepts.length > 0
    ) {
      // Snapshot the requirements: what is cap-checked and signed below is
      // this copy, not the server's result object or anything aliasing it.
      const accepts = structuredClone(
        maybeX402Error.accepts
      ) as PaymentRequirements[];
      const confirmationCallback =
        x402ConfirmationCallback ?? x402Config.confirmationCallback;

      // Use the confirmation callback if provided. It receives deep copies
      // so a retained reference cannot alter what is cap-checked and signed.
      if (
        confirmationCallback &&
        !(await confirmationCallback(
          accepts.map((req) => structuredClone(req))
        ))
      ) {
        return {
          isError: true,
          content: [{ type: "text", text: "User declined payment" }]
        };
      }

      // Reconstruct the PaymentRequired response for the v2 x402 client
      const paymentRequiredResponse: PaymentRequired = {
        x402Version: (maybeX402Error.x402Version as number) ?? 2,
        resource: (maybeX402Error.resource as PaymentRequired["resource"]) ?? {
          url: "",
          description: "",
          mimeType: "application/json"
        },
        accepts,
        extensions: maybeX402Error.extensions as
          | Record<string, unknown>
          | undefined
      };

      // Create the payment payload using the v2 x402 client
      let paymentPayload: PaymentPayload;
      try {
        paymentPayload = await paymentClient.createPaymentPayload(
          paymentRequiredResponse
        );
      } catch (error) {
        // Nothing this client can sign, or a selection it cannot cap-check:
        // return the server's 402 with its payment options, as before.
        if (
          error instanceof PaymentPassthroughError ||
          !selected.has(paymentRequiredResponse)
        ) {
          return res;
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                error instanceof PaymentCapError
                  ? error.message
                  : "Failed to create payment payload"
            }
          ]
        };
      }

      // Encode the payment payload as a base64 JSON token for MCP transport
      // UTF-8 first: btoa alone throws on characters outside Latin-1, and the
      // payload carries the resource description.
      let binary = "";
      for (const byte of new TextEncoder().encode(
        JSON.stringify(paymentPayload)
      )) {
        binary += String.fromCharCode(byte);
      }
      const token = btoa(binary);

      // Retry the tool call with the payment token
      return invoke({
        ...params,
        _meta: {
          ...params._meta,
          "x402/payment": token
        }
      });
    }

    return res;
  };

  const _client = client as X402AugmentedClient & T;
  Object.defineProperty(_client, "listTools", {
    value: listTools,
    writable: false,
    enumerable: false,
    configurable: true
  });
  Object.defineProperty(_client, "callTool", {
    value: callToolWithPayment,
    writable: false,
    enumerable: false,
    configurable: true
  });

  return _client;
}
