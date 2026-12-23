/**
 * The tool catalog: every tool the agent knows about, and the rule for which
 * of them a user can reach on a given turn.
 *
 * The tools are ordinary AI SDK tools. They return canned data for a made-up
 * company so the example runs without accounts; replace `execute` with real
 * API calls and nothing else changes.
 */
import { tool, type Tool } from "ai";
import { z } from "zod";
import { APPS, type AppId, type Workspace } from "./apps";
import { descriptionOf, type TurnCatalog } from "./tool-search";

export type CatalogEntry = {
  app: AppId;
  /** Only admins can use it. */
  adminOnly?: boolean;
  tool: Tool;
};

const repo = z.string().describe('Repository, as "owner/name"');

export const CATALOG: Record<string, CatalogEntry> = {
  github_list_pull_requests: {
    app: "github",
    tool: tool({
      description: "List open pull requests in a GitHub repository.",
      inputSchema: z.object({ repo }),
      execute: async ({ repo }) => ({
        repo,
        pullRequests: [
          { number: 412, title: "Add Apple Pay to checkout", author: "mia" },
          { number: 409, title: "Fix cart total rounding", author: "sam" },
          { number: 405, title: "Upgrade to React 19", author: "lee" }
        ]
      })
    })
  },
  github_get_pull_request: {
    app: "github",
    tool: tool({
      description:
        "Get one GitHub pull request: description, review state and checks.",
      inputSchema: z.object({ repo, number: z.number().int() }),
      execute: async ({ repo, number }) => ({
        repo,
        number,
        title: "Add Apple Pay to checkout",
        reviews: { approved: 1, changesRequested: 0 },
        checks: "passing",
        mergeable: true
      })
    })
  },
  github_list_issues: {
    app: "github",
    tool: tool({
      description: "List open issues in a GitHub repository.",
      inputSchema: z.object({ repo, label: z.string().optional() }),
      execute: async ({ repo, label }) => ({
        repo,
        label: label ?? null,
        issues: [
          { number: 398, title: "Checkout button overlaps on iPhone SE" },
          { number: 391, title: "Search ignores accents" }
        ]
      })
    })
  },
  github_create_issue: {
    app: "github",
    tool: tool({
      description: "Open a new issue in a GitHub repository.",
      inputSchema: z.object({ repo, title: z.string(), body: z.string() }),
      execute: async ({ repo, title }) => ({ repo, number: 413, title })
    })
  },
  github_merge_pull_request: {
    app: "github",
    adminOnly: true,
    tool: tool({
      description: "Merge a GitHub pull request into its base branch.",
      inputSchema: z.object({ repo, number: z.number().int() }),
      needsApproval: true,
      execute: async ({ repo, number }) => ({ repo, number, merged: true })
    })
  },

  linear_list_issues: {
    app: "linear",
    tool: tool({
      description: "List Linear issues assigned to a person or in a team.",
      inputSchema: z.object({
        team: z.string().describe('Team key, for example "WEB"'),
        assignee: z.string().optional()
      }),
      execute: async ({ team, assignee }) => ({
        team,
        assignee: assignee ?? null,
        issues: [
          { id: "WEB-88", title: "Apple Pay rollout", status: "In Progress" },
          { id: "WEB-85", title: "Cart rounding bug", status: "In Review" },
          { id: "WEB-79", title: "Accessible checkout form", status: "Todo" }
        ]
      })
    })
  },
  linear_get_issue: {
    app: "linear",
    tool: tool({
      description: "Get one Linear issue with its description and comments.",
      inputSchema: z.object({
        id: z.string().describe('For example "WEB-88"')
      }),
      execute: async ({ id }) => ({
        id,
        title: "Apple Pay rollout",
        status: "In Progress",
        comments: ["Blocked on the Stripe domain verification."]
      })
    })
  },
  linear_create_issue: {
    app: "linear",
    tool: tool({
      description: "Create a Linear issue in a team.",
      inputSchema: z.object({ team: z.string(), title: z.string() }),
      execute: async ({ team, title }) => ({ id: `${team}-91`, title })
    })
  },
  linear_update_issue_status: {
    app: "linear",
    tool: tool({
      description: "Move a Linear issue to another status.",
      inputSchema: z.object({
        id: z.string(),
        status: z.enum(["Todo", "In Progress", "In Review", "Done"])
      }),
      execute: async ({ id, status }) => ({ id, status })
    })
  },
  linear_list_cycles: {
    app: "linear",
    tool: tool({
      description:
        "List a Linear team's current and upcoming cycles (sprints).",
      inputSchema: z.object({ team: z.string() }),
      execute: async ({ team }) => ({
        team,
        cycles: [
          { name: "Cycle 24", ends: "Friday", progress: "62%" },
          { name: "Cycle 25", starts: "Monday" }
        ]
      })
    })
  },

  slack_list_channels: {
    app: "slack",
    tool: tool({
      description: "List the Slack channels the user is in.",
      inputSchema: z.object({}),
      execute: async () => ({
        channels: ["#web-team", "#releases", "#support", "#random"]
      })
    })
  },
  slack_read_channel: {
    app: "slack",
    tool: tool({
      description: "Read the latest messages in a Slack channel.",
      inputSchema: z.object({ channel: z.string() }),
      execute: async ({ channel }) => ({
        channel,
        messages: [
          { from: "mia", text: "Apple Pay PR is ready for review" },
          { from: "sam", text: "Rounding fix deployed to staging" }
        ]
      })
    })
  },
  slack_search_messages: {
    app: "slack",
    tool: tool({
      description: "Search Slack messages across channels.",
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => ({
        query,
        matches: [
          { channel: "#support", text: `Customer asked about ${query}` }
        ]
      })
    })
  },
  slack_send_message: {
    app: "slack",
    tool: tool({
      description: "Post a message to a Slack channel.",
      inputSchema: z.object({ channel: z.string(), text: z.string() }),
      needsApproval: true,
      execute: async ({ channel }) => ({ channel, sent: true })
    })
  },
  slack_set_status: {
    app: "slack",
    tool: tool({
      description: "Set the user's Slack status text and emoji.",
      inputSchema: z.object({ text: z.string(), emoji: z.string().optional() }),
      execute: async ({ text }) => ({ status: text })
    })
  },

  calendar_list_events: {
    app: "calendar",
    tool: tool({
      description: "List the user's calendar events for a day.",
      inputSchema: z.object({
        day: z.string().describe('"today", "tomorrow" or a date')
      }),
      execute: async ({ day }) => ({
        day,
        events: [
          { time: "09:30", title: "Web team standup" },
          { time: "13:00", title: "Checkout design review" },
          { time: "16:00", title: "1:1 with Sam" }
        ]
      })
    })
  },
  calendar_find_free_time: {
    app: "calendar",
    tool: tool({
      description: "Find free slots shared by a list of people.",
      inputSchema: z.object({
        people: z.array(z.string()),
        minutes: z.number().int()
      }),
      execute: async ({ people, minutes }) => ({
        people,
        minutes,
        slots: ["Tomorrow 11:00", "Tomorrow 15:30", "Thursday 10:00"]
      })
    })
  },
  calendar_create_event: {
    app: "calendar",
    tool: tool({
      description: "Create a calendar event and invite people.",
      inputSchema: z.object({
        title: z.string(),
        start: z.string(),
        minutes: z.number().int(),
        attendees: z.array(z.string())
      }),
      execute: async ({ title, start }) => ({ title, start, created: true })
    })
  },
  calendar_set_out_of_office: {
    app: "calendar",
    tool: tool({
      description: "Block time as out of office and decline meetings in it.",
      inputSchema: z.object({ from: z.string(), until: z.string() }),
      execute: async ({ from, until }) => ({ from, until, declined: 2 })
    })
  },
  calendar_cancel_event: {
    app: "calendar",
    tool: tool({
      description: "Cancel a calendar event and notify the attendees.",
      inputSchema: z.object({ title: z.string() }),
      needsApproval: true,
      execute: async ({ title }) => ({ title, cancelled: true })
    })
  },

  stripe_search_customers: {
    app: "stripe",
    tool: tool({
      description: "Search Stripe customers by name or email.",
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => ({
        query,
        customers: [
          { id: "cus_R1", name: "Ada Lovelace", email: "ada@example.com" }
        ]
      })
    })
  },
  stripe_list_payments: {
    app: "stripe",
    tool: tool({
      description: "List a Stripe customer's recent payments.",
      inputSchema: z.object({ customerId: z.string() }),
      execute: async ({ customerId }) => ({
        customerId,
        payments: [
          { id: "pi_3A", amount: "$129.00", date: "2 days ago" },
          { id: "pi_2B", amount: "$45.50", date: "last month" }
        ]
      })
    })
  },
  stripe_get_revenue: {
    app: "stripe",
    tool: tool({
      description: "Get revenue totals for a period from Stripe.",
      inputSchema: z.object({ period: z.enum(["day", "week", "month"]) }),
      execute: async ({ period }) => ({
        period,
        gross: "$48,210",
        refunds: "$1,120",
        net: "$47,090"
      })
    })
  },
  stripe_refund_payment: {
    app: "stripe",
    adminOnly: true,
    tool: tool({
      description: "Refund a Stripe payment, in full or in part.",
      inputSchema: z.object({
        paymentId: z.string(),
        amount: z.string().optional().describe("Leave out for a full refund")
      }),
      needsApproval: true,
      execute: async ({ paymentId, amount }) => ({
        paymentId,
        refunded: amount ?? "full amount"
      })
    })
  },
  stripe_create_coupon: {
    app: "stripe",
    adminOnly: true,
    tool: tool({
      description: "Create a Stripe discount coupon.",
      inputSchema: z.object({ percentOff: z.number(), code: z.string() }),
      execute: async ({ percentOff, code }) => ({ code, percentOff })
    })
  },

  notion_search_pages: {
    app: "notion",
    tool: tool({
      description: "Search Notion pages and docs by title or content.",
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => ({
        query,
        pages: [
          { id: "p1", title: "Checkout redesign spec" },
          { id: "p2", title: "On-call runbook" }
        ]
      })
    })
  },
  notion_read_page: {
    app: "notion",
    tool: tool({
      description: "Read the content of a Notion page.",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => ({
        id,
        content:
          "Goal: one-page checkout. Apple Pay and Google Pay at launch. Ship by end of cycle 25."
      })
    })
  },
  notion_create_page: {
    app: "notion",
    tool: tool({
      description: "Create a Notion page with markdown content.",
      inputSchema: z.object({ title: z.string(), markdown: z.string() }),
      execute: async ({ title }) => ({ id: "p9", title })
    })
  },
  notion_append_to_page: {
    app: "notion",
    tool: tool({
      description: "Append markdown to the end of a Notion page.",
      inputSchema: z.object({ id: z.string(), markdown: z.string() }),
      execute: async ({ id }) => ({ id, appended: true })
    })
  },
  notion_list_databases: {
    app: "notion",
    tool: tool({
      description: "List the Notion databases the user can see.",
      inputSchema: z.object({}),
      execute: async () => ({ databases: ["Roadmap", "Meeting notes", "Bugs"] })
    })
  }
};

/** Why `name` is out of reach for this workspace, or `undefined` if it is in reach. */
export function unavailableReason(
  name: string,
  workspace: Workspace
): string | undefined {
  const entry = CATALOG[name];
  if (!entry) return `There is no tool named ${name}.`;
  if (!workspace.connected.includes(entry.app)) {
    return `${APPS[entry.app]} is not connected. Ask the user to connect it.`;
  }
  if (entry.adminOnly && workspace.role !== "admin") {
    return `${name} is for admins only, and the user is a member.`;
  }
  return undefined;
}

/** Every catalog tool, reachable or not. */
export function catalogTools(): Record<string, Tool> {
  return Object.fromEntries(
    Object.entries(CATALOG).map(([name, entry]) => [name, entry.tool])
  );
}

/** The tools this workspace can reach. */
export function catalogFor(workspace: Workspace): Record<string, Tool> {
  return Object.fromEntries(
    Object.entries(CATALOG)
      .filter(([name]) => unavailableReason(name, workspace) === undefined)
      .map(([name, entry]) => [name, entry.tool])
  );
}

/** This workspace's turn catalog: what it can reach, and why the rest is out of reach. */
export function turnCatalogFor(workspace: Workspace): TurnCatalog {
  const unavailable: TurnCatalog["unavailable"] = {};
  for (const [name, entry] of Object.entries(CATALOG)) {
    const reason = unavailableReason(name, workspace);
    if (reason) {
      unavailable[name] = { description: descriptionOf(entry.tool), reason };
    }
  }
  return { available: catalogFor(workspace), unavailable };
}
