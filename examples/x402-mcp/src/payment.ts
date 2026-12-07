export interface PaymentInfo {
  resource: string;
  address: string;
  network: string;
  amount: string;
  id: string;
}

/**
 * The `payment_required` message the agent broadcasts. x402 v2 requirements
 * have no `resource`, so it carries the paid tool's URL (`x402://<tool>`,
 * the one `paidTool` advertises) next to them.
 */
export function paymentRequiredMessage<R>(
  confirmationId: string,
  toolName: string,
  requirements: R[]
) {
  return {
    type: "payment_required" as const,
    confirmationId,
    resource: `x402://${toolName}`,
    requirements
  };
}

/** Turn a `payment_required` broadcast from the agent into dialog data. */
export function toPaymentInfo(message: {
  confirmationId?: string;
  resource?: string;
  requirements?: Record<string, unknown>[];
}): PaymentInfo {
  const p = message.requirements?.[0] || {};
  // x402 v2 requirements carry the price in `amount` (USDC atomic units).
  // They have no `resource`: the server adds the one being paid for.
  const amt = (Number(p.amount) / 1e6).toString();
  return {
    resource: message.resource || "—",
    address: (p.payTo as string) || "—",
    network: (p.network as string) || "—",
    amount: amt,
    id: message.confirmationId || "—"
  };
}
