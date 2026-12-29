import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "mcp-worker-authenticated",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "src/server.ts",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/mcp", "/authorize", "/oauth/*", "/.well-known/*"]
    },
    env: {
      // The URL MCP clients connect to. Set it to your deployed URL, for example
      // https://mcp-worker-authenticated.<your-subdomain>.workers.dev/mcp
      MCP_RESOURCE: bindings.text("http://localhost:5173/mcp"),
      OAUTH_KV: bindings.kv({
        id: "your-kv-namespace-id"
      })
    }
  }
});
