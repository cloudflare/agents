import { Agent, routeAgentRequest } from "agents";
import { withVoice, type VoiceTurnContext } from "agents/voice";
import { TelnyxJWTEndpoint } from "@cloudflare/voice-telnyx";
import { TelnyxSTT } from "@cloudflare/voice-telnyx/stt";
import { TelnyxTTS } from "@cloudflare/voice-telnyx/tts";
import { streamText } from "ai";
import { createWorkersAI } from "workers-ai-provider";

const VoiceAgent = withVoice(Agent);

const SYSTEM_PROMPT = `You are a friendly phone voice assistant powered by Cloudflare Workers and Telnyx. Keep responses concise, conversational, and suitable for a live phone call.`;
let warnedUnauthenticatedTelnyxTokenEndpoint = false;

export class MyVoiceAgent extends VoiceAgent<Env> {
  transcriber = new TelnyxSTT({
    apiKey: this.env.TELNYX_API_KEY,
    language: "en",
    interimResults: true
  });

  tts = new TelnyxTTS({
    apiKey: this.env.TELNYX_API_KEY,
    voice: "Telnyx.NaturalHD.astra"
  });

  async onTurn(transcript: string, context: VoiceTurnContext) {
    const workersAi = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersAi("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
        sessionAffinity: this.sessionAffinity
      }),
      instructions: SYSTEM_PROMPT,
      messages: [
        ...context.messages.map((message) => ({
          role: message.role as "user" | "assistant",
          content: message.content
        })),
        { role: "user" as const, content: transcript }
      ]
    });

    return result.stream;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/telnyx-token") {
      if (!env.TELNYX_CREDENTIAL_CONNECTION_ID) {
        return new Response(
          "TELNYX_CREDENTIAL_CONNECTION_ID is required for telephony",
          { status: 500 }
        );
      }

      if (!warnedUnauthenticatedTelnyxTokenEndpoint) {
        warnedUnauthenticatedTelnyxTokenEndpoint = true;
        console.warn(
          "[telnyx-voice-agent] /api/telnyx-token is using allowUnauthenticated: true for the local demo. Add an authorize() callback before deploying this endpoint publicly."
        );
      }

      const endpoint = new TelnyxJWTEndpoint({
        apiKey: env.TELNYX_API_KEY,
        credentialConnectionId: env.TELNYX_CREDENTIAL_CONNECTION_ID,
        // Local example only: production apps should provide an authorize()
        // callback before exposing browser-created Telnyx credentials.
        allowUnauthenticated: true
      });
      return endpoint.handleRequest(request);
    }

    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
