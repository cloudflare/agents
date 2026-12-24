/**
 * WebSocket RPC to a `@callable` method, for the e2e suites.
 *
 * Not a `*.test.ts` file, so vitest does not collect it as a suite.
 */
import type { CfDevServer } from "../../../../scripts/e2e/cf-dev";

export async function callAgentByPath(
  server: CfDevServer,
  agentPath: string,
  method: string,
  args: unknown[] = []
): Promise<unknown> {
  const url = `${server.url}${agentPath}`;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const id = crypto.randomUUID();

    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`RPC call ${method} timed out`));
    }, 10000);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "rpc", id, method, args }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data as string);
        if (msg.type === "rpc" && msg.id === id) {
          clearTimeout(timeout);
          ws.close();
          if (msg.success) {
            resolve(msg.result);
          } else {
            reject(new Error(msg.error || "RPC failed"));
          }
        }
      } catch {
        // Ignore non-RPC messages
      }
    };

    ws.onerror = (err) => {
      clearTimeout(timeout);
      reject(err);
    };
  });
}
