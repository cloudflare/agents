import cloudflare from "@astrojs/cloudflare";
import react from "@astrojs/react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";

// https://astro.build/config
export default defineConfig({
  integrations: [react()],
  // The page itself is prerendered (see src/pages/index.astro). With "static",
  // the adapter would leave out the Worker, and with it the /mcp server.
  output: "server",
  // No sessions or image transforms, so the adapter adds no bindings for them.
  session: false,
  adapter: cloudflare({
    imageService: "passthrough",
    // GSAP sets timers when imported, which workerd doesn't allow.
    prerenderEnvironment: "node"
  }),
  vite: {
    plugins: [tailwindcss()]
  }
});
