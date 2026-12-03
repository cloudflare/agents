import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "resumable-stream-chat",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/server.ts",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/agents/*"]
    },
    env: {
      ResumableStreamingChat: bindings.durableObject({
        worker: "resumable-stream-chat",
        exportName: "ResumableStreamingChat"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      })
    },
    exports: {
      ResumableStreamingChat: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
