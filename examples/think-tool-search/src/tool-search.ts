/**
 * Two tools that never change, `search_tools` and `call_tool`, in front of a
 * catalog that can change on every turn.
 *
 * The model's tool list is part of the prompt prefix the provider caches.
 * Changing it between turns makes every turn pay for the whole conversation
 * again. With these two tools the list stays the same, and only the catalog
 * behind them changes.
 */
import { asSchema, tool, type Tool } from "ai";
import { z } from "zod";

/** The catalog of one turn. */
export type TurnCatalog = {
  /** Tools the model can call this turn. */
  available: Record<string, Tool>;
  /** Tools that exist but are out of reach this turn, and why. */
  unavailable: Record<string, { description?: string; reason: string }>;
};

const MAX_RESULTS = 5;

/**
 * `search_tools` and `call_tool` for the catalog `catalog()` returns when a
 * tool runs. Give them to the model once; decide the catalog per turn.
 */
export function createToolSearchTools(catalog: () => TurnCatalog) {
  const resolve = (name: string) => resolveTool(catalog(), name);

  return {
    search_tools: tool({
      description:
        "Search the tools you can use for this message, such as the user's connected apps. " +
        "Returns up to five matches with their input schema. Run a match with call_tool. " +
        "The tools can change between messages, so search again rather than relying on an earlier result.",
      inputSchema: z.object({
        query: z.string().describe("What you want to do, in a few words")
      }),
      execute: async ({ query }) => {
        const { available, unavailable } = catalog();
        const tools = await Promise.all(
          rank(query, available, descriptionOf).map(async ([name, found]) => ({
            name,
            description: descriptionOf(found),
            inputSchema: await asSchema(found.inputSchema).jsonSchema
          }))
        );
        // Matches the user could unlock, so the model can say how.
        const outOfReach = rank(
          query,
          unavailable,
          (entry) => entry.description
        ).map(([name, entry]) => ({
          name,
          reason: entry.reason
        }));
        return { tools, outOfReach };
      }
    }),

    call_tool: tool({
      description:
        "Run a tool that search_tools returned. Pass its exact name and an input that matches its input schema.",
      inputSchema: z.object({
        name: z.string().describe("The tool's name, from search_tools"),
        input: z
          .record(z.string(), z.unknown())
          .describe("The tool's input, matching its input schema")
      }),
      // The tool's own approval rule still applies.
      needsApproval: async ({ name, input }, options) => {
        const found = catalog().available[name];
        if (!found?.needsApproval) return false;
        if (found.needsApproval === true) return true;
        return found.needsApproval(input, options);
      },
      execute: async ({ name, input }, options) => {
        const found = resolve(name);
        const schema = asSchema(found.inputSchema);
        const parsed = schema.validate
          ? await schema.validate(input)
          : { success: true as const, value: input };
        if (!parsed.success) {
          throw new Error(`Invalid input for ${name}: ${parsed.error.message}`);
        }
        if (!found.execute)
          throw new Error(`${name} cannot run on the server.`);
        return found.execute(parsed.value, options);
      }
    })
  };
}

/**
 * Catalog tools to register beside `search_tools` and `call_tool`, for
 * offering them to the model directly (naive mode). Each one checks the
 * turn's catalog before it asks for approval or runs, like `call_tool`.
 *
 * Register every catalog tool on every turn and choose with `activeTools`:
 * a call waiting for approval names its tool, and Think can only run it if
 * the tool is still registered when the answer arrives.
 */
export function guardCatalogTools(
  tools: Record<string, Tool>,
  catalog: () => TurnCatalog
): Record<string, Tool> {
  return Object.fromEntries(
    Object.entries(tools).map(([name, found]) => [
      name,
      {
        ...found,
        needsApproval: async (input: unknown, options) => {
          const current = catalog().available[name];
          if (!current?.needsApproval) return false;
          if (current.needsApproval === true) return true;
          return current.needsApproval(input, options);
        },
        execute: async (input: unknown, options) => {
          const current = resolveTool(catalog(), name);
          if (!current.execute) {
            throw new Error(`${name} cannot run on the server.`);
          }
          return current.execute(input, options);
        }
      } satisfies Tool
    ])
  );
}

/** The catalog tool named `name`, or an error saying why it cannot run. */
function resolveTool({ available, unavailable }: TurnCatalog, name: string) {
  const found = available[name];
  if (found) return found;
  throw new Error(
    unavailable[name]?.reason ??
      `There is no tool named ${name}. Use search_tools to find one.`
  );
}

/** A tool's description, when it is a plain string. */
export function descriptionOf(found: Tool): string | undefined {
  return typeof found.description === "string" ? found.description : undefined;
}

/** Catalog entries ranked by how many words of `query` their name and description share. */
function rank<T>(
  query: string,
  entries: Record<string, T>,
  describe: (entry: T) => string | undefined
): Array<[string, T]> {
  const words = tokens(query).filter(
    (word) => word.length > 2 && !STOP_WORDS.has(word)
  );
  return Object.entries(entries)
    .map(([name, entry]) => {
      const nameWords = tokens(name);
      const descriptionWords = tokens(describe(entry) ?? "");
      const score = words.reduce(
        (sum, word) =>
          sum +
          (nameWords.some((w) => w.startsWith(word)) ? 2 : 0) +
          (descriptionWords.some((w) => w.startsWith(word)) ? 1 : 0),
        0
      );
      return { name, entry, score };
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESULTS)
    .map(({ name, entry }) => [name, entry]);
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "what",
  "any",
  "all",
  "can",
  "you",
  "are",
  "our"
]);

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}
