import type { Telemetry } from "ai";
import { cloudflareTelemetry } from "../observability/ai";
import type { OTLPTracing } from "../observability/otlp/tracing";

declare const tracing: OTLPTracing;

const integration = cloudflareTelemetry({ tracing });
integration satisfies Telemetry;

const asTelemetry: Telemetry = integration;
void asTelemetry;
