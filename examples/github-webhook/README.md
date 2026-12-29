# GitHub Webhook Dashboard

A real-time GitHub repository activity monitor built with Cloudflare Agents. This example demonstrates how to handle webhooks with Agents, verify signatures, store events in SQLite, and stream updates to connected clients.

## Features

- **Webhook Handling** - Receive and process GitHub webhooks
- **Signature Verification** - HMAC-SHA256 verification of webhook payloads
- **Agent-per-Repository** - Each repo gets its own isolated agent instance
- **Real-time Updates** - WebSocket connection streams events as they arrive
- **Event History** - Events stored in SQLite for persistence
- **Beautiful Dashboard** - Dark-themed UI with live event feed

## Quick Start

### 1. Install dependencies

```bash
npm install
```

### 2. Configure webhook secret

Copy `.env.example` to `.env` and set your webhook secret:

```bash
cp .env.example .env
```

Edit `.env`:

```
GITHUB_WEBHOOK_SECRET=your-secret-here
```

### 3. Start the development server

```bash
npm start
```

### 4. Forward webhooks to your local server

GitHub can't reach `localhost`. Its CLI can forward webhooks there without making your dev server public. You need the [GitHub CLI](https://cli.github.com/) and admin access to the repository.

```bash
gh extension install cli/gh-webhook
gh webhook forward \
  --repo=owner/repo \
  --events=push,pull_request,issues,issue_comment,star,fork,release \
  --url=http://localhost:5173/webhooks/github/owner/repo \
  --secret=your-secret-here
```

Use the same secret as `GITHUB_WEBHOOK_SECRET`, and leave the command running. It is for testing only, and only one person can forward a repository's webhooks at a time. See [GitHub's guide](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/using-the-github-cli-to-forward-webhooks-for-testing).

Don't put a public tunnel, such as ngrok, in front of the dev server instead. Anyone with the tunnel's URL could read your source files and change the stored data.

### 5. Connect to your repo

Open `http://localhost:5173` in your browser, enter your repository name (e.g., `cloudflare/agents`), and click Connect.

## How It Works

### Architecture

```
GitHub → POST /webhooks/github/owner/repo → Worker → RepoAgent (Durable Object)
                                                            ↓
Browser ← WebSocket ← Agent broadcasts state updates ←─────┘
```

### Key Patterns Demonstrated

1. **Webhook Routing**

   ```typescript
   // Route webhooks to the right agent based on repository
   const agentName = sanitizeRepoName(payload.repository.full_name);
   const agent = await getAgentByName(env.RepoAgent, agentName);
   return agent.fetch(request);
   ```

2. **Signature Verification**

   ```typescript
   // Verify GitHub's HMAC-SHA256 signature
   const key = await crypto.subtle.importKey(
     "raw",
     secret,
     { name: "HMAC", hash: "SHA-256" },
     false,
     ["verify"]
   );
   const valid = await crypto.subtle.verify("HMAC", key, signature, payload);
   ```

3. **Event Storage in SQLite**

   ```typescript
   this.sql`INSERT INTO events (id, type, title, ...) VALUES (...)`;
   ```

4. **Real-time State Broadcasting**
   - When a webhook arrives, the agent updates its state
   - Connected clients receive the update via WebSocket

## Supported Events

| Event Type      | Description                         |
| --------------- | ----------------------------------- |
| `push`          | Commits pushed to a branch          |
| `pull_request`  | PR opened, closed, merged, etc.     |
| `issues`        | Issue opened, closed, labeled, etc. |
| `issue_comment` | Comment on an issue or PR           |
| `star`          | Repository starred/unstarred        |
| `fork`          | Repository forked                   |
| `release`       | Release published                   |
| `ping`          | Webhook configured                  |

## Deployment

The first deploy of a new Worker is refused unless it supplies the webhook
secret, so pass your `.env` file:

```bash
npx cf deploy --secrets-file .env
```

Then add the webhook on GitHub:

1. Go to your GitHub repository → **Settings** → **Webhooks**
2. Click **Add webhook**
3. Configure:
   - **Payload URL**: `https://your-worker-url/webhooks/github/owner/repo`
   - **Content type**: `application/json`
   - **Secret**: Same value as `GITHUB_WEBHOOK_SECRET`
   - **Events**: Select which events to receive (or "Send me everything")
4. Click **Add webhook**

Later deploys only need `pnpm run deploy`. To change the secret afterwards:

```bash
npx cf workers secrets update GITHUB_WEBHOOK_SECRET --worker github-webhook
```

## Extending This Example

Ideas for enhancements:

- **AI PR Summaries** - Use OpenAI to summarize PR diffs
- **Slack Notifications** - Forward important events to Slack
- **Multi-Repo Dashboard** - Monitor all your repos in one view
- **Custom Alerts** - Schedule reminders for stale PRs
- **Webhook Replay** - Re-send events for testing

## Project Structure

```
examples/github-webhook/
├── src/
│   ├── server.ts        # RepoAgent + webhook routing
│   ├── client.tsx       # React dashboard
│   ├── github-types.ts  # TypeScript types for GitHub payloads
│   └── styles.css       # Dashboard styles
├── public/
│   └── normalize.css
├── index.html
├── cloudflare.config.ts
└── package.json
```
