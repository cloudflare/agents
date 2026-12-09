/// <reference types="@cloudflare/vitest-plugin/types" />

interface __TestEnv {
  Supervisor: DurableObjectNamespace<import("../server").Supervisor>;
  LOADER: WorkerLoader;
}

declare namespace Cloudflare {
  interface Env extends __TestEnv {}
  interface GlobalProps {
    mainModule: typeof import("./worker");
    durableNamespaces: "Supervisor";
  }
}

interface Env extends __TestEnv {}
