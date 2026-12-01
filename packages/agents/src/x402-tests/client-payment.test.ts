import { Client } from "@modelcontextprotocol/client";
import { x402Client } from "@x402/core/client";
import { describe, expect, it, vi } from "vitest";
import {
  withX402Client,
  type ClientEvmSigner,
  type PaymentRequirements
} from "../mcp/client/x402";

const requirement: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "10000",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  payTo: "0x1111111111111111111111111111111111111111",
  maxTimeoutSeconds: 300,
  extra: { name: "USDC", version: "2" }
};

// Use the real x402 selector and EVM scheme. Only MCP I/O and signing are stubbed.
function setup(
  accepts: PaymentRequirements[],
  network?: string,
  cap = 100000n
) {
  const client = new Client({ name: "payment-test", version: "1.0.0" });
  const callTool = vi
    .spyOn(client, "callTool")
    .mockResolvedValueOnce({
      isError: true,
      content: [],
      _meta: {
        "x402/error": {
          x402Version: 2,
          resource: { url: "x402://test", description: "Test" },
          accepts
        }
      }
    })
    .mockResolvedValue({ content: [{ type: "text", text: "Paid" }] });
  const signTypedData = vi
    .fn<ClientEvmSigner["signTypedData"]>()
    .mockResolvedValue(`0x${"11".repeat(65)}`);
  return {
    client: withX402Client(client, {
      account: {
        address: "0x2222222222222222222222222222222222222222",
        signTypedData
      },
      network,
      maxPaymentValue: cap
    }),
    callTool,
    signTypedData
  };
}

describe("x402 selected-payment cap", () => {
  it.each([
    { firstNetwork: "eip155:1", preferredNetwork: "base-sepolia" },
    { firstNetwork: "solana:unsupported", preferredNetwork: undefined }
  ] as const)(
    "rejects an expensive selection after $firstNetwork",
    async ({ firstNetwork, preferredNetwork }) => {
      const { client, callTool, signTypedData } = setup(
        [
          { ...requirement, network: firstNetwork, amount: "1" },
          { ...requirement, amount: "999999999" }
        ],
        preferredNetwork
      );
      const result = await client.callTool(null, { name: "test" });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        { type: "text", text: "Payment exceeds client cap: 999999999 > 100000" }
      ]);
      expect(signTypedData).not.toHaveBeenCalled();
      expect(callTool).toHaveBeenCalledOnce();
    }
  );

  it("still rejects a single over-cap requirement", async () => {
    const { client, callTool, signTypedData } = setup([
      { ...requirement, amount: "100001" }
    ]);
    expect((await client.callTool(null, { name: "test" })).isError).toBe(true);
    expect(signTypedData).not.toHaveBeenCalled();
    expect(callTool).toHaveBeenCalledOnce();
  });

  it.each(["1", "999999999"])(
    "pays an affordable selection when the unselected offer costs %s",
    async (amount) => {
      const { client, callTool, signTypedData } = setup(
        [{ ...requirement, network: "eip155:1", amount }, requirement],
        "base-sepolia"
      );
      expect(
        (await client.callTool(null, { name: "test" })).isError
      ).toBeUndefined();
      expect(signTypedData).toHaveBeenCalledOnce();
      expect(callTool).toHaveBeenCalledTimes(2);
      const token = callTool.mock.calls[1][0]._meta?.["x402/payment"] as string;
      expect(JSON.parse(atob(token)).accepted).toEqual(requirement);
    }
  );

  it("pays an affordable offer listed after an over-cap one", async () => {
    const { client, callTool, signTypedData } = setup([
      { ...requirement, amount: "2000000" },
      requirement
    ]);
    expect(
      (await client.callTool(null, { name: "test" })).isError
    ).toBeUndefined();
    expect(signTypedData).toHaveBeenCalledOnce();
    const token = callTool.mock.calls[1][0]._meta?.["x402/payment"] as string;
    expect(JSON.parse(atob(token)).accepted).toEqual(requirement);
  });

  type SpendControls = {
    maxAmountPerPayment: unknown;
    allowedAssets: { network: string; asset: string }[];
  };

  // Records what `withX402Client` passes to `setSpendControls`, which the
  // pinned @x402/core 2.17.0 lacks, using the given module instances.
  function captureSpendControls(
    core: typeof x402Client,
    wrap: typeof withX402Client
  ): SpendControls {
    const proto = core.prototype as unknown as {
      setSpendControls?: (controls: unknown) => unknown;
    };
    const original = Object.getOwnPropertyDescriptor(proto, "setSpendControls");
    const setSpendControls = vi.fn();
    proto.setSpendControls = setSpendControls;
    try {
      wrap(new Client({ name: "payment-test", version: "1.0.0" }), {
        account: {
          address: "0x2222222222222222222222222222222222222222",
          signTypedData: vi.fn()
        }
      });
    } finally {
      if (original) Object.defineProperty(proto, "setSpendControls", original);
      else delete proto.setSpendControls;
    }
    expect(setSpendControls).toHaveBeenCalledOnce();
    return setSpendControls.mock.calls[0][0] as SpendControls;
  }

  function expectDefaultAssetsOnly(controls: SpendControls) {
    expect(controls.maxAmountPerPayment).toBe(false);
    // @x402/evm before 2.23 cannot look up default assets, so the allowlist
    // lists its default stablecoins, and nothing else, explicitly.
    expect(controls.allowedAssets).toContainEqual({
      network: requirement.network,
      asset: requirement.asset
    });
    expect(controls.allowedAssets).not.toContainEqual(
      expect.objectContaining({
        asset: "0x3333333333333333333333333333333333333333"
      })
    );
  }

  it("keeps the @x402/core asset allowlist and drops only its USD cap", () => {
    expectDefaultAssetsOnly(captureSpendControls(x402Client, withX402Client));
  });

  it("lists default USDC when @x402/evm keeps its stablecoin table private", async () => {
    // @x402/evm 2.10 has the table but does not export it.
    vi.resetModules();
    vi.doMock("@x402/evm", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      DEFAULT_STABLECOINS: undefined
    }));
    try {
      const evm = await import("@x402/evm");
      expect(
        (evm as { DEFAULT_STABLECOINS?: unknown }).DEFAULT_STABLECOINS
      ).toBeUndefined();
      const core = await import("@x402/core/client");
      const { withX402Client: wrap } = await import("../mcp/client/x402");
      expectDefaultAssetsOnly(captureSpendControls(core.x402Client, wrap));
    } finally {
      vi.doUnmock("@x402/evm");
      vi.resetModules();
    }
  });

  it("ignores requirement mutations made through the confirmation callback", async () => {
    const { client, callTool, signTypedData } = setup([{ ...requirement }]);
    const result = await client.callTool(
      async (accepts) => {
        queueMicrotask(() =>
          queueMicrotask(() => {
            accepts[0].amount = "999999999";
          })
        );
        return true;
      },
      { name: "test" }
    );
    expect(result.isError).toBeUndefined();
    expect(signTypedData).toHaveBeenCalledOnce();
    const token = callTool.mock.calls[1][0]._meta?.["x402/payment"] as string;
    expect(JSON.parse(atob(token)).accepted.amount).toBe("10000");
  });

  it("ignores nested requirement mutations made through the confirmation callback", async () => {
    const { client, callTool, signTypedData } = setup([
      structuredClone(requirement)
    ]);
    const result = await client.callTool(
      async (accepts) => {
        queueMicrotask(() =>
          queueMicrotask(() => {
            (accepts[0].extra as { name: string }).name = "OtherToken";
          })
        );
        return true;
      },
      { name: "test" }
    );
    expect(result.isError).toBeUndefined();
    expect(signTypedData).toHaveBeenCalledOnce();
    const token = callTool.mock.calls[1][0]._meta?.["x402/payment"] as string;
    expect(JSON.parse(atob(token)).accepted.extra).toEqual({
      name: "USDC",
      version: "2"
    });
  });

  it("allows exactly the cap without number rounding", async () => {
    const cap = 9007199254740993n;
    const { client, signTypedData } = setup(
      [{ ...requirement, amount: String(cap) }],
      undefined,
      cap
    );
    expect(
      (await client.callTool(null, { name: "test" })).isError
    ).toBeUndefined();
    expect(signTypedData).toHaveBeenCalledOnce();
  });

  it.each<{ offers: string; accepts: PaymentRequirements[] }>([
    {
      offers: "only a non-exact offer",
      accepts: [{ ...requirement, scheme: "upto" }]
    },
    {
      offers:
        "a non-exact offer, then an exact offer on an unsupported network",
      accepts: [
        { ...requirement, scheme: "upto" },
        { ...requirement, network: "solana:unsupported" }
      ]
    }
  ])("returns the original 402 result for $offers", async ({ accepts }) => {
    const { client, callTool, signTypedData } = setup(accepts);
    const result = await client.callTool(null, { name: "test" });
    expect(result.isError).toBe(true);
    expect(result._meta?.["x402/error"]).toBeDefined();
    expect(signTypedData).not.toHaveBeenCalled();
    expect(callTool).toHaveBeenCalledOnce();
  });

  it.each(["-1", "1.5", "nope"])(
    "returns the original 402 result for malformed selected amount %s",
    async (amount) => {
      const { client, callTool, signTypedData } = setup([
        { ...requirement, amount }
      ]);
      const result = await client.callTool(null, { name: "test" });
      expect(result.isError).toBe(true);
      expect(result._meta?.["x402/error"]).toBeDefined();
      expect(signTypedData).not.toHaveBeenCalled();
      expect(callTool).toHaveBeenCalledOnce();
    }
  );
});

describe("x402 token encoding", () => {
  it("pays for a tool whose description is outside Latin-1", async () => {
    const client = new Client({ name: "payment-test", version: "1.0.0" });
    const callTool = vi
      .spyOn(client, "callTool")
      .mockResolvedValueOnce({
        isError: true,
        content: [],
        _meta: {
          "x402/error": {
            x402Version: 2,
            resource: { url: "x402://test", description: "Weather — in °C ☀" },
            accepts: [requirement]
          }
        }
      })
      .mockResolvedValue({ content: [{ type: "text", text: "Paid" }] });
    const wrapped = withX402Client(client, {
      account: {
        address: "0x2222222222222222222222222222222222222222",
        signTypedData: vi.fn().mockResolvedValue(`0x${"11".repeat(65)}`)
      }
    });
    const result = await wrapped.callTool(null, { name: "test" });
    expect(result.content).toEqual([{ type: "text", text: "Paid" }]);
    const token = (callTool.mock.calls[1][0]._meta as Record<string, string>)[
      "x402/payment"
    ];
    const decoded = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(token), (c) => c.charCodeAt(0))
      )
    );
    expect(decoded.resource.description).toBe("Weather — in °C ☀");
  });
});
