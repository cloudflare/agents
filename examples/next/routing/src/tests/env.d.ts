/// <reference types="@cloudflare/vitest-plugin/types" />

interface __TestEnv {
  UserHub: DurableObjectNamespace<import("../server").UserHub>;
  ChatAgent: DurableObjectNamespace<import("../server").ChatAgent>;
}

declare namespace Cloudflare {
  interface Env extends __TestEnv {}
  interface GlobalProps {
    mainModule: typeof import("./worker");
    durableNamespaces: "UserHub" | "ChatAgent";
  }
}

interface Env extends __TestEnv {}
