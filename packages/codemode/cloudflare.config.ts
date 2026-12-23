import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "codemode",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: [
      "nodejs_compat",
      "enable_nodejs_tty_module",
      "enable_nodejs_fs_module",
      "enable_nodejs_http_modules",
      "enable_nodejs_perf_hooks_module",
      "enable_nodejs_v8_module",
      "enable_nodejs_process_v2"
    ],
    entrypoint: "src/index.ts",
    env: {
      LOADER: bindings.workerLoader()
    }
  }
});
