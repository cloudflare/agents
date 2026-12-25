import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  WebSearchError,
  renderWebSearchResults,
  createAIWebSearch,
  createHTTPWebSearch,
  type WebSearchCallOptions,
  type WebSearchRequest,
  type WebSearchResponse,
  type WebSearchSource
} from "../../web/search";
import {
  WebSearchError as AiSdkWebSearchError,
  webSearchTool as aiSdkWebSearchTool
} from "../../web/search/tools/ai-sdk";
import {
  WebSearchError as PiWebSearchError,
  webSearchTool as piWebSearchTool
} from "../../web/search/tools/pi";
import {
  WebSearchError as TanStackWebSearchError,
  webSearchTool as tanstackWebSearchTool
} from "../../web/search/tools/tanstack-ai";
import { createWebSearchToolCore } from "../../web/search/tool";

const RESPONSE: WebSearchResponse = {
  items: [
    {
      url: "https://blog.cloudflare.com/introducing-web-search-api/",
      title: "Introducing Web Search API via AI Gateway | Cloudflare Blog",
      description:
        "# Introducing Web Search API\n\n  Today,   we're announcing   Cloudflare's partnership with web search providers.",
      imageUrl: "https://blog.cloudflare.com/og.png",
      lastModifiedDate: "2026-10-02T14:16:00.000Z"
    },
    {
      url: "https://developers.cloudflare.com/ai-gateway/usage/web-search/",
      title: "  Web Search · Cloudflare AI Gateway docs  "
    }
  ],
  metadata: { query: "web search api", requestId: "req-1", latencyMs: 711 }
};

/** {@link RESPONSE} as a source returns it: titles trimmed. */
const READ_RESPONSE: WebSearchResponse = {
  ...RESPONSE,
  items: RESPONSE.items.map((item) => ({ ...item, title: item.title.trim() }))
};

// Error bodies as the live API returned them on 2026-10-05.
const PAYMENT_REQUIRED = {
  ok: false,
  error: {
    category: "gateway",
    code: "web_search_payment_required",
    status: 402,
    retryable: false,
    gatewayRequestId: "d51a8e10-8626-43fb-ab87-9b99ced441d9"
  }
};
const BYOK_NOT_CONFIGURED = {
  ok: false,
  error: {
    category: "credential",
    code: "web_search_byok_not_configured",
    status: 400,
    retryable: false,
    gatewayRequestId: "1a53627d-db48-4bf7-9e13-f3fa434a4f75"
  }
};
const VALIDATION_ENVELOPE = {
  success: false,
  errors: [{ code: 7000, message: "Invalid web search request body" }],
  messages: [
    {
      code: "too_big",
      maximum: 10,
      message: "Number must be less than or equal to 10",
      path: ["limit"]
    }
  ],
  result: null
};
const GATEWAY_MISSING = {
  success: false,
  result: [],
  messages: [],
  error: [
    {
      code: 2001,
      message: "Please configure AI Gateway in the Cloudflare dashboard"
    }
  ],
  name: "AiGatewayError",
  httpCode: 400,
  internalCode: 2001,
  message: "Please configure AI Gateway in the Cloudflare dashboard"
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

type WebSearchBindingRequest = {
  gatewayId: string;
  query: string;
  limit?: number;
  provider?: string;
  byokAlias?: string;
};

/** A fake `Ai` binding recording `websearch` calls. */
function fakeAI(respond: (request: WebSearchBindingRequest) => Response) {
  const calls: WebSearchBindingRequest[] = [];
  const binding = {
    websearch: async (request: WebSearchBindingRequest) => {
      calls.push(request);
      return respond(request);
    }
  } as unknown as Ai;
  return { binding, calls };
}

describe("renderWebSearchResults", () => {
  it("numbers results, collapses whitespace, and trims descriptions", () => {
    const text = renderWebSearchResults(RESPONSE, { maxDescriptionChars: 40 });
    expect(text).toBe(
      [
        '2 results for "web search api":',
        "",
        "1. Introducing Web Search API via AI Gateway | Cloudflare Blog",
        "https://blog.cloudflare.com/introducing-web-search-api/",
        "# Introducing Web Search API Today,…",
        "Modified: 2026-10-02T14:16:00.000Z",
        "",
        "2. Web Search · Cloudflare AI Gateway docs",
        "https://developers.cloudflare.com/ai-gateway/usage/web-search/"
      ].join("\n")
    );
  });

  it("cuts mid-word only when no space is near the limit", () => {
    const response = (description: string): WebSearchResponse => ({
      items: [{ url: "https://a.example", title: "A", description }],
      metadata: { query: "q", requestId: "r", latencyMs: 1 }
    });
    expect(
      renderWebSearchResults(response("alpha beta gamma delta"), {
        maxDescriptionChars: 14
      })
    ).toContain("\nalpha beta…");
    expect(
      renderWebSearchResults(response(`a ${"x".repeat(60)}`), {
        maxDescriptionChars: 40
      })
    ).toContain(`\na ${"x".repeat(37)}…`);
  });

  it("doesn't split a surrogate pair when no space is near the limit", () => {
    const text = renderWebSearchResults({
      items: [
        {
          url: "https://a.example",
          title: "A",
          description: "\u{1F600}".repeat(2000)
        }
      ],
      metadata: { query: "q", requestId: "r", latencyMs: 1 }
    });
    // encodeURIComponent throws on a lone surrogate.
    expect(() => encodeURIComponent(text)).not.toThrow();
  });

  it("passes descriptions through whole when untrimmed", () => {
    const text = renderWebSearchResults(RESPONSE, {
      maxDescriptionChars: Infinity
    });
    expect(text).toContain("partnership with web search providers.");
    expect(text).not.toContain("…");
  });

  it("says so when there are no results", () => {
    expect(
      renderWebSearchResults({ items: [], metadata: RESPONSE.metadata })
    ).toBe(
      'No results for "web search api". Try a broader or rephrased query.'
    );
  });
});

describe("createAIWebSearch", () => {
  it("sends the host's gateway, provider, and alias with the model's query", async () => {
    const ai = fakeAI(() => json(RESPONSE));
    const source = createAIWebSearch({
      binding: ai.binding,
      gateway: "my-gateway",
      provider: "exa",
      byokAlias: "team-key"
    });
    await expect(
      source.search({ query: "web search api", limit: 3 })
    ).resolves.toEqual(READ_RESPONSE);
    expect(ai.calls).toEqual([
      {
        gatewayId: "my-gateway",
        query: "web search api",
        limit: 3,
        provider: "exa",
        byokAlias: "team-key"
      }
    ]);
    expect(source.provider).toBe("exa");
  });

  it("defaults the gateway to 'default', the limit to 5, and leaves provider to the platform", async () => {
    const ai = fakeAI(() => json(RESPONSE));
    const source = createAIWebSearch({ binding: ai.binding });
    await source.search({ query: "q" });
    expect(ai.calls[0]).toMatchObject({ gatewayId: "default", limit: 5 });
    expect(ai.calls[0].provider).toBeUndefined();
    expect(source.provider).toBeUndefined();
  });

  it("explains which runtime is needed when the binding has no websearch()", async () => {
    const source = createAIWebSearch({ binding: {} as Ai });
    const failure = source.search({ query: "q", limit: 5 });
    await expect(failure).rejects.toMatchObject({
      name: "WebSearchError",
      status: 501,
      code: "web_search_unsupported_runtime",
      retryable: false
    });
    await expect(failure).rejects.toThrow(/workerd 1\.20260924\.1/);
  });

  it("rejects bad requests before calling the API", async () => {
    const ai = fakeAI(() => json(RESPONSE));
    const source = createAIWebSearch({ binding: ai.binding });
    await expect(
      source.search({ query: "   ", limit: 5 })
    ).rejects.toMatchObject({
      name: "WebSearchError",
      code: "invalid_web_search_input"
    });
    await expect(
      source.search({ query: "q", limit: 11 })
    ).rejects.toBeInstanceOf(WebSearchError);
    await expect(
      source.search({ query: "a".repeat(1025), limit: 1 })
    ).rejects.toBeInstanceOf(WebSearchError);
    expect(ai.calls).toHaveLength(0);
  });

  it.each([
    [
      "gateway-native",
      PAYMENT_REQUIRED,
      402,
      {
        status: 402,
        code: "web_search_payment_required",
        retryable: false,
        requestId: "d51a8e10-8626-43fb-ab87-9b99ced441d9"
      },
      /no credits and no provider key/
    ],
    [
      "credential",
      BYOK_NOT_CONFIGURED,
      400,
      { status: 400, code: "web_search_byok_not_configured" },
      /BYOK key alias is not configured/
    ],
    [
      "validation envelope",
      VALIDATION_ENVELOPE,
      400,
      {
        status: 400,
        code: "invalid_web_search_input",
        apiCode: 7000,
        retryable: false
      },
      /Invalid web search request body; limit: Number must be less than or equal to 10/
    ],
    [
      "gateway configuration",
      GATEWAY_MISSING,
      400,
      {
        status: 400,
        code: "web_search_gateway_not_configured",
        apiCode: 2001,
        retryable: false
      },
      /configure AI Gateway/
    ]
  ])("maps %s errors", async (_label, body, status, expected, message) => {
    const ai = fakeAI(() => json(body, status));
    const source = createAIWebSearch({ binding: ai.binding });
    const error = await source.search({ query: "q", limit: 1 }).catch((e) => e);
    expect(error).toBeInstanceOf(WebSearchError);
    expect(error).toMatchObject(expected);
    expect(error.message).toMatch(message);
  });

  it("treats a non-JSON failure as retryable when it's a server error", async () => {
    const ai = fakeAI(() => new Response("upstream down", { status: 502 }));
    const source = createAIWebSearch({ binding: ai.binding });
    await expect(source.search({ query: "q", limit: 1 })).rejects.toMatchObject(
      {
        status: 502,
        code: "web_search_unavailable",
        retryable: true,
        message: expect.stringContaining("upstream down")
      }
    );
  });

  it("treats rate limits and server errors with a JSON body as retryable", async () => {
    const rateLimited = createAIWebSearch({
      binding: fakeAI(() =>
        json(
          { success: false, errors: [{ code: 971, message: "Slow down" }] },
          429
        )
      ).binding
    });
    await expect(rateLimited.search({ query: "q" })).rejects.toMatchObject({
      status: 429,
      code: "web_search_rate_limited",
      apiCode: 971,
      retryable: true
    });
    const providerDown = createAIWebSearch({
      binding: fakeAI(() =>
        json(
          {
            ok: false,
            error: { code: "web_search_provider_error", status: 503 }
          },
          503
        )
      ).binding
    });
    await expect(providerDown.search({ query: "q" })).rejects.toMatchObject({
      status: 503,
      code: "web_search_provider_error",
      retryable: true
    });
  });

  it("keeps usable items from a 200 and drops or repairs the rest", async () => {
    const ai = fakeAI(() =>
      json({
        items: [
          { url: "https://a.example", title: "A", description: 42, extra: 1 },
          { url: "https://b.example" },
          { title: "no url" },
          "not an item",
          {
            url: "https://c.example",
            title: "  ",
            faviconUrl: "https://c.example/f.ico"
          }
        ],
        metadata: { latencyMs: "fast" }
      })
    );
    const source = createAIWebSearch({ binding: ai.binding });
    await expect(source.search({ query: "q" })).resolves.toEqual({
      items: [
        { url: "https://a.example", title: "A" },
        { url: "https://b.example", title: "https://b.example" },
        {
          url: "https://c.example",
          title: "https://c.example",
          faviconUrl: "https://c.example/f.ico"
        }
      ],
      metadata: { query: "q", requestId: "", latencyMs: 0 }
    });
  });

  it("stops waiting for the binding when the signal aborts", async () => {
    const never = { websearch: () => new Promise<Response>(() => {}) };
    const source = createAIWebSearch({ binding: never as unknown as Ai });
    const controller = new AbortController();
    const search = source.search({ query: "q" }, { signal: controller.signal });
    controller.abort(new Error("stop"));
    await expect(search).rejects.toThrow("stop");
  });

  it("does not call the binding when the signal is already aborted", async () => {
    const ai = fakeAI(() => json(RESPONSE));
    const source = createAIWebSearch({ binding: ai.binding });
    await expect(
      source.search(
        { query: "q" },
        { signal: AbortSignal.abort(new Error("stop")) }
      )
    ).rejects.toThrow("stop");
    expect(ai.calls).toHaveLength(0);
  });

  it("rejects a 200 that isn't a search response", async () => {
    const ai = fakeAI(() => json({ hello: "world" }));
    const source = createAIWebSearch({ binding: ai.binding });
    const error = await source.search({ query: "q", limit: 1 }).catch((e) => e);
    expect(error).toBeInstanceOf(WebSearchError);
    expect(error).toMatchObject({
      status: 200,
      code: "web_search_unavailable",
      retryable: true
    });
  });
});

describe("createHTTPWebSearch", () => {
  it("posts to the account's websearch endpoint with the gateway in the body", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const source = createHTTPWebSearch({
      accountId: "acct",
      apiToken: "tok",
      gateway: "gw",
      provider: "linkup",
      fetch: async (input, init) => {
        requests.push({ url: String(input), init: init ?? {} });
        return json(RESPONSE);
      }
    });
    await expect(source.search({ query: "q", limit: 2 })).resolves.toEqual(
      READ_RESPONSE
    );
    expect(requests[0].url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/websearch/"
    );
    expect(requests[0].init.method).toBe("POST");
    expect(new Headers(requests[0].init.headers).get("authorization")).toBe(
      "Bearer tok"
    );
    expect(JSON.parse(String(requests[0].init.body))).toEqual({
      query: "q",
      limit: 2,
      provider: "linkup",
      options: { gateway: { id: "gw" } }
    });
  });

  it("sends the trimmed query and BYOK alias to a safe URL, with the signal", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const source = createHTTPWebSearch({
      accountId: "acct/../x",
      apiToken: "tok",
      byokAlias: "team-key",
      baseUrl: "https://api.example.com/",
      fetch: async (input, init) => {
        requests.push({ url: String(input), init: init ?? {} });
        return json(RESPONSE);
      }
    });
    const controller = new AbortController();
    await source.search({ query: "  q  " }, { signal: controller.signal });
    expect(requests[0].url).toBe(
      "https://api.example.com/client/v4/accounts/acct%2F..%2Fx/ai/websearch/"
    );
    expect(requests[0].init.signal).toBe(controller.signal);
    expect(JSON.parse(String(requests[0].init.body))).toMatchObject({
      query: "q",
      limit: 5,
      byokAlias: "team-key",
      options: { gateway: { id: "default" } }
    });
  });

  it("maps error envelopes and non-JSON failures from fetch", async () => {
    const failing = (response: () => Response) =>
      createHTTPWebSearch({
        accountId: "acct",
        apiToken: "tok",
        fetch: async () => response()
      });
    await expect(
      failing(() => json(PAYMENT_REQUIRED, 402)).search({ query: "q" })
    ).rejects.toMatchObject({
      status: 402,
      code: "web_search_payment_required",
      retryable: false
    });
    await expect(
      failing(() => json(VALIDATION_ENVELOPE, 400)).search({ query: "q" })
    ).rejects.toMatchObject({ code: "invalid_web_search_input" });
    await expect(
      failing(
        () => new Response("<html>bad gateway</html>", { status: 502 })
      ).search({
        query: "q"
      })
    ).rejects.toMatchObject({
      status: 502,
      code: "web_search_unavailable",
      retryable: true
    });
  });
});

/** A source that never settles until its signal aborts. */
function hangUntilAborted(
  _request: WebSearchRequest,
  { signal }: WebSearchCallOptions = {}
): Promise<WebSearchResponse> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}

describe("createWebSearchToolCore", () => {
  const recording = () => {
    const requests: WebSearchRequest[] = [];
    const source: WebSearchSource = {
      search: async (request) => {
        requests.push(request);
        return RESPONSE;
      }
    };
    return { requests, source };
  };

  it("uses the host limit by default and caps the model's limit to it", async () => {
    const { requests, source } = recording();
    const core = createWebSearchToolCore({ source, limit: 3 });
    await core.run({ query: "a" });
    await core.run({ query: "b", limit: 2 });
    await core.run({ query: "c", limit: 10 });
    expect(requests.map((r) => r.limit)).toEqual([3, 2, 3]);
  });

  it("rejects invalid host configuration when the tool is created", () => {
    const source = recording().source;
    for (const limit of [0, 11, 2.5, Number.NaN]) {
      expect(() => createWebSearchToolCore({ source, limit })).toThrow(
        RangeError
      );
    }
    for (const maxDescriptionChars of [0, -1, 1.5]) {
      expect(() =>
        createWebSearchToolCore({ source, maxDescriptionChars })
      ).toThrow(RangeError);
    }
    expect(() => createWebSearchToolCore({ source, timeoutMs: 0 })).toThrow(
      RangeError
    );
    expect(() =>
      createWebSearchToolCore({ source, maxDescriptionChars: Infinity })
    ).not.toThrow();
    const ai = fakeAI(() => json(RESPONSE));
    expect(() =>
      createAIWebSearch({ binding: ai.binding, byokAlias: "has space" })
    ).toThrow(RangeError);
    expect(() =>
      createHTTPWebSearch({
        accountId: "a",
        apiToken: "t",
        byokAlias: "x".repeat(65)
      })
    ).toThrow(RangeError);
  });

  it("keeps provider when a wrapper spreads the source", async () => {
    const ai = fakeAI(() => json(RESPONSE));
    const inner = createAIWebSearch({ binding: ai.binding, provider: "exa" });
    const logged: WebSearchSource = {
      ...inner,
      search: (request, options) => inner.search(request, options)
    };
    const run = await createWebSearchToolCore({ source: logged }).run({
      query: "a"
    });
    expect(run.ok && run.output.provider).toBe("exa");
  });

  it("renders output with the host's maxDescriptionChars", () => {
    const core = createWebSearchToolCore({
      source: recording().source,
      maxDescriptionChars: 20
    });
    expect(core.render(RESPONSE)).toContain("# Introducing Web…");
  });

  it("returns the full response to the host and rendered text for the model", async () => {
    const core = createWebSearchToolCore({ source: recording().source });
    const run = await core.run({ query: "a" });
    expect(run.ok).toBe(true);
    if (!run.ok) return;
    expect(run.output).toEqual(RESPONSE);
    expect(run.text).toContain('2 results for "web search api"');
  });

  it("records the source's provider on the output", async () => {
    const source = Object.assign(recording().source, {
      provider: "exa" as const
    });
    const run = await createWebSearchToolCore({ source }).run({ query: "a" });
    expect(run.ok && run.output.provider).toBe("exa");
  });

  it("turns a failed search into an error result instead of throwing", async () => {
    const source: WebSearchSource = {
      search: async () => {
        throw new WebSearchError("No credits.", {
          status: 402,
          code: "web_search_payment_required"
        });
      }
    };
    const run = await createWebSearchToolCore({ source }).run({ query: "a" });
    expect(run.ok).toBe(false);
    if (run.ok) return;
    expect(run.error.message).toBe("No credits.");
    expect(run.text).toBe(
      "Web search is unavailable here (web_search_payment_required). Do not retry; answer without it and say that web search was unavailable."
    );
  });

  it("tells the model to retry once for retryable failures", async () => {
    const source: WebSearchSource = {
      search: async () => {
        throw new TypeError("socket hang up");
      }
    };
    const run = await createWebSearchToolCore({ source }).run({ query: "a" });
    expect(!run.ok && run.error).toMatchObject({
      status: 500,
      code: "web_search_unavailable",
      retryable: true,
      message: "socket hang up"
    });
    expect(!run.ok && run.text).toBe(
      "Web search failed temporarily (web_search_unavailable). You may retry once."
    );
  });

  it("tells the model to fix a rejected query", async () => {
    const ai = fakeAI(() => json(RESPONSE));
    const core = createWebSearchToolCore({ binding: ai.binding });
    const run = await core.run({ query: "   " });
    expect(!run.ok && run.text).toBe(
      "Web search rejected the query (Query must not be empty). Fix the query and try again."
    );
    expect(ai.calls).toHaveLength(0);
  });

  it("fails a search that outlives timeoutMs as retryable", async () => {
    const source: WebSearchSource = { search: hangUntilAborted };
    const run = await createWebSearchToolCore({ source, timeoutMs: 10 }).run({
      query: "a"
    });
    expect(!run.ok && run.error).toMatchObject({
      status: 504,
      code: "web_search_timeout",
      retryable: true
    });
  });

  it("times out a source that ignores the signal", async () => {
    const source: WebSearchSource = { search: () => new Promise(() => {}) };
    const run = await createWebSearchToolCore({ source, timeoutMs: 10 }).run({
      query: "a"
    });
    expect(!run.ok && run.error.code).toBe("web_search_timeout");
  });

  it("rethrows when the caller aborts instead of returning a failure", async () => {
    const source: WebSearchSource = { search: hangUntilAborted };
    const controller = new AbortController();
    const run = createWebSearchToolCore({ source }).run(
      { query: "a" },
      { signal: controller.signal }
    );
    controller.abort(new Error("user cancelled"));
    await expect(run).rejects.toThrow("user cancelled");
  });

  it("uses the host's description override", () => {
    const core = createWebSearchToolCore({
      source: recording().source,
      description: "Search our docs."
    });
    expect(core.description).toBe("Search our docs.");
  });
});

describe("adapters", () => {
  const okSource: WebSearchSource = { search: async () => RESPONSE };
  const failingSource: WebSearchSource = {
    search: async () => {
      throw new WebSearchError("no credits", {
        status: 402,
        code: "web_search_payment_required",
        requestId: "r"
      });
    }
  };
  const toolApi = {} as never;
  const context = { abortSignal: undefined } as never;

  it("pi: text for the model, full output in details, replay-safe", async () => {
    const tool = piWebSearchTool({ source: okSource });
    expect(tool.name).toBe("web_search");
    expect(tool.replay).toBe("safe");
    // Code mode lists a nested call by what it searched for.
    expect(tool.subject?.({ query: "a", limit: 3 })).toEqual({ query: "a" });
    const result = await tool.execute({ query: "a" }, toolApi, context);
    expect(result.isError).toBeUndefined();
    expect(result.output).toEqual([
      { type: "text", text: expect.stringContaining("2 results") }
    ]);
    expect(result.details).toEqual({ ok: true, output: RESPONSE });
    // Code mode scripts get the results as an object, trimmed as above.
    expect(result.structuredOutput).toEqual({
      query: "web search api",
      items: [
        {
          title: "Introducing Web Search API via AI Gateway | Cloudflare Blog",
          url: "https://blog.cloudflare.com/introducing-web-search-api/",
          description:
            "# Introducing Web Search API Today, we're announcing Cloudflare's partnership with web search providers.",
          lastModifiedDate: "2026-10-02T14:16:00.000Z"
        },
        {
          title: "Web Search · Cloudflare AI Gateway docs",
          url: "https://developers.cloudflare.com/ai-gateway/usage/web-search/"
        }
      ]
    });
  });

  it("pi: failures are error results with the API's code", async () => {
    const tool = piWebSearchTool({ source: failingSource });
    const result = await tool.execute({ query: "a" }, toolApi, context);
    expect(result.isError).toBe(true);
    expect(result.output).toEqual([
      {
        type: "text",
        text: expect.stringMatching(/^Web search is unavailable here/)
      }
    ]);
    expect(result.details).toEqual({
      ok: false,
      message: "no credits",
      status: 402,
      code: "web_search_payment_required",
      retryable: false,
      requestId: "r"
    });
  });

  it("ai-sdk: output is the response, toModelOutput renders it, failures throw", async () => {
    const tool = aiSdkWebSearchTool({
      source: okSource,
      maxDescriptionChars: 20
    });
    const output = await tool.execute({ query: "a" }, {});
    expect(output).toEqual(RESPONSE);
    const model = tool.toModelOutput({ output });
    expect(model.type).toBe("text");
    expect(model.value).toContain("# Introducing Web…");
    const error = await aiSdkWebSearchTool({ source: failingSource })
      .execute({ query: "a" }, {})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WebSearchError);
    expect(error).toMatchObject({
      code: "web_search_payment_required",
      message: expect.stringMatching(/^Web search is unavailable here/),
      cause: { message: "no credits" }
    });
  });

  it("pi and tanstack: trim descriptions to maxDescriptionChars", async () => {
    const pi = await piWebSearchTool({
      source: okSource,
      maxDescriptionChars: 20
    }).execute({ query: "a" }, toolApi, context);
    expect(pi.output).toEqual([
      { type: "text", text: expect.stringContaining("# Introducing Web…") }
    ]);
    const tanstack = await tanstackWebSearchTool({
      source: okSource,
      maxDescriptionChars: 20
    }).execute?.({ query: "a" });
    expect(tanstack).toContain("# Introducing Web…");
  });

  it("forwards each framework's abort signal to the source", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const source: WebSearchSource = {
      search: async (_request, options) => {
        signals.push(options?.signal);
        return RESPONSE;
      }
    };
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      piWebSearchTool({ source }).execute({ query: "a" }, toolApi, {
        abortSignal: controller.signal
      } as never)
    ).rejects.toThrow("cancelled");
    await expect(
      aiSdkWebSearchTool({ source }).execute(
        { query: "a" },
        { abortSignal: controller.signal }
      )
    ).rejects.toThrow("cancelled");
    await expect(
      tanstackWebSearchTool({ source }).execute?.({ query: "a" }, {
        abortSignal: controller.signal
      } as never)
    ).rejects.toThrow("cancelled");
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it("tells the model the host's limit without rejecting more", async () => {
    const pi = piWebSearchTool({ source: okSource, limit: 3 });
    const { properties } = pi.parameters as unknown as {
      properties: Record<string, { maximum?: number; description?: string }>;
    };
    const piLimit = properties.limit;
    expect(piLimit.maximum).toBeUndefined();
    expect(piLimit.description).toContain("at most 3");

    for (const schema of [
      aiSdkWebSearchTool({ source: okSource, limit: 3 }).inputSchema,
      tanstackWebSearchTool({ source: okSource, limit: 3 }).inputSchema
    ]) {
      const zod = schema as z.ZodType;
      expect(zod.safeParse({ query: "a", limit: 4 }).success).toBe(true);
      expect(zod.safeParse({ query: "a", limit: 0 }).success).toBe(false);
      expect(JSON.stringify(z.toJSONSchema(zod))).toContain("at most 3");
    }
  });

  it("re-exports WebSearchError from every adapter", () => {
    expect(PiWebSearchError).toBe(WebSearchError);
    expect(AiSdkWebSearchError).toBe(WebSearchError);
    expect(TanStackWebSearchError).toBe(WebSearchError);
  });

  it("tanstack: named web_search by default, returns the rendered text", async () => {
    const tool = tanstackWebSearchTool({ source: okSource });
    expect(tool.name).toBe("web_search");
    expect(
      tanstackWebSearchTool({ source: okSource, name: "search" }).name
    ).toBe("search");
    await expect(tool.execute?.({ query: "a" })).resolves.toContain(
      '2 results for "web search api"'
    );
  });

  it("tanstack: failures throw so TanStack AI reports an error result", async () => {
    const error = await Promise.resolve(
      tanstackWebSearchTool({ source: failingSource }).execute?.({ query: "a" })
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WebSearchError);
    expect(error).toMatchObject({
      code: "web_search_payment_required",
      message: expect.stringMatching(/^Web search is unavailable here/)
    });
  });
});
