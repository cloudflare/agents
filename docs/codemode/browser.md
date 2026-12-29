# Browser executor

The browser executor in `@cloudflare/codemode` runs model-written code in a sandboxed iframe on the page, instead of in a Worker. The model gets one tool, and the code it writes calls functions that live in the browser. `createBrowserCodeTool` builds that tool and `IframeSandboxExecutor` runs the code. Computer's codemode, described in [Codemode](https://github.com/cloudflare/agents/blob/main/docs/agents/codemode.md), has no browser executor.

## Browser executor with dynamic client tools

If your tools live in the browser instead of the Agent, build codemode from
those browser-side functions and register it with whatever client-tool layer
you already use. This keeps the server generic while running generated code in
an iframe sandbox on the page.

**Server:**

```typescript
import { AIChatAgent, createToolsFromClientSchemas } from "@cloudflare/ai-chat";
import { createWorkersAI } from "workers-ai-provider";
import { streamText, convertToModelMessages, stepCountIs } from "ai";

export class BrowserCodemodeAgent extends AIChatAgent<Env> {
  async onChatMessage(_onFinish, options) {
    const workersai = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
      messages: await convertToModelMessages(this.messages),
      tools: createToolsFromClientSchemas(options?.clientTools),
      stopWhen: stepCountIs(10)
    });

    return result.toUIMessageStreamResponse();
  }
}
```

**Client:**

```tsx
import { useAgent } from "agents/react";
import { useAgentChat, type AITool } from "@cloudflare/ai-chat/react";
import {
  IframeSandboxExecutor,
  createBrowserCodeTool
} from "@cloudflare/codemode/browser";

const browserTools = {
  getPageTitle: {
    description: "Get the current page title",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    },
    execute: async () => ({ title: document.title })
  },
  getSelectionText: {
    description: "Get the user's current text selection",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    },
    execute: async () => ({
      text: window.getSelection()?.toString() ?? ""
    })
  }
};

const codemode = createBrowserCodeTool({
  tools: browserTools,
  executor: new IframeSandboxExecutor()
});

function BrowserCodemodeChat() {
  const agent = useAgent({ agent: "BrowserCodemodeAgent" });

  const tools: Record<string, AITool> = {
    codemode: {
      description: codemode.description,
      parameters: codemode.inputSchema,
      execute: codemode.execute
    }
  };

  const { messages, sendMessage } = useAgentChat({
    agent,
    tools,
    onToolCall: async ({ toolCall, addToolOutput }) => {
      const tool = tools[toolCall.toolName];
      if (tool?.execute) {
        const output = await tool.execute(toolCall.input);
        addToolOutput({ toolCallId: toolCall.toolCallId, output });
      }
    }
  });

  // Render your chat UI...
}
```

This pattern is useful when:

- the browser owns the tool surface at runtime
- your page exposes client-side capabilities that only the browser can run
- you want codemode's typed code-generation prompt without routing tool
  execution through the server

If your browser tools are dynamic, rebuild the codemode descriptor whenever the
tool set changes and re-register it with your client tool layer. Codemode stays
agnostic about where those tools come from.

If you need approval-gated tools, use the standard `needsApproval` +
`useAgentChat` approval flow described in
[Human in the Loop](https://github.com/cloudflare/agents/blob/main/docs/agents/human-in-the-loop.md). `createBrowserCodeTool` leaves out tools
with `needsApproval` instead of pausing execution for approval.

## `IframeSandboxExecutor` options

Executes code in a sandboxed browser iframe. Import it from
`@cloudflare/codemode/browser`.

| Option    | Type     | Default                                                         | Description                                                              |
| --------- | -------- | --------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `timeout` | `number` | `30000`                                                         | Execution timeout in ms. Cannot preempt tight synchronous browser loops. |
| `csp`     | `string` | `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval';` | Content Security Policy applied to the sandbox iframe document.          |

## Security considerations

- Browser iframe execution runs in a sandboxed iframe with a restrictive CSP by
  default. It uses nonce-scoped internal messages, but its timeout cannot preempt
  tight synchronous loops like `while (true) {}` because those block the browser
  event loop.

## Example

See [`examples/codemode-browser/`](https://github.com/cloudflare/agents/blob/main/examples/codemode-browser) for a browser iframe executor example with dynamic client tools.
