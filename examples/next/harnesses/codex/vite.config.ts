import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
  resolve: { dedupe: ["react", "react-dom"] },
  plugins: [
    react(),
    // The stress server (`cf dev --mode stress`) gets its own inspector port,
    // which scripts/heap.mjs connects to.
    cloudflare({ inspectorPort: mode === "stress" ? 9250 : 9241 }),
    tailwindcss()
  ]
}));
