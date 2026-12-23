import type { ContextBlock, ContextConfig } from "agents/context";
import type { Sessions } from "agents/sessions";
import type { Streams } from "agents/streams";
import type { ToolSet } from "ai";
import type {
  RunTurnStream,
  RunTurnSubmit,
  RunTurnWait,
  SubmitMessagesResult,
  Think,
  TurnResult
} from "../think";

// The shapes an app written against think@0.24.0 compiles against. Each
// line fails to compile when the shape drifts.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const same = <T extends true>(): T => true as T;

// `sessions` and `streams` are the capabilities themselves, by name.
same<Equal<Think["sessions"], Sessions>>();
same<Equal<Think["streams"], Streams>>();

// `runTurn`'s overloads in the order think@0.24.0 declares them: wait,
// submit, stream. For an argument typed as the union of the three, the
// call resolves against the LAST overload, so the order is what an app's
// wrapper around `runTurn` sees.
declare const think: Think;
declare const any: RunTurnWait | RunTurnSubmit | RunTurnStream;
type LastOverloadReturn = ReturnType<Think["runTurn"]>;
same<Equal<LastOverloadReturn, Promise<void>>>();
// Each mode still resolves to its own result.
const waited: Promise<TurnResult> = think.runTurn({} as RunTurnWait);
const submitted: Promise<SubmitMessagesResult> = think.runTurn(
  {} as RunTurnSubmit
);
const streamed: Promise<void> = think.runTurn({} as RunTurnStream);
void waited;
void submitted;
void streamed;
void any;

// `context` takes every call think@0.24.0's `ContextBlocks` took.
class ReadsContext extends (null as unknown as typeof Think) {
  async calls(config: ContextConfig): Promise<void> {
    const loaded: void = await this.context.load();
    const added: ContextBlock = await this.context.addBlock(config);
    const removed: boolean = this.context.removeBlock("label");
    const one: ContextBlock | null = this.context.getBlock("label");
    const all: ContextBlock[] = this.context.getBlocks();
    const set: ContextBlock = await this.context.setBlock("label", "text");
    const appended: ContextBlock = await this.context.appendToBlock(
      "label",
      "text"
    );
    const frozen: string = await this.context.freezeSystemPrompt();
    const refreshed: string = await this.context.refreshSystemPrompt();
    const reminder: string | null = await this.context.reminder();
    const tools: ToolSet = await this.context.tools();
    void [loaded, added, removed, one, all, set, appended, frozen];
    void [refreshed, reminder, tools];
  }
}
void ReadsContext;
