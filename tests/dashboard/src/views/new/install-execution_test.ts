import { SharedAuthSessionPreflightError } from "../../../../../dashboard/src/lib/shared-auth-session-preflight.ts";
import { expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ControlApiError } from "../../../../../dashboard/src/lib/control-api-error.ts";
import { locale, setLocale, t } from "../../../../../dashboard/src/i18n/index.ts";
import { deniedPlanAccountHref } from "../../../../../dashboard/src/views/new/install-runner-review.ts";
import { installRunNeedsFallbackRead } from "../../../../../dashboard/src/views/new/install-run-polling.ts";

const source = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/views/new/InstallExecution.tsx",
  ),
  "utf8",
);
const root = resolve(import.meta.dir, "../../../../../");
const noop = () => null;

// InstallExecution is a Solid TSX view. Mock its render-only dependencies so
// this test can exercise the exported read seam in Bun's server test runtime.
mock.module("react/jsx-dev-runtime", () => ({
  Fragment: noop,
  jsxDEV: () => null,
}));
mock.module("lucide-solid", () => ({
  AlertCircle: noop,
  ChevronDown: noop,
  CheckCircle2: noop,
  ExternalLink: noop,
  Loader2: noop,
  ShieldAlert: noop,
  X: noop,
  XCircle: noop,
}));
mock.module(resolve(root, "dashboard/src/components/ui/index.ts"), () => ({
  Badge: noop,
  Button: noop,
  Checkbox: noop,
  Spinner: noop,
}));

const { boundedRead, readInstallReadiness } = await import(
  resolve(root, "dashboard/src/views/new/InstallExecution.tsx")
);
const { installRunStatusTone } = await import(
  resolve(root, "dashboard/src/views/new/InstallExecution.tsx")
);
const { isPlanBillingDenial, runFailureHint } = await import(
  resolve(root, "dashboard/src/lib/run-errors.ts")
);

test("successful Apply stays neutral until post-apply readiness is ready", () => {
  expect(installRunStatusTone("apply", "succeeded", undefined)).toBe("info");
  expect(installRunStatusTone("apply", "succeeded", "settling")).toBe("info");
  expect(installRunStatusTone("apply", "succeeded", "activation_pending")).toBe(
    "info",
  );
  expect(installRunStatusTone("apply", "succeeded", "activation_failed")).toBe(
    "danger",
  );
  expect(installRunStatusTone("apply", "succeeded", "ready")).toBe("ok");
  expect(installRunStatusTone("plan", "succeeded", undefined)).toBe("ok");
});

test("install failure hint localizes known codes and hides raw codes", () => {
  expect(runFailureHint("apply_failed")).not.toContain("apply_failed");
  expect(runFailureHint("extension_private_failure"))
    .not.toContain("extension_private_failure");
});

test("a denied Plan links only to the contributed account for its own Workspace, without a spend offer", () => {
  const account = {
    id: "hosted-workspace-billing", slot: "workspace.billing", presentation: "link",
    href: "/api/v1/billing/account", label: "Billing",
  } as const;
  const catalog = {
    kind: "takosumi.platform-extension-contributions@v1", generatedAt: "2026-12-21T00:00:00Z",
    contributions: [account],
  } as const;
  expect(deniedPlanAccountHref(catalog, "ws:mine")).toBe("/api/v1/billing/account?workspaceId=ws%3Amine");
  expect(deniedPlanAccountHref(undefined, "ws:mine")).toBeUndefined();
  for (const id of [undefined, "", "ws&runnerPlanId=another", "a".repeat(129)]) {
    expect(deniedPlanAccountHref(catalog, id)).toBeUndefined();
  }
  for (const changed of [
    { id: "other" }, { slot: "navigation" }, { presentation: "inline-frame" },
    { href: "/api/v1/billing" }, { href: "/api/v1/billing/account?workspaceId=other" },
  ] as const) {
    expect(deniedPlanAccountHref({ ...catalog, contributions: [{ ...account, ...changed }] }, "ws:mine")).toBeUndefined();
  }
});

test("only a structured plan denial explains the spending and Runner settings", () => {
  const previous = locale();
  try {
    for (const lang of ["en", "ja"] as const) {
      setLocale(lang);
      const hint = runFailureHint("plan_billing_denied");
      expect(hint).toContain(lang === "ja" ? "支出上限" : "spending limit");
      expect(hint).toContain(lang === "ja" ? "実行先" : "execution destination");
      expect(hint).not.toContain("plan_billing_denied");
      expect(runFailureHint(undefined, [{ code: "plan_billing_denied" }])).not.toBe(hint);
      const messages = new Set([hint]);
      for (const [code, label] of [
        ["plan_billing_subscription_required", "runError.planBillingSubscriptionRequired"],
        ["plan_billing_monthly_spending_limit", "runError.planBillingMonthlySpendingLimit"],
        ["plan_billing_payment_method_required", "runError.planBillingPaymentMethodRequired"],
        ["plan_billing_sales_paused", "runError.planBillingSalesPaused"],
        ["plan_billing_billing_permission_required", "runError.planBillingPermissionRequired"],
        ["plan_billing_payment_required", "runError.planBillingPaymentRequired"],
      ] as const) {
        expect(isPlanBillingDenial(code)).toBe(true);
        const message = runFailureHint(code);
        expect(message).toBe(t(label));
        expect(message).not.toContain(code);
        expect(runFailureHint(undefined, [{ code }])).not.toBe(message);
        messages.add(message);
      }
      expect(messages.size).toBe(7);
      for (const other of ["payment_required", "plan_billing_private", "constructor", undefined]) {
        expect(isPlanBillingDenial(other)).toBe(false);
      }
    }
  } finally {
    setLocale(previous);
  }
});

test("app and install failures explain the recovery step without guessing a payer", () => {
  const previous = locale();
  try {
    for (const lang of ["en", "ja"] as const) {
      setLocale(lang);
      for (const [code, key] of [
        ["runtime_safety_mismatch", "runError.runtimeSafetyMismatch"],
        ["credential_service_unavailable", "run.summary.credentialServiceHint"],
        ["provider_connection_setup_required", "run.summary.connectionSetupHint"],
        ["provider_connection_changed", "run.summary.connectionChangedHint"],
        ["provider_connection_not_ready", "run.summary.connectionVerificationHint"],
        ["opentofu_plan_failed", "runError.planFailed"],
        ["opentofu_init_failed", "runError.initFailed"],
        ["source_build_failed", "runError.sourceBuildFailed"],
        ["provider_checksum_mismatch", "runError.providerChecksumMismatch"],
        ["provider_package_unavailable", "runError.providerUnavailable"],
        ["provider_protocol_mismatch", "runError.providerIncompatible"],
        ["provider_platform_binary_unavailable", "runError.providerIncompatible"],
      ] as const) {
        const hint = runFailureHint(code);
        expect(hint).toBe(t(key));
        expect(hint).not.toContain(code);
        expect(hint).not.toBe(t("run.summary.failedHint"));
        expect(isPlanBillingDenial(code)).toBe(false);
      }
      expect(runFailureHint("opentofu_plan_failed", [{ message: "402 Payment Required" }]))
        .toBe(t("runError.allowanceExhausted"));
      expect(runFailureHint("runtime_safety_mismatch", [{ message: "402 Payment Required" }]))
        .toBe(t("runError.runtimeSafetyMismatch"));
    }
  } finally {
    setLocale(previous);
  }
});

test("a resource precondition points to the app's setup and connections", () => {
  const previous = locale();
  const code = "opentofu_resource_precondition_failed";
  try {
    setLocale("en");
    expect(runFailureHint(code)).toContain("setup instructions, settings and connections");
    expect(runFailureHint(code)).not.toContain(code);
    setLocale("ja");
    expect(runFailureHint(code)).toContain("導入手順と設定・接続");
    expect(runFailureHint(code)).not.toContain(code);
  } finally {
    setLocale(previous);
  }
});

test("shared credential setting conflicts explain an explicit new removal review in both locales", () => {
  const previous = locale();
  try {
    setLocale("en");
    const english = runFailureHint("provider_credential_env_conflict");
    expect(english).toBe(t("runError.providerCredentialEnvConflict"));
    expect(english).toContain("same verified connection");
    expect(english).toContain("If providers differ");
    expect(english).toContain("review the change again");
    expect(english).not.toContain("provider_credential_env_conflict");
    setLocale("ja");
    const japanese = runFailureHint("provider_credential_env_conflict");
    expect(japanese).toBe(t("runError.providerCredentialEnvConflict"));
    expect(japanese).toContain("同じ確認済み接続");
    expect(japanese).toContain("プロバイダーが異なる場合");
    expect(japanese).not.toContain("provider_credential_env_conflict");
  } finally {
    setLocale(previous);
  }
});

test("waiting approval exposes technical run details before approval", () => {
  const waitingApproval = source.match(
    /<Show when=\{current\(\)\.status === "waiting_approval"\}>\s*<div class="iv-action-row">([\s\S]*?)<\/div>\s*<\/Show>/u,
  )?.[1];

  expect(waitingApproval).toBeDefined();
  expect(waitingApproval).toContain("{runDetailsButton(current().id)}");
  const details = source.match(/const runDetailsButton = [\s\S]*?<\/Button>/u)?.[0];
  expect(source).toContain(
    "const runDetailsHref = (id: string) => {\n" +
      "    const path = `/runs/${encodeURIComponent(id)}`;\n" +
      "    return appendAppHandoff(path, props.handoff) ?? path;\n" +
      "  };",
  );
  expect(details).toContain(
    "href={props.onOpenHeldRemovalDetails ? undefined : runDetailsHref(runId)}",
  );
  expect(details).toContain('t("installStore.runDetails")');
  expect(waitingApproval).toContain('t("installStore.approve")');
  expect(waitingApproval).toContain("cancellableRecovery(current())");
  expect(waitingApproval).toContain('t("installStore.cancelRecovery")');
});

test("readiness read failures stay retryable without swallowing auth or cancellation", () => {
  expect(source).toContain(
    "readers.listCapsuleActivity(capsuleId, 100, { signal: retry.signal, stateVersionId: version.id })",
  );
  expect(source).not.toContain("listActivity(workspaceId, 100).catch(() => [])");
  expect(source).toContain('kind: "read-failed"');
  expect(source).toContain("isAbortError(cause)");
  expect(source).toContain("cause instanceof ControlApiError && cause.status === 401");
  expect(source).toContain("cause instanceof ControlApiError || cause instanceof TypeError");
  expect(source).toContain("throw cause");
  expect(source).toContain("const readinessFailure = createMemo(() => {");
  expect(source).toContain("if (readiness.loading) return undefined;");
  expect(source).toContain("onClick={retryReadiness}");
  expect(source).toContain('t("common.details")');
  expect(source).toContain('t("installStore.runDetails")');
  expect(source).toContain("!readinessFailure()");

  const readinessEffect = source.match(
    /createEffect\(\(\) => \{\n    if \(!readinessKey\(\)\) return;([\s\S]*?)\n  \}\);/,
  )?.[1];
  expect(readinessEffect).toBeDefined();
  expect(readinessEffect?.indexOf("if (readinessFailure()) return;")).toBeLessThan(
    readinessEffect?.indexOf('if (state === "ready") {'),
  );
  expect(readinessEffect).toContain("props.onDone(runLatest()?.id);");
});

test("boundedRead retries transient failures and stops at its finite budget", async () => {
  let attempts = 0;
  const delays: number[] = [];
  const result = await boundedRead(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("transient");
      return "ready";
    },
    {
      attempts: 3,
      delayMs: 17,
      sleep: async (delay) => delays.push(delay),
    },
  );

  expect(result).toBe("ready");
  expect(attempts).toBe(3);
  expect(delays).toEqual([17, 17]);

  let permanentAttempts = 0;
  await expect(
    boundedRead(
      async () => {
        permanentAttempts += 1;
        throw new Error("permanent");
      },
      { attempts: 3, delayMs: 0, sleep: async () => undefined },
    ),
  ).rejects.toThrow("permanent");
  expect(permanentAttempts).toBe(3);
});

test("readiness backs off for unavailable reads but never repeats an access refusal", async () => {
  const delays: number[] = [];
  let calls = 0;
  const sleep = async (ms: number) => { delays.push(ms); };
  expect(await boundedRead(async () => {
    if (++calls < 3) throw new ControlApiError(503, undefined, "unavailable");
    return "ready";
  }, { sleep })).toBe("ready");
  expect(delays).toEqual([2000, 4000]);
  for (const refusal of [
    new ControlApiError(401, undefined, "unauthenticated"),
    new ControlApiError(403, undefined, "access refused"),
    new SharedAuthSessionPreflightError(503, "", new Headers({ "retry-after": "60" }), undefined, "busy"),
  ]) {
    let reads = 0;
    await expect(boundedRead(async () => { reads++; throw refusal; }, { sleep })).rejects.toBe(refusal);
    expect(reads).toBe(1);
  }
  expect(delays).toEqual([2000, 4000]);
});

test("readInstallReadiness forwards one cancellation signal to both readers", async () => {
  const controller = new AbortController();
  let stateVersionsSignal: AbortSignal | undefined;
  let activitySignal: AbortSignal | undefined;

  const readiness = await readInstallReadiness(
    JSON.stringify(["capsule_1", "run_apply_1"]),
    {
      getStateVersion: async () => { throw new Error("run has no committed version ID"); },
      listStateVersions: async (_capsuleId, options) => {
        stateVersionsSignal = options?.signal;
        return [{
          id: "sv_1", workspaceId: "ws_1", capsuleId: "capsule_1",
          environment: "production", generation: 1, createdByRunId: "run_apply_1",
          createdAt: "2026-12-12T00:00:00.000Z",
        }];
      },
      listCapsuleActivity: async (_capsuleId, _limit, options) => {
        activitySignal = options?.signal;
        return [];
      },
    },
    { signal: controller.signal },
  );

  expect(readiness).toBe("ready");
  expect(stateVersionsSignal).toBe(controller.signal);
  expect(activitySignal).toBe(controller.signal);
});

test("an aborted version read never starts Activity", async () => {
  const controller = new AbortController();
  let activityReads = 0;
  await expect(readInstallReadiness(
    JSON.stringify(["capsule_1", "run_apply_1"]),
    {
      getStateVersion: async () => { throw new Error("unexpected direct read"); },
      listStateVersions: async () => {
        controller.abort();
        return [{
          id: "sv_1", workspaceId: "ws_1", capsuleId: "capsule_1",
          environment: "production", generation: 1, createdByRunId: "run_apply_1",
          createdAt: "2026-12-12T00:00:00.000Z",
        }];
      },
      listCapsuleActivity: async () => { activityReads += 1; return []; },
    },
    { attempts: 1, signal: controller.signal },
  )).rejects.toMatchObject({ name: "AbortError" });
  expect(activityReads).toBe(0);
});

test("install readiness with an exact committed version reads it without fetching history", async () => {
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  const key = JSON.stringify(["cap_shared", "apply_shared"]);
  const version = {
    id: "sv_shared", workspaceId: "ws_shared", capsuleId: "cap_shared",
    environment: "production", generation: 1, createdByRunId: "apply_shared",
  };
  let versionVisible = true;
  let reply: () => Response = () => Response.json({ stateVersion: version });
  globalThis.fetch = (async (input) => {
    const path = String(input);
    requests.push(path);
    if (path === "/api/v1/state-versions/sv_shared") return reply();
    if (path === "/api/v1/capsules/cap_shared/state-versions") {
      return Response.json({ stateVersions: [version] });
    }
    if (path.includes("/activity")) {
      return versionVisible
        ? Response.json({ events: [] })
        : Response.json({ error: { code: "activity_unavailable" } }, { status: 503 });
    }
    return Response.json({ events: [] });
  }) as typeof fetch;

  const check = () => readInstallReadiness(key, undefined, { attempts: 1 }, "sv_shared");
  try {
    expect(await check()).toBe("ready");
    expect(requests.sort()).toEqual([
      "/api/v1/capsules/cap_shared/activity?limit=100&stateVersionId=sv_shared",
      "/api/v1/state-versions/sv_shared",
    ]);

    requests.length = 0;
    reply = () => Response.json({ stateVersion: { ...version, createdByRunId: "another_apply" } });
    await expect(check()).rejects.toMatchObject({ code: "invalid_state_version_response" });
    expect(requests).not.toContain("/api/v1/capsules/cap_shared/state-versions");

    requests.length = 0;
    reply = () => Response.json({ error: { code: "forbidden" } }, { status: 403 });
    await expect(check()).rejects.toMatchObject({ status: 403 });
    expect(requests).not.toContain("/api/v1/capsules/cap_shared/state-versions");

    requests.length = 0;
    versionVisible = false;
    reply = () => Response.json({ error: { code: "not_found", message: "StateVersion was not found." } }, { status: 404 });
    expect(await check()).toBe("settling");
    expect(requests).toEqual(["/api/v1/state-versions/sv_shared"]);

    requests.length = 0;
    versionVisible = true;
    reply = () => Response.json({ stateVersion: version });
    expect(await check()).toBe("ready");
    expect(requests).toContain("/api/v1/capsules/cap_shared/activity?limit=100&stateVersionId=sv_shared");

    requests.length = 0;
    reply = () => Response.json({ error: { code: "route_not_found" } }, { status: 404 });
    expect(await check()).toBe("ready");
    expect(requests).toContain("/api/v1/capsules/cap_shared/state-versions");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("install readiness reads the app's sparse Activity without requiring Workspace membership", async () => {
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    if (path.includes("/state-versions")) {
      return Response.json({ stateVersions: [{
        id: "sv_shared", workspaceId: "ws_internal", capsuleId: "cap_shared",
        environment: "production", generation: 1, createdByRunId: "apply_shared",
      }] });
    }
    if (path.startsWith("/api/v1/capsules/cap_shared/activity")) {
      return Response.json(path.includes("cursor=") ? { events: [{
        id: "act_pending", workspaceId: "ws_internal", action: "release_activation.pending",
        metadata: { capsuleId: "cap_shared", stateVersionId: "sv_shared" },
        createdAt: "2026-11-04T00:00:00Z",
      }] } : { events: [], nextCursor: "hidden_rows" });
    }
    return Response.json({ error: "forbidden" }, { status: 403 });
  }) as typeof fetch;
  try {
    expect(await readInstallReadiness(
      JSON.stringify(["cap_shared", "apply_shared"]),
      undefined,
      { attempts: 1 },
    )).toBe("activation_pending");
    expect(calls.filter((path) => path.includes("/activity"))).toEqual([
      "/api/v1/capsules/cap_shared/activity?limit=100&stateVersionId=sv_shared",
      "/api/v1/capsules/cap_shared/activity?limit=100&stateVersionId=sv_shared&cursor=hidden_rows",
    ]);
    expect(calls.some((path) => path.includes("/workspaces/"))).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("boundedRead propagates AbortError without retrying or delaying", async () => {
  const abortError = new DOMException("Request aborted", "AbortError");
  let attempts = 0;
  const delays: number[] = [];

  await expect(
    boundedRead(
      async () => {
        attempts += 1;
        throw abortError;
      },
      {
        attempts: 3,
        delayMs: 17,
        sleep: async (delay) => delays.push(delay),
      },
    ),
  ).rejects.toBe(abortError);

  expect(attempts).toBe(1);
  expect(delays).toEqual([]);

  const controller = new AbortController();
  const alreadyAborted = new DOMException("Request aborted", "AbortError");
  controller.abort(alreadyAborted);
  let skippedAttempts = 0;
  await expect(
    boundedRead(
      async () => {
        skippedAttempts += 1;
        return "unexpected";
      },
      { signal: controller.signal },
    ),
  ).rejects.toBe(alreadyAborted);
  expect(skippedAttempts).toBe(0);
});

test("install Run keeps a fallback read until a terminal state", () => {
  expect(installRunNeedsFallbackRead(undefined)).toBe(true);
  expect(installRunNeedsFallbackRead({ status: "queued" } as never)).toBe(
    true,
  );
  expect(installRunNeedsFallbackRead({ status: "running" } as never)).toBe(
    true,
  );
  for (const status of [
    "succeeded",
    "failed",
    "cancelled",
    "expired",
  ] as const) {
    expect(installRunNeedsFallbackRead({ status } as never)).toBe(false);
  }
});

// --- safety review of PR #622 -------------------------------------------------

test("a review refuses contradictory change totals and preserves verified no-op and replacement counts", async () => {
  const { reviewNeedsConfirmation, reviewSummary } = await import(
    resolve(root, "dashboard/src/views/new/InstallExecution.tsx")
  );
  const view = (actions: string[], add = 0, change = 0, destroy = 0) => ({
    type: "plan" as const, summary: { add, change, destroy },
    planResources: [{ address: "terraform_data.note", type: "terraform_data", actions }],
  });
  for (const mismatch of [view(["create"]), view(["update"]), view(["delete"]),
    view(["create", "delete"], 1), view(["no-op"], 1)]) {
    expect(reviewSummary(mismatch)).toBeUndefined();
    expect(reviewNeedsConfirmation(mismatch, "install")).toBe(true);
  }
  expect(reviewSummary(view(["no-op"]))).toEqual({ add: 0, change: 0, destroy: 0 });
  expect(reviewSummary(view(["create", "delete"], 1, 0, 1))).toEqual({ add: 1, change: 0, destroy: 1 });
  expect(reviewNeedsConfirmation(view(["create"], 1), "install")).toBe(false);
});

test("a foreground install only continues for a fully known first creation", async () => {
  const { isInitialCreation } = await import(resolve(root, "dashboard/src/views/new/InstallExecution.tsx"));
  const resource = { address: "terraform_data.note", type: "terraform_data", actions: ["create"] };
  const noop = { ...resource, address: "terraform_data.same", actions: ["no-op"] };
  const plan = { type: "plan", baseStateGeneration: 0,
    summary: { add: 1, change: 0, destroy: 0 }, planResources: [resource] };
  expect(isInitialCreation(plan)).toBe(true);
  expect(isInitialCreation({ ...plan, planResources: [resource, noop] })).toBe(true);
  expect(isInitialCreation({ ...plan, summary: { ...plan.summary, add: 0 }, planResources: [] })).toBe(true);
  for (const override of [
    { type: "destroy_plan" }, { baseStateGeneration: 1 }, { baseStateGeneration: undefined },
    { origin: { kind: "rollback" } }, { planResources: undefined }, { planResources: [] },
    { planResources: [resource, resource], summary: { ...plan.summary, add: 2 } },
    { planResources: [{ ...resource, actions: ["update"] }], summary: { add: 0, change: 1, destroy: 0 } },
    ...[{ importing: true }, { moved: true }, { unverified: true }, { type: "" }, { address: " " },
      { actions: ["create", "forget"] }, { actions: ["create", "delete"] }]
      .map((change) => ({ planResources: [{ ...resource, ...change }] })),
  ]) {
    expect(isInitialCreation({ ...plan, ...override })).toBe(false);
  }
});

test("a removal always needs the explicit confirmation, and zero deletions on it are unknown", async () => {
  const { reviewNeedsConfirmation, reviewSummary } = await import(
    resolve(root, "dashboard/src/views/new/InstallExecution.tsx")
  );
  const destroyPlan = { type: "destroy_plan", summary: { add: 0, change: 0, destroy: 0 } };
  expect(reviewSummary(destroyPlan)).toBeUndefined();
  expect(reviewSummary({ type: "destroy_plan", summary: { destroy: 3 } })).toEqual({ destroy: 3 });
  expect(reviewNeedsConfirmation(destroyPlan, "uninstall")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "destroy_plan", summary: { destroy: 2 } }, undefined)).toBe(true);
  // A review opened to uninstall stays gated even if a Plan reads clean.
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 1, change: 0, destroy: 0 } }, "uninstall")).toBe(true);
  // An ordinary clean Plan does not; unknown counts and deletions do.
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 1, change: 0, destroy: 0 } }, "update")).toBe(false);
  expect(reviewNeedsConfirmation({ type: "plan" }, "update")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 0, change: 0 } }, "install")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 0, change: 0, destroy: -1 } }, "install")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "plan", summary: { destroy: 1 } }, "apply")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 1 }, requiresApproval: true }, "apply")).toBe(true);
});

test("approving a removal asks first; it is never one click", () => {
  const approve = source.slice(source.indexOf("const approve = async () =>"), source.indexOf("const install = async () =>"));
  expect(approve).toContain("if (isRemoval()) {");
  expect(approve).toContain('title: t("run.approveConfirm.destroyTitle")');
  expect(approve).toContain("danger: true");
  expect(approve.indexOf("await confirm(")).toBeLessThan(approve.indexOf("approveRun("));
});

test("initial install retries use the shared selector and a fresh app read", () => {
  expect(source).toContain('getCapsule(capsuleId, { cache: "no-store", isCurrent })');
  expect(source).toContain("retryPlanForRun(previous, capsule, retryApi, isCurrent, { confirm }, offer)");
  expect(source).toContain('if (change?.kind === "revision")');
  expect(source).toContain('if (!id) throw new Error(t("installStore.planMissing"));');
  const billing = source.slice(source.indexOf("<Show when={planBillingDenied()}>"), source.indexOf("<Show when={!planBillingDenied() && !applyRequiresRecovery()"));
  expect(billing).toContain("<DeniedPlanBillingLink run={plan} />");
  const link = source.slice(source.indexOf("function DeniedPlanBillingLink"), source.indexOf("export default function InstallExecution"));
  expect(link).toContain("useDeniedPlanAccount(props.run.workspaceId)");
  expect(link).toContain("if (billingReadOnly()) return null");
  expect(link).toContain('props.run.errorCode === "plan_billing_sales_paused"');
  expect(link).toContain('props.run.errorCode === "plan_billing_billing_permission_required"');
  expect(link).not.toContain('href="/account/usage"');
  expect(link).toContain("if (!account.current()) event.preventDefault()");
  expect(billing).toContain('href="/account#runner-settings"');
  expect(billing.match(/onClick=/g)).toHaveLength(1);
  expect(billing).toContain('onClick={() => void reviewAfterBilling()}');
  expect(billing).not.toContain("retryFailedInstall");
  expect(billing).not.toContain("restartWithLatestSource");
  expect(source).toContain("const canRetryApply = () => isInstall();");
  expect(source).toContain("const applyRequiresRecovery = () => runApplyRequiresRecovery(runLatest());");
  expect(source).toContain("<Show when={!applyRequiresRecovery() && isInstall() && isApplyRun(current().type) && canRetryApply()}>");
  expect(source).toContain("<Show when={!planBillingDenied() && !applyRequiresRecovery() && isInstall() && isReviewRun(current().type)}>");
  expect(source).toContain("<Show when={!planBillingDenied() && !applyRequiresRecovery() && !isInstall() && canRestart()}>");
  expect(source).toContain("const canRestart = () => Boolean(props.onRestart) && (!isInstall() || !hasSeenApply());");
});

test("a review that cannot continue can always close", () => {
  // First read failed: Retry and Close.
  const firstRead = source.slice(source.indexOf("<Show when={run.error && !runLatest()}>"), source.indexOf("<Show when={runLatest()}>"));
  expect(firstRead).toContain("{closeButton()}");
  // An indeterminate Apply can be reconciled by reading history or closed.
  expect(source).toContain("<Show when={applyUnconfirmed() || stalePlan()}>{closeButton()}</Show>");
  const holdStart = source.indexOf('if (cause instanceof ControlApiIndeterminateError && cause.operation === "apply") {');
  expect(holdStart).toBeGreaterThan(-1);
  const hold = source.slice(holdStart, source.indexOf("} else {", holdStart));
  expect(hold).toContain('setError(t("run.applyUnconfirmed"));');
  expect(hold).toContain("await recoverApply(attempt);");
});
