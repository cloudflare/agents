import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.PROBE_NAME ?? "nightly-pi";

/**
 * The Pi suite's Worker. The suite deploys it under a unique name
 * (`nightly-pi-<id>`), deploys it again mid-run for the code update case,
 * and deletes it when it ends.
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
      // A real Browser Rendering session for the browser tool.
      BROWSER: bindings.browser(),
      // The browser tool and codemode run model code in Dynamic Workers.
      LOADER: bindings.workerLoader(),
      PiProbe: bindings.durableObject({ worker: name, exportName: "PiProbe" }),
      Witness: bindings.durableObject({ worker: name, exportName: "Witness" })
    },
    exports: {
      PiProbe: exports.durableObject({ storage: "sqlite" }),
      Witness: exports.durableObject({ storage: "sqlite" })
    }
  }
});
