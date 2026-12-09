import {
  Badge,
  Button,
  Input,
  PoweredByCloudflare,
  Surface,
  Switch,
  Text
} from "@cloudflare/kumo";
import {
  GlobeIcon,
  LockKeyIcon,
  MoonIcon,
  PaperPlaneRightIcon,
  SunIcon
} from "@phosphor-icons/react";
import { useAgent } from "agents/react";
import { Suspense, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

// The agent runs on its own origin (wrangler dev), not the page's (vite dev).
const SERVER = "http://localhost:8787";

interface Message {
  id: string;
  text: string;
  timestamp: Date;
  type: "incoming" | "outgoing";
}

function message(text: string, type: Message["type"]): Message {
  return {
    id: Math.random().toString(36).substring(7),
    text,
    timestamp: new Date(),
    type
  };
}

// Mock authentication service
async function getAuthToken(): Promise<string> {
  // Simulate API call delay
  await new Promise((resolve) => setTimeout(resolve, 500));
  return "demo-token-123";
}

async function getCurrentUser(): Promise<{ id: string; name: string }> {
  // Simulate user data fetch
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { id: "demo-user", name: "Demo User" };
}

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
      onClick={() => setMode((m) => (m === "light" ? "dark" : "light"))}
      icon={mode === "light" ? <MoonIcon size={16} /> : <SunIcon size={16} />}
    />
  );
}

function Facts({ facts }: { facts: [string, string][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {facts.map(([term, value]) => (
        <div key={term} className="contents">
          <dt className="text-kumo-subtle">{term}</dt>
          <dd className="m-0 font-mono text-kumo-default break-all">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Conversation({
  messages,
  onSend,
  onFetch,
  fetchDisabled
}: {
  messages: Message[];
  onSend: (text: string) => void;
  onFetch: () => void;
  fetchDisabled?: boolean;
}) {
  const [input, setInput] = useState("");

  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!input.trim()) return;
    onSend(input);
    setInput("");
  };

  const formatTime = (date: Date) =>
    date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return (
    <Surface className="rounded-xl ring ring-kumo-line p-4 space-y-4">
      <form onSubmit={submit} className="flex gap-2">
        <Input
          aria-label="Type your message"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Type your message..."
          className="flex-1"
        />
        <Button
          type="submit"
          variant="primary"
          icon={<PaperPlaneRightIcon size={16} />}
        >
          Send over WebSocket
        </Button>
      </form>
      <Button
        variant="secondary"
        className="w-full justify-center"
        icon={<LockKeyIcon size={16} />}
        onClick={onFetch}
        disabled={fetchDisabled}
      >
        Send authenticated HTTP request
      </Button>

      <div className="space-y-2">
        <Text variant="heading3" as="h3">
          Messages
        </Text>
        {messages.length === 0 ? (
          <Text size="sm" variant="secondary">
            Nothing yet. Send a message or an HTTP request.
          </Text>
        ) : (
          <ul className="m-0 p-0 list-none space-y-2 max-h-96 overflow-y-auto">
            {messages.map((m) => (
              <li
                key={m.id}
                className={`rounded-lg px-3 py-2 text-sm whitespace-pre-wrap ${
                  m.type === "outgoing"
                    ? "ml-8 bg-kumo-info-tint text-kumo-default"
                    : "mr-8 bg-kumo-elevated text-kumo-default"
                }`}
              >
                <div>{m.text}</div>
                <div className="mt-1 text-xs text-kumo-subtle">
                  {formatTime(m.timestamp)}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Surface>
  );
}

function AsyncAuthApp() {
  const [messages, setMessages] = useState<Message[]>([]);
  const add = (m: Message) => setMessages((prev) => [...prev, m]);

  // Async authentication query
  const asyncQuery = useCallback(async () => {
    console.log("🔐 Fetching authentication data...");
    const [token, user] = await Promise.all([getAuthToken(), getCurrentUser()]);

    console.log("✅ Auth data fetched:", { token, userId: user.id });
    return {
      token,
      userId: user.id,
      timestamp: Date.now().toString() // Convert to string for WebSocket compatibility
    };
  }, []);

  // Cross-domain WebSocket connection with async authentication using unified useAgent
  const agent = useAgent({
    agent: "my-agent",
    host: SERVER,
    query: asyncQuery, // Async function - automatically detected and cached
    onMessage: (event: MessageEvent) =>
      add(message(event.data as string, "incoming")),
    onError: (error: Event) => {
      console.error("WebSocket error:", error);
    }
  });

  const send = (text: string) => {
    agent.send(text);
    add(message(text, "outgoing"));
  };

  const fetchFromServer = async () => {
    try {
      // Get fresh auth token for HTTP request
      const token = await getAuthToken();

      const response = await fetch(`${SERVER}/agents/my-agent/default`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          "X-API-Key": "demo-api-key"
        }
      });
      add(message(`HTTP Response: ${await response.text()}`, "incoming"));
    } catch (error) {
      console.error("Error fetching from server:", error);
      add(message(`HTTP Error: ${error}`, "incoming"));
    }
  };

  return (
    <div className="space-y-4">
      <Surface className="rounded-xl ring ring-kumo-line p-4 space-y-3">
        <Text variant="heading2" as="h2">
          Async authentication
        </Text>
        <Text size="sm" variant="secondary">
          The token and user come from an async auth service. The WebSocket
          connection waits for them, and React Suspense shows the loading state
          meanwhile.
        </Text>
        <Facts
          facts={[
            ["Client", `${window.location.origin} (this page)`],
            ["Server", `${SERVER} (a different port)`],
            ["Agent", agent.agent],
            ["Room", agent.name]
          ]}
        />
      </Surface>
      <Conversation
        messages={messages}
        onSend={send}
        onFetch={fetchFromServer}
      />
    </div>
  );
}

function StaticAuthApp() {
  const [authToken, setAuthToken] = useState("demo-token-123");
  const [tokenInput, setTokenInput] = useState(authToken);
  const [messages, setMessages] = useState<Message[]>([]);
  const add = (m: Message) => setMessages((prev) => [...prev, m]);

  // Cross-domain WebSocket connection with static query parameter authentication
  const agent = useAgent({
    agent: "my-agent",
    host: SERVER,
    query: {
      token: authToken, // Authentication token (demo-token-123)
      userId: "demo-user" // User identifier for server validation
    },
    onMessage: (event) => add(message(event.data as string, "incoming")),
    onError: (error) => {
      console.error("WebSocket auth error:", error);
    }
  });

  const send = (text: string) => {
    agent.send(text);
    add(message(text, "outgoing"));
  };

  const fetchFromServer = async () => {
    try {
      // Cross-domain HTTP request with header-based authentication
      const response = await fetch(`${SERVER}/agents/my-agent/default`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${authToken}` // Bearer token authentication
        }
      });
      add(message(`HTTP Response: ${await response.text()}`, "incoming"));
    } catch (error) {
      console.error("Error fetching from server:", error);
      add(message(`HTTP Error: ${error}`, "incoming"));
    }
  };

  return (
    <div className="space-y-4">
      <Surface className="rounded-xl ring ring-kumo-line p-4 space-y-3">
        <Text variant="heading2" as="h2">
          Static authentication
        </Text>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (tokenInput) setAuthToken(tokenInput);
          }}
        >
          <Input
            aria-label="Enter auth token"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Enter auth token"
            className="flex-1"
          />
          <Button type="submit" variant="secondary">
            Update token
          </Button>
        </form>
        <Facts
          facts={[
            ["Client", `${window.location.origin} (this page)`],
            ["Server", `${SERVER} (a different port)`],
            ["WebSocket auth", `query parameter token=${authToken}`],
            ["HTTP auth", "Bearer token in the Authorization header"],
            ["Valid token", "demo-token-123"],
            ["Agent", agent.agent],
            ["Room", agent.name]
          ]}
        />
      </Surface>
      <Conversation
        messages={messages}
        onSend={send}
        onFetch={fetchFromServer}
        fetchDisabled={!authToken}
      />
    </div>
  );
}

function App() {
  const [useAsync, setUseAsync] = useState(false);

  return (
    <div className="min-h-full flex flex-col bg-kumo-base">
      <header className="px-5 py-4 border-b border-kumo-line">
        <div className="max-w-3xl mx-auto flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <GlobeIcon size={22} className="text-kumo-accent" weight="bold" />
            <h1 className="text-lg font-semibold text-kumo-default">
              Cross-Domain Authentication
            </h1>
            <Badge variant="secondary">cors: true</Badge>
          </div>
          <ModeToggle />
        </div>
      </header>

      <main className="flex-1 p-5">
        <div className="max-w-3xl mx-auto space-y-4">
          <Surface className="rounded-xl ring ring-kumo-line p-4 space-y-2">
            <Switch
              label="Use async authentication (useAgent with an async query)"
              checked={useAsync}
              onCheckedChange={setUseAsync}
            />
            <Text size="xs" variant="secondary">
              Switch between a static query and an async query that fetches the
              token first.
            </Text>
          </Surface>

          <Suspense
            fallback={
              <Surface className="rounded-xl ring ring-kumo-line p-4 text-center">
                <Text size="sm">🔐 Loading authentication...</Text>
                <span className="mt-1 block">
                  <Text size="xs" variant="secondary">
                    Fetching auth token and user data...
                  </Text>
                </span>
              </Surface>
            }
          >
            {useAsync ? <AsyncAuthApp /> : <StaticAuthApp />}
          </Suspense>
        </div>
      </main>

      <footer className="border-t border-kumo-line py-3">
        <div className="flex justify-center">
          <PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
        </div>
      </footer>
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
