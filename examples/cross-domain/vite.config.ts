import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The Worker. The client has its own config, vite.client.config.ts, so that
// it is served from a different origin.
export default defineConfig({
  plugins: [cloudflare()]
});
