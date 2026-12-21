import { Think, type SaveMessagesResult, type TurnTrigger } from "../think";

// `activeTurn.trigger` is a `TurnTrigger`, as in think 0.24.0: code that
// hands it to something that takes a `TurnTrigger` builds.
declare const think: Think;
const trigger: TurnTrigger | undefined = think.activeTurn?.trigger;
void trigger;

// `continueLastTurn` takes the trigger the turn runs under, as in 0.24.0.
abstract class Scheduled extends Think {
  async resume(): Promise<SaveMessagesResult> {
    return this.continueLastTurn(undefined, {
      trigger: "scheduled",
      channel: "ops"
    });
  }

  async wrong(): Promise<SaveMessagesResult> {
    return this.continueLastTurn(undefined, {
      // @ts-expect-error: not one of the triggers.
      trigger: "not-a-trigger"
    });
  }
}
void Scheduled;
