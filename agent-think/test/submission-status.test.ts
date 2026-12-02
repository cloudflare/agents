import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type {
  ThinkSubmissionInspection,
  ThinkSubmissionStatus
} from "@cloudflare/think";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import { AgentThink, type ThinkAgent } from "../src/index";

/**
 * Give the agent one submission to report on, as Think's
 * `inspectSubmission()` returns it: with the fields the app must not pass on
 * (the idempotency key, the request id, the caller's metadata).
 */
async function createSubmission(
  agent: Awaited<ReturnType<typeof getAgentByName<Env, ThinkAgent>>>,
  input: {
    submissionId: string;
    status: ThinkSubmissionStatus;
    error?: string;
    createdAt: number;
    startedAt?: number;
    completedAt?: number;
  }
): Promise<void> {
  await runInDurableObject(agent, async (instance) => {
    const inspection: ThinkSubmissionInspection = {
      submissionId: input.submissionId,
      idempotencyKey: `key-${input.submissionId}`,
      requestId: `request-${input.submissionId}`,
      status: input.status,
      metadata: { instruction: "private workflow instruction" },
      createdAt: input.createdAt,
      ...(input.error !== undefined && { error: input.error }),
      ...(input.startedAt !== undefined && { startedAt: input.startedAt }),
      ...(input.completedAt !== undefined && {
        completedAt: input.completedAt
      })
    };
    const inspect = instance.inspectSubmission.bind(instance);
    instance.inspectSubmission = async (submissionId: string) =>
      submissionId === input.submissionId ? inspection : inspect(submissionId);
  });
}

describe("AgentThink submission status", () => {
  it("returns the durable submission status without its internal metadata", async () => {
    const agent = await getAgentByName<Env, ThinkAgent>(
      env.ThinkAgent,
      `run-status-${crypto.randomUUID()}`
    );
    const submissionId = crypto.randomUUID();

    await createSubmission(agent, {
      submissionId,
      status: "completed",
      createdAt: 100,
      startedAt: 200,
      completedAt: 300
    });

    await expect(
      agent.getSubmissionStatus(submissionId)
    ).resolves.toStrictEqual({
      status: "completed",
      createdAt: 100,
      startedAt: 200,
      completedAt: 300
    });
  });

  it("returns non-terminal state without terminal fields", async () => {
    const agent = await getAgentByName<Env, ThinkAgent>(
      env.ThinkAgent,
      `submission-pending-${crypto.randomUUID()}`
    );
    const submissionId = crypto.randomUUID();

    await createSubmission(agent, {
      submissionId,
      status: "pending",
      createdAt: 100
    });

    await expect(
      agent.getSubmissionStatus(submissionId)
    ).resolves.toStrictEqual({
      status: "pending",
      createdAt: 100
    });
  });

  it("returns the durable error details", async () => {
    const agent = await getAgentByName<Env, ThinkAgent>(
      env.ThinkAgent,
      `run-status-error-${crypto.randomUUID()}`
    );
    const submissionId = crypto.randomUUID();

    await createSubmission(agent, {
      submissionId,
      status: "error",
      error: "The model request failed.",
      createdAt: 100,
      startedAt: 200,
      completedAt: 300
    });

    await expect(
      agent.getSubmissionStatus(submissionId)
    ).resolves.toStrictEqual({
      status: "error",
      error: "The model request failed.",
      createdAt: 100,
      startedAt: 200,
      completedAt: 300
    });
  });

  it("resolves the session through the WorkerEntrypoint", async () => {
    const session = `submission-entrypoint-${crypto.randomUUID()}`;
    const agent = await getAgentByName<Env, ThinkAgent>(
      env.ThinkAgent,
      session
    );
    const submissionId = crypto.randomUUID();
    await createSubmission(agent, {
      submissionId,
      status: "running",
      createdAt: 100,
      startedAt: 200
    });
    const context = {
      passThroughOnException() {},
      waitUntil() {},
      props: {}
    } as unknown as ExecutionContext;
    const entrypoint = new AgentThink(context, env);

    await expect(
      entrypoint.getSubmissionStatus({ session, submissionId })
    ).resolves.toStrictEqual({
      status: "running",
      createdAt: 100,
      startedAt: 200
    });
  });

  it("returns null for an unknown submission", async () => {
    const agent = await getAgentByName<Env, ThinkAgent>(
      env.ThinkAgent,
      `submission-missing-${crypto.randomUUID()}`
    );

    await expect(
      agent.getSubmissionStatus(crypto.randomUUID())
    ).resolves.toBeNull();
  });
});
