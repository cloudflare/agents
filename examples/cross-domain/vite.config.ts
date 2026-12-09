import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// No Cloudflare plugin: Vite serves the client on its own origin, and
// wrangler dev runs the agent on another (see the start script).
export default defineConfig({
  plugins: [react(), tailwindcss()]
});
