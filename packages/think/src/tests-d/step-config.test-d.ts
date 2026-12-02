import type { StepConfig } from "../think";

// `beforeStep` may return every field the AI SDK's step result has, with
// `model` widened to Think's. This fails to compile when `StepConfig`
// loses them, as it did when the SDK's type became a union with
// `undefined` and `Omit` over it kept only `model`.
const providerOptions: StepConfig = {
  providerOptions: { test: { mode: "step" } }
};
void providerOptions;

const toolChoice: StepConfig = { toolChoice: "none" };
void toolChoice;

const activeTools: StepConfig = { activeTools: [] };
void activeTools;

const messages: StepConfig = { messages: [] };
void messages;

const model: StepConfig = { model: "@cf/zai-org/glm-5.3" };
void model;

// A field the step result does not have is still an error.
// @ts-expect-error: `notAStepField` is not a field of a step's config.
const unknownField: StepConfig = { notAStepField: true };
void unknownField;
