import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  AlarmMeter,
  measureAfterReset,
  measureTwoMinutes,
  SUB_AGENT_STARTS,
  type TwoMinutes
} from "../../../agents/src/tests/helpers/alarm-meter";
import type { LongTurnAgent } from "./long-turn-agents";

/**
 * How often a chat sets its alarm while a turn runs (cloudflare/agents#4046).
 * Cloudflare warns about an object that re-arms its alarm more than 10 times
 * in a minute. Sub-agents have no alarm: they use their root's.
 *
 * `lifecycle/alarm-rearms.test.ts` in `packages/agents` has the same for a
 * plain Task run and for one alarm pass.
 */

/** Wakes, and writes, a minute that leave headroom under the warning's 10. */
const MOST_PER_MINUTE = 7;

describe("a chat turn that runs for two minutes", () => {
  it.each(SUB_AGENT_STARTS)(
    "wakes the chat at most 7 times a minute with $title",
    async ({ title, starts }) => {
      const stub = env.LongTurnAgent.getByName(crypto.randomUUID());
      await runInDurableObject(stub, async (chat: LongTurnAgent, state) => {
        const meter = new AlarmMeter(state.storage, () => chat.alarm());
        const names = starts.map((_, index) => `s${index + 1}`);
        let measured: TwoMinutes;
        try {
          await chat.startTurn();
          measured = await measureTwoMinutes(
            `chat turn, ${title}`,
            meter,
            starts,
            (index) => chat.startSubAgentTurn(names[index])
          );
        } finally {
          await chat.endSubAgentTurns(names);
          chat.endTurn();
          meter.restoreClock();
        }

        // One wake for every turn there is, every 9 s.
        expect(measured.gaps).toEqual([9_000]);
        expect
          .soft(measured.wakes, "wakes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
        expect
          .soft(measured.writes, "alarm writes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
        expect
          .soft(
            measured.counted,
            "wakes Cloudflare counts in the busiest minute"
          )
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
      });
    },
    30_000
  );
});

describe("a chat reset in the middle of a turn, its sub-agents still running", () => {
  it.each([2, 6])(
    "is woken at most 7 times a minute once %i sub-agents have resumed",
    async (count) => {
      const name = crypto.randomUUID();
      // A reset breaks the stubs there are: each step gets its own.
      const stub = () => env.LongTurnAgent.getByName(name);
      const names = Array.from({ length: count }, (_, i) => `s${i + 1}`);
      let meter!: AlarmMeter;
      await runInDurableObject(stub(), async (chat: LongTurnAgent, state) => {
        meter = new AlarmMeter(state.storage, () => chat.alarm());
        await chat.startTurn();
        for (const subAgent of names) {
          await meter.pass(40);
          await chat.startSubAgentTurn(subAgent);
        }
        await meter.pass(20_000);
      });
      try {
        await runInDurableObject(stub(), (_chat, state) => {
          state.abort("test reset");
        }).catch(() => {});

        await runInDurableObject(stub(), async (chat: LongTurnAgent, state) => {
          meter.follow(state.storage, () => chat.alarm());
          const { first, later, laterWakes } = await measureAfterReset(
            `chat turn reset with ${count} sub-agents`,
            meter,
            // A sub-agent silent for two minutes is given up.
            () => chat.subAgentsReplyMore(names)
          );
          await chat.endSubAgentTurns(names);
          chat.endTurn();

          // Recovery wakes the chat too: under the warning, if not at 7.
          expect
            .soft(first.counted, "wakes Cloudflare counts in the first minute")
            .toBeLessThanOrEqual(10);
          expect
            .soft(later.wakes, "wakes in the busiest minute")
            .toBeLessThanOrEqual(MOST_PER_MINUTE);
          expect
            .soft(later.writes, "alarm writes in the busiest minute")
            .toBeLessThanOrEqual(MOST_PER_MINUTE);
          expect
            .soft(later.counted, "wakes Cloudflare counts in that minute")
            .toBeLessThanOrEqual(MOST_PER_MINUTE);
          // Every one asks each sub-agent for news, and wakes it.
          for (const { due, facetDue } of laterWakes) {
            expect(due.map(({ id }) => id)).toEqual(
              expect.arrayContaining(names.map((id) => `task:${id}`))
            );
            expect(facetDue).toHaveLength(count);
          }
        });
      } finally {
        meter.restoreClock();
      }
    },
    90_000
  );
});
