import { defineConfig } from "vitest/config";

// The search and call logic is plain TypeScript, so it runs in Node,
// without the app's Vite plugins.
export default defineConfig({
  test: { include: ["src/**/*.test.ts"] }
});
