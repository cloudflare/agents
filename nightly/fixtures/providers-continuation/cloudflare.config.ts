import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.PROBE_NAME ?? "nightly-providers-continuation";

/**
 * The providers-continuation suite's Worker. The suite deploys it under a
 * unique name (`nightly-providers-continuation-<id>`) and deletes it when it
 * ends.
 * `shared/deploy.ts` sets the `PROBE_*` variables.
 */
export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    workersDev: true,
    env: {
      PROBE_KEY: bindings.text(process.env.PROBE_KEY ?? ""),
      BUILD: bindings.text(process.env.PROBE_BUILD ?? ""),
      AI: bindings.ai(),
      ProbeChat: bindings.durableObject({
        worker: name,
        exportName: "ProbeChat"
      }),
      ProbeThink: bindings.durableObject({
        worker: name,
        exportName: "ProbeThink"
      })
    },
    exports: {
      ProbeChat: exports.durableObject({ storage: "sqlite" }),
      ProbeThink: exports.durableObject({ storage: "sqlite" })
    }
  }
});
