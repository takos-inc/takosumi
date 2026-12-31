import { describe, expect, test } from "bun:test";
import { ControlApiError } from "../../../../dashboard/src/lib/control-api-error.ts";
import { AppExecutionReviewCancelled, executionReviewFromError, withAppExecutionReview,
  type AppExecutionAction } from "../../../../dashboard/src/lib/app-execution-review.ts";

const reviewId = `aer_1766800000000_${"a".repeat(32)}_${"b".repeat(64)}`;

function required(action: AppExecutionAction = "retry-initial", capsuleId = "cap_1",
  computeProvider: "operator" | "customer" = "operator") {
  return new ControlApiError(409, "app_execution_review_required", "review required", {
    error: { code: "app_execution_review_required", details: { executionReview: {
      reviewId, action, capsuleId, runnerProfileId: "runner_1",
      computeProvider, destinationLabel: computeProvider === "operator" ? "Takoserver" : "My cloud",
    } } },
  });
}

describe("manual app execution review", () => {
  test("accepts only an exact 409 action and Capsule", () => {
    expect(executionReviewFromError(required(), "retry-initial", "cap_1")?.reviewId).toBe(reviewId);
    expect(executionReviewFromError(required(), "plan", "cap_1")).toBeUndefined();
    expect(executionReviewFromError(required(), "retry-initial", "cap_2")).toBeUndefined();
    expect(executionReviewFromError(new ControlApiError(502, "app_execution_review_required", "bad", required().body),
      "retry-initial", "cap_1")).toBeUndefined();
    const malformed = new ControlApiError(409, "app_execution_review_required", "bad", {
      error: { details: { executionReview: { reviewId: "aer_forged", action: "retry-initial", capsuleId: "cap_1" } } },
    });
    expect(executionReviewFromError(malformed, "retry-initial", "cap_1")).toBeUndefined();
  });

  test("a connected Takoserver is echoed exactly once without asking about cost", async () => {
    for (const action of ["retry-initial", "plan", "configuration", "rollback", "destroy-plan"] as const) {
      const sent: (string | undefined)[] = [];
      let confirmations = 0;
      const result = await withAppExecutionReview({
        action, capsuleId: "cap_1", isCurrent: () => true,
        confirm: async () => { confirmations++; return true; },
        send: async (header) => {
          sent.push(header);
          if (!header) throw required(action);
          return "run_2";
        },
      });
      expect(result).toBe("run_2");
      expect(sent).toEqual([undefined, `confirm:${reviewId}`]);
      expect(confirmations).toBe(0);
    }
  });

  test("a second operator refusal and a retired screen are never resent", async () => {
    let sends = 0;
    await expect(withAppExecutionReview({
      action: "plan", capsuleId: "cap_1", isCurrent: () => true, confirm: async () => true,
      send: async () => { sends++; throw required("plan"); },
    })).rejects.toBeInstanceOf(ControlApiError);
    expect(sends).toBe(2);
    sends = 0;
    let current = true;
    await expect(withAppExecutionReview({
      action: "plan", capsuleId: "cap_1", isCurrent: () => current, confirm: async () => true,
      send: async () => { sends++; current = false; throw required("plan"); },
    })).rejects.toBeInstanceOf(ControlApiError);
    expect(sends).toBe(1);
  });

  test("cancellation, retired screen, and second refusal never resend", async () => {
    for (const input of [
      { accept: false, current: true, secondRefusal: false },
      { accept: true, current: false, secondRefusal: false },
      { accept: true, current: true, secondRefusal: true },
    ]) {
      let sends = 0;
      let current = true;
      const execute = withAppExecutionReview({
        action: "retry-initial", capsuleId: "cap_1", isCurrent: () => current,
        confirm: async () => { current = input.current; return input.accept; },
        send: async (header) => {
          sends++;
          if (!header || input.secondRefusal) throw required("retry-initial", "cap_1", "customer");
          return "run_2";
        },
      });
      await expect(execute).rejects.toBeInstanceOf(input.secondRefusal
        ? ControlApiError : AppExecutionReviewCancelled);
      expect(sends).toBe(input.secondRefusal ? 2 : 1);
    }
  });

  test("customer compute names the connected cloud without a price", async () => {
    await withAppExecutionReview({
      action: "destroy-plan", capsuleId: "cap_1", isCurrent: () => true,
      confirm: async (options) => {
        expect(options.message).toContain("My cloud");
        expect(JSON.stringify(options)).not.toMatch(/\$|Takoserver|料金|費用|charge|bill/iu);
        return true;
      },
      send: async (header) => {
        if (!header) throw required("destroy-plan", "cap_1", "customer");
        return "run_destroy";
      },
    });
  });

  test("read-only clients get no approval for either destination, including during confirmation", async () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const asDevice = (userAgent: string) => Object.defineProperty(globalThis, "navigator", {
      configurable: true, value: { userAgent },
    });
    try {
      for (const [startReadOnly, computeProvider] of [
        [true, "operator"], [true, "customer"], [false, "customer"],
      ] as const) {
        asDevice(startReadOnly ? "Android WebView" : "Mozilla/5.0 (X11; Linux x86_64)");
        let prompts = 0;
        const sent: (string | undefined)[] = [];
        const result = withAppExecutionReview({
          action: "plan", capsuleId: "cap_1", isCurrent: () => true,
          confirm: async () => {
            prompts++;
            asDevice("Android WebView");
            return true;
          },
          send: async header => {
            sent.push(header);
            if (!header) throw required("plan", "cap_1", computeProvider);
            return "unexpected approval";
          },
        });
        await expect(result).rejects.toThrow(/この端末では操作できません。|available on this device\./u);
        expect(prompts).toBe(startReadOnly ? 0 : 1);
        expect(sent).toEqual([undefined]);
      }
    } finally {
      if (before) Object.defineProperty(globalThis, "navigator", before);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });

  test("mismatched review and uncertain result never open consent", async () => {
    for (const error of [required("plan"), new TypeError("network lost")]) {
      let confirmations = 0;
      let sends = 0;
      await expect(withAppExecutionReview({
        action: "retry-initial", capsuleId: "cap_1", isCurrent: () => true,
        confirm: async () => { confirmations++; return true; },
        send: async () => { sends++; throw error; },
      })).rejects.toBe(error);
      expect(confirmations).toBe(0);
      expect(sends).toBe(1);
    }
  });
});
