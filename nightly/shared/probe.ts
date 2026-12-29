// What the nightly suites drive their probe Workers with: a WebSocket chat
// tab, the control calls, and the shapes the checks read. The suite's global
// setup sets PROBE_URL and PROBE_KEY.

import type { UIMessage } from "ai";

export type Cls = "chat" | "think" | "fchat" | "fthink" | "agent";

/** A Think agent, at the root or as a facet. */
export const isThink = (cls: Cls) => cls === "think" || cls === "fthink";
/** The class runs as a facet sub-agent of a hub (`fchat`, `fthink`). */
const isFacet = (cls: Cls) => cls === "fchat" || cls === "fthink";

/** The deployed probe Worker. */
export function baseUrl(): string {
  const url = process.env.PROBE_URL;
  if (!url) throw new Error("PROBE_URL is not set");
  return url.replace(/\/$/, "");
}

/** The key the Worker requires on every request (`PROBE_KEY`). */
export function probeKey(): string {
  const key = process.env.PROBE_KEY;
  if (!key) throw new Error("PROBE_KEY is not set");
  return key;
}

export const MT = {
  MESSAGES: "cf_agent_chat_messages",
  REQUEST: "cf_agent_use_chat_request",
  RESPONSE: "cf_agent_use_chat_response",
  CANCEL: "cf_agent_chat_request_cancel",
  CLEAR: "cf_agent_chat_clear",
  IDENTITY: "cf_agent_identity",
  RESUMING: "cf_agent_stream_resuming",
  RESUME_ACK: "cf_agent_stream_resume_ack",
  RESUME_REQUEST: "cf_agent_stream_resume_request",
  RESUME_NONE: "cf_agent_stream_resume_none",
  TOOL_RESULT: "cf_agent_tool_result",
  TOOL_APPROVAL: "cf_agent_tool_approval",
  RECOVERING: "cf_agent_chat_recovering"
} as const;

export const CLIENT_TOOLS = [
  {
    name: "getUserLocation",
    description: "Get the user's current city from the client.",
    parameters: { type: "object", properties: {} }
  },
  {
    name: "getUserTimezone",
    description: "Get the user's timezone from the client.",
    parameters: { type: "object", properties: {} }
  }
];

/** A frame the server sent a tab, with the time it arrived. */
export type Frame = {
  type: string;
  id?: string;
  body?: string;
  done?: boolean;
  error?: boolean;
  continuation?: boolean;
  replay?: boolean;
  recovering?: boolean;
  outcome?: string;
  reason?: string;
  messages?: UIMessage[];
  /** The messages at the end of `messages` that wait for their own turn. */
  queuedMessageIds?: string[];
  __t: number;
};

export type ProbeEvent = {
  incidentId?: string;
  at: number;
  type: string;
  status?: string;
  reason?: string;
};
export type ProbeState = {
  /** Instances of the object that have started. */
  starts: number;
  messages: UIMessage[];
  schedules: number;
  events: ProbeEvent[];
  responses: {
    at: number;
    status?: string;
    continuation?: boolean;
    requestId?: string;
    error?: string;
  }[];
  calls: {
    at: number;
    step?: string;
    end?: string;
    last?: string;
    idx?: number;
  }[];
  notes: Record<string, unknown>[];
};

export const sleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

export function rid(prefix = "r"): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export type CtlResult = { ok: boolean; value?: unknown; error?: string };

/** Call `probe<Method>` on the room's object. */
export async function ctl(
  cls: Cls,
  room: string,
  method: string,
  ...args: unknown[]
): Promise<CtlResult> {
  try {
    const res = await fetch(`${baseUrl()}/ctl/${cls}/${room}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-probe-key": probeKey()
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(120_000)
    });
    const text = await res.text();
    try {
      return JSON.parse(text) as CtlResult;
    } catch {
      return {
        ok: false,
        error: `non-json ${res.status}: ${text.slice(0, 200)}`
      };
    }
  } catch (e) {
    return { ok: false, error: `ctl ${method} failed: ${String(e)}` };
  }
}

const AGENT_PATH: Record<Cls, string> = {
  chat: "probe-chat",
  think: "probe-think",
  fchat: "probe-chat",
  fthink: "probe-think",
  agent: "probe-agent"
};

type Waiter = {
  pred: (f: Frame) => boolean | undefined;
  resolve: (f: Frame) => void;
};

/**
 * What a plain request to a WebSocket URL answers, for a failed open. It is
 * not an upgrade (`fetch` cannot ask for one), so a healthy Worker answers
 * its own "not a WebSocket" status; an error of the platform or of the
 * object's start shows as itself.
 */
async function refusal(url: string): Promise<string> {
  try {
    const response = await fetch(url.replace(/^ws/, "http"), {
      signal: AbortSignal.timeout(10_000)
    });
    const body = (await response.text()).replace(/\s+/g, " ").slice(0, 300);
    return `a plain request to the same URL then answers ${response.status}${body ? `: ${body}` : ""}`;
  } catch (error) {
    const cause = (error as { cause?: { message?: string } }).cause?.message;
    return `a plain request to the same URL then fails too: ${error instanceof Error ? error.message : String(error)}${cause ? ` (${cause})` : ""}`;
  }
}

/** One browser tab: a WebSocket that records every frame it receives. */
export class Tab {
  readonly frames: Frame[] = [];
  /** Ids of the requests this tab sent. */
  readonly sent: string[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly listeners: ((f: Frame) => void)[] = [];
  private ws?: WebSocket;
  /** The socket closed, by either side (a reset closes it with 1006). */
  closed = false;

  constructor(
    readonly cls: Cls,
    readonly room: string
  ) {}

  async open(): Promise<this> {
    const ws = new WebSocket(
      // A facet is reached through its hub: /agents/probe-hub/h-<room>/sub/<class>/<room>.
      `${baseUrl().replace(/^http/, "ws")}/agents/${isFacet(this.cls) ? `probe-hub/h-${this.room}/sub/` : ""}${AGENT_PATH[this.cls]}/${this.room}?key=${encodeURIComponent(probeKey())}`
    );
    this.ws = ws;
    ws.addEventListener("close", () => {
      this.closed = true;
    });
    const url = ws.url;
    let opened = false;
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener(
        "open",
        () => {
          opened = true;
          resolve();
        },
        { once: true }
      );
      ws.addEventListener(
        "error",
        (event) => {
          // An error after the open (a reset drops the socket) is not a
          // failed open: asking the URL again would only wake the object.
          if (opened) return;
          // A WebSocket says nothing about why its open failed, so the same
          // URL is asked again as a plain request: its status and body are
          // what the Worker (or the platform in front of it) answers there.
          const said = (event as { message?: string }).message;
          void refusal(url).then((answer) =>
            reject(
              new Error(
                `ws error: the open of ${new URL(url).pathname} failed${said ? ` (${said})` : ""}; ${answer}`
              )
            )
          );
        },
        { once: true }
      );
    });
    ws.addEventListener("message", (e) => {
      let f: Frame;
      try {
        f = JSON.parse(String(e.data)) as Frame;
      } catch {
        return;
      }
      f.__t = Date.now();
      this.frames.push(f);
      // what useAgentChat does with a stream offer
      if (f.type === MT.RESUMING) this.send({ type: MT.RESUME_ACK, id: f.id });
      for (const l of this.listeners) l(f);
      for (const w of [...this.waiters]) {
        if (w.pred(f)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(f);
        }
      }
    });
    return this;
  }
  /** Call `fn` on every frame from now on. */
  onFrame(fn: (f: Frame) => void) {
    this.listeners.push(fn);
  }
  send(frame: Record<string, unknown>) {
    this.ws?.send(JSON.stringify(frame));
  }
  close() {
    try {
      this.ws?.close(1000);
    } catch {
      // already closed
    }
  }
  /** Resolve on the first frame (already seen or future) that matches. */
  waitFor(
    pred: (f: Frame) => boolean | undefined,
    timeoutMs = 60_000,
    label = "frame"
  ): Promise<Frame> {
    const hit = this.frames.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w: Waiter = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) {
          this.waiters.splice(i, 1);
          reject(new Error(`timeout waiting for ${label}`));
        }
      }, timeoutMs);
    });
  }
  request(
    id: string,
    messages: UIMessage[],
    extra: Record<string, unknown> = {}
  ): string {
    this.sent.push(id);
    this.send({
      type: MT.REQUEST,
      id,
      init: { method: "POST", body: JSON.stringify({ messages, ...extra }) }
    });
    return id;
  }
  done(id: string, timeoutMs = 90_000): Promise<Frame> {
    return this.waitFor(
      (f) => f.type === MT.RESPONSE && f.id === id && f.done === true,
      timeoutMs,
      `done ${id}`
    );
  }
}

export function user(text: string, id = rid("u")): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

export const isResp = (f: Frame) => f.type === MT.RESPONSE;

/** Roles, part types and states of a stored transcript, no model text. */
export function transcriptShape(messages: UIMessage[]): string[] {
  return messages.map((m) => {
    const parts: string[] = [];
    for (const p of m.parts) {
      let t: string;
      if (p.type === "text") t = p.text.trim() ? "text" : "text(empty)";
      else if (p.type === "step-start") t = "|";
      else if (p.type.startsWith("tool-") || p.type === "dynamic-tool") {
        const tp = p as { type: string; toolName?: string; state?: string };
        t = `${tp.type === "dynamic-tool" ? tp.toolName : tp.type.slice(5)}:${tp.state}`;
      } else t = p.type;
      if (parts.at(-1) !== t || (t !== "text" && t !== "reasoning"))
        parts.push(t);
    }
    while (parts[0] === "|") parts.shift();
    return `${m.role}[${parts.join(" ")}]`;
  });
}

export async function state(cls: Cls, room: string): Promise<ProbeState> {
  const r = await ctl(cls, room, "probeState");
  if (!r.ok) throw new Error(`probeState: ${r.error}`);
  return r.value as ProbeState;
}

const RECOVERY_ENDS = new Set([
  "chat:recovery:completed",
  "chat:recovery:exhausted",
  "chat:recovery:skipped",
  "chat:recovery:failed"
]);

/**
 * Recoveries that began and have not ended exactly once, by incident:
 * `open` never ended, `twice` ended more than once.
 */
export function recoveryBalance(events: ProbeEvent[]): {
  open: string[];
  twice: string[];
} {
  const detected = new Set<string>();
  const ends = new Map<string, number>();
  for (const e of events) {
    const id = e.incidentId ?? "?";
    // A recovery is open from `detected`, its first event: it is published
    // when the failure is seen, before the retry is scheduled.
    if (e.type === "chat:recovery:detected") detected.add(id);
    else if (RECOVERY_ENDS.has(e.type)) ends.set(id, (ends.get(id) ?? 0) + 1);
  }
  return {
    open: [...detected].filter((id) => !ends.has(id)),
    twice: [...ends].filter(([, n]) => n > 1).map(([id]) => id)
  };
}

/**
 * Wait until the stored transcript, responses and events stop changing and
 * no recovery is open. Returns `unsettled: true` when `maxMs` runs out.
 */
export async function settle(
  cls: Cls,
  room: string,
  { quietMs = 4000, maxMs = 90_000 } = {}
): Promise<ProbeState & { unsettled: boolean }> {
  const start = Date.now();
  let last = "";
  let lastChange = Date.now();
  let s = await state(cls, room);
  while (Date.now() - start < maxMs) {
    const sig = JSON.stringify([
      transcriptShape(s.messages),
      s.responses.length,
      s.calls.length,
      s.events.length
    ]);
    const { open } = recoveryBalance(s.events);
    if (sig !== last) {
      last = sig;
      lastChange = Date.now();
    } else if (Date.now() - lastChange >= quietMs && open.length === 0) {
      return { ...s, unsettled: false };
    }
    await sleep(700);
    s = await state(cls, room);
  }
  return { ...s, unsettled: true };
}
