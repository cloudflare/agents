import type { Think } from "../think";

// `cancelChat` and `cancelAllChats` are synchronous and return nothing,
// as on think@0.24.0: a subclass may override either with a `void` return,
// and a caller need not await. This fails to compile when either returns
// a promise.
declare const agent: Think;
const one: void = agent.cancelChat("request");
const all: void = agent.cancelAllChats();
void one;
void all;

declare abstract class Overrides extends Think {
  override cancelChat(requestId: string, reason?: string): void;
  override cancelAllChats(): void;
}
void (null as unknown as Overrides);
