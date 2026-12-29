import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

// Bindings to this Worker's own classes reference `worker`, not its name, so
// that they are typed.
const worker = defineWorker({
  name: "agents-playground",
  compatibilityDate: "2026-06-11",
  compatibilityFlags: ["nodejs_compat"],
  entrypoint,
  observability: {
    enabled: true
  },
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/agents/*", "/mcp-server", "/mcp-server/*"]
  },
  exports: {
    // Core demo agents
    StateAgent: exports.durableObject({
      storage: "sqlite"
    }),
    CallableAgent: exports.durableObject({
      storage: "sqlite"
    }),
    StreamingAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ScheduleAgent: exports.durableObject({
      storage: "sqlite"
    }),
    SqlAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ConnectionsAgent: exports.durableObject({
      storage: "sqlite"
    }),
    RoutingAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ReadonlyAgent: exports.durableObject({
      storage: "sqlite"
    }),
    RetryAgent: exports.durableObject({
      storage: "sqlite"
    }),
    // Durable execution demo agents
    DurableExecutionAgent: exports.durableObject({
      storage: "sqlite"
    }),
    // AI demo agents
    ChatAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ToolsAgent: exports.durableObject({
      storage: "sqlite"
    }),
    CodemodeAgent: exports.durableObject({
      storage: "sqlite"
    }),
    // Multi-agent demo agents
    SupervisorAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ChildAgent: exports.durableObject({
      storage: "sqlite"
    }),
    LobbyAgent: exports.durableObject({
      storage: "sqlite"
    }),
    RoomAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ManagerAgent: exports.durableObject({
      storage: "sqlite"
    }),
    FanoutWorkerAgent: exports.durableObject({
      storage: "sqlite"
    }),
    PipelineOrchestratorAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ValidatorStageAgent: exports.durableObject({
      storage: "sqlite"
    }),
    TransformStageAgent: exports.durableObject({
      storage: "sqlite"
    }),
    EnrichStageAgent: exports.durableObject({
      storage: "sqlite"
    }),
    // MCP demo agents
    PlaygroundMcpServer: exports.durableObject({
      storage: "sqlite"
    }),
    McpClientAgent: exports.durableObject({
      storage: "sqlite"
    }),
    // Workflow demo agents
    BasicWorkflowAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ApprovalAgent: exports.durableObject({
      storage: "sqlite"
    }),
    // Email demo agents
    ReceiveEmailAgent: exports.durableObject({
      storage: "sqlite"
    }),
    SecureEmailAgent: exports.durableObject({
      storage: "sqlite"
    }),
    // Voice demo agents
    PlaygroundVoiceAgent: exports.durableObject({
      storage: "sqlite"
    }),
    ProcessingWorkflow: exports.workflow({
      name: "ProcessingWorkflow"
    }),
    ApprovalWorkflow: exports.workflow({
      name: "ApprovalWorkflow"
    })
  }
});

export default defineConfig({
  worker: {
    ...worker,
    env: {
      EMAIL_SECRET: bindings.secret(),
      StateAgent: bindings.durableObject({
        worker,
        exportName: "StateAgent"
      }),
      CallableAgent: bindings.durableObject({
        worker,
        exportName: "CallableAgent"
      }),
      StreamingAgent: bindings.durableObject({
        worker,
        exportName: "StreamingAgent"
      }),
      ScheduleAgent: bindings.durableObject({
        worker,
        exportName: "ScheduleAgent"
      }),
      SqlAgent: bindings.durableObject({
        worker,
        exportName: "SqlAgent"
      }),
      ConnectionsAgent: bindings.durableObject({
        worker,
        exportName: "ConnectionsAgent"
      }),
      RoutingAgent: bindings.durableObject({
        worker,
        exportName: "RoutingAgent"
      }),
      ReadonlyAgent: bindings.durableObject({
        worker,
        exportName: "ReadonlyAgent"
      }),
      RetryAgent: bindings.durableObject({
        worker,
        exportName: "RetryAgent"
      }),
      DurableExecutionAgent: bindings.durableObject({
        worker,
        exportName: "DurableExecutionAgent"
      }),
      ChatAgent: bindings.durableObject({
        worker,
        exportName: "ChatAgent"
      }),
      ToolsAgent: bindings.durableObject({
        worker,
        exportName: "ToolsAgent"
      }),
      CodemodeAgent: bindings.durableObject({
        worker,
        exportName: "CodemodeAgent"
      }),
      SupervisorAgent: bindings.durableObject({
        worker,
        exportName: "SupervisorAgent"
      }),
      ChildAgent: bindings.durableObject({
        worker,
        exportName: "ChildAgent"
      }),
      LobbyAgent: bindings.durableObject({
        worker,
        exportName: "LobbyAgent"
      }),
      RoomAgent: bindings.durableObject({
        worker,
        exportName: "RoomAgent"
      }),
      ManagerAgent: bindings.durableObject({
        worker,
        exportName: "ManagerAgent"
      }),
      FanoutWorkerAgent: bindings.durableObject({
        worker,
        exportName: "FanoutWorkerAgent"
      }),
      PipelineOrchestratorAgent: bindings.durableObject({
        worker,
        exportName: "PipelineOrchestratorAgent"
      }),
      ValidatorStageAgent: bindings.durableObject({
        worker,
        exportName: "ValidatorStageAgent"
      }),
      TransformStageAgent: bindings.durableObject({
        worker,
        exportName: "TransformStageAgent"
      }),
      EnrichStageAgent: bindings.durableObject({
        worker,
        exportName: "EnrichStageAgent"
      }),
      PlaygroundMcpServer: bindings.durableObject({
        worker,
        exportName: "PlaygroundMcpServer"
      }),
      McpClientAgent: bindings.durableObject({
        worker,
        exportName: "McpClientAgent"
      }),
      BasicWorkflowAgent: bindings.durableObject({
        worker,
        exportName: "BasicWorkflowAgent"
      }),
      ApprovalAgent: bindings.durableObject({
        worker,
        exportName: "ApprovalAgent"
      }),
      ReceiveEmailAgent: bindings.durableObject({
        worker,
        exportName: "ReceiveEmailAgent"
      }),
      SecureEmailAgent: bindings.durableObject({
        worker,
        exportName: "SecureEmailAgent"
      }),
      PlaygroundVoiceAgent: bindings.durableObject({
        worker,
        exportName: "PlaygroundVoiceAgent"
      }),
      ProcessingWorkflow: bindings.workflow({
        name: "ProcessingWorkflow",
        worker,
        exportName: "ProcessingWorkflow"
      }),
      ApprovalWorkflow: bindings.workflow({
        name: "ApprovalWorkflow",
        worker,
        exportName: "ApprovalWorkflow"
      }),
      AI: bindings.ai({
        dev: {
          remote: true
        }
      }),
      LOADER: bindings.workerLoader()
    }
  }
});
