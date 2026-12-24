import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

// Builds the read-only thread UI (a small React SPA), served as the Worker's
// static assets, and the Worker itself (see cloudflare.config.ts). A build also
// builds the container image, so it needs Docker.
export default defineConfig({
  plugins: [
    agents(),
    react(),
    cloudflare({
      // Keep local dev off the production account. The AI binding would
      // otherwise open a remote session there, under this Worker's name, on
      // every start, and nothing uses it.
      remoteBindings: false,
      // The runtime types come from @cloudflare/workers-types.
      types: { includeRuntime: false }
    })
  ]
});
