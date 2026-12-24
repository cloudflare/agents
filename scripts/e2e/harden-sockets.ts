/**
 * Side-effect module for suites that SIGKILL or restart a dev server while
 * requests are in flight. `cf-dev.ts` imports it.
 */
import { setDefaultAutoSelectFamily, Socket } from "node:net";

// Disable happy-eyeballs dual-stack racing. When a probe `fetch`/WebSocket
// connects to a server that is mid-SIGKILL/restart, the abandoned racing socket
// can throw a connect-time `setTypeOfService` EINVAL that surfaces as an
// unhandled error and fails an otherwise-green run.
setDefaultAutoSelectFamily(false);

// The write-time variant: undici's `writeH1` calls `socket.setTypeOfService(...)`
// on every request when the socket exposes that method. Against a server being
// torn down the underlying `setsockopt(IP_TOS)` syscall returns EINVAL, which
// Node throws *synchronously* inside undici: no `fetch`/WebSocket call site can
// catch it, so it surfaces as an unhandled exception. The suites never use IP
// type-of-service, so make the optional setter best-effort: still apply it on
// healthy sockets, swallow the teardown EINVAL.
const proto = Socket.prototype as unknown as {
  setTypeOfService?: (tos: number) => unknown;
};
const original = proto.setTypeOfService;
if (typeof original === "function") {
  proto.setTypeOfService = function (this: unknown, tos: number) {
    try {
      return original.call(this, tos);
    } catch {
      return this;
    }
  };
}
