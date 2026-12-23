import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "chat",
    environment: "node",
    // A test that reaches its end without one assertion fails: it proves
    // nothing, and reads as coverage.
    expect: { requireAssertions: true },
    include: [path.join(import.meta.dirname, "**/*.test.ts")]
  }
});
