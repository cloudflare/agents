/**
 * What examples and guides depend on: models through Workers AI only; Kumo
 * and its icon library in React examples; no React-only UI packages in
 * framework examples.
 *
 * Workers AI only is checked three ways, the ways an app can reach another
 * model provider: the provider's SDK in package.json or imported in the source
 * (the guides take dependencies from the root package.json), the provider's
 * API host in the source, or an AI Gateway route to the provider. Apps that
 * differ on purpose are listed in `EXEMPTIONS`, with the reason.
 */
import {
  type ExampleApp,
  type Exemptions,
  exampleApps,
  importedModules,
  lineOf,
  sourceFiles,
  withoutExemptions
} from "../example-apps.ts";
import type { Check, Context, Violation } from "../types.ts";

const EXEMPTIONS: Exemptions = {
  "examples/deploy-churn": {
    rules: ["provider:@ai-sdk/anthropic", "provider-import:@ai-sdk/anthropic"],
    reason:
      "a reliability harness that runs the same turn on Workers AI and on Anthropic, to compare how each recovers from a deploy"
  },
  "examples/sandbox-coding-agent": {
    rules: ["provider-host:api.anthropic.com"],
    reason:
      "runs the Claude Code CLI in a container; the CLI calls Anthropic's API, and the Worker routes those calls through AI Gateway"
  }
};

/** Model provider SDKs other than Workers AI (`workers-ai-provider`, the `AI` binding). */
const PROVIDER_SDKS = new Set([
  "openai",
  "@anthropic-ai/sdk",
  "@google/genai",
  "@google/generative-ai",
  "@mistralai/mistralai",
  "groq-sdk",
  "cohere-ai",
  "@openrouter/ai-sdk-provider",
  "ollama-ai-provider",
  "@ai-sdk/openai",
  "@ai-sdk/openai-compatible",
  "@ai-sdk/anthropic",
  "@ai-sdk/google",
  "@ai-sdk/google-vertex",
  "@ai-sdk/mistral",
  "@ai-sdk/groq",
  "@ai-sdk/xai",
  "@ai-sdk/cohere",
  "@ai-sdk/deepseek",
  "@ai-sdk/togetherai",
  "@ai-sdk/fireworks",
  "@ai-sdk/perplexity",
  "@ai-sdk/cerebras",
  "@ai-sdk/amazon-bedrock",
  "@ai-sdk/azure",
  "@ai-sdk/gateway"
]);

/** API hosts of model providers. */
const PROVIDER_HOSTS =
  /\b(api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.mistral\.ai|api\.groq\.com|openrouter\.ai\/api|api\.x\.ai|api\.together\.xyz|api\.fireworks\.ai|api\.cohere\.(?:ai|com)|api\.deepseek\.com|api\.perplexity\.ai)\b/g;
/** AI Gateway's route to a provider other than Workers AI: `gateway.ai.cloudflare.com/v1/<account>/<gateway>/<provider>`. */
const GATEWAY_PROVIDER_ROUTE =
  /gateway\.ai\.cloudflare\.com\/v1\/[^/\s"'`]+\/[^/\s"'`]+\/(openai|anthropic|google-ai-studio|google-vertex-ai|mistral|groq|grok|openrouter|perplexity-ai|cohere|deepseek|cerebras|azure-openai|aws-bedrock)\b/g;

/** Icon packages other than Kumo's, @phosphor-icons/react. */
const OTHER_ICON_PACKAGES = new Set([
  "lucide-react",
  "react-icons",
  "@heroicons/react",
  "@tabler/icons-react",
  "@radix-ui/react-icons",
  "react-feather",
  "@fortawesome/react-fontawesome",
  "@iconify/react"
]);

/** UI packages that only work with React, which a framework example must not install. */
const REACT_ONLY_UI = [
  "@cloudflare/kumo",
  "@phosphor-icons/react",
  "streamdown",
  "@streamdown/code"
];

function checkApp(ctx: Context, app: ExampleApp): Violation[] {
  const file = `${app.dir}/package.json`;
  const violations: Violation[] = [];
  for (const name of Object.keys(app.dependencies)) {
    if (PROVIDER_SDKS.has(name)) {
      violations.push({
        file,
        key: `provider:${name}`,
        message: `Remove ${name} from package.json and call models through Workers AI (the AI binding, with workers-ai-provider for the AI SDK): examples and guides do not use third-party model APIs.`
      });
    }
  }
  for (const source of sourceFiles(ctx, app)) {
    const text = ctx.read(source);
    for (const module of importedModules(text)) {
      const name = [...PROVIDER_SDKS].find(
        (sdk) => module === sdk || module.startsWith(`${sdk}/`)
      );
      if (!name) continue;
      violations.push({
        file: source,
        line: lineOf(text, `"${module}"`),
        key: `provider-import:${name}`,
        message: `Do not import ${module}: call models through Workers AI (the AI binding, with workers-ai-provider for the AI SDK), not a third-party model API.`
      });
    }
    // Every provider a file names, once each: an exempt or baselined first
    // match must not hide a different one after it.
    const hosts = new Set<string>();
    for (const host of text.matchAll(PROVIDER_HOSTS)) {
      if (hosts.has(host[1])) continue;
      hosts.add(host[1]);
      violations.push({
        file: source,
        line: lineOf(text, host[0]),
        key: `provider-host:${host[1]}`,
        message: `${host[1]} is a third-party model API: call models through Workers AI (the AI binding, with workers-ai-provider for the AI SDK) instead.`
      });
    }
    const routes = new Set<string>();
    for (const route of text.matchAll(GATEWAY_PROVIDER_ROUTE)) {
      if (routes.has(route[1])) continue;
      routes.add(route[1]);
      violations.push({
        file: source,
        line: lineOf(text, route[0]),
        key: `provider-gateway:${route[1]}`,
        message: `This AI Gateway URL routes to ${route[1]}, a third-party model API: route to Workers AI (the AI binding, or the gateway's workers-ai route) instead.`
      });
    }
  }
  if (app.guide || !app.fullStack) return violations;
  if (app.react) {
    if (!Object.hasOwn(app.dependencies, "@cloudflare/kumo")) {
      violations.push({
        file,
        key: "kumo",
        message:
          "Add @cloudflare/kumo to package.json and build the UI from Kumo components with Kumo's default theme: every full-stack React example uses Kumo."
      });
    }
    for (const name of Object.keys(app.dependencies)) {
      if (OTHER_ICON_PACKAGES.has(name)) {
        violations.push({
          file,
          key: `icons:${name}`,
          message: `Replace ${name} with @phosphor-icons/react, Kumo's icon library, which every example uses for icons.`
        });
      }
    }
  } else {
    for (const name of REACT_ONLY_UI) {
      if (!Object.hasOwn(app.dependencies, name)) continue;
      violations.push({
        file,
        key: `react-only:${name}`,
        message: `${app.dir} is a framework example (no React): remove ${name}, a React-only UI package, and use the framework's own accessible markup and focused CSS instead.`
      });
    }
  }
  return violations;
}

function run(ctx: Context): Violation[] {
  return withoutExemptions(
    exampleApps(ctx).flatMap((app) => checkApp(ctx, app)),
    EXEMPTIONS
  );
}

const reactFullStack = (dependencies: Record<string, string>) => ({
  "examples/a/package.json": JSON.stringify({ dependencies }),
  "examples/a/vite.config.ts": "export default {};",
  "examples/a/src/client.tsx": "export {};"
});

export default {
  name: "example-dependencies",
  rule: "Use Workers AI for LLM calls in examples, not third-party APIs like OpenAI or Anthropic; full-stack examples use Kumo (@cloudflare/kumo) and @phosphor-icons/react for icons; framework-specific (non-React) examples must not install React-only UI dependencies such as Kumo or Streamdown.",
  run,
  selfTest: {
    bad: {
      ...reactFullStack({
        react: "^19",
        "@ai-sdk/openai": "^3",
        "lucide-react": "^1"
      }),
      "examples/a/src/server.ts":
        'const response = await fetch("https://api.anthropic.com/v1/messages");',
      "examples/b/package.json": JSON.stringify({
        dependencies: { vue: "^3", "@cloudflare/kumo": "^2" }
      }),
      "examples/b/vite.config.ts": "export default {};",
      "examples/b/src/server.ts":
        'const url = "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/chat/completions";',
      // A React example without Kumo.
      "examples/c/package.json": JSON.stringify({
        dependencies: { react: "^19" }
      }),
      "examples/c/index.html": "<html></html>",
      "guides/d/package.json": JSON.stringify({
        devDependencies: { openai: "^5" }
      }),
      "guides/e/package.json": "{}",
      "guides/e/src/server.tsx":
        'import { createOpenAI } from "@ai-sdk/openai";\nexport {};',
      // An exempt host first must not hide another provider after it.
      "examples/sandbox-coding-agent/package.json": JSON.stringify({
        dependencies: { agents: "*" }
      }),
      "examples/sandbox-coding-agent/src/server.ts":
        'const claude = "https://api.anthropic.com/v1";\nconst gpt = await fetch("https://api.openai.com/v1/chat/completions");\nexport { claude, gpt };'
    },
    good: {
      ...reactFullStack({
        react: "^19",
        "@cloudflare/kumo": "^2",
        "@phosphor-icons/react": "^2",
        "workers-ai-provider": "^4",
        "@ai-sdk/react": "^3"
      }),
      "examples/a/src/server.ts":
        'import { createWorkersAI } from "workers-ai-provider";\nimport { openaiCompatible } from "./openai";\nconst url = "https://gateway.ai.cloudflare.com/v1/acct/gw/workers-ai/@cf/meta/llama";',
      "examples/vue/package.json": JSON.stringify({
        dependencies: { vue: "^3", "@ai-sdk/vue": "^4" }
      }),
      "examples/vue/vite.config.ts": "export default {};",
      "examples/vue/src/App.vue": "<template><main /></template>",
      // A server-only example needs no Kumo.
      "examples/s/package.json": JSON.stringify({
        dependencies: { agents: "*" }
      }),
      "examples/s/src/index.ts": "export default {};",
      // Exempt by name: compares Workers AI with Anthropic.
      "examples/deploy-churn/package.json": JSON.stringify({
        dependencies: { "@ai-sdk/anthropic": "^3" }
      }),
      "examples/deploy-churn/src/server.ts":
        'import { createAnthropic } from "@ai-sdk/anthropic";\nexport {};',
      // Outside examples/ and guides/.
      "openai-sdk/basic/package.json": JSON.stringify({
        dependencies: { openai: "^5" }
      })
    }
  }
} satisfies Check;
