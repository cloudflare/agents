import { Think } from "../think";
import type { UIMessage } from "ai";

// `syncMessagesFromStorage` is protected, as in think 0.24.0: an app that
// overrides it with the release's modifier builds.
abstract class Synced extends Think {
  protected override async syncMessagesFromStorage(): Promise<UIMessage[]> {
    return super.syncMessagesFromStorage();
  }
}
void Synced;

declare const think: Think;
// @ts-expect-error: not callable from outside the agent.
void think.syncMessagesFromStorage();
