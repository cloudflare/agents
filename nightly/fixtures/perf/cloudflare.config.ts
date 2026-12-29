import { bindings, defineConfig, exports } from "cf/config";

const name = "nightly-perf";

/**
 * The perf report's Worker. It runs on local workerd only (`cf dev`), once on
 * the latest release and once on this repository. Mode `main` is this
 * repository's: it adds the direct app (direct.ts, pi.ts), which the latest
 * release cannot bundle.
 */
export default defineConfig(({ mode }) => {
  const agents = ["PerfThink", "PerfChat", "PerfAgent", "PerfParent"];
  if (mode === "main") agents.push("PerfDirect", "PerfPi");
  return {
    worker: {
      name,
      compatibilityDate: "2026-06-11",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: mode === "main" ? "worker-main.ts" : "worker.ts",
      env: Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          bindings.durableObject({ worker: name, exportName })
        ])
      ),
      exports: Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          exports.durableObject({ storage: "sqlite" })
        ])
      )
    }
  };
});
