/// <reference types="@cloudflare/vitest-plugin/types" />

interface __TestEnv {
  RoomObject: DurableObjectNamespace<import("../server").RoomObject>;
}

declare namespace Cloudflare {
  interface Env extends __TestEnv {}
  interface GlobalProps {
    mainModule: typeof import("./worker");
    durableNamespaces: "RoomObject";
  }
}

interface Env extends __TestEnv {}
