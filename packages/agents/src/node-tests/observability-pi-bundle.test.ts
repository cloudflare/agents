import { build } from "esbuild";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** `entryPoint` bundled for Workers, with pi left to the host. */
async function bundle(entryPoint: string) {
  const result = await build({
    entryPoints: [resolve(entryPoint)],
    bundle: true,
    conditions: ["workerd", "worker", "browser", "import", "module"],
    external: ["cloudflare:*", "@earendil-works/*"],
    format: "esm",
    metafile: true,
    minify: true,
    platform: "node",
    target: "es2021",
    write: false
  });
  const metafile = result.metafile;
  if (!metafile) throw new Error("esbuild wrote no metafile");
  const [output] = Object.values(metafile.outputs);
  return {
    inputs: Object.keys(metafile.inputs).join("\n"),
    imports: (output?.imports ?? []).map((i) => i.path),
    bytes: output?.bytes ?? 0
  };
}

describe("agents/observability/pi bundle", () => {
  it("stays out of the main agents entry", async () => {
    const { inputs } = await bundle("src/index.ts");
    expect(inputs).not.toContain("src/observability/pi/");
  });

  it("brings no OpenTelemetry SDK, and imports only pi and the runtime", async () => {
    const { inputs, imports, bytes } = await bundle(
      "src/observability/pi/index.ts"
    );
    expect(inputs).not.toContain("@opentelemetry");
    expect(inputs).not.toContain("node_modules");
    // The hooks register against pi-durable's task classes. Anchor spans
    // use Workers tracing and the SDK's invocation scope.
    expect([...new Set(imports)].sort()).toEqual([
      "@earendil-works/pi-durable",
      "cloudflare:workers",
      "node:async_hooks"
    ]);
    // Fail if the entry point grows past where it is by much.
    expect(bytes).toBeLessThan(41_500);
  });
});
