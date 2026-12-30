import {
  experimental_decide as decide,
  experimental_evaluate as evaluate
} from "ai";
import { describe, expect, it } from "vitest";
import { CloudflareAIError, createAI } from "../../../models/ai-sdk";
import { asAi, fakeBinding, jsonResponse } from "./helpers";

const CLEF = "@cf/cloudflare/clef";
const CLEF_FLASH = "@cf/cloudflare/clef-flash";
const CLEF_2 = "@cf/cloudflare/clef-2";
const CLEF_OMNI = "@cf/cloudflare/clef-omni";

/** A Clef answer to the three questions below, as the live model shapes it. */
const clefBody = {
  answers: {
    severity: {
      confidence: 0.6667,
      legend: { "0": "No impact", "1": "Minor", "2": "Major", "3": "Critical" },
      probabilities: { "0": 0, "1": 0, "2": 0.3333, "3": 0.6667 },
      score: 2.6667,
      type: "score"
    },
    team: {
      choice: "technical",
      confidence: 0.9512,
      probabilities: { billing: 0.0402, sales: 0.0086, technical: 0.9512 },
      type: "choice"
    },
    urgent: { noul: 0.9731, type: "noul" }
  },
  model: "clef",
  usage: { input_tokens: 412, output_tokens: 0 }
};

const questions = {
  severity: {
    criteria: ["No impact", "Minor", "Major", "Critical"],
    instructions: "How severe is the customer impact?",
    type: "score"
  },
  team: {
    criteria: {
      billing: "Payments, invoices, and refunds",
      sales: "Plans and upgrades",
      technical: "Outages, errors, and configuration"
    },
    instructions: "Which team should handle this request?",
    type: "choice"
  },
  urgent: { instructions: "Is this support request urgent?", type: "boolean" }
} as const;

const STATE = "Checkout has been failing for every customer for the last hour.";

/** A one-question call, for the tests that only look at the request. */
function oneQuestion<State>(state: State) {
  return {
    questions: { ok: { instructions: "Is it ok?", type: "boolean" as const } },
    state
  };
}

const okBody = {
  answers: { ok: { noul: 0.5, type: "noul" } },
  model: "clef",
  usage: { input_tokens: 1, output_tokens: 0 }
};

describe("decision", () => {
  it("answers boolean, choice and score questions through experimental_decide", async () => {
    const binding = fakeBinding(() => jsonResponse(clefBody));
    const ai = createAI({ binding: asAi(binding) });
    const result = await decide({
      model: ai.decision(CLEF),
      questions,
      state: STATE
    });

    expect(result.answers).toEqual({
      severity: {
        probabilities: { "0": 0, "1": 0, "2": 0.3333, "3": 0.6667 },
        score: 2.6667,
        type: "score"
      },
      team: {
        choice: "technical",
        probabilities: { billing: 0.0402, sales: 0.0086, technical: 0.9512 },
        type: "choice"
      },
      urgent: { probability: 0.9731, type: "boolean" }
    });
    expect(result.usage).toEqual({
      inputTokens: 412,
      outputTokens: 0,
      totalTokens: 412
    });
    expect(result.rounding).toEqual({
      probabilityDecimals: 4,
      scoreDecimals: 4
    });
    expect(result.providerMetadata?.cloudflare).toMatchObject({
      answers: {
        severity: {
          confidence: 0.6667,
          legend: {
            "0": "No impact",
            "1": "Minor",
            "2": "Major",
            "3": "Critical"
          }
        },
        team: { confidence: 0.9512 }
      },
      gateway: "default",
      model: CLEF
    });
  });

  it("sends boolean as noul and names the variant in the body", async () => {
    const binding = fakeBinding(() => jsonResponse(clefBody));
    const ai = createAI({ binding: asAi(binding) });
    await ai.decision(CLEF).doDecide({
      questions,
      state: [{ text: STATE, type: "text" }]
    });

    expect(binding.calls[0].model).toBe(CLEF);
    expect(binding.calls[0].input).toEqual({
      model: "clef",
      questions: {
        severity: questions.severity,
        team: questions.team,
        urgent: {
          instructions: "Is this support request urgent?",
          type: "noul"
        }
      },
      state: STATE
    });
  });

  it("answers through experimental_evaluate, the older name", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    const result = await evaluate({
      model: ai.decision(CLEF),
      ...oneQuestion("s")
    });

    expect(result.answers.ok).toEqual({ probability: 0.5, type: "boolean" });
  });

  it.each([
    CLEF_FLASH,
    "@cf/cloudflare/clef-2",
    "@cf/cloudflare/clef-omni"
  ] as const)("selects the variant from model id %s", async (modelId) => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await decide({ model: ai.decisionModel(modelId), ...oneQuestion("s") });

    expect(binding.calls[0].model).toBe(modelId);
    expect(binding.calls[0].input.model).toBe(modelId.split("/").at(-1));
  });

  it("passes boolean criteria through", async () => {
    const binding = fakeBinding(() =>
      jsonResponse({ ...okBody, answers: { refund: okBody.answers.ok } })
    );
    const ai = createAI({ binding: asAi(binding) });
    await ai.decision(CLEF).doDecide({
      questions: {
        refund: {
          criteria: { false: null, true: "Issue a refund" },
          instructions: "Should the customer get a refund?",
          type: "boolean"
        }
      },
      state: [{ type: "json", value: { order: { id: 42 } } }]
    });

    expect(binding.calls[0].input.state).toEqual({ order: { id: 42 } });
    expect(binding.calls[0].input.questions).toEqual({
      refund: {
        criteria: { false: null, true: "Issue a refund" },
        instructions: "Should the customer get a refund?",
        type: "noul"
      }
    });
  });

  // The AI SDK lets a question go without instructions (a boolean needs only
  // a criterion), but Clef requires them and answers a 400 that names the
  // wrong fields, on every fallback leg.
  it("refuses a question without instructions before any request", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    const model = ai.decision(CLEF, { fallback: [CLEF_FLASH] });

    await expect(
      model.doDecide({
        questions: {
          refund: {
            criteria: { false: null, true: "Issue a refund" },
            instructions: null,
            type: "boolean"
          }
        },
        state: [{ text: STATE, type: "text" }]
      })
    ).rejects.toThrow(/"refund".*instructions/);
    await expect(
      model.doDecide({
        questions: {
          team: {
            criteria: { billing: "Payments", sales: null },
            type: "choice"
          }
        },
        state: [{ text: STATE, type: "text" }]
      })
    ).rejects.toThrow(/"team".*instructions/);
    await expect(
      model.doDecide({
        questions: {
          severity: {
            criteria: ["Low", "High"],
            instructions: "",
            type: "score"
          }
        },
        state: [{ text: STATE, type: "text" }]
      })
    ).rejects.toThrow(/"severity".*instructions/);
    expect(binding.calls).toHaveLength(0);
  });

  it("sends several state parts as an array and images beside them", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await ai.decision(CLEF).doDecide({
      ...oneQuestion([
        { text: "Review the receipt.", type: "text" },
        {
          data: { data: "iVBORw0KGgo=", type: "data" },
          mediaType: "image/png",
          type: "file"
        },
        {
          data: { data: new Uint8Array([0xff, 0xd8, 0xff]), type: "data" },
          mediaType: "image/*",
          type: "file"
        },
        { type: "json", value: { total: 12.5 } }
      ])
    });

    expect(binding.calls[0].input.state).toEqual([
      "Review the receipt.",
      { total: 12.5 }
    ]);
    expect(binding.calls[0].input.images).toEqual([
      { base64: "iVBORw0KGgo=", content_type: "image/png" },
      { base64: "/9j/", content_type: "image/jpeg" }
    ]);
  });

  it("reads a URL image once the AI SDK has downloaded it", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await decide({
      experimental_download: async () => [
        {
          data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          mediaType: "image/png"
        }
      ],
      model: ai.decision(CLEF),
      ...oneQuestion([
        { text: "Is it a cat?", type: "text" },
        {
          data: new URL("https://example.com/cat.png"),
          mediaType: "image/png",
          type: "file"
        }
      ])
    });

    expect(binding.calls[0].input.images).toEqual([
      { base64: "iVBORw==", content_type: "image/png" }
    ]);
  });

  it("refuses state it cannot read before any call", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await expect(
      ai.decision(CLEF).doDecide(
        oneQuestion([
          {
            data: { data: "JVBERi0=", type: "data" },
            mediaType: "application/pdf",
            type: "file"
          }
        ])
      )
    ).rejects.toThrow(/application\/pdf/);
    await expect(
      ai.decision(CLEF).doDecide(
        oneQuestion([
          {
            data: { type: "url", url: new URL("https://example.com/a.png") },
            mediaType: "image/png",
            type: "file"
          }
        ])
      )
    ).rejects.toThrow(/inline/);
    await expect(
      ai.decision(CLEF).doDecide(
        oneQuestion([
          {
            data: { data: "R0lGODlh", type: "data" },
            mediaType: "image/gif",
            type: "file"
          }
        ])
      )
    ).rejects.toThrow(/image\/gif/);
    await expect(
      ai.decision(CLEF).doDecide(
        oneQuestion([
          {
            data: { type: "url", url: new URL("https://example.com/a.mp4") },
            mediaType: "video/mp4",
            type: "file"
          }
        ])
      )
    ).rejects.toThrow(/inline/);
    expect(binding.calls).toHaveLength(0);
  });

  // Each variant checks its own image count, so this provider sends them all.
  it("sends more than four images", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await ai.decision(CLEF_2).doDecide(
      oneQuestion(
        Array.from({ length: 10 }, () => ({
          data: { data: "iVBORw0KGgo=", type: "data" as const },
          mediaType: "image/png",
          type: "file" as const
        }))
      )
    );

    expect(binding.calls[0].input.images).toHaveLength(10);
  });

  it("sends audio and video in their own fields", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await ai.decision(CLEF_OMNI).doDecide(
      oneQuestion([
        { text: "Does the caller sound upset?", type: "text" },
        {
          data: { data: "UklGRg==", type: "data" },
          mediaType: "audio/wav",
          type: "file"
        },
        {
          data: { data: new Uint8Array([0, 0, 0, 0x18]), type: "data" },
          mediaType: "video/mp4",
          type: "file"
        }
      ])
    );

    expect(binding.calls[0].input).toEqual({
      audio: [{ base64: "UklGRg==", content_type: "audio/wav" }],
      model: "clef-omni",
      questions: { ok: { instructions: "Is it ok?", type: "noul" } },
      state: "Does the caller sound upset?",
      videos: [{ base64: "AAAAGA==", content_type: "video/mp4" }]
    });
  });

  it("sends bare audio and video media types as audio/* and video/*", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await ai.decision(CLEF_OMNI).doDecide(
      oneQuestion([
        {
          data: { data: "UklGRg==", type: "data" },
          mediaType: "audio",
          type: "file"
        },
        {
          data: { data: "AAAAGA==", type: "data" },
          mediaType: "video",
          type: "file"
        }
      ])
    );

    expect(binding.calls[0].input.audio).toEqual([
      { base64: "UklGRg==", content_type: "audio/*" }
    ]);
    expect(binding.calls[0].input.videos).toEqual([
      { base64: "AAAAGA==", content_type: "video/*" }
    ]);
  });

  it("leaves out media fields the state has nothing for", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    await ai
      .decision(CLEF_OMNI)
      .doDecide(oneQuestion([{ text: "s", type: "text" }]));

    expect(binding.calls[0].input).not.toHaveProperty("images");
    expect(binding.calls[0].input).not.toHaveProperty("audio");
    expect(binding.calls[0].input).not.toHaveProperty("videos");
  });

  // A variant refuses media over its limits with a 422; the next leg may take
  // them, so it gets the same media.
  it("falls back with the same media when a leg refuses it", async () => {
    const binding = fakeBinding((call) =>
      call.model === CLEF_OMNI
        ? jsonResponse(
            {
              errors: [
                { code: 5006, message: "request exceeds the image count limit" }
              ],
              success: false
            },
            { status: 422 }
          )
        : jsonResponse({ ...okBody, model: "clef-2" })
    );
    const ai = createAI({ binding: asAi(binding) });
    const images = Array.from({ length: 10 }, () => ({
      data: { data: "iVBORw0KGgo=", type: "data" as const },
      mediaType: "image/png",
      type: "file" as const
    }));
    const result = await ai
      .decision(CLEF_OMNI, { fallback: [CLEF_2] })
      .doDecide(oneQuestion(images));

    expect(binding.calls.map((call) => call.model)).toEqual([
      CLEF_OMNI,
      CLEF_2
    ]);
    expect(binding.calls[1].input.images).toEqual(
      binding.calls[0].input.images
    );
    expect(binding.calls[1].input.images).toHaveLength(10);
    expect(result.response?.modelId).toBe(CLEF_2);
    expect(result.answers).toEqual({
      ok: { probability: 0.5, type: "boolean" }
    });
  });

  it("warns about call options Clef does not take", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    const result = await ai.decision(CLEF).doDecide({
      ...oneQuestion([{ text: "s", type: "text" }]),
      maxOutputTokens: 10,
      reasoning: "high"
    });

    expect(result.warnings).toEqual([
      { feature: "maxOutputTokens", type: "unsupported" },
      { feature: "reasoning", type: "unsupported" }
    ]);
    expect(binding.calls[0].input).not.toHaveProperty("max_tokens");
  });

  it("refuses an answer type it does not read", async () => {
    const binding = fakeBinding(() =>
      jsonResponse({ answers: { ok: { type: "rank" } }, model: "clef" })
    );
    const ai = createAI({ binding: asAi(binding) });
    const error = await Promise.resolve(
      ai.decision(CLEF).doDecide(oneQuestion([{ text: "s", type: "text" }]))
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CloudflareAIError);
    expect((error as CloudflareAIError).code).toBe("provider-error");
    expect((error as CloudflareAIError).message).toMatch(/"rank"/);
  });

  it("falls back to clef-flash, rebuilding the body for it", async () => {
    const binding = fakeBinding((call) =>
      call.model === CLEF
        ? jsonResponse(
            {
              error: [{ code: 3040, message: "Capacity exceeded" }],
              name: "AiGatewayError"
            },
            { status: 429 }
          )
        : jsonResponse({ ...okBody, model: "clef-flash" })
    );
    const ai = createAI({ binding: asAi(binding) });
    const result = await ai
      .decision(CLEF, { fallback: [CLEF_FLASH] })
      .doDecide(oneQuestion([{ text: "s", type: "text" }]));

    expect(binding.calls.map((call) => call.model)).toEqual([CLEF, CLEF_FLASH]);
    expect(binding.calls.map((call) => call.input.model)).toEqual([
      "clef",
      "clef-flash"
    ]);
    expect(result.response?.modelId).toBe(CLEF_FLASH);
  });

  // A leg that leaves a question unanswered is a leg we cannot use, so the
  // next leg gets a try; the AI SDK's own check runs only after fallback ends.
  it("falls back when a leg leaves a question unanswered", async () => {
    const binding = fakeBinding((call) =>
      call.model === CLEF
        ? jsonResponse({ ...okBody, answers: {} })
        : jsonResponse({ ...okBody, model: "clef-flash" })
    );
    const ai = createAI({ binding: asAi(binding) });
    const result = await ai
      .decision(CLEF, { fallback: [CLEF_FLASH] })
      .doDecide(oneQuestion([{ text: "s", type: "text" }]));

    expect(binding.calls.map((call) => call.model)).toEqual([CLEF, CLEF_FLASH]);
    expect(result.answers).toEqual({
      ok: { probability: 0.5, type: "boolean" }
    });
  });

  // The AI SDK wants exactly the questions asked, so an answer to one not
  // asked is left out rather than failing a usable leg.
  it("leaves out an answer to a question that was not asked", async () => {
    const binding = fakeBinding(() =>
      jsonResponse({
        ...okBody,
        answers: { ...okBody.answers, extra: { type: "rank" } }
      })
    );
    const ai = createAI({ binding: asAi(binding) });
    const result = await decide({
      model: ai.decision(CLEF),
      ...oneQuestion(STATE)
    });

    expect(result.answers).toEqual({
      ok: { probability: 0.5, type: "boolean" }
    });
  });

  // Clef's question ids allow `__proto__`, and JSON.parse makes it an own key
  // of the answers; assigning it would set the map's prototype instead.
  it("answers a question whose id is __proto__", async () => {
    const binding = fakeBinding(() =>
      jsonResponse(
        JSON.parse(
          '{"answers":{"__proto__":{"noul":0.25,"type":"noul"}},"model":"clef","usage":{"input_tokens":1,"output_tokens":0}}'
        )
      )
    );
    const ai = createAI({ binding: asAi(binding) });
    const { answers } = await decide({
      model: ai.decision(CLEF),
      questions: JSON.parse(
        '{"__proto__":{"instructions":"Is it ok?","type":"boolean"}}'
      ),
      state: STATE
    });

    expect(Object.keys(answers)).toEqual(["__proto__"]);
    expect(
      Object.getOwnPropertyDescriptor(answers, "__proto__")?.value
    ).toEqual({ probability: 0.25, type: "boolean" });
  });

  // Before ai@7.0.133 the AI SDK passed the state through as given (a string
  // or JSON) rather than as parts.
  it("refuses state that is not parts, naming the ai version it needs", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding) });
    const model = ai.decision(CLEF);
    const raw = (state: unknown) =>
      model.doDecide({
        ...oneQuestion([]),
        state: state as Parameters<typeof model.doDecide>[0]["state"]
      });

    await expect(raw(STATE)).rejects.toThrow(/ai@7\.0\.133/);
    await expect(raw({ order: 42 })).rejects.toThrow(/ai@7\.0\.133/);
    expect(binding.calls).toHaveLength(0);
  });

  it("applies gateway options and per-call providerOptions", async () => {
    const binding = fakeBinding(() => jsonResponse(okBody));
    const ai = createAI({ binding: asAi(binding), id: "prod" });
    await ai.decision(CLEF, { cacheTtl: 60 }).doDecide({
      ...oneQuestion([{ text: "s", type: "text" }]),
      providerOptions: { cloudflare: { skipCache: true } }
    });

    expect(binding.calls[0].options.gateway).toEqual({
      cacheTtl: 60,
      id: "prod",
      skipCache: true
    });
  });

  it("is a v4 model that supports boolean, choice and score", () => {
    const ai = createAI({ binding: asAi(fakeBinding(() => jsonResponse({}))) });
    const model = ai.decision(CLEF);

    expect(model.modelId).toBe(CLEF);
    expect(model.provider).toBe("cloudflare");
    expect(model.specificationVersion).toBe("v4");
    expect(model.supportedQuestionTypes).toEqual([
      "boolean",
      "choice",
      "score"
    ]);
    expect(ai.decisionModel(CLEF_FLASH).modelId).toBe(CLEF_FLASH);
  });
});
