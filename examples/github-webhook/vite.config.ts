import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [agents(), react(), cloudflare()],
  server: {
    // Vite refuses requests for unknown hosts. Allow ngrok's, so that GitHub
    // can reach the dev server through it (see the README).
    allowedHosts: [
      ".ngrok-free.dev",
      ".ngrok-free.app",
      ".ngrok.dev",
      ".ngrok.app",
      ".ngrok.io"
    ]
  }
});
