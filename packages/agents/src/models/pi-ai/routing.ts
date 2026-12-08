/**
 * Where a pi-ai model's request goes on AI Gateway's provider-native path.
 *
 * A pi `Model` carries the vendor's own `baseUrl` and an `api` marker. Those
 * two are all the routing information the provider-native request needs, but neither
 * alone is enough: the gateway's `endpoint` is the vendor's request URL minus
 * that provider's own base, and the base differs per provider (groq serves
 * chat completions at `/openai/v1/chat/completions`, deepseek at
 * `/chat/completions`). So the api names the path pi's own client appends to
 * `model.baseUrl`, the two are joined, and `core/gateway-providers.ts` — the
 * same resolver the AI SDK module's routed `fetch` uses — maps the result onto
 * a provider slug and an endpoint. Nothing here knows a vendor's wire format;
 * pi's own converters build the body.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type GatewayProviderName,
  gatewaySlugForBaseUrl,
  isGatewayShapedUrl,
  resolveGatewayProvider
} from "../core/gateway-providers";
import { wireModelId } from "./catalog";

/** A path, or one that names the model, as Google's does. */
type ApiPath = string | ((model: Model<Api>) => string);

/**
 * Google's streaming call, which pi's Google SDK client makes: the model is in
 * the path, and `alt=sse` asks for server-sent events rather than a JSON array.
 * An id that is already Google's resource name (`models/…`, `tunedModels/…`)
 * is used as it is, as the SDK does.
 */
function googleStreamPath(model: Model<Api>): string {
  const id = wireModelId(model);
  const resource =
    id.startsWith("models/") || id.startsWith("tunedModels/")
      ? id
      : `models/${id}`;
  return `${resource}:streamGenerateContent?alt=sse`;
}

/**
 * The path each pi api speaks, relative to the model's own `baseUrl` — exactly
 * what pi's SDK clients append to it.
 */
const API_PATHS: Record<string, ApiPath> = {
  "anthropic-messages": "v1/messages",
  "google-generative-ai": googleStreamPath,
  "openai-completions": "chat/completions",
  "openai-responses": "responses"
};

/**
 * The provider-native `endpoint` for a gateway-shaped base URL, whose path
 * already ends at the provider slug, so what follows is the vendor's own path.
 */
const GATEWAY_ENDPOINTS: Record<string, ApiPath> = {
  "anthropic-messages": "v1/messages",
  "google-generative-ai": (model) => `v1beta/${googleStreamPath(model)}`,
  "openai-completions": "v1/chat/completions",
  "openai-responses": "v1/responses"
};

function pathFor(
  table: Record<string, ApiPath>,
  model: Model<Api>
): string | undefined {
  const path = table[model.api];
  return typeof path === "function" ? path(model) : path;
}

/** Where one model's request goes on the provider-native path. */
export interface GatewayRoute {
  provider: GatewayProviderName;
  endpoint: string;
}

/**
 * The gateway provider slug that serves a model, from its own base URL.
 *
 * @throws TypeError when the model carries no base URL, or one AI Gateway has
 * no provider for.
 */
export function gatewaySlugForModel(model: Model<Api>): GatewayProviderName {
  if (model.baseUrl === "") {
    throw new TypeError(
      `The model "${model.id}" has no baseUrl, so AI Gateway cannot tell which provider serves it.`
    );
  }
  return gatewaySlugForBaseUrl(model.baseUrl);
}

/** `https://api.groq.com/openai/v1` → `https://api.groq.com/openai/v1/`. */
function asBase(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
}

/**
 * The provider slug and endpoint one model's request travels on.
 *
 * @throws TypeError when the model has no base URL, when AI Gateway has no
 * provider for it, or when this module knows no path for the model's api.
 */
export function routeForModel(model: Model<Api>): GatewayRoute {
  const provider = gatewaySlugForModel(model);
  if (isGatewayShapedUrl(model.baseUrl)) {
    const endpoint = pathFor(GATEWAY_ENDPOINTS, model);
    if (endpoint === undefined) throw noEndpoint(model.api);
    return { endpoint, provider };
  }
  const path = pathFor(API_PATHS, model);
  if (path === undefined) throw noEndpoint(model.api);
  const resolved = resolveGatewayProvider(
    new URL(path, asBase(model.baseUrl)).toString()
  );
  // The base URL already resolved to a provider above, so the joined URL can
  // only fail to resolve if it left that provider's own host.
  if (resolved === undefined) {
    return { endpoint: pathFor(GATEWAY_ENDPOINTS, model) ?? path, provider };
  }
  return { endpoint: resolved.endpoint, provider: resolved.provider };
}

function noEndpoint(api: string): TypeError {
  return new TypeError(`No AI Gateway endpoint is known for the "${api}" API.`);
}
