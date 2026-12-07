import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import agents from "agents/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [agents(), react(), cloudflare(), tailwindcss()],
  resolve: {
    // In this monorepo the linked agents package can resolve its own copy
    // of React; use one copy for the whole app.
    dedupe: ["react", "react-dom"]
  }
});
