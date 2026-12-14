import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/think/react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { Streamdown } from "streamdown";
import { code } from "@streamdown/code";
import {
  Badge,
  Button,
  Empty,
  PoweredByCloudflare,
  Surface,
  Switch,
  Text
} from "@cloudflare/kumo";
import {
  ChatCircleTextIcon,
  CheckCircleIcon,
  InfoIcon,
  MoonIcon,
  PaperPlaneRightIcon,
  PlugsConnectedIcon,
  StackIcon,
  SunIcon,
  TrashIcon,
  WrenchIcon,
  XCircleIcon
} from "@phosphor-icons/react";
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useState } from "react";
import { APPS, type AppId } from "./apps";
import type { DemoState, TurnRecord } from "./server";
import "./styles.css";

const DEMO = {
  title: "Think Tool Search",
  subtitle:
    "The model's tool list stays the same on every turn. What it can reach changes.",
  explainer:
    "The model always gets two tools: search_tools and call_tool. Behind them is a catalog of 30 app tools, and beforeTurn decides which of them this turn can reach, from the apps you connect and your role. Connect or disconnect an app between messages: the tool list the model gets (and its digest) stays the same, so the provider's prompt cache keeps working, while what search_tools finds changes.",
  prompts: [
    "What pull requests are open, and what's on my calendar today?",
    "What's the latest in #web-team on Slack?",
    "How much revenue did we make this week?",
    "Refund payment pi_3A for Ada Lovelace."
  ]
};

type ConnectionStatus = "connecting" | "connected" | "disconnected";

function ModeToggle() {
  const [mode, setMode] = useState(
    () => localStorage.getItem("theme") || "light"
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-mode", mode);
    document.documentElement.style.colorScheme = mode;
    localStorage.setItem("theme", mode);
  }, [mode]);

  return (
    <Button
      variant="ghost"
      shape="square"
      aria-label="Toggle theme"
      onClick={() =>
        setMode((current) => (current === "light" ? "dark" : "light"))
      }
      icon={mode === "light" ? <MoonIcon size={16} /> : <SunIcon size={16} />}
    />
  );
}

function ConnectionIndicator({ status }: { status: ConnectionStatus }) {
  const dot =
    status === "connected"
      ? "bg-kumo-success"
      : status === "connecting"
        ? "bg-kumo-warning"
        : "bg-kumo-danger";
  const label =
    status === "connected"
      ? "Connected"
      : status === "connecting"
        ? "Connecting..."
        : "Disconnected";

  return (
    <output className="flex items-center gap-2">
      <span className={`size-2 rounded-full ${dot}`} />
      <span className="text-xs text-kumo-subtle">{label}</span>
    </output>
  );
}

function formatValue(value: unknown): string {
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > 1200 ? `${text.slice(0, 1200)}\n…` : text;
}

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

/** `call_tool` names the catalog tool it runs; show that name too. */
function toolLabel(part: ToolPart): string {
  const name = getToolName(part);
  const input = part.input as { name?: unknown } | undefined;
  return name === "call_tool" && typeof input?.name === "string"
    ? `call_tool → ${input.name}`
    : name;
}

function stateLabel(state: ToolPart["state"]): string {
  switch (state) {
    case "input-streaming":
    case "input-available":
      return "running";
    case "approval-requested":
      return "needs approval";
    case "approval-responded":
      return "approved";
    case "output-available":
      return "done";
    case "output-error":
      return "refused";
    case "output-denied":
      return "rejected";
    default:
      return state;
  }
}

function ToolCall({
  part,
  onApproval
}: {
  part: ToolPart;
  onApproval: (id: string, approved: boolean) => void;
}) {
  const approval =
    part.state === "approval-requested"
      ? (part.approval as { id?: string } | undefined)?.id
      : undefined;

  return (
    <div
      className={`rounded-lg border bg-kumo-base p-2.5 ${
        approval ? "border-kumo-warning" : "border-kumo-line"
      }`}
    >
      <div className="flex items-center gap-2">
        <WrenchIcon size={14} className="text-kumo-accent" />
        <Text size="xs" bold>
          {toolLabel(part)}
        </Text>
        <Badge
          variant={part.state === "output-error" ? "destructive" : "secondary"}
        >
          {stateLabel(part.state)}
        </Badge>
      </div>
      {part.input != null && (
        <pre className="mt-1.5 whitespace-pre-wrap font-mono text-xs text-kumo-subtle">
          {formatValue(part.input)}
        </pre>
      )}
      {approval && (
        <div className="mt-2 flex gap-2">
          <Button
            size="sm"
            variant="primary"
            icon={<CheckCircleIcon size={14} />}
            onClick={() => onApproval(approval, true)}
          >
            Approve
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={<XCircleIcon size={14} />}
            onClick={() => onApproval(approval, false)}
          >
            Reject
          </Button>
        </div>
      )}
      {part.state === "output-available" && (
        <pre className="mt-1.5 whitespace-pre-wrap border-t border-kumo-line pt-1.5 font-mono text-xs text-kumo-default">
          {formatValue(part.output)}
        </pre>
      )}
      {part.state === "output-error" && (
        <pre className="mt-1.5 whitespace-pre-wrap rounded bg-kumo-danger-tint p-2 font-mono text-xs text-kumo-danger">
          {part.errorText}
        </pre>
      )}
    </div>
  );
}

function Message({
  message,
  streaming,
  onApproval
}: {
  message: UIMessage;
  streaming: boolean;
  onApproval: (id: string, approved: boolean) => void;
}) {
  return (
    <div
      className={`rounded-xl border border-kumo-line p-3 ${
        message.role === "user" ? "bg-kumo-base" : "bg-kumo-elevated"
      }`}
    >
      <div className="mb-2">
        <Badge>{message.role}</Badge>
      </div>
      <div className="space-y-2">
        {message.parts.map((part, index) => {
          const last = index === message.parts.length - 1;
          if (part.type === "text") {
            if (part.text.length === 0 && part.state !== "streaming") {
              return null;
            }
            return message.role === "user" ? (
              <p key={index} className="whitespace-pre-wrap text-sm">
                {part.text}
              </p>
            ) : (
              <Streamdown
                key={index}
                className="sd-theme text-sm"
                plugins={{ code }}
                controls={false}
                isAnimating={streaming && last}
              >
                {part.text}
              </Streamdown>
            );
          }
          if (part.type === "reasoning") {
            if (part.text.length === 0 && part.state !== "streaming") {
              return null;
            }
            return (
              <div
                key={index}
                className="rounded-lg border border-dashed border-kumo-line p-2"
              >
                <Text size="xs" variant="secondary" bold>
                  Reasoning
                </Text>
                <p className="mt-1 whitespace-pre-wrap text-xs text-kumo-subtle">
                  {part.text}
                </p>
              </div>
            );
          }
          if (isToolUIPart(part)) {
            return (
              <ToolCall
                key={part.toolCallId}
                part={part}
                onApproval={onApproval}
              />
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}

function formatTokens(value: number | undefined): string {
  return value === undefined ? "?" : value.toLocaleString();
}

/** One turn: what the model was offered, and what each model call cost. */
function TurnRow({
  turn,
  index,
  previous
}: {
  turn: TurnRecord;
  index: number;
  previous: TurnRecord | undefined;
}) {
  const changed =
    previous !== undefined &&
    previous.modelToolsDigest !== turn.modelToolsDigest;
  return (
    <li className="rounded-lg border border-kumo-line p-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Text size="xs" bold>
          Turn {index + 1}
        </Text>
        {turn.naive && <Badge variant="secondary">naive</Badge>}
        {changed ? (
          <Badge variant="destructive">tool list changed</Badge>
        ) : previous ? (
          <Badge variant="secondary">same tool list</Badge>
        ) : null}
      </div>
      <div className="mt-1.5 space-y-0.5 text-xs text-kumo-subtle">
        <p>
          Model tools ({turn.modelTools.length}):{" "}
          <span className="font-mono">
            {turn.modelTools.length > 4
              ? `${turn.modelTools.slice(0, 3).join(", ")}, …`
              : turn.modelTools.join(", ")}
          </span>
        </p>
        <p>
          Digest <span className="font-mono">{turn.modelToolsDigest}</span> ·
          reaches {turn.reachable.length} of {turn.catalogSize} catalog tools
        </p>
        {turn.calls.map((call, callIndex) => (
          <p key={callIndex} className="font-mono">
            call {callIndex + 1}: {formatTokens(call.inputTokens)} in,{" "}
            {formatTokens(call.cachedInputTokens)} cached
          </p>
        ))}
      </div>
    </li>
  );
}

function App() {
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [input, setInput] = useState(DEMO.prompts[0]);
  const [state, setState] = useState<DemoState | undefined>();

  const agent = useAgent<DemoState>({
    agent: "ToolSearchAgent",
    name: "demo",
    onOpen: useCallback(() => setConnectionStatus("connected"), []),
    onClose: useCallback(() => setConnectionStatus("disconnected"), []),
    onError: useCallback(() => setConnectionStatus("disconnected"), []),
    onStateUpdate: useCallback((next: DemoState) => setState(next), [])
  });

  const {
    messages,
    sendMessage,
    clearHistory,
    addToolApprovalResponse,
    status
  } = useAgentChat({ agent });
  const streaming = status === "streaming" || status === "submitted";

  function send() {
    const text = input.trim();
    if (!text || streaming) return;
    setInput("");
    sendMessage({ role: "user", parts: [{ type: "text", text }] });
  }

  function onApproval(id: string, approved: boolean) {
    addToolApprovalResponse({ id, approved });
  }

  function clearAll() {
    clearHistory();
    agent.call("clearTurns", []);
  }

  const workspace = state?.workspace;
  const turns = state?.turns ?? [];

  return (
    <main className="min-h-screen bg-kumo-base text-kumo-default">
      <div className="mx-auto flex min-h-screen max-w-6xl flex-col gap-6 px-6 py-8">
        <header className="flex items-center justify-between gap-4">
          <div>
            <Text size="lg" bold>
              {DEMO.title}
            </Text>
            <span className="mt-1 block">
              <Text size="sm" variant="secondary">
                {DEMO.subtitle}
              </Text>
            </span>
          </div>
          <div className="flex items-center gap-3">
            <ConnectionIndicator status={connectionStatus} />
            <ModeToggle />
          </div>
        </header>

        <Surface className="rounded-xl p-4 ring ring-kumo-line">
          <div className="flex gap-3">
            <InfoIcon
              size={20}
              weight="bold"
              className="mt-0.5 shrink-0 text-kumo-accent"
            />
            <div>
              <Text size="sm" bold>
                What this demo shows
              </Text>
              <span className="mt-1 block">
                <Text size="xs" variant="secondary">
                  {DEMO.explainer}
                </Text>
              </span>
            </div>
          </div>
        </Surface>

        <section className="grid gap-4 lg:grid-cols-[1fr_22rem]">
          <Surface className="flex min-h-128 flex-col rounded-xl ring ring-kumo-line">
            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              {messages.length === 0 ? (
                <Empty
                  icon={<ChatCircleTextIcon size={32} />}
                  title="No messages yet"
                  description="Pick a prompt on the right, or ask for anything."
                />
              ) : (
                messages.map((message, index) => (
                  <Message
                    key={message.id}
                    message={message}
                    streaming={streaming && index === messages.length - 1}
                    onApproval={onApproval}
                  />
                ))
              )}
            </div>

            <div className="border-t border-kumo-line p-4">
              <textarea
                aria-label="Message"
                className="min-h-20 w-full rounded-lg border border-kumo-line bg-kumo-base p-3 text-sm outline-none"
                value={input}
                onChange={(event) => setInput(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    send();
                  }
                }}
              />
              <div className="mt-3 flex gap-2">
                <Button
                  disabled={streaming || input.trim().length === 0}
                  onClick={send}
                  icon={<PaperPlaneRightIcon size={16} />}
                >
                  Send
                </Button>
                <Button
                  variant="ghost"
                  onClick={clearAll}
                  icon={<TrashIcon size={16} />}
                >
                  Clear
                </Button>
              </div>
            </div>
          </Surface>

          <aside className="space-y-4">
            <Surface className="rounded-xl p-4 ring ring-kumo-line">
              <div className="mb-3 flex items-center gap-2">
                <PlugsConnectedIcon size={18} className="text-kumo-accent" />
                <Text size="sm" bold>
                  Workspace
                </Text>
              </div>
              <div className="space-y-2">
                {(Object.keys(APPS) as AppId[]).map((app) => (
                  <Switch
                    key={app}
                    label={APPS[app]}
                    checked={workspace?.connected.includes(app) ?? false}
                    disabled={!workspace}
                    onCheckedChange={(checked) =>
                      agent.call("setConnected", [app, checked])
                    }
                  />
                ))}
                <div className="border-t border-kumo-line pt-2">
                  <Switch
                    label="Admin (refunds, coupons, merging)"
                    checked={workspace?.role === "admin"}
                    disabled={!workspace}
                    onCheckedChange={(checked) =>
                      agent.call("setRole", [checked ? "admin" : "member"])
                    }
                  />
                </div>
              </div>
            </Surface>

            <Surface className="rounded-xl p-4 ring ring-kumo-line">
              <div className="mb-3 flex items-center gap-2">
                <StackIcon size={18} className="text-kumo-accent" />
                <Text size="sm" bold>
                  What each turn sent the model
                </Text>
              </div>
              {turns.length === 0 ? (
                <Text size="xs" variant="secondary">
                  Send a message to see the tools the model was offered and how
                  many input tokens the provider read from its cache.
                </Text>
              ) : (
                <ol className="space-y-2">
                  {turns.map((turn, index) => (
                    <TurnRow
                      key={turn.requestId}
                      turn={turn}
                      index={index}
                      previous={turns[index - 1]}
                    />
                  ))}
                </ol>
              )}
              <div className="mt-3 border-t border-kumo-line pt-3">
                <Switch
                  label="Naive mode: send the reachable tools to the model"
                  checked={state?.naive ?? false}
                  disabled={!state}
                  onCheckedChange={(checked) =>
                    agent.call("setNaive", [checked])
                  }
                />
                <span className="mt-1 block">
                  <Text size="xs" variant="secondary">
                    For comparison only. The tool list then changes whenever the
                    workspace does, and the provider reads everything after the
                    first changed tool again at full price.
                  </Text>
                </span>
              </div>
            </Surface>

            <Surface className="rounded-xl p-4 ring ring-kumo-line">
              <div className="mb-3">
                <Text size="sm" bold>
                  Prompts to try
                </Text>
              </div>
              <div className="space-y-2">
                {DEMO.prompts.map((prompt) => (
                  <Button
                    key={prompt}
                    variant="secondary"
                    className="w-full justify-start text-left"
                    onClick={() => setInput(prompt)}
                  >
                    {prompt}
                  </Button>
                ))}
              </div>
            </Surface>
          </aside>
        </section>

        <footer className="flex justify-center">
          <PoweredByCloudflare />
        </footer>
      </div>
    </main>
  );
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
