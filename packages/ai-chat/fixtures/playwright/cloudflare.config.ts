import { bindings, defineConfig, exports } from "cf/config";

const name = "ai-chat-playwright";

const agents = [
  "ChatAgent",
  "LlmChatAgent",
  "ClientToolAgent",
  "ClientToolApprovalAgent",
  "SlowAgent",
  "BadKeyAgent",
  "SanitizeAgent",
  "MaxPersistedAgent",
  "DataPartsAgent",
  "ResponseLlmAgent",
  "ResponseChainAgent"
];

/**
 * The deterministic suite (`e2e/playwright.config.ts`) drives only the mock
 * agents (ChatAgent, SlowAgent, DataPartsAgent, ...), so the default mode has no
 * `AI` binding: the Worker boots offline and instantly, with no "Establishing
 * remote connection..." gap. The Workers AI suite
 * (`e2e/playwright.llm.config.ts`) runs `cf dev --mode live`.
 */
export default defineConfig(({ mode }) => ({
  worker: {
    name,
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker.ts",
    env: {
      AI: mode === "live" && bindings.ai({ dev: { remote: true } }),
      ...Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          bindings.durableObject({ worker: name, exportName })
        ])
      )
    },
    exports: {
      ...Object.fromEntries(
        agents.map((exportName) => [
          exportName,
          exports.durableObject({ storage: "sqlite" })
        ])
      )
    }
  }
}));
