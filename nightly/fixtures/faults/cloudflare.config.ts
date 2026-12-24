import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.PROBE_NAME ?? "nightly-faults";

/**
 * The fault suite's Worker. The suite deploys it under a unique name
 * (`nightly-faults-<id>`) and deletes it when it ends.
 * `shared/deploy.ts` sets the `PROBE_*` variables.
 */
export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    workersDev: true,
    // Kept after the Worker is deleted: what a red run's requests got back.
    observability: {
      logs: { enabled: true, headSamplingRate: 1, invocationLogs: true }
    },
    env: {
      PROBE_KEY: bindings.text(process.env.PROBE_KEY ?? ""),
      BUILD: bindings.text(process.env.PROBE_BUILD ?? ""),
      ProbeChat: bindings.durableObject({
        worker: name,
        exportName: "ProbeChat"
      }),
      ProbeThink: bindings.durableObject({
        worker: name,
        exportName: "ProbeThink"
      }),
      ProbeHub: bindings.durableObject({ worker: name, exportName: "ProbeHub" })
    },
    exports: {
      ProbeChat: exports.durableObject({ storage: "sqlite" }),
      ProbeThink: exports.durableObject({ storage: "sqlite" }),
      ProbeHub: exports.durableObject({ storage: "sqlite" })
    }
  }
});
