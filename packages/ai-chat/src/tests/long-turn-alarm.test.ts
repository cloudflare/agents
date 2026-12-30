import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  AlarmMeter,
  measureTwoMinutes,
  SUB_AGENT_STARTS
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
        let measured: { wakes: number; writes: number };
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

        // Each turn is still looked at every 10 s.
        expect(measured.wakes).toBeGreaterThanOrEqual(6);
        expect
          .soft(measured.wakes, "wakes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
        expect
          .soft(measured.writes, "alarm writes in the busiest minute")
          .toBeLessThanOrEqual(MOST_PER_MINUTE);
      });
    },
    30_000
  );
});
