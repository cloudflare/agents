import { describe, expect, it } from "vitest";
import { relayedConnectionState } from "../../dynamic-agents/dynamic-agents";

const tags = { _cf_subAgentTags: ["t"] };
const following = { ...tags, _cf_logs: ["feed"] };

describe("the socket state a facet keeps when a relayed message arrives", () => {
  it("takes a nested follower's subscription from the root while its own state write is in flight (F18)", () => {
    // The outer facet's own full-state write is on its way to the root; the
    // inner facet's subscription already landed there.
    expect(
      relayedConnectionState(tags, following, {
        stateWritePending: true,
        flagIsOurs: false
      })
    ).toEqual(following);
  });

  it("keeps its own subscription once it wrote the flag", () => {
    expect(
      relayedConnectionState(following, tags, {
        stateWritePending: false,
        flagIsOurs: true
      })
    ).toEqual(following);
  });

  it("keeps its own unsubscribe once it wrote the flag, whatever copy the root sends", () => {
    expect(
      relayedConnectionState(tags, following, {
        stateWritePending: false,
        flagIsOurs: true
      })
    ).toEqual(tags);
  });

  it("keeps its own state but the root's flag while only a state write is in flight", () => {
    expect(
      relayedConnectionState(
        { ...tags, mine: 1 },
        { ...following, mine: 0 },
        {
          stateWritePending: true,
          flagIsOurs: false
        }
      )
    ).toEqual({ ...following, mine: 1 });
  });

  it("takes the root's copy when nothing is in flight and the flag was never its own", () => {
    expect(
      relayedConnectionState(following, tags, {
        stateWritePending: false,
        flagIsOurs: false
      })
    ).toEqual(tags);
  });
});
