import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { harnessHookRules } from "../extensions/hooks";
import { loadInProcess } from "../extensions/in-process";
import { ExtensionManager } from "../extensions/manager";
import type { ExtensionHandle, ExtensionHooks } from "../extensions/types";
import {
  loadInWorker,
  type WorkerExtension,
  type WorkerExtensionHandle
} from "../extensions/in-worker";
import { modelTools } from "../tools";
import extension from "./fixtures/conformance-extension.js";
import source from "./fixtures/conformance-extension.js?raw";

/** The same extension in a dynamic Worker, through the Worker loader. */
function inWorker(
  options: Partial<
    Pick<WorkerExtension, "buildOnce" | "withoutTranscript">
  > = {}
): Promise<WorkerExtensionHandle<ExtensionHooks>> {
  const loader = (env as unknown as { LOADER: WorkerLoader }).LOADER;
  return loadInWorker(loader, {
    name: "ext",
    module: source,
    // A Worker of its own per test.
    scope: crypto.randomUUID(),
    ...options
  });
}

async function observe(handle: Promise<ExtensionHandle>) {
  const manager = new ExtensionManager(harnessHookRules);
  manager.load("ext", handle);
  const built = await manager.build("s");
  const direct = await handle;
  const call = { id: "c", session: "s", messages: [] };
  const outputs: unknown[] = [];
  // The harness's side of `invoke`: runs the extension's own tools.
  const invoked: unknown[] = [];
  const invoke = async (tool: string, input: unknown) => {
    invoked.push([tool, input]);
    return direct.execute(tool, input, call, () => {});
  };
  return {
    tools: JSON.stringify(modelTools(built.tools, undefined)),
    offered: Object.keys(modelTools(built.tools, undefined)),
    sum3: {
      outcome: await direct.execute(
        "sum3",
        { a: 1, b: 2, c: 3 },
        call,
        () => {},
        invoke
      ),
      invoked
    },
    recovery: (built.tools.add as { recovery?: string }).recovery,
    system: built.system,
    hooks: (await direct.describe()).hooks,
    add: await direct.execute("add", { a: 2, b: 3 }, call, () => {}),
    count: {
      outcome: await direct.execute("count", {}, call, (output) => {
        outputs.push(output);
      }),
      outputs
    },
    fail: await direct.execute("fail", {}, call, () => {}),
    approval: await direct.needsApproval("fail", {}, call),
    decisions: [
      await manager.hook("beforeToolCall", {
        session: "s",
        operationId: "op",
        toolCallId: "c",
        toolName: "add",
        input: { a: 1 },
        attempt: 1
      }),
      await manager.hook("beforeToolCall", {
        session: "s",
        operationId: "op",
        toolCallId: "c",
        toolName: "fail",
        input: {},
        attempt: 1
      })
    ],
    classes: [
      await manager.hook("classifyError", { error: new Error("overflow") }),
      await manager.hook("classifyError", { error: new Error("other") })
    ]
  };
}

describe("extensions: one file in process and in a Worker", () => {
  it("gives the same entries, outcomes and decisions", async () => {
    const inProcess = await observe(loadInProcess("ext", extension));
    const worker = await observe(inWorker());
    expect(worker).toEqual(inProcess);
    expect(inProcess).toMatchObject({
      recovery: "rerun",
      system: "Rules.",
      add: { ok: true, output: 5 },
      offered: ["add", "count", "sum3", "fail"],
      sum3: {
        outcome: { ok: true, output: 12 },
        invoked: [
          ["add", { a: 1, b: 2 }],
          ["add", { a: 3, b: 3 }],
          ["double", { n: 6 }]
        ]
      },
      count: { outcome: { ok: true, output: 3 }, outputs: [1, 2, 3] },
      fail: { ok: false, errorText: "it failed" },
      approval: true,
      decisions: [
        { action: "run", input: { a: 1, checked: true } },
        { action: "block", reason: "no" }
      ],
      classes: ["context-overflow", undefined]
    });
  });

  it("runs a tool in a Worker that restarted since it was built", async () => {
    // A fresh Worker has built nothing, as one that restarted on its own.
    const handle = await inWorker();
    const call = { id: "c", session: "s", messages: [] };
    expect(await handle.execute("add", { a: 1, b: 2 }, call, () => {})).toEqual(
      { ok: true, output: 3 }
    );
    expect(await handle.needsApproval("fail", {}, call)).toBe(true);
  });

  it("answers a tool as unloaded once the handle is unloaded", async () => {
    const handle = await inWorker();
    handle.unload();
    const call = { id: "c", session: "s", messages: [] };
    expect(await handle.execute("add", { a: 1, b: 2 }, call, () => {})).toEqual(
      {
        ok: false,
        errorText:
          'Extension "ext" has been unloaded. Tool "add" is no longer available.'
      }
    );
  });

  it("builds once at load with buildOnce, whatever the session", async () => {
    const handle = await inWorker({ buildOnce: true });
    const drafts = { tools: [], prompt: [] };
    const [[, add]] = (await handle.build(drafts, { session: "s1" })).tools;
    // The tools as built at load, for no session.
    expect(add?.definition.description).toBe("Add two numbers (root)");
  });
});
