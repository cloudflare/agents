import { aiGatewayLogAttributes, modelCallSpan } from "../../genai/telemetry";
import type { SemanticContext } from "../../genai/telemetry";

import { writeSpanAttributes } from "../../tracing/tracer";
import type {
  AgentSpan,
  AgentTracer,
  TracerLimits
} from "../../tracing/tracer";
import {
  captureAIGatewayLogFromModel,
  extractAIGatewayLogId
} from "../ai-gateway";
import {
  modelInputAttributes,
  outputMessageAttributes,
  toolDefinitionsAttributes
} from "../content";
import { setErrorRecording } from "../../otlp/tracing";
import type { AISDKRecording } from "../recording";
import {
  extractModelInfo,
  extractRequestSummary,
  finishAttributesFromResult
} from "./extract";
import type { ModelInfo } from "./extract";
import { finishWhenStreamCompletes } from "./streams";
import type { AISDKWrapLanguageModel } from "./types";

export function wrapModel(
  tracer: AgentTracer,
  wrapLanguageModel: AISDKWrapLanguageModel | undefined,
  model: unknown,
  parentOperation: string,
  recording: AISDKRecording,
  context: SemanticContext,
  boundToInvocation = false
): unknown {
  if (!wrapLanguageModel) {
    return model;
  }

  // Gateway-style string model ids can't take middleware; leave them to the
  // SDK's own resolution (the operation root span still carries the model).
  if (typeof model !== "object" || model === null) {
    return model;
  }

  const modelInfo = extractModelInfo(model);
  const aiGatewayLog = captureAIGatewayLogFromModel(model, modelInfo?.provider);
  return wrapLanguageModel({
    model: aiGatewayLog.model,
    middleware: {
      wrapGenerate: async ({ doGenerate, params }) => {
        const span = modelCallSpanForModel(
          "doGenerate",
          modelInfo,
          params,
          parentOperation,
          recording,
          context,
          tracer.limits
        );
        return tracer.withSpan(
          span.name,
          span.attributes,
          async (modelCall) => {
            aiGatewayLog.reset();
            try {
              setErrorRecording(modelCall, recording.errors);
              const result = await doGenerate();
              const messages = recording.messages();
              modelCall.finish({
                ...finishAttributesFromResult(result, {
                  aiGatewayLogId:
                    extractAIGatewayLogId(result) ?? aiGatewayLog.get(),
                  includeResponse: true
                }),
                ...outputMessageAttributes(
                  result,
                  messages,
                  tracer.limits,
                  messages ? recording.messageOptions() : undefined
                )
              });
              return result;
            } catch (cause: unknown) {
              recordAIGatewayLogOnError(modelCall, cause, aiGatewayLog.get());
              throw cause;
            }
          },
          boundToInvocation ? { boundToInvocation: true } : undefined
        );
      },
      wrapStream: async ({ doStream, params }) => {
        const span = modelCallSpanForModel(
          "doStream",
          modelInfo,
          params,
          parentOperation,
          recording,
          context,
          tracer.limits
        );
        // The provider call runs INSIDE the activation callback so its work
        // (fetch subrequests, etc.) nests under the chat span; the span stays
        // caller-owned because the stream outlives the callback.
        return tracer.openSpan(
          span.name,
          span.attributes,
          async (modelCall) => {
            aiGatewayLog.reset();
            try {
              setErrorRecording(modelCall, recording.errors);
              const startedAtMs = Date.now();
              const result = await doStream();
              return finishWhenStreamCompletes(result, modelCall, {
                aiGatewayLogId:
                  extractAIGatewayLogId(result) ?? aiGatewayLog.get(),
                includeAIGatewayLog: true,
                includeResponse: true,
                limits: tracer.limits,
                storeMessages: recording.newPolicy
                  ? () => recording.messages()
                  : recording.legacyMessages,
                messageOptions: recording.newPolicy
                  ? () => recording.messageOptions()
                  : undefined,
                startedAtMs
              });
            } catch (cause: unknown) {
              recordAIGatewayLogOnError(modelCall, cause, aiGatewayLog.get());
              modelCall.fail(cause);
              throw cause;
            }
          },
          boundToInvocation ? { boundToInvocation: true } : undefined
        );
      }
    }
  });
}

function recordAIGatewayLogOnError(
  span: AgentSpan,
  cause: unknown,
  capturedLogId: string | undefined
): void {
  writeSpanAttributes(
    span,
    aiGatewayLogAttributes(extractAIGatewayLogId(cause) ?? capturedLogId)
  );
}

function modelCallSpanForModel(
  operation: string,
  model: ModelInfo | undefined,
  params: unknown,
  parentOperation: string,
  recording: AISDKRecording,
  context: SemanticContext,
  limits?: TracerLimits
): ReturnType<typeof modelCallSpan> {
  const record =
    typeof params === "object" && params !== null
      ? (params as Record<string, unknown>)
      : {};
  const span = modelCallSpan({
    context,
    model: model?.modelId,
    operation,
    provider: model?.provider,
    request: extractRequestSummary(record, parentOperation)
  });
  const tools = recording.tools();
  return {
    ...span,
    attributes: {
      ...span.attributes,
      ...modelInputAttributes(record, recording, limits),
      ...toolDefinitionsAttributes(record.tools, tools !== "off", limits, {
        namesOnly: tools === "names"
      })
    }
  };
}
