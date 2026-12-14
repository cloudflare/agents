import { writeFileSync } from "node:fs";
// The perf scenarios (from the perf agent's probe): each runs on fresh rooms
// of the perf Worker and returns what the object counted.

/** One scenario's counts, time and what it left at rest, as the Worker reports them. */
export type Result = {
  ok?: boolean;
  error?: string;
  counts?: Record<string, number>;
  databaseSize?: number;
  tables?: { table: string; rows: number; bytes: number }[];
  jobs?: unknown[];
  facet?: Result;
  driverMs?: number;
  [key: string]: unknown;
};

/** Run the scenarios whose `<class>/<name>` key `only` accepts (all by default). */
export async function runScenarios(
  base: string,
  only?: (key: string) => boolean,
  /** The Worker at `base` has the direct app (this build's does). */
  direct = false
): Promise<Record<string, Result>> {
  // same-length room names in every run, so stored bytes compare
  const tag = Math.random().toString(16).slice(2, 10);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // A scenario the build cannot finish fails its row instead of hanging the run.
  async function call(path: string): Promise<Result> {
    let text: string;
    try {
      const res = await fetch(base + path, {
        signal: AbortSignal.timeout(120_000)
      });
      text = await res.text();
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 300) };
    }
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, error: text.slice(0, 300) };
    }
  }
  const run = (
    cls: string,
    room: string,
    sc: string,
    arg?: string | number,
    reset = true
  ) =>
    call(
      `/run/${cls}/${room}/${sc}${arg != null || !reset ? "?" : ""}${arg != null ? `arg=${encodeURIComponent(arg)}` : ""}${!reset ? `${arg != null ? "&" : ""}reset=0` : ""}`
    );
  const since = (cls: string, room: string) => call(`/since/${cls}/${room}`);
  const abort = (cls: string, room: string) => call(`/abort/${cls}/${room}`);
  /** Until the room has a reply streaming (bounded at 10 s). */
  async function streaming(cls: string, room: string) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if ((await call(`/streaming/${cls}/${room}`)).streaming === true) return;
      await sleep(20);
    }
    throw new Error("no reply started streaming within 10 s");
  }

  function wsUrl(cls: string, room: string) {
    const u = new URL(base);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = `/agents/perf-${cls}/${room}`;
    return u.toString();
  }
  async function connect(cls: string, room: string, holdMs = 1000) {
    const ws = new WebSocket(wsUrl(cls, room));
    let frames = 0;
    let bytes = 0;
    let offered = false;
    ws.onmessage = (e: MessageEvent) => {
      frames++;
      // Take a stream the server offers, as useAgentChat does, so a
      // reconnect mid-stream measures the replay too.
      if (
        typeof e.data === "string" &&
        e.data.includes('"cf_agent_stream_resuming"')
      ) {
        const { id } = JSON.parse(e.data) as { id?: string };
        offered = true;
        ws.send(JSON.stringify({ type: "cf_agent_stream_resume_ack", id }));
      }
      bytes +=
        typeof e.data === "string"
          ? e.data.length
          : ((e.data as ArrayBuffer).byteLength ?? 0);
    };
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => {
        ws.close();
        rej(new Error("WebSocket did not open within 30 s"));
      }, 30_000);
      ws.onopen = () => {
        clearTimeout(timer);
        res();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        rej(new Error("ws error"));
      };
    });
    await sleep(holdMs);
    ws.close();
    return { frames, bytes, offered };
  }

  /**
   * Turns asked for by one tab, one after the other on one socket, each to
   * its end (bounded at 60 s). Like the chat transport, each request carries
   * the conversation the tab holds (the last list the server sent it) and
   * the new message. `between` runs before every turn after the first.
   */
  async function tabTurns(
    cls: string,
    room: string,
    texts: string[],
    between?: () => Promise<unknown>
  ) {
    const ws = new WebSocket(wsUrl(cls, room));
    let held: unknown[] = [];
    let ended: ((error?: Error) => void) | undefined;
    let current = "";
    ws.onmessage = (e: MessageEvent) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as {
        type?: string;
        id?: string;
        done?: boolean;
        error?: boolean;
        body?: string;
        messages?: unknown[];
      };
      if (frame.type === "cf_agent_chat_messages" && frame.messages) {
        held = frame.messages;
      }
      if (
        frame.type === "cf_agent_use_chat_response" &&
        frame.id === current &&
        frame.done === true
      ) {
        // A turn that ended in error measured nothing comparable.
        ended?.(
          frame.error === true
            ? new Error(`the turn failed: ${frame.body ?? ""}`.slice(0, 200))
            : undefined
        );
      }
    };
    try {
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(
          () => rej(new Error("the tab's socket did not open within 60 s")),
          60_000
        );
        ws.onopen = () => {
          clearTimeout(timer);
          res();
        };
        ws.onerror = () => {
          clearTimeout(timer);
          rej(new Error("ws error"));
        };
      });
      for (const [index, text] of texts.entries()) {
        if (index > 0) await between?.();
        const id = `req-${Math.random().toString(16).slice(2, 10)}`;
        current = id;
        await new Promise<void>((res, rej) => {
          const timer = setTimeout(
            () => rej(new Error("the tab's turn did not end within 60 s")),
            60_000
          );
          ended = (error) => {
            clearTimeout(timer);
            if (error) rej(error);
            else res();
          };
          ws.onerror = () => {
            clearTimeout(timer);
            rej(new Error("ws error"));
          };
          ws.send(
            JSON.stringify({
              type: "cf_agent_use_chat_request",
              id,
              init: {
                method: "POST",
                body: JSON.stringify({
                  messages: [
                    ...held,
                    {
                      id: `u-${id}`,
                      role: "user",
                      parts: [{ type: "text", text }]
                    }
                  ]
                })
              }
            })
          );
        });
      }
    } finally {
      ws.close();
    }
  }
  const tabTurn = (cls: string, room: string, text: string) =>
    tabTurns(cls, room, [text]);

  const chatHosts = ["think", "chat"];
  const scenarios: {
    name: string;
    cls: string;
    fn: (room: string) => Promise<Result>;
  }[] = [];
  const add = (
    name: string,
    cls: string,
    fn: (room: string) => Promise<Result>
  ) => scenarios.push({ name, cls, fn });

  for (const cls of chatHosts) {
    add("startup-empty", cls, async (room) => since(cls, room));
    add("startup-500", cls, async (room) => {
      const seeded = await run(cls, room, "seed", 500);
      if (seeded.ok === false) return seeded;
      await abort(cls, room);
      return since(cls, room);
    });
    add("turn-short", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "short");
    });
    // The same short turn asked for by a tab: what the direct app's
    // turn-short row is compared with.
    add("turn-short-tab", cls, async (room) => {
      await run(cls, room, "noop");
      await tabTurn(cls, room, "hi");
      return run(cls, room, "noop", undefined, false);
    });
    // A second turn on the same tab (no connect in the counts): the direct
    // app's warm row's neighbour.
    add("turn-short-tab-warm", cls, async (room) => {
      await tabTurns(cls, room, ["hi", "hi again"], () =>
        run(cls, room, "noop")
      );
      return run(cls, room, "noop", undefined, false);
    });
    add("turn-long-2000", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "long", 2000);
    });
    add("turn-server-tool", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "tool");
    });
    add("turn-approval-pending", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "approve");
    });
    add("queued-3", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "queued");
    });
    if (cls === "think")
      add("submission", cls, async (room) => {
        await run(cls, room, "noop");
        return run(cls, room, "submit");
      });
    if (cls === "think")
      add("submission-workflow", cls, async (room) => {
        await run(cls, room, "noop");
        return run(cls, room, "submitWorkflow");
      });
    add("recovery-transient", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "transient");
    });
    add("recovery-transient-throw", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "transient", "throw");
    });
    add("recovery-abort", cls, async (room) => {
      await run(cls, room, "noop");
      await run(cls, room, "abortMidStream");
      // new instance: counts from construction through recovery
      return run(cls, room, "awaitIdle", undefined, false);
    });
    add("connect-500", cls, async (room) => {
      await run(cls, room, "seed", 500);
      await run(cls, room, "noop");
      const ws = await connect(cls, room, 1000);
      const r = await run(cls, room, "noop", undefined, false);
      return { ...r, ws };
    });
    add("turn-slow-300", cls, async (room) => {
      await run(cls, room, "noop");
      return run(cls, room, "long", "300 delay 5");
    });
    add("resume-mid-stream", cls, async (room) => {
      await run(cls, room, "noop");
      const turn = run(cls, room, "long", "300 delay 5");
      await streaming(cls, room);
      const ws = await connect(cls, room, 300);
      return { ...(await turn), ws };
    });
    add("idle-after-turn", cls, async (room) => {
      await run(cls, room, "short");
      await sleep(1000);
      await run(cls, room, "noop");
      await sleep(5000);
      return run(cls, room, "noop", undefined, false);
    });
  }
  // The direct app (a Durable Object with ThinkHarness, WebSockets and
  // ThinkChat, no Think class): only where the caller says the Worker has
  // it, which the latest release's bundle does not. A direct app that fails
  // to start is then a failed row, not a missing one. Its turns come from
  // a tab.
  if (direct) {
    add("turn-short", "direct", async (room) => {
      await run("direct", room, "noop");
      await tabTurn("direct", room, "hi");
      return run("direct", room, "noop", undefined, false);
    });
    // A second turn on the same tab: the first one also makes the
    // capabilities' tables (they are created on first use), and a connect
    // reads the transcript, so this is the cost of a turn alone.
    add("turn-short-warm", "direct", async (room) => {
      await tabTurns("direct", room, ["hi", "hi again"], () =>
        run("direct", room, "noop")
      );
      return run("direct", room, "noop", undefined, false);
    });
    add("resume", "direct", async (room) => {
      await run("direct", room, "noop");
      // Its failure is kept until it is read below: the driver is waiting
      // on other things meanwhile.
      const turn = tabTurn("direct", room, "long 300 delay 5").then(
        () => undefined,
        (error: unknown) => error
      );
      await streaming("direct", room);
      const ws = await connect("direct", room, 300);
      const failure = await turn;
      if (failure) throw failure;
      // A second tab that was offered nothing was not replayed anything.
      if (!ws.offered) {
        throw new Error("the second tab was not offered the reply");
      }
      return { ...(await run("direct", room, "noop", undefined, false)), ws };
    });
  }
  // The Pi app (the Pi harness on its durable store, a scripted model):
  // the same actions as Think's rows above, from the same meter, so the two
  // can be read side by side. Only in this build's bundle. Pi stores a turn
  // only by running it, so a long conversation is `n` real short turns.
  if (direct) {
    const pi = (
      room: string,
      sc: string,
      arg?: string | number,
      reset = true
    ) => run("pi", room, sc, arg, reset);
    const seedPi = async (room: string, turns: number) => {
      // In calls of at most 100 turns: one call has two minutes.
      for (let left = turns; left > 0; left -= 100) {
        const seeded = await pi(room, "seed", Math.min(100, left));
        if (seeded.ok === false || seeded.error) return seeded;
      }
      return undefined;
    };
    add("startup-empty", "pi", async (room) => since("pi", room));
    add("turn-short", "pi", async (room) => {
      await pi(room, "noop");
      return pi(room, "short");
    });
    add("turn-short-warm", "pi", async (room) => {
      await pi(room, "short");
      return pi(room, "short");
    });
    // On a started object with nothing stored, as Think's rows of the same
    // name are.
    add("turn-server-tool", "pi", async (room) => {
      await pi(room, "noop");
      return pi(room, "tool");
    });
    add("turn-long-2000", "pi", async (room) => {
      await pi(room, "noop");
      return pi(room, "long", 2000);
    });
    for (const turns of [10, 50, 500]) {
      add(`turn-after-${turns}`, "pi", async (room) => {
        const failed = await seedPi(room, turns);
        if (failed) return failed;
        return pi(room, "short");
      });
    }
    add("startup-500", "pi", async (room) => {
      const failed = await seedPi(room, 500);
      if (failed) return failed;
      await abort("pi", room);
      return since("pi", room);
    });
    add("start-and-first-turn-after-500", "pi", async (room) => {
      const failed = await seedPi(room, 500);
      if (failed) return failed;
      await abort("pi", room);
      // New instance: its counts run from construction through the turn.
      return pi(room, "short", undefined, false);
    });
    add("recovery-abort", "pi", async (room) => {
      await pi(room, "noop");
      // A long reply, cut by a reset while it streams. Its own call fails
      // with the reset.
      const turn = pi(room, "long", 20000).then(
        () => undefined,
        () => undefined
      );
      await streaming("pi", room);
      await abort("pi", room);
      await turn;
      // New instance: counts from construction through the recovery.
      return pi(room, "awaitIdle", undefined, false);
    });
  }
  // ── The length axis ──────────────────────────────────────────────────────
  // What an everyday action costs once the chat is long: a turn, a connect,
  // a resume, a stop and a regenerate, after N exchanges, for each host
  // (Think and AIChatAgent at the root and as a sub-agent, and the direct
  // app). The conversation is stored first (2 x N messages), then a tab
  // connects, runs one unmeasured turn, and the counts start.
  type Host = {
    /** The row's class and the prefix of its name. */
    cls: string;
    prefix: string;
    /** The socket's and the HTTP path's prefix for this host's object. */
    path: (room: string) => string;
    seed: (room: string, messages: number) => Promise<unknown>;
    reset: (room: string) => Promise<unknown>;
    counts: (room: string) => Promise<Result>;
  };
  const rootHost = (cls: string): Host => ({
    cls,
    prefix: "",
    path: (room) => `/agents/perf-${cls}/${room}`,
    seed: (room, messages) => run(cls, room, "seed", messages),
    reset: (room) => run(cls, room, "noop"),
    counts: (room) => run(cls, room, "noop", undefined, false)
  });
  const facetHost = (cls: string): Host => ({
    cls: "facet",
    prefix: `${cls}-`,
    path: (room) => `/agents/perf-parent/${room}/sub/perf-${cls}/${cls}-child`,
    seed: (room, messages) =>
      run("parent", room, "facet", `${cls}:seed:${messages}`),
    reset: (room) => run("parent", room, "facet", `${cls}:noop`),
    counts: (room) => run("parent", room, "facet", `${cls}:noop`, false)
  });
  const hosts: Host[] = [
    rootHost("think"),
    rootHost("chat"),
    facetHost("think"),
    facetHost("chat"),
    ...(direct
      ? [
          {
            ...rootHost("direct"),
            // Stored by SQL (see direct.ts): restart it so it is read.
            seed: async (room: string, messages: number) => {
              const seeded = await run("direct", room, "seed", messages);
              await abort("direct", room);
              return seeded;
            }
          }
        ]
      : [])
  ];

  /** A tab on a host's object: it holds the conversation as the hook does. */
  async function openTab(host: Host, room: string) {
    const url = new URL(base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = host.path(room);
    const ws = new WebSocket(url.toString());
    let held: unknown[] = [];
    let lists = 0;
    let offered = false;
    // What this tab was sent of replies it did not ask for (a resumed one).
    const others = { replayed: 0, ends: 0 };
    // The server sent this tab no list for its last turn: the tab reads the
    // stored one before its next request (see `settled`).
    let stale = false;
    const waiting = new Map<
      string,
      { started: () => void; ended: (error?: Error, outcome?: string) => void }
    >();
    ws.onmessage = (e: MessageEvent) => {
      if (typeof e.data !== "string") return;
      const frame = JSON.parse(e.data) as {
        type?: string;
        id?: string;
        done?: boolean;
        error?: boolean;
        outcome?: string;
        body?: string;
        replay?: boolean;
        messages?: unknown[];
      };
      if (frame.type === "cf_agent_chat_messages" && frame.messages) {
        held = frame.messages;
        lists++;
      }
      if (frame.type === "cf_agent_stream_resuming") {
        offered = true;
        ws.send(
          JSON.stringify({ type: "cf_agent_stream_resume_ack", id: frame.id })
        );
      }
      if (frame.type !== "cf_agent_use_chat_response" || !frame.id) return;
      const waiter = waiting.get(frame.id);
      if (!waiter) {
        // Stored chunks sent again, not ones that streamed while it watched.
        if (frame.body && frame.replay === true) others.replayed++;
        if (frame.done === true) others.ends++;
        return;
      }
      if (frame.body) waiter.started();
      if (frame.done === true) {
        waiter.ended(
          frame.error === true
            ? new Error(`the turn failed: ${frame.body ?? ""}`.slice(0, 200))
            : undefined,
          frame.outcome
        );
      }
    };
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(
        () => rej(new Error("the tab's socket did not open within 60 s")),
        60_000
      );
      ws.onopen = () => {
        clearTimeout(timer);
        res();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        rej(new Error("ws error"));
      };
    });
    /** The stored conversation, as the hook reads it when it mounts. */
    const fetchMessages = async () => {
      const res = await fetch(`${base}${host.path(room)}/get-messages`, {
        signal: AbortSignal.timeout(60_000)
      });
      if (res.ok) held = (await res.json()) as unknown[];
    };
    /** The tab holds the conversation as stored: call it before the counts start. */
    const settled = async () => {
      if (!stale) return;
      stale = false;
      await fetchMessages();
    };
    /** Send a request; resolve `started` at its first chunk, `ended` at its end. */
    const request = (
      messages: unknown[],
      trigger: "submit-message" | "regenerate-message"
    ) => {
      const id = `req-${Math.random().toString(16).slice(2, 10)}`;
      let started!: () => void;
      const hasStarted = new Promise<void>((res) => (started = res));
      const hasEnded = new Promise<string | undefined>((res, rej) => {
        const timer = setTimeout(() => {
          // Whoever waits for the first chunk goes on to read this failure.
          started();
          rej(new Error("the tab's turn did not end within 120 s"));
        }, 120_000);
        waiting.set(id, {
          started,
          ended: (error, outcome) => {
            clearTimeout(timer);
            waiting.delete(id);
            // A reply that ended with no chunk: nobody waits for one for good.
            started();
            if (error) rej(error);
            else res(outcome);
          }
        });
      });
      // Its failure is read when the caller awaits it.
      hasEnded.catch(() => undefined);
      ws.send(
        JSON.stringify({
          type: "cf_agent_use_chat_request",
          id,
          init: {
            method: "POST",
            body: JSON.stringify({ messages, trigger })
          }
        })
      );
      return { id, started: hasStarted, ended: hasEnded };
    };
    const userMessage = (text: string) => ({
      id: `u-${Math.random().toString(16).slice(2, 10)}`,
      role: "user",
      parts: [{ type: "text", text }]
    });
    return {
      offered: () => offered,
      others: () => ({ ...others }),
      fetchMessages,
      settled,
      /** A new message after the conversation the tab holds, to its end. */
      async turn(text: string) {
        await settled();
        const before = lists;
        await request([...held, userMessage(text)], "submit-message").ended;
        // A host that sent this tab no list for the turn: the hook has the
        // reply from the stream; this tab reads the stored list instead,
        // later, so the read is not counted with the turn.
        stale = lists === before;
      },
      /** A reply of 300 chunks: when its first chunk arrived, and its end. */
      long() {
        const sent = request(
          [...held, userMessage("long 300 delay 5")],
          "submit-message"
        );
        return { started: sent.started, ended: sent.ended };
      },
      /** A long reply, stopped once its first chunk has arrived. */
      async stop() {
        const sent = request(
          [...held, userMessage("long 2000 delay 5")],
          "submit-message"
        );
        await sent.started;
        ws.send(
          JSON.stringify({ type: "cf_agent_chat_request_cancel", id: sent.id })
        );
        // The end says how the reply ended, where the build says it: a
        // reply that ran to its end was not stopped.
        const outcome = await sent.ended;
        if (outcome !== undefined && outcome !== "aborted") {
          throw new Error(`the reply was not stopped: it ended ${outcome}`);
        }
      },
      /**
       * A turn whose model calls a client tool; the tab answers it and the
       * continuation runs to its end (two ends on this socket).
       */
      async clientTool() {
        await settled();
        const tools = [
          {
            name: "getUserLocation",
            description: "a browser tool",
            parameters: { type: "object", properties: {} }
          }
        ];
        let callId: string | undefined;
        let ends = 0;
        let failed: string | undefined;
        const seen = (event: MessageEvent) => {
          const frame = JSON.parse(String(event.data)) as {
            type?: string;
            body?: string;
            done?: boolean;
            error?: boolean;
          };
          if (frame.type !== "cf_agent_use_chat_response") return;
          if (frame.done === true) {
            ends++;
            // An end that is an error is not the turn this row is about.
            if (frame.error === true) failed = frame.body ?? "error";
          }
          if (!frame.body) return;
          try {
            const chunk = JSON.parse(frame.body) as {
              type?: string;
              toolCallId?: string;
            };
            if (chunk.type === "tool-input-available")
              callId = chunk.toolCallId;
          } catch {
            // not a chunk
          }
        };
        ws.addEventListener("message", seen);
        try {
          const id = `req-${Math.random().toString(16).slice(2, 10)}`;
          ws.send(
            JSON.stringify({
              type: "cf_agent_use_chat_request",
              id,
              init: {
                method: "POST",
                body: JSON.stringify({
                  messages: [...held, userMessage("client")],
                  trigger: "submit-message",
                  clientTools: tools
                })
              }
            })
          );
          for (let i = 0; i < 300 && (callId === undefined || ends < 1); i++) {
            await sleep(100);
          }
          if (callId === undefined) throw new Error("no client tool call");
          ws.send(
            JSON.stringify({
              type: "cf_agent_tool_result",
              toolCallId: callId,
              toolName: "getUserLocation",
              output: { city: "Lisbon" },
              autoContinue: true,
              clientTools: tools
            })
          );
          for (let i = 0; i < 300 && ends < 2; i++) await sleep(100);
          if (ends < 2) throw new Error("the continuation did not end");
          if (failed !== undefined) {
            throw new Error(`the tool turn failed: ${failed}`.slice(0, 200));
          }
        } finally {
          ws.removeEventListener("message", seen);
        }
        stale = true;
      },
      /** The last reply asked for again: the list up to its user message. */
      async regenerate() {
        const list = held as { role?: string }[];
        const lastUser = list.map((m) => m.role).lastIndexOf("user");
        await request(list.slice(0, lastUser + 1), "regenerate-message").ended;
      },
      close: () => ws.close()
    };
  }
  /**
   * With PERF_TOP_DIR set, a row's whole result (its statements, each with
   * its count and rows) is written there: what a cost is made of.
   */
  const keep = (row: string, host: Host, counts: Result) => {
    if (process.env.PERF_TOP_DIR) {
      writeFileSync(
        `${process.env.PERF_TOP_DIR}/${new URL(base).port}-${host.cls}-${host.prefix.replace("/", "")}${row}.json`,
        JSON.stringify(counts, null, 1)
      );
    }
    return counts;
  };

  /** A conversation of `turns` exchanges and a tab that has run one turn on it. */
  async function longChat(host: Host, room: string, turns: number) {
    const seeded = (await host.seed(room, turns * 2)) as Result;
    if (seeded.ok === false || seeded.error) {
      throw new Error(`seed failed: ${seeded.error ?? "?"}`);
    }
    const tab = await openTab(host, room);
    await tab.fetchMessages();
    await tab.turn("hi");
    await tab.settled();
    return tab;
  }

  // A calibration row: the rows above store the conversation, so what a
  // LIVED chat leaves behind (its runs, streams and recent ends) is not in
  // them. Here the 50 exchanges are real turns on the tab.
  add("turn-after-50-lived", "think", async (room) => {
    const host = rootHost("think");
    const tab = await openTab(host, room);
    try {
      for (let i = 0; i < 50; i++) await tab.turn("hi");
      await tab.settled();
      await host.reset(room);
      await tab.turn("hi again");
      return await host.counts(room);
    } finally {
      tab.close();
    }
  });

  for (const host of hosts) {
    for (const turns of [10, 50, 500]) {
      add(`${host.prefix}turn-after-${turns}`, host.cls, async (room) => {
        const tab = await longChat(host, room, turns);
        try {
          await host.reset(room);
          await tab.turn("hi again");
          return await host.counts(room);
        } finally {
          tab.close();
        }
      });
    }
    // After a start. The first two rows are one pair: the turn alone (the
    // start ran as the tab connected and is not counted), and the start with
    // the turn. A build that reads the conversation in its start and one
    // that reads it in its first turn differ in the first row and agree in
    // the second.
    // At the root only: this driver restarts a root (`abort`), not a
    // sub-agent inside its parent. 5,000 exchanges for AIChatAgent only: the
    // release's Think cannot be given 10,000 messages by `saveMessages`
    // inside one request.
    const lengths =
      host.cls === "facet"
        ? []
        : host.cls === "chat"
          ? [50, 500, 5000]
          : [50, 500];
    for (const turns of lengths) {
      // The first turn an object runs after it starts: it holds nothing yet,
      // and the tab sends the whole conversation with its request.
      add(`${host.prefix}first-turn-after-${turns}`, host.cls, async (room) => {
        const first = await longChat(host, room, turns);
        first.close();
        await abort(host.cls, room);
        const tab = await openTab(host, room);
        try {
          await tab.fetchMessages();
          await host.reset(room);
          await tab.turn("hi again");
          return keep(
            `first-turn-after-${turns}`,
            host,
            await host.counts(room)
          );
        } finally {
          tab.close();
        }
      });
      // The start AND the first turn: nothing is reset after the object
      // restarts, so what its start reads (as the tab connects) is counted
      // with the turn, and so is the tab's read of the stored chat, which
      // the hook makes when it mounts, on both builds. (The statements of the class's own constructor run
      // before the meter exists, on both builds.)
      add(
        `${host.prefix}start-and-first-turn-after-${turns}`,
        host.cls,
        async (room) => {
          const first = await longChat(host, room, turns);
          first.close();
          await abort(host.cls, room);
          const tab = await openTab(host, room);
          try {
            await tab.fetchMessages();
            await tab.turn("hi again");
            return keep(
              `start-and-first-turn-after-${turns}`,
              host,
              await host.counts(room)
            );
          } finally {
            tab.close();
          }
        }
      );
    }
    // The class takes the tab's tools from the request; Think's probe class
    // does not answer this driver's client tool call yet.
    if (host.cls !== "think" && !host.prefix.includes("think")) {
      for (const turns of [50, 500]) {
        // The turn after a client tool was answered and its continuation ended.
        add(
          `${host.prefix}turn-after-client-tool-${turns}`,
          host.cls,
          async (room) => {
            const tab = await longChat(host, room, turns);
            try {
              await tab.clientTool();
              await tab.settled();
              await host.reset(room);
              await tab.turn("hi again");
              return keep(
                `turn-after-client-tool-${turns}`,
                host,
                await host.counts(room)
              );
            } finally {
              tab.close();
            }
          }
        );
      }
    }
    for (const turns of [50, 500]) {
      add(`${host.prefix}connect-after-${turns}`, host.cls, async (room) => {
        const first = await longChat(host, room, turns);
        first.close();
        await host.reset(room);
        const tab = await openTab(host, room);
        try {
          await tab.fetchMessages();
          return await host.counts(room);
        } finally {
          tab.close();
        }
      });
      add(`${host.prefix}resume-after-${turns}`, host.cls, async (room) => {
        const tab = await longChat(host, room, turns);
        try {
          await host.reset(room);
          // A reply streams; a second tab connects and takes the offer.
          const reply = tab.long();
          await reply.started;
          const second = await openTab(host, room);
          // As the hook does when it mounts.
          await second.fetchMessages();
          const failure = await reply.ended.then(
            () => undefined,
            (error: unknown) => error
          );
          // The second tab is sent the reply's end a moment after the first.
          for (let i = 0; i < 50 && second.others().ends === 0; i++) {
            await sleep(100);
          }
          const got = second.others();
          second.close();
          if (failure) throw failure;
          if (!second.offered() || got.replayed === 0 || got.ends === 0) {
            throw new Error(
              `the second tab was not replayed the reply: offered ${second.offered()}, ${got.replayed} replayed chunks, ${got.ends} ends`
            );
          }
          return await host.counts(room);
        } finally {
          tab.close();
        }
      });
      add(`${host.prefix}stop-after-${turns}`, host.cls, async (room) => {
        const tab = await longChat(host, room, turns);
        try {
          await host.reset(room);
          await tab.stop();
          return await host.counts(room);
        } finally {
          tab.close();
        }
      });
      add(`${host.prefix}regenerate-after-${turns}`, host.cls, async (room) => {
        const tab = await longChat(host, room, turns);
        try {
          await host.reset(room);
          await tab.regenerate();
          return await host.counts(room);
        } finally {
          tab.close();
        }
      });
    }
  }

  add("startup-empty", "agent", async (room) => since("agent", room));
  add("fiber-3-stash", "agent", async (room) => {
    await run("agent", room, "noop");
    return run("agent", room, "fiber");
  });
  add("task-5-steps", "agent", async (room) => {
    await run("agent", room, "noop");
    return run("agent", room, "task");
  });
  add("schedule-fire", "agent", async (room) => {
    await run("agent", room, "noop");
    return run("agent", room, "schedule");
  });

  // Inside a facet: the root (PerfParent) runs each class as a subAgent. Two rows per
  // scenario: the facet's own counts, and what the root did meanwhile (@root).
  const facetRuns = [
    ["think", "short"],
    ["think", "long", "2000"],
    ["think", "queued"],
    ["think", "submit"],
    ["think", "submitWorkflow"],
    ["think", "tool"],
    ["chat", "short"],
    ["chat", "long", "2000"],
    ["chat", "queued"],
    ["chat", "tool"],
    ["agent", "fiber"],
    ["agent", "task"],
    ["agent", "schedule"],
    // three levels: root -> PerfParent facet -> class facet (rows @root, @mid)
    ["parent", "think", "short"],
    ["parent", "think", "queued"],
    ["parent", "chat", "queued"],
    ["parent", "agent", "task"],
    ["parent", "agent", "schedule"]
  ];
  for (const [fc, sc, a] of facetRuns as [string, string, string?][])
    add(`${fc}-${sc}${a ? `-${a}` : ""}`, "facet", async (room) => {
      await run("parent", room, "noop");
      return run(
        "parent",
        room,
        "facet",
        [fc, sc, a].filter(Boolean).join(":")
      );
    });

  const results: Record<string, Result> = {};
  for (const s of scenarios) {
    const key = `${s.cls}/${s.name}`;
    if (only && !only(key)) continue;
    const room = `${tag}-${s.cls}-${s.name}`;
    const t0 = Date.now();
    let r: Result;
    try {
      r = await s.fn(room);
    } catch (e) {
      r = { ok: false, error: String(e) };
    }
    const driverMs = Date.now() - t0;
    // Flatten nested facets: the leaf under the key, the levels above as @root, @mid.
    const levels: Result[] = [];
    let cur: Result = r;
    while (cur.facet) {
      const { facet, ...self } = cur;
      levels.push(self);
      cur = facet;
    }
    results[key] = { ...cur, ok: cur.ok ?? true, driverMs };
    levels.forEach((l, i) => {
      results[
        `${key}@${i === 0 ? "root" : i === levels.length - 1 ? "mid" : `mid${i}`}`
      ] = l;
    });
  }
  return results;
}
