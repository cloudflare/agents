import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { tool } from "ai";
import { z } from "zod";
import * as skills from "../skills";
import { runner as createRunner } from "../skills/runner";
import { MemorySkillWorkspace } from "./memory-skill-workspace";

function testSkill(
  name: string,
  description: string,
  body: string
): skills.Skill {
  const parsed = skills.parseSkill(
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`
  );
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
}

function testWorkspace(files: Record<string, string>): MemorySkillWorkspace {
  return new MemorySkillWorkspace(files);
}

/**
 * Each python run starts a fresh Python isolate (the runner names its
 * worker with a random id), which takes seconds under load: a full run at
 * load ~30 took one past the default 10 s. The budget covers that start.
 */
const PYTHON_TEST_TIMEOUT_MS = 30_000;

describe("skill script runner", () => {
  it("runs function-style JavaScript scripts with input, context, and tools", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      tools: {
        shout: tool({
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => text.toUpperCase()
        })
      }
    });

    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the script."
        ),
        path: "scripts/format.js",
        input: { text: "hello" },
        source: `export default async function run(input, ctx) {
  const text = await ctx.tools.shout({ text: input.text });
  return { text, skill: ctx.skill.name };
}`
      })
    ).resolves.toEqual({
      text: "HELLO",
      skill: "release-notes"
    });
  });

  it("surfaces script failures with console output", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill("broken", "Broken skill.", "Run broken script."),
        path: "scripts/broken.js",
        input: {},
        source: `export default async function run() {
  console.log("before failure");
  throw new Error("boom");
}`
      })
    ).rejects.toThrow("before failure");
  });

  it("surfaces script failures with an empty error message", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill("broken", "Broken skill.", "Run broken script."),
        path: "scripts/broken.js",
        input: {},
        source: `export default async function run() {
  throw "";
}`
      })
    ).rejects.toThrow();
  });

  it("requires a default-exported function for JS/TS scripts", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill("no-default", "No default export.", "Run script."),
        path: "scripts/run.ts",
        input: {},
        source: `console.log("no default export");`
      })
    ).rejects.toThrow("must `export default`");
  });

  it("rejects an uncompiled multi-file/TypeScript script with a compile-required error", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    // The runtime ships no in-Worker bundler: a TypeScript / multi-file script
    // that was not compiled ahead of time cannot run and must surface a clear
    // "compile first" error.
    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the script."
        ),
        path: "scripts/format.ts",
        input: { text: "hello" },
        source: `import { format } from "./helper";
export default function run(input: { text: string }) {
  return format(input.text);
}`,
        resources: [
          {
            path: "scripts/helper.ts",
            kind: "script",
            encoding: "text",
            content: `export function format(text: string) {
  return text.toUpperCase();
}`
          }
        ]
      })
    ).rejects.toThrow("must be compiled to a self-contained JavaScript module");
  });

  it("rejects a JavaScript script that imports sibling files", async () => {
    const runner = createRunner({ loader: env.LOADER });

    await expect(
      runner.run({
        skill: testSkill("release-notes", "Draft release notes.", "Use it."),
        path: "scripts/format.js",
        input: {},
        source: `import { format } from "./helper.js";
export default function run() {
  return format("x");
}`
      })
    ).rejects.toThrow("must be compiled to a self-contained JavaScript module");
  });

  it("runs a bundled script (esbuild `export { run as default }` form)", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    // esbuild emits the default export as `export { run as default }` and
    // inlines siblings. The runner must normalize this form and run it.
    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the script."
        ),
        path: "scripts/format.js",
        input: { text: "hello" },
        source: `function format(text) {
  return text.toUpperCase();
}
async function run(input) {
  return format(input.text);
}
export {
  run as default
};`,
        resources: [
          {
            path: "scripts/format.js",
            kind: "script",
            encoding: "text",
            content: `function format(text) {
  return text.toUpperCase();
}
async function run(input) {
  return format(input.text);
}
export {
  run as default
};`
          }
        ]
      })
    ).resolves.toBe("HELLO");
  });

  it("runs a bundled script that also has named exports alongside the default", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    // When a script has named exports too, esbuild groups them with the
    // default: `export { CONSTANT, run as default }`. The runner must still
    // extract the default binding and run it.
    const source = `const CONSTANT = "x";
async function run(input) {
  return input.text.toUpperCase() + CONSTANT.length;
}
export {
  CONSTANT,
  run as default
};`;
    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the script."
        ),
        path: "scripts/format.js",
        input: { text: "hello" },
        source,
        resources: [
          {
            path: "scripts/format.js",
            kind: "script",
            encoding: "text",
            content: source
          }
        ]
      })
    ).resolves.toBe("HELLO1");
  });

  it("exposes text bundled resources through ctx.files", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the script."
        ),
        path: "scripts/read.js",
        input: {},
        source: `export default function run(input, ctx) {
  return ctx.files["references/template.txt"];
}`,
        resources: [
          {
            path: "references/template.txt",
            kind: "reference",
            encoding: "text",
            content: "template"
          }
        ]
      })
    ).resolves.toBe("template");
  });

  it("returns output artifacts written through ctx.output", async () => {
    const workspace = testWorkspace({});
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: workspace
    });

    await expect(
      runner.run({
        skill: testSkill("writer", "Write output.", "Use the script."),
        path: "scripts/write.js",
        input: {},
        source: `export default async function run(input, ctx) {
  await ctx.output.writeFile("notes.md", "hello");
  return "ok";
}`
      })
    ).resolves.toEqual({
      result: "ok",
      outputFiles: [
        {
          path: "notes.md",
          encoding: "text",
          content: "hello"
        }
      ]
    });
    // Output artifacts are scratch, not durable workspace writes.
    await expect(workspace.readText("notes.md")).resolves.toBeNull();
  });

  it("rejects oversized output artifacts", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill("writer", "Write output.", "Use the script."),
        path: "scripts/write.js",
        input: {},
        source: `export default async function run(input, ctx) {
  await ctx.output.writeFile("large.txt", "x".repeat(64001));
}`
      })
    ).rejects.toThrow("exceeds");
  });

  it("reads workspace files through ctx.workspace by default", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: testWorkspace({
        "README.md": "hello from workspace"
      })
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-reader",
          "Read workspace files.",
          "Use JS."
        ),
        path: "scripts/read.js",
        input: {},
        source: `export default async function run(input, ctx) {
  return await ctx.workspace.readFile("README.md");
}`
      })
    ).resolves.toBe("hello from workspace");
  });

  it("keeps ctx.workspace inside /workspace", async () => {
    const workspace = testWorkspace({ "README.md": "inside" });
    await workspace.writeText("/secrets/token.txt", "outside");
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: workspace,
      workspace: "read-write"
    });
    const run = (body: string) =>
      runner.run({
        skill: testSkill("escape", "Try to escape the workspace.", "Use JS."),
        path: "scripts/escape.js",
        input: {},
        source: `export default async function run(input, ctx) {\n${body}\n}`
      });

    for (const path of [
      "/secrets/token.txt",
      "../secrets/token.txt",
      "/workspace/../secrets/token.txt",
      "./a/../../secrets/token.txt"
    ]) {
      await expect(
        run(`return await ctx.workspace.readFile(${JSON.stringify(path)});`),
        path
      ).rejects.toThrow("can only access paths under /workspace");
    }
    await expect(
      run('await ctx.workspace.writeFile("../secrets/token.txt", "x");')
    ).rejects.toThrow("can only access paths under /workspace");
    await expect(
      run('return await ctx.workspace.glob("/secrets/*");')
    ).rejects.toThrow("can only access paths under /workspace");
    await expect(workspace.readText("/secrets/token.txt")).resolves.toBe(
      "outside"
    );

    // Normalized paths that stay inside the root still work.
    await expect(
      run('return await ctx.workspace.readFile("./docs/../README.md");')
    ).resolves.toBe("inside");
  });

  it(
    "keeps python and bash workspace access inside /workspace",
    { timeout: PYTHON_TEST_TIMEOUT_MS },
    async () => {
      const workspace = testWorkspace({});
      await workspace.writeText("/secrets/token.txt", "outside");
      const runner = createRunner({
        loader: env.LOADER,
        workspaceInstance: workspace
      });

      const bash = await runner.run({
        skill: testSkill("escape", "Try to escape the workspace.", "Use bash."),
        path: "scripts/escape.sh",
        input: {},
        source: "workspace-read ../secrets/token.txt"
      });
      expect(JSON.stringify(bash)).not.toContain("outside");
      expect(JSON.stringify(bash)).toContain(
        "can only access paths under /workspace"
      );
    }
  );

  it("returns sizes from ctx.workspace.glob, and nothing for a missing directory", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: testWorkspace({
        "notes/a.md": "abc",
        "notes/b.md": "hello"
      })
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-reader",
          "Read workspace files.",
          "Use JS."
        ),
        path: "scripts/glob.js",
        input: {},
        source: `export default async function run(input, ctx) {
  const found = await ctx.workspace.glob("notes/*.md");
  const missing = await ctx.workspace.glob("missing/**/*");
  return { found, missing };
}`
      })
    ).resolves.toEqual({
      found: [
        { path: "/workspace/notes/a.md", type: "file", size: 3 },
        { path: "/workspace/notes/b.md", type: "file", size: 5 }
      ],
      missing: []
    });
  });

  it("normalizes ctx.workspace.stat to { type, size }", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: testWorkspace({
        "README.md": "hello from workspace"
      })
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-reader",
          "Read workspace files.",
          "Use JS."
        ),
        path: "scripts/stat.js",
        input: {},
        source: `export default async function run(input, ctx) {
  return await ctx.workspace.stat("README.md");
}`
      })
    ).resolves.toEqual({ type: "file", size: 20 });
  });

  it("requires read-write access for ctx.workspace writes", async () => {
    const readOnlyWorkspace = testWorkspace({});
    const readOnlyRunner = createRunner({
      loader: env.LOADER,
      workspaceInstance: readOnlyWorkspace
    });

    await expect(
      readOnlyRunner.run({
        skill: testSkill(
          "workspace-writer",
          "Write workspace files.",
          "Use JS."
        ),
        path: "scripts/write.js",
        input: {},
        source: `export default async function run(input, ctx) {
  await ctx.workspace.writeFile("generated.md", "nope");
}`
      })
    ).rejects.toThrow("Workspace write access is not available");

    const writeWorkspace = testWorkspace({});
    const writeRunner = createRunner({
      loader: env.LOADER,
      workspaceInstance: writeWorkspace,
      workspace: "read-write"
    });

    await expect(
      writeRunner.run({
        skill: testSkill(
          "workspace-writer",
          "Write workspace files.",
          "Use JS."
        ),
        path: "scripts/write.js",
        input: {},
        source: `export default async function run(input, ctx) {
  await ctx.workspace.writeFile("generated.md", "ok");
  return "done";
}`
      })
    ).resolves.toBe("done");
    await expect(writeWorkspace.readText("generated.md")).resolves.toBe("ok");
  });

  it("denies ctx.workspace access when no workspace is provided", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-reader",
          "Read workspace files.",
          "Use JS."
        ),
        path: "scripts/read.js",
        input: {},
        source: `export default async function run(input, ctx) {
  return await ctx.workspace.readFile("README.md");
}`
      })
    ).rejects.toThrow("Workspace access is not available");
  });

  it("runs bash skill scripts with input files and explicit tools", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      tools: {
        shout: tool({
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => text.toUpperCase()
        })
      }
    });

    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the bash script."
        ),
        path: "scripts/format.sh",
        input: { text: "hello" },
        source: `echo "input=$(cat /input.json)"
cat /skill/references/template.txt
tool shout '{"text":"hello"}'`,
        resources: [
          {
            path: "references/template.txt",
            kind: "reference",
            encoding: "text",
            content: "template\n"
          }
        ]
      })
    ).resolves.toEqual({
      stdout: 'input={"text":"hello"}\ntemplate\n"HELLO"\n',
      stderr: "",
      exitCode: 0
    });
  });

  it("mounts binary resources for bash scripts as decoded bytes", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill(
          "binary-reader",
          "Read binary resources.",
          "Use the bash script."
        ),
        path: "scripts/read.sh",
        input: {},
        source: "content=$(cat /skill/assets/data.bin)\necho ${#content}",
        resources: [
          {
            path: "assets/data.bin",
            kind: "asset",
            encoding: "base64",
            content: "aGk="
          }
        ]
      })
    ).resolves.toEqual({
      stdout: "2\n",
      stderr: "",
      exitCode: 0
    });
  });

  it("returns non-zero bash exits without throwing", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill(
          "failing-bash",
          "Fail with output.",
          "Use the bash script."
        ),
        path: "scripts/fail.sh",
        input: {},
        source: 'echo "before failure"\necho "bad" >&2\nexit 7'
      })
    ).resolves.toEqual({
      stdout: "before failure\n",
      stderr: "bad\n",
      exitCode: 7
    });
  });

  it("keeps the result of a bash script that names /workspace in stderr", async () => {
    const runner = createRunner({ loader: env.LOADER });

    await expect(
      runner.run({
        skill: testSkill("report", "Save a report.", "Use bash."),
        path: "scripts/report.sh",
        input: {},
        source:
          'echo "started"\necho "saved /workspace/report.md" >&2\necho "done"'
      })
    ).resolves.toEqual({
      stdout: "started\ndone\n",
      stderr: "saved /workspace/report.md\n",
      exitCode: 0
    });
  });

  it("keeps non-ASCII input that a bash script reads and prints", async () => {
    const runner = createRunner({ loader: env.LOADER });

    await expect(
      runner.run({
        skill: testSkill("greeter", "Greet someone.", "Use bash."),
        path: "scripts/greet.sh",
        input: { name: "Zoë" },
        source: 'read -r line\necho "input=$line"'
      })
    ).resolves.toEqual({
      stdout: 'input={"name":"Zoë"}\n',
      stderr: "",
      exitCode: 0
    });
  });

  it.each([
    ["a byte order mark (BOM) before a command", "\uFEFFecho hello"],
    [
      "a byte order mark (BOM) before a shebang",
      "\uFEFF#!/usr/bin/env bash\necho hello"
    ],
    [
      "non-breaking spaces as indentation",
      "if true; then\n\u00A0\u00A0echo hello\nfi"
    ]
  ])("runs a bash script with %s", async (_name, source) => {
    const runner = createRunner({ loader: env.LOADER });

    await expect(
      runner.run({
        skill: testSkill("hello", "Say hello.", "Use bash."),
        path: "scripts/hello.sh",
        input: {},
        source
      })
    ).resolves.toEqual({ stdout: "hello\n", stderr: "", exitCode: 0 });
  });

  it("lets a bash script read its own source through $0", async () => {
    const runner = createRunner({ loader: env.LOADER });

    await expect(
      runner.run({
        skill: testSkill("helper", "Print help.", "Use bash."),
        path: "scripts/help.sh",
        input: {},
        source: '# Usage: help.sh\ngrep "^# Usage" "$0"'
      })
    ).resolves.toEqual({
      stdout: "# Usage: help.sh\n",
      stderr: "",
      exitCode: 0
    });
  });

  it("rejects unsafe mounted resource paths", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill("unsafe", "Unsafe paths.", "Use python."),
        path: "scripts/read.py",
        input: {},
        source: `print("nope")`,
        resources: [
          {
            path: "../input.json",
            kind: "file",
            encoding: "text",
            content: "{}"
          }
        ]
      })
    ).rejects.toThrow("normalized relative path");
  });

  it(
    "runs python skill scripts with input and context",
    { timeout: PYTHON_TEST_TIMEOUT_MS },
    async () => {
      const runner = createRunner({
        loader: env.LOADER
      });

      await expect(
        runner.run({
          skill: testSkill(
            "release-notes",
            "Draft release notes.",
            "Use the python script."
          ),
          path: "scripts/format.py",
          input: { text: "hello" },
          source: `def run(input, ctx):
    return {
        "text": input["text"].upper(),
        "skill": ctx["skill"]["name"]
    }`
        })
      ).resolves.toEqual({
        text: "HELLO",
        skill: "release-notes"
      });
    }
  );

  it(
    "surfaces python script failures with an empty error message",
    { timeout: PYTHON_TEST_TIMEOUT_MS },
    async () => {
      const runner = createRunner({
        loader: env.LOADER
      });

      await expect(
        runner.run({
          skill: testSkill("broken", "Broken skill.", "Use the python script."),
          path: "scripts/broken.py",
          input: {},
          source: `def run(input, ctx):
    raise ValueError()`
        })
      ).rejects.toThrow("ValueError");
    }
  );

  it(
    "runs python skill files as CLI-style scripts",
    { timeout: PYTHON_TEST_TIMEOUT_MS },
    async () => {
      const runner = createRunner({
        loader: env.LOADER
      });

      await expect(
        runner.run({
          skill: testSkill(
            "release-notes",
            "Draft release notes.",
            "Use the python script."
          ),
          path: "scripts/format.py",
          input: { text: "hello" },
          source: `import json

with open("/input.json") as handle:
    data = json.load(handle)

with open("/skill/references/template.txt") as handle:
    template = handle.read()

print(template.replace("{{text}}", data["text"].upper()))`,
          resources: [
            {
              path: "references/template.txt",
              kind: "reference",
              encoding: "text",
              content: "Result: {{text}}"
            }
          ]
        })
      ).resolves.toEqual({
        stdout: "Result: HELLO\n",
        stderr: "",
        exitCode: 0
      });
    }
  );

  it(
    "returns output files from python CLI-style scripts",
    { timeout: PYTHON_TEST_TIMEOUT_MS },
    async () => {
      const runner = createRunner({
        loader: env.LOADER
      });

      await expect(
        runner.run({
          skill: testSkill(
            "python-writer",
            "Write output files.",
            "Use the python script."
          ),
          path: "scripts/write.py",
          input: {},
          source: `import os

os.makedirs("/output/nested", exist_ok=True)
with open("/output/result.txt", "w") as handle:
    handle.write("hello")
with open("/output/nested/data.bin", "wb") as handle:
    handle.write(bytes([0xff, 0x00, 0x01]))
print("done")`
        })
      ).resolves.toEqual({
        stdout: "done\n",
        stderr: "",
        exitCode: 0,
        outputFiles: [
          {
            path: "/output/nested/data.bin",
            encoding: "base64",
            content: "/wAB"
          },
          {
            path: "/output/result.txt",
            encoding: "text",
            content: "hello"
          }
        ]
      });
    }
  );

  it(
    "returns output files from python function-style scripts",
    { timeout: PYTHON_TEST_TIMEOUT_MS },
    async () => {
      const runner = createRunner({
        loader: env.LOADER
      });

      await expect(
        runner.run({
          skill: testSkill(
            "python-writer",
            "Write output files.",
            "Use the python script."
          ),
          path: "scripts/write.py",
          input: {},
          source: `def run(input, ctx):
    with open("/output/function.txt", "w") as handle:
        handle.write("function")
    return "ok"`
        })
      ).resolves.toEqual({
        result: "ok",
        outputFiles: [
          {
            path: "/output/function.txt",
            encoding: "text",
            content: "function"
          }
        ]
      });
    }
  );

  it("rejects oversized python output artifacts", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill(
          "python-writer",
          "Write output files.",
          "Use the python script."
        ),
        path: "scripts/write.py",
        input: {},
        source: `with open("/output/large.txt", "w") as handle:
    handle.write("x" * 64001)`
      })
    ).rejects.toThrow("Output artifact exceeds");
  });

  it("runs python skill scripts with explicit tools", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      tools: {
        shout: tool({
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => text.toUpperCase()
        })
      }
    });

    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the python script."
        ),
        path: "scripts/format.py",
        input: { text: "hello" },
        source: `async def run(input, ctx):
    text = await tools.shout({"text": input["text"]})
    return {"text": text, "skill": ctx["skill"]["name"]}`
      })
    ).resolves.toEqual({
      text: "HELLO",
      skill: "release-notes"
    });
  });

  it("allows python skill scripts to call tools by dynamic name", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      tools: {
        "format-title": tool({
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => text.toUpperCase()
        })
      }
    });

    await expect(
      runner.run({
        skill: testSkill(
          "release-notes",
          "Draft release notes.",
          "Use the python script."
        ),
        path: "scripts/format.py",
        input: { text: "hello" },
        source: `async def run(input, ctx):
    text = await tools.call("format-title", {"text": input["text"]})
    return {"text": text}`
      })
    ).resolves.toEqual({
      text: "HELLO"
    });
  });

  it("allows python scripts to read from a provided workspace by default", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: testWorkspace({
        "README.md": "hello from workspace"
      })
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-reader",
          "Read workspace files.",
          "Use python."
        ),
        path: "scripts/read.py",
        input: {},
        source: `async def run(input, ctx):
    return await workspace.read_file("README.md")`
      })
    ).resolves.toBe("hello from workspace");
  });

  it("does not expose python workspace writes for read-only workspace access", async () => {
    const workspace = testWorkspace({});
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: workspace
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-writer",
          "Write workspace files.",
          "Use python."
        ),
        path: "scripts/write.py",
        input: {},
        source: `async def run(input, ctx):
    await workspace.write_file("generated.txt", "nope")
    return "ok"`
      })
    ).rejects.toThrow("Workspace write access is not available");

    await expect(workspace.readText("generated.txt")).resolves.toBeNull();
  });

  it("surfaces python script failures", async () => {
    const runner = createRunner({
      loader: env.LOADER
    });

    await expect(
      runner.run({
        skill: testSkill("broken", "Broken skill.", "Run broken script."),
        path: "scripts/broken.py",
        input: {},
        source: `def run(input, ctx):
    raise Exception("boom")`
      })
    ).rejects.toThrow("boom");
  });

  it("times out CPU-bound python CLI scripts", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      timeout: 50
    });

    await expect(
      runner.run({
        skill: testSkill("slow", "Slow skill.", "Run slow script."),
        path: "scripts/slow.py",
        input: {},
        source: `while True:
    pass`
      })
    ).rejects.toThrow("Python script execution timed out");
  });

  it("allows bash scripts to read from a provided workspace by default", async () => {
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: testWorkspace({
        "README.md": "hello from workspace"
      })
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-reader",
          "Read workspace files.",
          "Use bash."
        ),
        path: "scripts/read.sh",
        input: {},
        source: "workspace-read README.md"
      })
    ).resolves.toEqual({
      stdout: "hello from workspace",
      stderr: "",
      exitCode: 0
    });
  });

  it("does not expose bash workspace writes for read-only workspace access", async () => {
    const workspace = testWorkspace({});
    const runner = createRunner({
      loader: env.LOADER,
      workspaceInstance: workspace
    });

    await expect(
      runner.run({
        skill: testSkill(
          "workspace-writer",
          "Write workspace files.",
          "Use bash."
        ),
        path: "scripts/write.sh",
        input: {},
        source: "echo nope | workspace-write generated.txt"
      })
    ).resolves.toMatchObject({
      exitCode: 127
    });

    await expect(workspace.readText("generated.txt")).resolves.toBeNull();
  });
});
