import { describe, expect, it } from "vitest";
import {
  paymentRequiredMessage,
  toPaymentInfo
} from "../../../../examples/x402-mcp/src/payment";

describe("x402-mcp example payment dialog", () => {
  it("shows the resource and amount of x402 v2 requirements", () => {
    // Round-trip through the JSON the agent broadcasts, as the client sees it.
    const broadcast = JSON.stringify(
      paymentRequiredMessage("ab12", "square", [
        {
          scheme: "exact",
          network: "eip155:84532",
          amount: "10000",
          payTo: "0xabc"
        }
      ])
    );
    const info = toPaymentInfo(JSON.parse(broadcast));
    expect(info.amount).toBe("0.01");
    expect(info.resource).toBe("x402://square");
    expect(info.address).toBe("0xabc");
    expect(info.network).toBe("eip155:84532");
    expect(info.id).toBe("ab12");
  });
});
