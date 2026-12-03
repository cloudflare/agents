// Records a tab's requests under latest / merge / drop for models/Admission.tla:
// a second request arrives over the socket while the first one's turn runs.
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { recorded } from "./model-traces";
import { describe, expect, it, vi } from "vitest";
const open = (name: string) => getAgentByName(env.ModelAdmission, name);

/** After both requests ended: the model's calls and the stored roles. */
const AFTER: Record<string, { calls: number; roles: string }> = {
  // The replaced request's message is stored; one turn answers after it.
  latest: { calls: 2, roles: "user,assistant,user,user,assistant" },
  merge: { calls: 2, roles: "user,assistant,user,user,assistant" },
  drop: { calls: 1, roles: "user,assistant" }
};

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
          ends: [ends.r1 ?? 0, ends.r2 ?? 0, ends.r3 ?? 0],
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
      }
      trace.push(obs(2));
      // Under latest and merge a third request, sent while the first still
      // runs, replaces the second: the second ends before the first does.
      // (Under queue it could not: that is what tells these runs apart.)
      const sent = policy === "drop" ? 2 : 3;
      if (sent === 3) {
        send("r3", "three");
        await vi.waitFor(() => expect(ends.r2).toBe(1), {
          timeout: 10_000,
          interval: 20
        });
        trace.push(obs(3));
      }
      await (await open(room)).release();
      await vi.waitFor(
        () =>
          expect((ends.r1 ?? 0) + (ends.r2 ?? 0) + (ends.r3 ?? 0)).toBe(sent),
        { timeout: 20_000, interval: 20 }
      );
      trace.push(obs(sent));
      const stored = (await (await open(room)).getMessages()) as Array<{
        role: string;
      }>;
      expect({
        calls: await (await open(room)).modelCalls(),
        roles: stored.map((m) => m.role).join(",")
      }).toEqual(AFTER[policy]);
      await recorded(`Admission.${policy}`, trace);
      ws.close();
    },
    60_000
  );
});
