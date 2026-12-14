import { Suspense } from "react";
import { cleanup, render } from "vitest-browser-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAgentChat } from "../chat/react";
import { useAgent } from "../react";
import { getTestWorkerHost } from "./test-config";

afterEach(() => {
  cleanup();
});

describe("useAgentChat with a socket at the site root", () => {
  it("loads the history from /get-messages", async () => {
    const { host, protocol } = getTestWorkerHost();
    const loaded: string[][] = [];

    function TestComponent() {
      const agent = useAgent({
        agent: "TestStateAgent",
        host,
        protocol,
        basePath: "/"
      });
      // No getInitialMessages: the default loader requests /get-messages,
      // not //get-messages, which the test worker does not serve
      const { messages } = useAgentChat({ agent, resume: false });
      loaded.push(messages.map((message) => message.id));
      return <div data-testid="ready">ready</div>;
    }

    await render(
      <Suspense fallback="loading">
        <TestComponent />
      </Suspense>
    );

    await vi.waitFor(
      () => expect(loaded.at(-1)).toEqual(["site-root-message"]),
      { timeout: 10000 }
    );
  });
});
