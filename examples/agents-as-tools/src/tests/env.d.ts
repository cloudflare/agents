/// <reference types="@cloudflare/vitest-plugin/types" />

type _WorkerEnv = import("./worker").Env;

declare namespace Cloudflare {
  interface Env extends _WorkerEnv {
    // The production cloudflare.config.ts binds `AI` for `Researcher.synthesize`
    // and `Assistant.getModel`. Tests deliberately do not bind it (see
    // cloudflare.config.ts rationale): registry/replay tests don't trigger the
    // synthesis path, and the byte-stream test asserts the error path
    // that fires when `synthesize` is called without a binding.
    // Declared here so `src/server.ts` typechecks under the test
    // tsconfig.
    AI: Ai;
  }
  interface GlobalProps {
    mainModule: typeof import("./worker");
  }
}

interface Env extends Cloudflare.Env {}
