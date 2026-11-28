/**
 * A sandboxed extension unloaded or replaced at run time takes effect at a
 * turn boundary: the running turn keeps the tools it started with, and the
 * next turn has the new set.
 */
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";

type RuntimeStub = {
  testChat(message: string): Promise<{ done: boolean; error?: string }>;
  loadGreeterForTest(greeting: string): Promise<void>;
  unloadGreeterForTest(): Promise<void>;
  callsForTest(): Promise<Array<{ tools: string[]; prompt: string }>>;
  toolResultsForTest(): Promise<string[]>;
  leaveReleasedExtensionForTest(): Promise<void>;
  resetIsolateForTest(): Promise<void>;
  hookFilesForTest(): Promise<string[]>;
  hasContextBlockForTest(label: string): Promise<boolean>;
  fetchThroughReleasedForTest(url: string): Promise<FetchResult>;
};

type FetchResult = { status?: number; body?: string; thrown?: string };

type RuntimeParentStub = {
  kidLeaveReleasedExtension(): Promise<void>;
  kidFetchThroughReleased(url: string): Promise<FetchResult>;
  resetIsolateForTest(): Promise<void>;
};

/** The host the released row lists passes; another is refused. */
async function expectNetworkHosts(
  fetchThrough: (url: string) => Promise<FetchResult>
) {
  const unlisted = await fetchThrough("https://unlisted.example/path");
  expect(unlisted.status).toBe(403);
  expect(unlisted.body).toContain("The host unlisted.example is not allowed");
  // The listed host does not exist, so the request fails at the DNS
  // lookup, after the bridge let it through.
  expect((await fetchThrough("https://allowed.example/")).thrown).toContain(
    "Network connection failed"
  );
}

const TOOLS_CHANGED = "The tools you can call changed";

async function freshAgent(): Promise<RuntimeStub> {
  return (await getAgentByName(
    env.ThinkExtensionRuntimeAgent,
    crypto.randomUUID()
  )) as unknown as RuntimeStub;
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe("extensions changed at run time", () => {
  it("finishes a turn on its own tools when an extension is unloaded during it", async () => {
    const agent = await freshAgent();
    expect(await agent.testChat("drop then greet")).toEqual({ done: true });
    const calls = await agent.callsForTest();
    // Every call of the turn was offered the tools it started with.
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call.tools).toContain("greeter_hello");
    // The call made after the unload gets the tool's error.
    expect(await agent.toolResultsForTest()).toEqual([
      'drop_greeter: "dropped"',
      'greeter_hello: Extension "greeter" has been unloaded. Tool "greeter_hello" is no longer available.'
    ]);
  });

  it("gives the next turn the tools without the unloaded extension, named as removed at most once", async () => {
    const agent = await freshAgent();
    await agent.testChat("drop then greet");
    expect(await agent.testChat("greet")).toEqual({ done: true });
    const next = (await agent.callsForTest()).at(-1);
    expect(next?.tools).not.toContain("greeter_hello");
    expect(next?.tools).toContain("drop_greeter");
    // A notice of the change, if the turn gives one, comes once.
    const notices = count(next?.prompt ?? "", TOOLS_CHANGED);
    expect(notices).toBeLessThanOrEqual(1);
    if (notices === 1) expect(next?.prompt).toContain("greeter_hello");
  });

  it("gives the next turn a replaced extension's new tool", async () => {
    const agent = await freshAgent();
    await agent.testChat("greet");
    await agent.unloadGreeterForTest();
    await agent.loadGreeterForTest("hello v2");
    expect(await agent.testChat("greet")).toEqual({ done: true });
    expect(await agent.toolResultsForTest()).toEqual([
      'greeter_hello: "hello v1"',
      'greeter_hello: "hello v2"'
    ]);
  });
});

describe("Think upgraded over an extension a release loaded at run time", () => {
  it("keeps its tool's name, its hook and its context block after a real restart", async () => {
    const name = `upgrade-${crypto.randomUUID()}`;
    // A reset stub stays broken: each call takes a new one.
    const agent = async () =>
      (await getAgentByName(
        env.ThinkExtensionRuntimeAgent,
        name
      )) as unknown as RuntimeStub;
    await (await agent()).leaveReleasedExtensionForTest();
    await (await agent()).resetIsolateForTest().catch(() => {});
    expect(await (await agent()).testChat("greet")).toEqual({ done: true });
    expect(await (await agent()).toolResultsForTest()).toEqual([
      'released_hello: "hello from 0.24"'
    ]);
    await vi.waitFor(async () => {
      expect(await (await agent()).hookFilesForTest()).toContain(
        "after-released_hello"
      );
    });
    // Its manifest's block, under the label the release gave it.
    expect(await (await agent()).hasContextBlockForTest("released_notes")).toBe(
      true
    );
  });

  it("enforces its network hosts after a real restart", async () => {
    const name = `upgrade-${crypto.randomUUID()}`;
    const agent = async () =>
      (await getAgentByName(
        env.ThinkExtensionRuntimeAgent,
        name
      )) as unknown as RuntimeStub;
    await (await agent()).leaveReleasedExtensionForTest();
    await (await agent()).resetIsolateForTest().catch(() => {});
    await expectNetworkHosts(async (url) =>
      (await agent()).fetchThroughReleasedForTest(url)
    );
  });

  it("enforces its network hosts in a sub-agent after a real restart", async () => {
    const name = crypto.randomUUID();
    const parent = async () =>
      (await getAgentByName(
        env.ThinkExtensionRuntimeParent,
        name
      )) as unknown as RuntimeParentStub;
    await (await parent()).kidLeaveReleasedExtension();
    await (await parent()).resetIsolateForTest().catch(() => {});
    await expectNetworkHosts(async (url) =>
      (await parent()).kidFetchThroughReleased(url)
    );
  });
});
