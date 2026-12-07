import { Think, type StepContext, type TurnContext } from "@cloudflare/think";
import { callable, routeAgentRequest } from "agents";
import { fingerprintTools, type ToolSet } from "ai";
import type { AppId, Role, Workspace } from "./apps";
import { CATALOG, catalogFor, catalogTools, turnCatalogFor } from "./catalog";
import {
  createToolSearchTools,
  guardCatalogTools,
  type TurnCatalog
} from "./tool-search";

/** What one turn offered the model, and what its model calls cost. */
export type TurnRecord = {
  requestId: string;
  naive: boolean;
  /** The tools the model was offered, by name. */
  modelTools: string[];
  /** A digest of those tools' definitions: equal digests, identical tools. */
  modelToolsDigest: string;
  /** The catalog tools the turn could reach. */
  reachable: string[];
  /** How many tools the catalog has in all. */
  catalogSize: number;
  /** Token usage of each model call in the turn, as the provider reported it. */
  calls: Array<{ inputTokens?: number; cachedInputTokens?: number }>;
};

export type DemoState = {
  workspace: Workspace;
  /**
   * For comparison only: offer the reachable catalog tools to the model
   * directly, so its tool list changes when the workspace does.
   */
  naive: boolean;
  turns: TurnRecord[];
};

const SYSTEM_PROMPT = `You are the assistant for a web team's workspace. You can work in the team's apps (GitHub, Linear, Slack, Google Calendar, Stripe and Notion) through tools.
The repository is acme/storefront and the Linear team is WEB.
Which apps are connected, and what the user may do, can change between messages.
If a tool you need is out of reach, tell the user why and what would unlock it.
Keep answers short.`;

/**
 * A Think agent whose tool list never changes.
 *
 * The model always gets the same two tools, `search_tools` and `call_tool`.
 * What they can reach (the catalog) is decided in `beforeTurn`, from the
 * user's connected apps and role, and can change on every turn.
 */
export class ToolSearchAgent extends Think<Env, DemoState> {
  initialState: DemoState = {
    workspace: { connected: ["github", "calendar"], role: "member" },
    naive: false,
    turns: []
  };

  /**
   * The running turn's catalog. Think runs one turn at a time, and each
   * turn's `beforeTurn` replaces it before any of the turn's tools run.
   */
  #catalog: TurnCatalog = { available: {}, unavailable: {} };

  override getModel() {
    return "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
  }

  override getSystemPrompt() {
    // Static, like the tool list: a prompt that lists this turn's tools
    // would change the cached prefix just the same.
    return SYSTEM_PROMPT;
  }

  override getTools(): ToolSet {
    const catalog = () => this.#catalog;
    return {
      ...createToolSearchTools(catalog),
      // Only for naive mode. Registered in both modes, so a call waiting
      // for approval still has its tool if the mode changes meanwhile.
      ...guardCatalogTools(catalogTools(), catalog)
    };
  }

  /** Decide what this turn can reach. The model's tools stay as they are. */
  override async beforeTurn(ctx: TurnContext) {
    // Anything the turn knows can go into the decision: the workspace here,
    // and also `ctx.body`, `ctx.messenger` (who sent it) or `ctx.messages`.
    this.#catalog = turnCatalogFor(this.state.workspace);

    // Choose what the model is offered. Tool search: the same two tools
    // every turn (and not Think's built-in workspace file tools). Naive
    // mode: whatever the catalog reaches now.
    const activeTools = this.state.naive
      ? Object.keys(this.#catalog.available)
      : ["search_tools", "call_tool"];
    await this.#recordTurn(ctx, activeTools);
    return { activeTools };
  }

  // ── Everything below is for the demo's sidebar ───────────────────

  @callable()
  setConnected(app: AppId, connected: boolean) {
    const current = this.state.workspace.connected.filter((a) => a !== app);
    this.#setWorkspace({
      ...this.state.workspace,
      connected: connected ? [...current, app] : current
    });
  }

  @callable()
  setRole(role: Role) {
    this.#setWorkspace({ ...this.state.workspace, role });
  }

  @callable()
  setNaive(naive: boolean) {
    this.setState({ ...this.state, naive });
  }

  @callable()
  clearTurns() {
    this.setState({ ...this.state, turns: [] });
  }

  #setWorkspace(workspace: Workspace) {
    this.setState({ ...this.state, workspace });
  }

  async #recordTurn(ctx: TurnContext, activeTools: string[]) {
    const offered: ToolSet = {};
    for (const name of activeTools) {
      const offeredTool = ctx.tools[name];
      if (offeredTool) offered[name] = offeredTool;
    }
    const digests = await fingerprintTools(offered);
    const record: TurnRecord = {
      requestId: ctx.requestId ?? crypto.randomUUID(),
      naive: this.state.naive,
      modelTools: [...activeTools].sort(),
      modelToolsDigest: await digest(digests),
      reachable: Object.keys(catalogFor(this.state.workspace)),
      catalogSize: Object.keys(CATALOG).length,
      calls: []
    };
    this.setState({
      ...this.state,
      turns: [...this.state.turns, record].slice(-12)
    });
  }

  /** Each model call's usage, on the turn that made it (the last one). */
  override onStepEnd(ctx: StepContext) {
    const call = {
      inputTokens: ctx.usage?.inputTokens,
      cachedInputTokens: ctx.usage?.inputTokenDetails?.cacheReadTokens
    };
    const turns = [...this.state.turns];
    const last = turns.pop();
    if (!last) return;
    this.setState({
      ...this.state,
      turns: [...turns, { ...last, calls: [...last.calls, call] }]
    });
  }
}

async function digest(fingerprints: Record<string, string>): Promise<string> {
  const text = JSON.stringify(Object.entries(fingerprints).sort());
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(bytes).slice(0, 4)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
};
