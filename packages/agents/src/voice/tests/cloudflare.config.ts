import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "agents-voice-tests",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: [
      "nodejs_compat",
      "enable_nodejs_tty_module",
      "enable_nodejs_fs_module",
      "enable_nodejs_http_modules",
      "enable_nodejs_perf_hooks_module",
      "enable_nodejs_v8_module",
      "enable_nodejs_process_v2"
    ],
    entrypoint: "worker.ts",
    env: {
      TestVoiceAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestVoiceAgent"
      }),
      TestDiagnosticVoiceAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestDiagnosticVoiceAgent"
      }),
      TestEmptyResponseVoiceAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestEmptyResponseVoiceAgent"
      }),
      TestContextVoiceAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestContextVoiceAgent"
      }),
      TestAiSdkFullStreamVoiceAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestAiSdkFullStreamVoiceAgent"
      }),
      TestAiSdkTextStreamVoiceAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestAiSdkTextStreamVoiceAgent"
      }),
      TestPcm24kVoiceAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestPcm24kVoiceAgent"
      }),
      TestVoiceInputAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestVoiceInputAgent"
      }),
      TestDiagnosticVoiceInputAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestDiagnosticVoiceInputAgent"
      }),
      TestRejectCallVoiceInputAgent: bindings.durableObject({
        worker: "agents-voice-tests",
        exportName: "TestRejectCallVoiceInputAgent"
      })
    },
    exports: {
      TestVoiceAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestDiagnosticVoiceAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestEmptyResponseVoiceAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestContextVoiceAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestAiSdkFullStreamVoiceAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestAiSdkTextStreamVoiceAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestPcm24kVoiceAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestVoiceInputAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestDiagnosticVoiceInputAgent: exports.durableObject({
        storage: "sqlite"
      }),
      TestRejectCallVoiceInputAgent: exports.durableObject({
        storage: "sqlite"
      })
    }
  }
});
