// agent-think — a Think agent that reproduces and fixes cloudflare/agents
// issues in a container-backed Workspace. The gh-app webhook service (private,
// GitLab) calls the AgentThink entrypoint over a service binding, passing a
// short-lived GitHub App installation token; this worker holds no App creds.
//
// A deploy resets every Durable Object onto the new code: a running turn loses
// its container and spends minutes recovering. Check the command center for
// active runs before deploying.
import {
  bindings,
  defineConfig,
  defineContainer,
  defineWorker,
  exports,
  triggers
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The container image runs wsd. It is hosted by the SEPARATE `Sandbox` DO
// (not the Agent) so the compute host is decoupled from the Agent DO and can
// be pre-warmed / recycled by the warm pool. Full Linux userland (gh, git,
// npm, node, wrangler, curl) for repro deploys + fix verification.
const sandboxContainer = defineContainer({
  // The live application's name. Wrangler created it as <worker>-<class>;
  // another name here would create a second application.
  name: "agent-think-sandbox",
  image: { dockerfile: "./Dockerfile" },
  instanceType: "standard-2",
  maxInstances: 10
});

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "agent-think",
  entrypoint,
  compatibilityDate: "2026-06-11",
  // `enable_abortsignal_rpc` is required: CloudflareContainerBackend's health
  // probe passes an AbortSignal into `host.fetchPort(...)`, and the cross-DO
  // topology (Agent DO -> Sandbox DO) sends that call over Workers RPC.
  // Without the flag workerd rejects it with "AbortSignal serialization is
  // not enabled." and the backend never reaches readiness — every container
  // attach fails at stage=health and the backend restarts healthy containers.
  compatibilityFlags: ["nodejs_compat", "enable_abortsignal_rpc"],
  // The read-only thread UI (React SPA) is Vite's client build. The worker
  // runs first for /thread/* so its fetch handler serves index.html for those
  // routes (SPA fallback); other asset paths (JS/CSS) are served directly.
  // /agents/* must stay listed: the assets layer passes other unmatched
  // requests on to the worker, but not WebSocket upgrades, so without it every
  // wss:// connect fails.
  assets: {
    runWorkerFirst: ["/thread/*", "/agents/*", "/api/*"]
  },
  // Prime the fixed one-container warm pool every minute.
  triggers: [triggers.scheduled({ schedule: "* * * * *" })],
  observability: {
    enabled: true,
    logs: { enabled: true, invocationLogs: true },
    traces: { enabled: true }
  },
  exports: {
    // Owns only the Think turn, transcript, and submission state.
    ThinkAgent: exports.durableObject({ storage: "sqlite" }),
    // Same stable per-issue name; exclusively owns Workspace SQLite/VFS.
    WorkspaceAgent: exports.durableObject({ storage: "sqlite" }),
    // Container host, handed out by the warm pool.
    Sandbox: exports.durableObject({
      storage: "sqlite",
      container: sandboxContainer
    }),
    // Keeps one container pre-warmed; resolves session -> Sandbox.
    WarmPool: exports.durableObject({ storage: "sqlite" }),
    // Singleton registry behind the command-center UI (threads + metrics).
    CommandCenterAgent: exports.durableObject({ storage: "sqlite" })
  }
});

export default defineConfig(({ mode }) => ({
  accountId: "b8afc92c7a87f699592038b756153d22",
  containers: [sandboxContainer],
  worker: {
    ...worker,
    env: {
      ThinkAgent: bindings.durableObject({ worker, exportName: "ThinkAgent" }),
      WorkspaceAgent: bindings.durableObject({
        worker,
        exportName: "WorkspaceAgent"
      }),
      Sandbox: bindings.durableObject({ worker, exportName: "Sandbox" }),
      WarmPool: bindings.durableObject({ worker, exportName: "WarmPool" }),
      CommandCenter: bindings.durableObject({
        worker,
        exportName: "CommandCenterAgent"
      }),
      // The model is reached through AI Gateway, not this binding (see
      // src/model.ts). Local dev has remote bindings off (see vite.config.ts),
      // so a call to it would fail there.
      AI: bindings.ai(),
      // Private token broker. GitHub App credentials remain in gh-app; this
      // binding mints a fresh short-lived installation token for continuations.
      GITHUB_AUTH: bindings.worker({
        worker: "gh-app",
        exportName: "AgentThinkTokenBroker"
      }),
      // Worker Loader: the Workspace's "shell" backend (just-bash) runs in a
      // Dynamic Worker loaded through this binding.
      LOADER: bindings.workerLoader(),
      // Skills served to the model through Think's R2 skill source.
      // Seed with `pnpm run seed:r2` (uploads skills/**/SKILL.md under
      // `.agents/`). The deployed worker reads skills only from this bucket, so
      // an edit to skills/** changes nothing until you seed again.
      R2_SKILLS: bindings.r2({ name: "agent-think-skills" }),
      ASSETS: bindings.assets(),
      // Public origin used to build the live-thread share link returned to
      // gh-app, e.g. "https://agent-think.<account>.workers.dev" or a custom
      // route. The worker can't reliably know its own external hostname (custom
      // domains), so this is configured, not derived.
      PUBLIC_BASE_URL: bindings.text(
        "https://agent-think.agents-b8a.workers.dev"
      ),
      // For `cf dev` only, which passes the Worker just the .env keys declared
      // here (see .env_example). The deployed worker keeps the
      // CLOUDFLARE_AIG_TOKEN secret it already has, and must never get
      // LOCAL_DEV: it opens the unauthenticated /dev/* routes in src/index.ts.
      CLOUDFLARE_AIG_TOKEN: mode === "development" && bindings.secret(),
      LOCAL_DEV: mode === "development" && bindings.secret()
    }
  }
}));
