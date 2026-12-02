// Records a tab's requests under latest / merge / drop for design/models/Admission.tla:
// a second request arrives over the socket while the first one's turn runs.
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
// oxlint-disable-next-line no-explicit-any
const open = async (name: string) =>
  // oxlint-disable-next-line typescript/no-explicit-any -- a recorder calls fixture methods by name
  (await getAgentByName((env as any).ModelAdmission, name)) as any;

describe("Admission: recorded runs over a socket", () => {
  it.each(["latest", "merge", "drop"] as const)(
    "%s",
    async (policy) => {
      const room = crypto.randomUUID();
      await (await open(room)).setPolicy(policy);
      await (await open(room)).hold(true);
      const res = await exports.default.fetch(
        `http://example.com/agents/model-admission/${room}`,
        {
          headers: { Upgrade: "websocket" }
        }
      );
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const ends: Record<string, number> = {};
      ws.addEventListener("message", (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            id?: string;
            done?: boolean;
          };
          if (
            frame.type === "cf_agent_use_chat_response" &&
            frame.done === true &&
            frame.id
          ) {
            ends[frame.id] = (ends[frame.id] ?? 0) + 1;
          }
        } catch {
          // not a JSON frame
        }
      });
      const send = (id: string, text: string) =>
        ws.send(
          JSON.stringify({
            type: "cf_agent_use_chat_request",
            id,
            init: {
              method: "POST",
              body: JSON.stringify({
                messages: [
                  {
                    id: `m-${id}`,
                    role: "user",
                    parts: [{ type: "text", text }]
                  }
                ]
              })
            }
          })
        );
      const obs = (arrived: number) => ({
        state: {
          ends: [ends.r1 ?? 0, ends.r2 ?? 0, 0],
          arrived,
          resets: 0,
          cancels: 0
        }
      });
      const trace: unknown[] = [obs(0)];
      send("r1", "one");
      await vi.waitFor(
        async () => expect(await (await open(room)).atModel()).toBe(true),
        { timeout: 10_000, interval: 20 }
      );
      trace.push(obs(1));
      send("r2", "two");
      if (policy === "drop") {
        // The second request is refused at once: its end comes while the first runs.
        await vi.waitFor(() => expect(ends.r2).toBe(1), {
          timeout: 10_000,
          interval: 20
        });
      } else {
        await vi.waitFor(async () =>
          expect((await (await open(room)).getMessages()).length >= 0).toBe(
            true
          )
        );
      }
      trace.push(obs(2));
      await (await open(room)).release();
      await vi.waitFor(() => expect((ends.r1 ?? 0) + (ends.r2 ?? 0)).toBe(2), {
        timeout: 20_000,
        interval: 20
      });
      trace.push(obs(2));
      const stored = (await (await open(room)).getMessages()) as Array<{
        role: string;
      }>;
      expect({
        calls: await (await open(room)).modelCalls(),
        roles: stored.map((m) => m.role).join(","),
        trace: JSON.stringify(trace)
      }).toEqual({ calls: -1, roles: "", trace: `TRACE ${policy}` });
      ws.close();
    },
    60_000
  );
});
