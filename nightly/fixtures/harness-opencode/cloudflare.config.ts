import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.PROBE_NAME ?? "nightly-opencode";

/**
 * The OpenCode suite's Worker. The suite deploys it under a unique name
 * (`nightly-opencode-<id>`), deploys it again mid-run for the code update
 * case, and deletes it when it ends.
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
      OpenCodeProbe: bindings.durableObject({
        worker: name,
        exportName: "OpenCodeProbe"
      }),
      Witness: bindings.durableObject({ worker: name, exportName: "Witness" })
    },
    exports: {
      OpenCodeProbe: exports.durableObject({ storage: "sqlite" }),
      Witness: exports.durableObject({ storage: "sqlite" })
    }
  }
});
