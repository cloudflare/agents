import type { LanguageModel } from "ai";
import type { Think } from "../think";

// `resolveModel()` takes no argument and resolves `getModel()`'s, as the
// docs' compaction sample calls it. This fails to compile when the
// argument becomes required.
declare const agent: Think;
const model: LanguageModel = agent.resolveModel();
void model;
