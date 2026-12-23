/**
 * Unit tests for AgentWorkflow prototype wrapping behavior.
 *
 * These tests verify the prototype-based run() method wrapping logic works correctly.
 * Since AgentWorkflow extends WorkflowEntrypoint which requires a Cloudflare ExecutionContext,
 * we test the static prototype relationships and the wrapping mechanism indirectly
 * through the integration tests.
 */
import { describe, expect, it } from "vitest";
import { AgentWorkflow, WorkflowRejectedError } from "../workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "../workflows";

type DisposableAgentStub = {
  fetch(): Promise<Response>;
  [Symbol.dispose](): void;
};

type DisposableWorkflow = {
  _agent?: DisposableAgentStub;
  __agentInitCalled: boolean;
  _disposeAgent(): void;
  readonly agent: DisposableAgentStub;
};

type ApprovalWorkflow = {
  waitForApproval<T>(
    step: AgentWorkflowStep,
    options?: { stepName?: string; timeout?: string; eventType?: string }
  ): Promise<T>;
};

function createDisposableWorkflow(onDispose: () => void): DisposableWorkflow {
  const stub: DisposableAgentStub = {
    fetch: async () => new Response("ok"),
    [Symbol.dispose]: onDispose
  };

  return Object.assign(Object.create(AgentWorkflow.prototype), {
    _agent: stub,
    __agentInitCalled: true
  }) as DisposableWorkflow;
}

function createApprovalWorkflow(): ApprovalWorkflow {
  return Object.assign(Object.create(AgentWorkflow.prototype), {
    _workflowId: "workflow-id"
  }) as ApprovalWorkflow;
}

describe("AgentWorkflow prototype wrapping", () => {
  describe("static prototype analysis", () => {
    it("should define run method on subclass prototype when declared", () => {
      // Create a test class - don't instantiate
      class TestWorkflowWithRun extends AgentWorkflow {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { success: true };
        }
      }

      // Before instantiation, the prototype should have its own run
      expect(Object.hasOwn(TestWorkflowWithRun.prototype, "run")).toBe(true);
      expect(typeof TestWorkflowWithRun.prototype.run).toBe("function");
    });

    it("should not have own run on subclass that inherits", () => {
      class ParentWorkflow extends AgentWorkflow {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { from: "parent" };
        }
      }

      class ChildWorkflow extends ParentWorkflow {
        // No run override - inherits from parent
      }

      // Parent has own run
      expect(Object.hasOwn(ParentWorkflow.prototype, "run")).toBe(true);

      // Child does NOT have own run (inherits via prototype chain)
      expect(Object.hasOwn(ChildWorkflow.prototype, "run")).toBe(false);

      // But child can access run via inheritance
      expect(ChildWorkflow.prototype.run).toBe(ParentWorkflow.prototype.run);
    });

    it("should have separate run methods when child overrides", () => {
      class ParentWorkflow2 extends AgentWorkflow {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { from: "parent" };
        }
      }

      class ChildWorkflow2 extends ParentWorkflow2 {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { from: "child" };
        }
      }

      // Both have their own run
      expect(Object.hasOwn(ParentWorkflow2.prototype, "run")).toBe(true);
      expect(Object.hasOwn(ChildWorkflow2.prototype, "run")).toBe(true);

      // They should be different functions
      expect(ParentWorkflow2.prototype.run).not.toBe(
        ChildWorkflow2.prototype.run
      );
    });

    it("should have correct prototype chain", () => {
      class MyWorkflow extends AgentWorkflow {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { success: true };
        }
      }

      // Check prototype chain
      const myWorkflowProto = MyWorkflow.prototype;
      const agentWorkflowProto = Object.getPrototypeOf(myWorkflowProto);

      expect(agentWorkflowProto).toBe(AgentWorkflow.prototype);
    });
  });

  describe("AgentWorkflow base class", () => {
    it("should not have own run method on base class", () => {
      // AgentWorkflow itself should not define run - subclasses do
      expect(Object.hasOwn(AgentWorkflow.prototype, "run")).toBe(false);
    });

    it("should have required private methods", () => {
      // Check that the class has the methods that will be used in wrapping
      // These are defined on AgentWorkflow.prototype
      expect(typeof AgentWorkflow.prototype).toBe("object");

      // The _initAgent and _wrapStep methods should be accessible
      // (they're private but exist on the prototype)
      const proto = AgentWorkflow.prototype;
      expect(Object.hasOwn(proto, "_initAgent")).toBe(true);
      expect(Object.hasOwn(proto, "_wrapStep")).toBe(true);
      expect(Object.hasOwn(proto, "extendStep")).toBe(true);
    });

    it("allows subclasses to extend wrapped steps", () => {
      class ExtendingWorkflow extends AgentWorkflow {
        protected override extendStep(
          step: AgentWorkflowStep
        ): AgentWorkflowStep {
          return Object.assign(step, { customPrompt: true });
        }
      }

      const proto = ExtendingWorkflow.prototype as unknown as {
        extendStep(
          step: AgentWorkflowStep,
          event: AgentWorkflowEvent<unknown>
        ): AgentWorkflowStep & { customPrompt?: boolean };
      };

      const step = {} as AgentWorkflowStep;
      const extended = proto.extendStep(step, {
        payload: {},
        instanceId: "workflow-test"
      } as AgentWorkflowEvent<unknown>);

      expect(extended).toBe(step);
      expect(extended.customPrompt).toBe(true);
    });
  });

  describe("agent stub lifecycle", () => {
    it("has cleanup that disposes and clears the initialized agent stub", () => {
      let disposeCount = 0;
      const workflow = createDisposableWorkflow(() => {
        disposeCount++;
      });

      expect(typeof workflow._disposeAgent).toBe("function");

      workflow._disposeAgent();

      expect(disposeCount).toBe(1);
      expect(() => workflow.agent).toThrow("Agent not initialized");
    });

    it("makes cleanup idempotent when called after the stub was cleared", () => {
      let disposeCount = 0;
      const workflow = createDisposableWorkflow(() => {
        disposeCount++;
      });

      expect(typeof workflow._disposeAgent).toBe("function");

      workflow._disposeAgent();
      workflow._disposeAgent();

      expect(disposeCount).toBe(1);
      expect(() => workflow.agent).toThrow("Agent not initialized");
    });
  });

  describe("approval event lifecycle", () => {
    it("disposes the waitForApproval event after reading approval metadata", async () => {
      let disposeCount = 0;
      const waitEvent = {
        payload: {
          approved: true,
          metadata: { answer: "approved" }
        },
        [Symbol.dispose]: () => {
          disposeCount++;
        }
      };
      const step = {
        waitForEvent: async () => waitEvent,
        reportError: async () => {
          throw new Error("reportError should not be called");
        }
      } as unknown as AgentWorkflowStep;

      const workflow = createApprovalWorkflow();
      await expect(workflow.waitForApproval(step)).resolves.toEqual({
        answer: "approved"
      });
      expect(disposeCount).toBe(1);
    });

    it("disposes the waitForApproval event after reporting rejection", async () => {
      let disposeCount = 0;
      const reportErrors: string[] = [];
      const waitEvent = {
        payload: {
          approved: false,
          reason: "not safe"
        },
        [Symbol.dispose]: () => {
          disposeCount++;
        }
      };
      const step = {
        waitForEvent: async () => waitEvent,
        reportError: async (error: string | Error) => {
          reportErrors.push(error instanceof Error ? error.message : error);
        }
      } as unknown as AgentWorkflowStep;

      const workflow = createApprovalWorkflow();
      await expect(workflow.waitForApproval(step)).rejects.toBeInstanceOf(
        WorkflowRejectedError
      );
      expect(reportErrors).toEqual(["not safe"]);
      expect(disposeCount).toBe(1);
    });

    it("resolves to undefined when an approval has no metadata", async () => {
      const step = {
        waitForEvent: async () => ({ payload: { approved: true } }),
        reportError: async () => {
          throw new Error("reportError should not be called");
        }
      } as unknown as AgentWorkflowStep;

      const workflow = createApprovalWorkflow();
      await expect(workflow.waitForApproval(step)).resolves.toBeUndefined();
    });

    it("propagates the waitForEvent error without calling reportError", async () => {
      const timeoutError = new Error("waitForEvent timed out");
      let reportErrorCalls = 0;
      const step = {
        waitForEvent: async () => {
          throw timeoutError;
        },
        reportError: async () => {
          reportErrorCalls++;
        }
      } as unknown as AgentWorkflowStep;

      const workflow = createApprovalWorkflow();
      await expect(
        workflow.waitForApproval(step, { timeout: "1 second" })
      ).rejects.toBe(timeoutError);
      expect(reportErrorCalls).toBe(0);
    });
  });

  describe("error auto-reporting", () => {
    it("should have _autoReportError method on prototype", () => {
      expect(Object.hasOwn(AgentWorkflow.prototype, "_autoReportError")).toBe(
        true
      );
      const proto = AgentWorkflow.prototype as unknown as Record<
        string,
        unknown
      >;
      expect(typeof proto["_autoReportError"]).toBe("function");
    });
  });

  describe("multi-level inheritance", () => {
    it("should maintain correct hasOwn for deep inheritance", () => {
      class Level1 extends AgentWorkflow {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { level: 1 };
        }
      }

      class Level2 extends Level1 {
        // No override - inherits from Level1
      }

      class Level3 extends Level2 {
        // No override - inherits from Level1 via Level2
      }

      // Only Level1 has own run
      expect(Object.hasOwn(Level1.prototype, "run")).toBe(true);
      expect(Object.hasOwn(Level2.prototype, "run")).toBe(false);
      expect(Object.hasOwn(Level3.prototype, "run")).toBe(false);

      // All share the same run reference
      expect(Level2.prototype.run).toBe(Level1.prototype.run);
      expect(Level3.prototype.run).toBe(Level1.prototype.run);
    });

    it("should handle mixed inheritance with overrides", () => {
      class Base extends AgentWorkflow {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { level: "base" };
        }
      }

      class Middle extends Base {
        // No override
      }

      class Top extends Middle {
        async run(
          _event: AgentWorkflowEvent<unknown>,
          _step: AgentWorkflowStep
        ) {
          return { level: "top" };
        }
      }

      // Base and Top have own run, Middle does not
      expect(Object.hasOwn(Base.prototype, "run")).toBe(true);
      expect(Object.hasOwn(Middle.prototype, "run")).toBe(false);
      expect(Object.hasOwn(Top.prototype, "run")).toBe(true);

      // Middle inherits from Base
      expect(Middle.prototype.run).toBe(Base.prototype.run);

      // Top has its own
      expect(Top.prototype.run).not.toBe(Base.prototype.run);
    });
  });
});
