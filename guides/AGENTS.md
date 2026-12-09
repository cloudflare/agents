# AGENTS.md — guides/

## How guides differ from examples

|                   | Examples (`/examples`)              | Guides (`/guides`)                                            |
| ----------------- | ----------------------------------- | ------------------------------------------------------------- |
| **Focus**         | One SDK feature or concept          | A pattern or workflow spanning multiple features              |
| **README**        | Short — what it does, how to run it | Walkthrough — architecture, code explanations, best practices |
| **Reader's goal** | "Show me what this looks like"      | "Teach me how to build this kind of app"                      |

If it demonstrates a single feature, it belongs in `/examples`. If it teaches an approach or pattern, it belongs here.

## Structure

The README is the guide. The code is the supporting material.

## README expectations

A guide README should walk a reader through the application, explaining both what the code does and why it is structured that way. Cover:

1. **What this guide teaches** — the pattern or concept, with context (link to prior art, research, etc.)
2. **Architecture overview** — how the pieces fit together, what components are involved
3. **Code walkthrough** — key sections of code with explanations, not just the full source dumped in
4. **Best practices** — pitfalls, recommendations, what to do in production

Keep it narrative. The reader should be able to follow the README top-to-bottom and understand the pattern without reading every line of source code.
