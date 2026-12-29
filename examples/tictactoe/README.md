# Tic Tac Toe

A simple demo showing an agent playing Tic Tac Toe against a human. You play X. The agent plays O and asks a Workers AI model (`@cf/deepseek-ai/deepseek-v4.1-flash-1017`) for each move, so no API key is needed.

The model can only choose from the open cells (`Output.choice` in `src/server.ts`). If it answers with anything else, or the call fails, the agent plays a random open cell and the game goes on.

## Quick Start

```bash
npm i && npm start
```

Visit http://localhost:5173 to play against the agent.
