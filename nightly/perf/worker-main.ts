/**
 * The perf Worker as this repository's build runs it: everything in
 * worker.ts, and the direct app (direct.ts), which the latest release
 * cannot bundle.
 */
import { routeAgentRequest } from "agents";
import type { PerfDirect } from "./direct";
import base from "./worker";

export { PerfAgent, PerfChat, PerfParent, PerfThink } from "./worker";
export { PerfDirect } from "./direct";

type Env = Parameters<typeof base.fetch>[1] & {
  PerfDirect: DurableObjectNamespace<PerfDirect>;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const m = url.pathname.match(
      /^\/(run|since|abort|streaming)\/direct\/([^/]+)(?:\/(\w+))?$/
    );
    if (!m) {
      // The direct app's sockets, then everything worker.ts serves.
      if (url.pathname.startsWith("/agents/perf-direct/")) {
        return (
          (await routeAgentRequest(request, env)) ??
          new Response("Not found", { status: 404 })
        );
      }
      return base.fetch(request, env);
    }
    const [, verb, room, scenario] = m;
    const t0 = Date.now();
    const stub = env.PerfDirect.getByName(room);
    try {
      const value =
        verb === "abort"
          ? await stub.perfAbort().catch(() => ({ aborted: true }))
          : verb === "streaming"
            ? await stub.perfStreaming()
            : verb === "run"
              ? await stub.perf(
                  scenario,
                  url.searchParams.get("arg") ?? undefined,
                  {
                    reset: url.searchParams.get("reset") !== "0"
                  }
                )
              : await stub.perfSinceStart();
      return Response.json({ ok: true, rpcMs: Date.now() - t0, ...value });
    } catch (e) {
      return Response.json({
        ok: false,
        rpcMs: Date.now() - t0,
        error: String(e).slice(0, 300)
      });
    }
  }
};
