import path from "node:path";
import { defineConfig } from "vitest/config";

// model.test.ts runs in Node (see vitest.config.ts for why). It needs its own
// config: the package's vite.config.ts has the Cloudflare plugin, which Vitest
// can't run with.
export default defineConfig({
  test: {
    name: "model",
    include: [path.join(import.meta.dirname, "model.test.ts")]
  }
});
