import type {
  PiAbortResult,
  PiHarness,
  PiSession,
  PiSessionOptions
} from "../harness/pi";

declare const harness: PiHarness;
declare const session: PiSession;
declare const forwarded: PiSessionOptions & { operationId?: string };

// With no operation id, abort answers what it withdrew.
harness.abort() satisfies Promise<PiAbortResult>;
harness.abort({ session: "s" }) satisfies Promise<PiAbortResult>;
session.abort() satisfies Promise<PiAbortResult>;

// With one, whether it withdrew that operation.
harness.abort({ session: "s", operationId: "op" }) satisfies Promise<boolean>;
session.abort("op") satisfies Promise<boolean>;

// Options that may carry an id don't get the no-id answer.
harness.abort(forwarded) satisfies Promise<PiAbortResult | boolean>;
// @ts-expect-error A forwarded id can make it a boolean.
harness.abort(forwarded) satisfies Promise<PiAbortResult>;
declare const maybeId: string | undefined;
// @ts-expect-error Likewise for a session.
session.abort(maybeId) satisfies Promise<PiAbortResult>;
