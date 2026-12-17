import { describe, expect, test } from "bun:test";
import { locale, setLocale } from "../../../../dashboard/src/i18n/index.ts";
import type { RunCostInfo } from "../../../../dashboard/src/lib/control-api.ts";
import { formatRunCostReason } from "../../../../dashboard/src/components/run/cost-reason.ts";
import {
  formatUsdMicros,
  readRunCost,
  runCostDisplayHasContent,
  runCostDisplayState,
} from "../../../../dashboard/src/lib/run-cost.ts";

function cost(overrides: Partial<RunCostInfo> = {}): RunCostInfo {
  return {
    runId: "run_1",
    billingMode: "showback",
    estimatedUsdMicros: 0,
    ratingStatus: "rated",
    blocked: false,
    reasons: [],
    ...overrides,
  };
}

describe("readRunCost", () => {
  test("keeps a loaded cost", async () => {
    const loaded = cost({ estimatedUsdMicros: 1_500_000 });
    expect(await readRunCost(async () => loaded, loaded.runId)).toEqual({
      status: "loaded",
      cost: loaded,
    });
  });

  test("requires a matching Plan and a complete cost decision, even for zero", async () => {
    for (const reply of [
      cost({ runId: "run_previous" }),
      cost({ estimatedUsdMicros: -1 }),
      cost({ estimatedUsdMicros: Number.MAX_SAFE_INTEGER + 1 }),
      cost({ estimatedUsdMicros: Number.NaN }),
      cost({ estimatedUsdMicros: 0.5 }),
      cost({ billingMode: "disabled", ratingStatus: "rated" }),
      cost({ billingMode: "showback", ratingStatus: "not_applicable" }),
      cost({ ratingStatus: "unrated", estimatedUsdMicros: 1 }),
      { ...cost(), ratingStatus: undefined },
      { ...cost(), blocked: undefined },
      { ...cost(), reasons: [null] },
    ]) {
      const read = await readRunCost(async () => reply as RunCostInfo, "run_1");
      const state = runCostDisplayState(read);
      expect(["unavailable", "unrated"]).toContain(state.kind);
      expect(runCostDisplayHasContent(state)).toBe(true);
    }
  });

  test("retains a matching blocked decision even if its estimate is invalid", async () => {
    const loaded = cost({
      blocked: true, reasons: ["monthly_spending_limit"], estimatedUsdMicros: -1,
    });
    const read = await readRunCost(async () => loaded, loaded.runId);
    expect(runCostDisplayState(read)).toEqual({ kind: "unrated", cost: loaded });
  });

  test("an unreadable explanation never clears the current Plan's refusal", async () => {
    const refused = cost({ blocked: true, reasons: ["monthly_spending_limit"] });
    const incomplete = { ...refused, reasons: [null] } as unknown as RunCostInfo;
    expect(await readRunCost(async () => incomplete, refused.runId)).toEqual({
      status: "loaded",
      cost: { ...refused, reasons: [] },
    });
    expect(await readRunCost(async () => incomplete, "another_plan")).toEqual({
      status: "unavailable",
    });
  });

  test("a refused Plan needs a fresh decision, even through repeated or unrelated replies", async () => {
    const blocked = cost({
      blocked: true, reasons: ["payment_required"], estimatedUsdMicros: 21_000_000,
    });
    const first = await readRunCost(async () => blocked, blocked.runId);
    const dropped = await readRunCost(async () => { throw new Error("offline"); }, blocked.runId, first);
    const wrongRun = await readRunCost(async () => cost({ runId: "other" }), blocked.runId, dropped);
    const incomplete = await readRunCost(
      async () => ({ ...cost(), reasons: [42] }) as unknown as RunCostInfo, blocked.runId, wrongRun,
    );
    for (const reply of [dropped, wrongRun, incomplete]) {
      expect(reply).toEqual({ status: "unavailable", refusedRunId: blocked.runId });
      expect(runCostDisplayState(reply)).toEqual({ kind: "unavailable", blocked: true });
    }
    const confirmed = await readRunCost(async () => cost(), blocked.runId, incomplete);
    expect(confirmed).toEqual({ status: "loaded", cost: cost() });
    expect(runCostDisplayState(confirmed).kind).toBe("rated_zero");
    const failed = async () => { throw new Error("offline"); };
    expect(await readRunCost(failed, "other", dropped)).toEqual({ status: "unavailable" });
    expect(await readRunCost(failed, blocked.runId, confirmed)).toEqual({ status: "unavailable" });
  });

  test("keeps a failed read as unavailable instead of no cost", async () => {
    const read = await readRunCost(async () => {
      throw new Error("503 Service Unavailable");
    }, "run_1");
    expect(read).toEqual({ status: "unavailable" });
    // The failure never leaks raw error text into the display state.
    expect(JSON.stringify(read)).not.toContain("503");
  });
});

describe("runCostDisplayState", () => {
  test("(a) a rated positive estimate is an estimate", () => {
    const loaded = cost({ estimatedUsdMicros: 2_340_000 });
    expect(runCostDisplayState({ status: "loaded", cost: loaded })).toEqual({
      kind: "estimated",
      cost: loaded,
      estimatedUsdMicros: 2_340_000,
    });
  });

  test("(b) unrated showback stays unknown, never a free zero", () => {
    const loaded = cost({ ratingStatus: "unrated", estimatedUsdMicros: 0 });
    const state = runCostDisplayState({ status: "loaded", cost: loaded });
    expect(state.kind).toBe("unrated");
    expect(runCostDisplayHasContent(state)).toBe(true);
  });

  test("(c) a rated zero and disabled billing are distinct quiet states", () => {
    const ratedZero = runCostDisplayState({
      status: "loaded",
      cost: cost({ ratingStatus: "rated", estimatedUsdMicros: 0 }),
    });
    const notApplicable = runCostDisplayState({
      status: "loaded",
      cost: cost({ billingMode: "disabled", ratingStatus: "not_applicable" }),
    });
    expect(ratedZero.kind).toBe("rated_zero");
    expect(notApplicable.kind).toBe("not_applicable");
    expect(runCostDisplayHasContent(ratedZero)).toBe(false);
    expect(runCostDisplayHasContent(notApplicable)).toBe(false);
  });

  test("(c) a quiet state still shows a blocked decision", () => {
    const state = runCostDisplayState({
      status: "loaded",
      cost: cost({
        billingMode: "disabled",
        ratingStatus: "not_applicable",
        blocked: true,
        reasons: ["quota exceeded"],
      }),
    });
    expect(state.kind).toBe("not_applicable");
    expect(runCostDisplayHasContent(state)).toBe(true);
  });

  test("(d) a failed read is unavailable and always has a line", () => {
    const state = runCostDisplayState({ status: "unavailable" });
    expect(state).toEqual({ kind: "unavailable" });
    expect(runCostDisplayHasContent(state)).toBe(true);
  });

  test("unrated wins over any amount the projection carried", () => {
    // Core forces unrated amounts to zero; the dashboard still never prices
    // an unrated estimate.
    const state = runCostDisplayState({
      status: "loaded",
      cost: cost({ ratingStatus: "unrated", estimatedUsdMicros: 1_000_000 }),
    });
    expect(state.kind).toBe("unrated");
  });
});

test("limit and balance decisions have distinct explanations in both languages", () => {
  const previous = locale();
  try {
    setLocale("ja");
    expect(formatRunCostReason("monthly_spending_limit")).toContain("今期の残り上限");
    expect(formatRunCostReason("insufficient_funds")).toContain("残高が不足");
    setLocale("en");
    expect(formatRunCostReason("monthly_spending_limit")).toContain("monthly spending limit");
    expect(formatRunCostReason("insufficient_funds")).toContain("available balance");
    expect(formatRunCostReason("operator decision")).toBe("operator decision");
    const state = runCostDisplayState({ status: "loaded", cost: cost({
      billingMode: "disabled", ratingStatus: "not_applicable", blocked: true,
      reasons: ["monthly_spending_limit"], extension: { rating: { currency: "JPY", maximumMicros: 32_000_000 } },
    }) });
    expect(state.kind).toBe("unrated");
    expect(runCostDisplayHasContent(state)).toBe(true);
    expect(state).not.toHaveProperty("estimatedUsdMicros");
  } finally {
    setLocale(previous);
  }
});

describe("formatRunCostReason", () => {
  const canonicalReasons = [
    "monthly_spending_limit",
    "insufficient_funds",
    "payment_delinquent",
    "payment_required",
    "wallet_unavailable",
    "wallet_renewal_required",
  ] as const;

  test("localizes all hosted billing denial reasons distinctly in Japanese", () => {
    const previous = locale();
    try {
      setLocale("ja");
      const rendered = new Map<string, string>(
        canonicalReasons.map((reason) => [reason, formatRunCostReason(reason)]),
      );
      expect(new Set(rendered.values()).size).toBe(canonicalReasons.length);
      for (const reason of canonicalReasons) {
        const text = rendered.get(reason)!;
        expect(text.length).toBeGreaterThan(0);
        expect(text).not.toBe(reason);
      }

      const delinquent = rendered.get("payment_delinquent")!;
      expect(delinquent).toContain("支払い方法");
      expect(delinquent).not.toMatch(/プリペイド|チャージ|入金|残高/u);

      expect(rendered.get("payment_required")).toContain("お支払いが必要");
      expect(rendered.get("wallet_unavailable")).toContain("一時的に利用できません");
      expect(rendered.get("wallet_renewal_required")).toContain("月次の請求期間の更新");
    } finally {
      setLocale(previous);
    }
  });

  test("localizes all hosted billing denial reasons distinctly in English", () => {
    const previous = locale();
    try {
      setLocale("en");
      const rendered = new Map<string, string>(
        canonicalReasons.map((reason) => [reason, formatRunCostReason(reason)]),
      );
      expect(new Set(rendered.values()).size).toBe(canonicalReasons.length);
      for (const reason of canonicalReasons) {
        const text = rendered.get(reason)!;
        expect(text.length).toBeGreaterThan(0);
        expect(text).not.toBe(reason);
      }

      const delinquent = rendered.get("payment_delinquent")!;
      expect(delinquent).toContain("payment method");
      expect(delinquent).not.toMatch(/deposit|prepaid|top[- ]?up|balance/iu);

      expect(rendered.get("payment_required")).toContain("Payment is required");
      expect(rendered.get("wallet_unavailable")).toContain("temporarily unavailable");
      expect(rendered.get("wallet_renewal_required")).toContain("monthly billing period");
    } finally {
      setLocale(previous);
    }
  });

  test("preserves unknown reasons and Object prototype keys verbatim", () => {
    const previous = locale();
    try {
      for (const lang of ["ja", "en"] as const) {
        setLocale(lang);
        for (const passthrough of [
          "operator decision",
          "payment-delinquent",
          "toString",
          "constructor",
          "__proto__",
        ]) {
          expect(formatRunCostReason(passthrough)).toBe(passthrough);
        }
      }
    } finally {
      setLocale(previous);
    }
  });
});

test("a disabled USD estimate with opaque host evidence is unknown for installation review", () => {
  for (const extension of [
    { rating: { currency: "JPY", maximumMicros: 32_000_000 } },
    { other: "opaque" },
  ]) {
    const state = runCostDisplayState({
      status: "loaded",
      cost: cost({ billingMode: "disabled", ratingStatus: "not_applicable", extension }),
    });
    expect(state.kind).toBe("unrated");
    expect(runCostDisplayHasContent(state)).toBe(true);
    expect(state).not.toHaveProperty("estimatedUsdMicros");
  }
});

test("an empty extension or an explicit zero rating preserves the existing quiet state", () => {
  const plain = runCostDisplayState({
    status: "loaded",
    cost: cost({ billingMode: "disabled", ratingStatus: "not_applicable", extension: {} }),
  });
  const zero = runCostDisplayState({
    status: "loaded",
    cost: cost({ ratingStatus: "rated", extension: { source: "explicit" } }),
  });
  expect(plain.kind).toBe("not_applicable");
  expect(zero.kind).toBe("rated_zero");
  expect(runCostDisplayHasContent(plain)).toBe(false);
  expect(runCostDisplayHasContent(zero)).toBe(false);
});

describe("formatUsdMicros", () => {
  test("formats micro-dollars in the active locale", () => {
    const previousLocale = locale();
    try {
      setLocale("en");
      expect(formatUsdMicros(2_340_000)).toBe("$2.34");
      expect(formatUsdMicros(1_234_567)).toBe("$1.234567");
      setLocale("ja");
      expect(formatUsdMicros(2_340_000)).toContain("2.34");
    } finally {
      setLocale(previousLocale);
    }
  });
});
