import {
  Badge,
  Banner,
  Button,
  Empty,
  Input,
  PoweredByCloudflare,
  Select,
  Surface,
  Text
} from "@cloudflare/kumo";
import {
  BellIcon,
  ChatCircleIcon,
  CheckCircleIcon,
  ClockCounterClockwiseIcon,
  GearIcon,
  GitCommitIcon,
  GitForkIcon,
  GitPullRequestIcon,
  HourglassIcon,
  type Icon,
  LinkIcon,
  MoonIcon,
  QuestionIcon,
  StarIcon,
  SunIcon,
  TagIcon,
  TrashIcon,
  TrayIcon,
  WarningCircleIcon,
  WebhooksLogoIcon
} from "@phosphor-icons/react";
import { useAgent } from "agents/react";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { StoredEvent } from "./github-types";
import type { RepoState } from "./server";
import "./styles.css";

// Event type icons and colours
const eventConfig: Record<
  string,
  { icon: Icon; color: string; label: string }
> = {
  push: { icon: GitCommitIcon, color: "text-kumo-success", label: "Push" },
  pull_request: {
    icon: GitPullRequestIcon,
    color: "text-purple-500",
    label: "PR"
  },
  issues: {
    icon: WarningCircleIcon,
    color: "text-kumo-danger",
    label: "Issue"
  },
  issue_comment: {
    icon: ChatCircleIcon,
    color: "text-kumo-subtle",
    label: "Comment"
  },
  star: { icon: StarIcon, color: "text-kumo-warning", label: "Star" },
  fork: { icon: GitForkIcon, color: "text-kumo-success", label: "Fork" },
  release: { icon: TagIcon, color: "text-kumo-info", label: "Release" },
  ping: { icon: BellIcon, color: "text-kumo-subtle", label: "Ping" }
};

function formatTimeAgo(timestamp: string): string {
  const now = new Date();
  const then = new Date(timestamp);
  const diffMs = now.getTime() - then.getTime();
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffSecs < 60) return "just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return then.toLocaleDateString();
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

function EventCard({ event }: { event: StoredEvent }) {
  const config = eventConfig[event.type] || {
    icon: QuestionIcon,
    color: "text-kumo-subtle",
    label: event.type
  };
  const EventIcon = config.icon;

  return (
    <a
      aria-label="Open GitHub event"
      href={event.url}
      target="_blank"
      rel="noopener noreferrer"
      className="flex gap-3 rounded-xl p-4 ring ring-kumo-line bg-kumo-base no-underline hover:bg-kumo-tint transition-colors"
    >
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-kumo-elevated">
        <EventIcon size={20} weight="bold" className={config.color} />
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center justify-between gap-2">
          <span className={`text-sm font-semibold ${config.color}`}>
            {config.label}
            {event.action && ` (${event.action})`}
          </span>
          <span className="text-xs text-kumo-subtle">
            {formatTimeAgo(event.timestamp)}
          </span>
        </div>
        <div className="text-sm font-medium text-kumo-default truncate">
          {event.title}
        </div>
        <div className="text-sm text-kumo-subtle line-clamp-2">
          {event.description}
        </div>
        <div className="flex items-center gap-2 pt-1">
          {event.actor.avatar_url && (
            <img
              src={event.actor.avatar_url}
              alt={event.actor.login}
              className="size-5 rounded-full"
            />
          )}
          <span className="text-xs text-kumo-subtle">{event.actor.login}</span>
        </div>
      </div>
    </a>
  );
}

function StatsBar({ stats }: { stats: RepoState["stats"] }) {
  const items: [Icon, string, number, string][] = [
    [StarIcon, "text-kumo-warning", stats.stars, "Stars"],
    [GitForkIcon, "text-kumo-success", stats.forks, "Forks"],
    [WarningCircleIcon, "text-kumo-danger", stats.openIssues, "Open issues"]
  ];
  return (
    <div className="grid grid-cols-3 gap-3">
      {items.map(([StatIcon, color, value, label]) => (
        <Surface
          key={label}
          className="rounded-xl p-4 ring ring-kumo-line flex items-center gap-3"
        >
          <StatIcon size={22} weight="fill" className={color} />
          <div>
            <div className="text-lg font-semibold text-kumo-default">
              {value.toLocaleString()}
            </div>
            <div className="text-xs text-kumo-subtle">{label}</div>
          </div>
        </Surface>
      ))}
    </div>
  );
}

function SetupGuide() {
  const code = (text: string) => (
    <code className="text-xs px-1 py-0.5 rounded bg-kumo-elevated font-mono">
      {text}
    </code>
  );
  return (
    <Surface className="rounded-xl p-5 ring ring-kumo-line space-y-3">
      <div className="flex items-center gap-2">
        <GearIcon size={18} className="text-kumo-subtle" />
        <Text variant="heading3" as="h2">
          Setup instructions
        </Text>
      </div>
      <ol className="m-0 pl-5 space-y-1.5 text-sm text-kumo-default">
        <li>
          <strong>Deploy this worker</strong> to get your webhook URL
        </li>
        <li>
          Go to your GitHub repository → <strong>Settings</strong> →{" "}
          <strong>Webhooks</strong>
        </li>
        <li>
          Click <strong>Add webhook</strong>
        </li>
        <li>
          Set Payload URL to:{" "}
          {code(`${window.location.origin}/webhooks/github/owner/repo`)}
        </li>
        <li>Set Content type to: {code("application/json")}</li>
        <li>
          Set your webhook secret (must match {code("GITHUB_WEBHOOK_SECRET")} in
          your worker)
        </li>
        <li>
          Select events you want to receive (or choose "Send me everything")
        </li>
        <li>Enter your repository name above and click Connect</li>
      </ol>
    </Surface>
  );
}

function App() {
  const [repoInput, setRepoInput] = useState("cloudflare/agents");
  const [connectedRepo, setConnectedRepo] = useState<string | null>(null);
  const [agentName, setAgentName] = useState<string | null>(null);
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>("all");

  // Connect to the agent when agentName is set
  const agent = useAgent<RepoState>({
    agent: "repo-agent",
    name: agentName || undefined,
    onOpen: async () => {
      setIsConnecting(false);
      setError(null);
      // Fetch initial events
      try {
        const events = await agent.call<StoredEvent[]>("getEvents", [50]);
        setEvents(events);
      } catch (err) {
        console.error("Failed to fetch events:", err);
      }
    },
    onError: (err) => {
      setError(`Connection error: ${err}`);
      setIsConnecting(false);
    }
  });

  // Refresh events periodically
  useEffect(() => {
    if (!agentName) return;

    const interval = setInterval(async () => {
      try {
        const events = await agent.call<StoredEvent[]>("getEvents", [50]);
        setEvents(events);
      } catch (err) {
        console.error("Failed to refresh events:", err);
      }
    }, 10000); // Every 10 seconds

    return () => clearInterval(interval);
  }, [agentName, agent]);

  const handleConnect = useCallback(async () => {
    if (!repoInput.includes("/")) {
      setError("Please enter a valid repo name (owner/repo)");
      return;
    }

    setIsConnecting(true);
    setError(null);

    try {
      // Get the sanitized agent name
      const response = await fetch(
        `/api/agent-name?repo=${encodeURIComponent(repoInput)}`
      );
      const data = (await response.json()) as { agentName: string };
      setAgentName(data.agentName);
      setConnectedRepo(repoInput);
    } catch (err) {
      setError(`Failed to connect: ${err}`);
      setIsConnecting(false);
    }
  }, [repoInput]);

  const handleClearEvents = useCallback(async () => {
    try {
      await agent.call("clearEvents");
      setEvents([]);
    } catch (err) {
      console.error("Failed to clear events:", err);
    }
  }, [agent]);

  // Filter events
  const filteredEvents =
    filter === "all" ? events : events.filter((e) => e.type === filter);

  // Get unique event types for filter
  const eventTypes = Array.from(new Set(events.map((e) => e.type)));

  return (
    <div className="min-h-full flex flex-col bg-kumo-base">
      <header className="px-5 py-4 border-b border-kumo-line">
        <div className="max-w-3xl mx-auto flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <WebhooksLogoIcon
              size={22}
              className="text-kumo-accent"
              weight="bold"
            />
            <div>
              <h1 className="text-lg font-semibold text-kumo-default">
                GitHub Webhook Dashboard
              </h1>
              <Text size="xs" variant="secondary">
                Real-time repository activity monitor
              </Text>
            </div>
          </div>
          <ModeToggle />
        </div>
      </header>

      <main className="flex-1 p-5">
        <div className="max-w-3xl mx-auto space-y-5">
          <Surface className="rounded-xl p-4 ring ring-kumo-line space-y-3">
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void handleConnect();
              }}
            >
              <Input
                aria-label="owner/repo (e.g., cloudflare/agents)"
                value={repoInput}
                onChange={(e) => setRepoInput(e.target.value)}
                placeholder="owner/repo (e.g., cloudflare/agents)"
                className="flex-1"
              />
              <Button
                type="submit"
                variant="primary"
                loading={isConnecting}
                icon={<LinkIcon size={16} />}
              >
                {isConnecting ? "Connecting..." : "Connect"}
              </Button>
            </form>

            {error && <Banner variant="error">{error}</Banner>}

            {connectedRepo && (
              <div className="flex flex-wrap items-center gap-2 text-sm text-kumo-default">
                <CheckCircleIcon
                  size={18}
                  weight="fill"
                  className="text-kumo-success"
                />
                Connected to <strong>{connectedRepo}</strong>
                {!agent.state?.webhookConfigured && (
                  <Badge variant="secondary">
                    <span className="inline-flex items-center gap-1">
                      <HourglassIcon size={12} />
                      Waiting for webhook events...
                    </span>
                  </Badge>
                )}
              </div>
            )}
          </Surface>

          {agent.state?.webhookConfigured && (
            <>
              <StatsBar stats={agent.state.stats} />

              <section className="space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <ClockCounterClockwiseIcon
                      size={18}
                      className="text-kumo-subtle"
                    />
                    <Text variant="heading3" as="h2">
                      Recent events
                    </Text>
                  </div>

                  <div className="flex items-center gap-2">
                    <Select
                      aria-label="Filter events"
                      className="w-40"
                      value={filter}
                      items={[
                        { value: "all", label: "All events" },
                        ...eventTypes.map((type) => ({
                          value: type,
                          label: eventConfig[type]?.label || type
                        }))
                      ]}
                      onValueChange={(value) => setFilter(String(value))}
                    />
                    <Button
                      variant="ghost"
                      shape="square"
                      aria-label="Clear all events"
                      icon={<TrashIcon size={16} />}
                      onClick={handleClearEvents}
                    />
                  </div>
                </div>

                {filteredEvents.length === 0 ? (
                  <Empty
                    icon={<TrayIcon size={32} />}
                    title="No events yet"
                    description="Events will appear here when webhooks are received"
                  />
                ) : (
                  <div className="space-y-2">
                    {filteredEvents.map((event) => (
                      <EventCard key={event.id} event={event} />
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          {!connectedRepo && <SetupGuide />}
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
