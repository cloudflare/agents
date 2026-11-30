import path from "node:path";
import { defineConfig } from "vitest/config";

const scriptsDir = import.meta.dirname;

/** The score scripts' own tests, in Node (they read and write files). */
export default defineConfig({
  test: {
    name: "scripts",
    environment: "node",
    include: [path.join(scriptsDir, "**/*.test.ts")]
  }
});
