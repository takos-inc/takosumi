import { describe, expect, test } from "bun:test";
import { en } from "../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../dashboard/src/i18n/ja.ts";
import {
  ControlApiError,
  ControlReadTransportError,
} from "../../../../dashboard/src/lib/control-api.ts";
import {
  CommercialBillingLoadError,
  CommercialBillingRequestError,
} from "../../../../dashboard/src/lib/commercial-billing.ts";
import { SharedAuthSessionPreflightError } from "../../../../dashboard/src/lib/shared-auth-session-preflight.ts";
import {
  fetchFailedMessage,
  friendlyError,
} from "../../../../dashboard/src/lib/error-copy.ts";
import { runFailureHint } from "../../../../dashboard/src/lib/run-errors.ts";

test("a lost or stale execution confirmation has a localized next step", () => {
  for (const [code, key] of [
    ["app_execution_review_required", "controlError.executionReviewRequired"],
    ["app_execution_review_changed", "controlError.executionReviewChanged"],
    ["execution_read_only", "common.executionReadOnly"],
  ] as const) {
    const error = new ControlApiError(409, code, "untranslated server explanation");
    expect(friendlyError(error, k => ja[k]).message).toBe(ja[key]);
    expect(friendlyError(error, k => en[k]).message).toBe(en[key]);
  }
});

test("both stale state guards explain that another change was applied first", () => {
  for (const reason of ["state_version_mismatch", "state_generation_mismatch"]) {
    const error = new ControlApiError(409, "failed_precondition", "Internal StateVersion validation detail", {
      error: { details: { reason } },
    });
    expect(friendlyError(error, key => en[key]).message).toBe(en["controlError.stateGenerationMismatch"]);
    expect(friendlyError(error, key => ja[key]).message).toBe(ja["controlError.stateGenerationMismatch"]);
    expect(runFailureHint(reason)).toBe(runFailureHint("state_generation_mismatch"));
  }
});

test("a safety refusal sends the owner to history and resources without leaking control identifiers", () => {
  const error = new ControlApiError(409, "failed_precondition", "Capsule private_id does not permit ApplyRun private_run", {
    error: { details: { reason: "runtime_safety_mismatch" } },
  });
  for (const dictionary of [en, ja]) {
    const hint = friendlyError(error, (key) => dictionary[key]).message;
    expect(hint).toBe(dictionary["runError.runtimeSafetyMismatch"]);
    expect(hint).not.toContain("private_");
  }
});

test("uninstall connection recovery explains the proven reason without showing server prose", () => {
  for (const [connectionRecoveryFailure, key] of [
    ["replacement_unverified", "app.uninstall.replacementVerifyFirst"],
    ["replacement_auth_mode_mismatch", "app.uninstall.replacementAuthModeMismatch"],
    ["bindings_mismatch", "app.uninstall.replacementSettingsMismatch"],
    ["applied_evidence_unavailable", "app.uninstall.replacementAppliedEvidenceUnavailable"],
    ["unknown_detail", "app.uninstall.replacementUnproven"],
    [undefined, "app.uninstall.replacementUnproven"],
  ] as const) {
    const error = new ControlApiError(409, "failed_precondition", "Internal validation detail", {
      error: { details: { reason: "destroy_connection_recovery_unproven", connectionRecoveryFailure } },
    });
    const english = friendlyError(error, (name) => en[name]).message;
    const japanese = friendlyError(error, (name) => ja[name]).message;
    expect(english).toBe(en[key]);
    expect(japanese).toBe(ja[key]);
  }
});

describe("friendlyError plan deadline copy", () => {
  const timeoutCodes = [
    "install_plan_reconcile_timeout",
    "revision_plan_reconcile_timeout",
  ] as const;

  for (const code of timeoutCodes) {
    test(`${code} explains the request may still be running in Japanese`, () => {
      const error = new ControlApiError(
        504,
        code,
        "The plan did not become reviewable in time. It may still be running; retry the same request to resume.",
      );

      const friendly = friendlyError(error, (key) => ja[key]);
      expect(friendly.message).toBe(ja["error.planReconcileTimeout"]);
      // The review step is 変更の確認 everywhere else; the internal "plan"
      // noun must not resurface in the timeout copy.
      expect(friendly.message).not.toMatch(/プラン|Plan/u);
      expect(friendly.message).toContain("アプリの履歴");
      expect(friendly.detail).toBeUndefined();
    });

    test(`${code} explains the request may still be running in English`, () => {
      const error = new ControlApiError(
        504,
        code,
        "The plan did not become reviewable in time. It may still be running; retry the same request to resume.",
      );

      const friendly = friendlyError(error, (key) => en[key]);
      expect(friendly.message).toBe(en["error.planReconcileTimeout"]);
      expect(friendly.message).not.toMatch(/\bplan\b/iu);
      expect(friendly.message).toContain("the app's history");
      expect(friendly.detail).toBeUndefined();
    });
  }
});

describe("friendlyError for dashboard-raised 4xx errors", () => {
  test("plan failures and pending fetches read in the UI language", () => {
    const cases = [
      [
        new ControlApiError(
          409,
          "install_plan_failed",
          "The install plan did not produce a reviewable Run.",
        ),
        "controlError.planFailed",
      ],
      [
        new ControlApiError(
          409,
          "source_sync_required",
          "Source contents are still being fetched.",
        ),
        "controlError.sourceSyncPending",
      ],
      [
        new ControlApiError(
          409,
          "source_sync_failed",
          "The canonical revision Source sync failed.",
        ),
        "runError.sourceSyncFailed",
      ],
      [new ControlApiError(409, "source_sync_runner_rejected", "internal"), "runError.runnerRejected"],
      [new ControlApiError(409, "source_sync_runner_unavailable", "internal"), "runError.runnerHostUnavailable"],
      [new ControlApiError(409, "source_sync_revision_unavailable", "internal"), "runError.sourceRefNotFound"],
      [new ControlApiError(409, "customer_execution_consent_expired", "internal"), "runError.revisionReviewExpired"],
      [new ControlApiError(409, "customer_execution_consent_changed", "internal"), "runError.runnerUnverified"],
      // A plan diagnostic carries its code, not a reason.
      [
        new ControlApiError(409, "slot_limit_reached", "Slot limit reached."),
        "controlError.slotLimitReached",
      ],
    ] as const;
    for (const [error, key] of cases) {
      expect(friendlyError(error, (k) => ja[k]).message).toBe(ja[key]);
      expect(friendlyError(error, (k) => en[k]).message).toBe(en[key]);
    }
  });
});

describe("friendlyError for a version change refused while another is prepared", () => {
  test("revision_in_progress reads in the UI language, not the server's English", () => {
    const message = "Another version change for this app is still being prepared.";
    const error = new ControlApiError(409, "failed_precondition", message, {
      error: {
        code: "failed_precondition",
        message,
        details: { reason: "revision_in_progress", revisionPlanId: "rp_1" },
      },
    });
    expect(friendlyError(error, (k) => ja[k]).message).toBe(ja["controlError.revisionInProgress"]);
    expect(friendlyError(error, (k) => en[k]).message).toBe(en["controlError.revisionInProgress"]);
    expect(friendlyError(error, (k) => en[k]).message).not.toBe(message);
  });
});

test("a held update is explained the same way as an error reason and as a revision diagnostic", () => {
  const message = "This version change is on hold.";
  for (const error of [
    new ControlApiError(409, "failed_precondition", message, {
      error: { code: "failed_precondition", message, details: { reason: "capsule_update_held" } },
    }),
    new ControlApiError(409, "capsule_update_held", message),
  ]) {
    expect(friendlyError(error, (k) => ja[k]).message).toBe(ja["controlError.updateHeld"]);
    expect(friendlyError(error, (k) => en[k]).message).toBe(en["controlError.updateHeld"]);
  }
});

describe("friendlyError for a Plan blocked by retired app links", () => {
  test("dependency_retired explains the migration and operator cleanup in both locales", () => {
    const error = new ControlApiError(
      412,
      "failed_precondition",
      "dependency_retired: Capsule cap_app has retired dependencies; remove them before re-planning",
      {
        error: {
          code: "failed_precondition",
          message: "dependency_retired: Capsule cap_app has retired dependencies; remove them before re-planning",
          details: { reason: "dependency_retired" },
        },
      },
    );
    expect(friendlyError(error, (key) => ja[key]).message).toBe(ja["controlError.dependencyRetired"]);
    expect(friendlyError(error, (key) => en[key]).message).toBe(en["controlError.dependencyRetired"]);
  });
});

test("ownership errors explain app authority in the selected UI language", () => {
  const cases = [
    ["app_access_denied", "controlError.appAccessDenied"],
    ["app_owner_only", "controlError.appOwnerOnly"],
    ["connection_not_owned_by_app_owner", "controlError.connectionNotOwned"],
    ["ownership_transfer_pending", "controlError.ownershipTransferPending"],
    ["workspace_frozen", "controlError.retiredManagement"],
    ["interface_link_approval_required", "controlError.interfaceLinkApprovalRequired"],
  ] as const;
  for (const [code, key] of cases) {
    const error = new ControlApiError(409, code, "Internal compatibility management policy");
    expect(friendlyError(error, (name) => ja[name]).message).toBe(ja[key]);
    expect(friendlyError(error, (name) => en[name]).message).toBe(en[key]);
  }
});

test("an operator pause of member and transfer writes is explained, not shown raw", () => {
  const error = new ControlApiError(409, "failed_precondition", "App member and ownership changes are temporarily paused by the operator.", {
    error: { code: "failed_precondition", message: "paused", details: { reason: "app_ownership_mutations_frozen" } },
  });
  expect(friendlyError(error, (name) => ja[name]).message).toBe(ja["controlError.appOwnershipMutationsFrozen"]);
  expect(friendlyError(error, (name) => en[name]).message).toBe(en["controlError.appOwnershipMutationsFrozen"]);
});

describe("friendlyError for commercial billing and shared-auth preflight errors", () => {
  const jaT = (key: keyof typeof ja) => ja[key];
  const enT = (key: keyof typeof en) => en[key];

  test("CommercialBillingLoadError with 5xx cause never leaks raw English in JA or EN", () => {
    const withServerDetail = new CommercialBillingLoadError(
      "summary",
      new CommercialBillingRequestError(
        "/api/v1/billing/summary?workspaceId=ws_1",
        503,
        "billing ledger unavailable",
      ),
    );
    expect(friendlyError(withServerDetail, jaT)).toEqual({
      message: ja["error.generic"],
      detail: "billing ledger unavailable",
    });
    expect(friendlyError(withServerDetail, enT)).toEqual({
      message: en["error.generic"],
      detail: "billing ledger unavailable",
    });

    const withStatusFallback = new CommercialBillingLoadError(
      "configuration",
      new CommercialBillingRequestError(
        "/api/v1/billing/config",
        503,
        "billing request failed (503)",
        true,
      ),
    );
    expect(friendlyError(withStatusFallback, jaT)).toEqual({
      message: ja["error.generic"],
    });
    expect(friendlyError(withStatusFallback, enT)).toEqual({
      message: en["error.generic"],
    });
  });

  test("CommercialBillingLoadError with parse, network, or preflight cause collapses to localized generic copy", () => {
    const causes = [
      new Error("billing credit balance is unavailable"),
      new Error("Unexpected token < in JSON"),
      new TypeError("Failed to fetch"),
      new SharedAuthSessionPreflightError(
        503,
        "Service Unavailable",
        new Headers(),
        undefined,
        "Hosted session probe failed (503).",
      ),
      undefined,
    ];
    for (const cause of causes) {
      const loadError = new CommercialBillingLoadError("summary", cause);
      expect(friendlyError(loadError, jaT).message).toBe(ja["error.generic"]);
      expect(friendlyError(loadError, enT).message).toBe(en["error.generic"]);
      expect(friendlyError(loadError, jaT).message).not.toContain(
        "billing summary is unavailable",
      );
    }
  });

  test("CommercialBillingRequestError localizes 5xx and HTTP fallbacks while keeping actionable 4xx text", () => {
    const status503 = new CommercialBillingRequestError(
      "/api/v1/billing/transactions?workspaceId=ws_1",
      503,
      "billing request failed (503)",
    );
    expect(friendlyError(status503, jaT)).toEqual({
      message: ja["error.generic"],
    });

    const status404Fallback = new CommercialBillingRequestError(
      "/api/v1/billing/transactions?workspaceId=ws_1",
      404,
      "billing request failed (404)",
      true,
    );
    expect(friendlyError(status404Fallback, jaT)).toEqual({
      message: ja["error.generic"],
    });

    const status403Generic = new CommercialBillingRequestError(
      "/api/v1/billing/checkout?workspaceId=ws_1",
      403,
      "Forbidden",
    );
    expect(friendlyError(status403Generic, jaT)).toEqual({
      message: ja["error.generic"],
    });

    const actionable400 = new CommercialBillingRequestError(
      "/api/v1/billing/checkout?workspaceId=ws_1",
      400,
      "Billing country is not supported.",
    );
    expect(friendlyError(actionable400, jaT)).toEqual({
      message: "Billing country is not supported.",
    });
    expect(
      friendlyError(
        new CommercialBillingLoadError("summary", actionable400),
        jaT,
      ),
    ).toEqual({
      message: "Billing country is not supported.",
    });
  });

  test("internal billing client parse errors and SharedAuthSessionPreflightError localize cleanly", () => {
    const parseErr = new Error(
      "billing service returned invalid usage transactions",
    );
    expect(friendlyError(parseErr, jaT)).toEqual({
      message: ja["error.generic"],
    });

    const preflightErr = new SharedAuthSessionPreflightError(
      503,
      "Service Unavailable",
      new Headers(),
      undefined,
      "Hosted session probe failed (503).",
    );
    expect(friendlyError(preflightErr, jaT)).toEqual({
      message: ja["error.generic"],
    });
    expect(friendlyError(preflightErr, enT)).toEqual({
      message: en["error.generic"],
    });
  });
});

describe("friendlyError for cross-browser network errors and ControlReadTransportError", () => {
  const jaT = (key: keyof typeof ja) => ja[key];
  const enT = (key: keyof typeof en) => en[key];

  test("Safari, Firefox, Chrome, WebKit, and Node/Bun fetch TypeErrors localize cleanly without leaking raw English", () => {
    const errors = [
      new TypeError("Load failed"),
      new TypeError("Load failed."),
      new TypeError("NetworkError when attempting to fetch resource."),
      new TypeError("Failed to fetch"),
      new TypeError("The Internet connection appears to be offline."),
      new TypeError("fetch failed"),
      new TypeError("Network request failed"),
    ];
    for (const err of errors) {
      expect(friendlyError(err, jaT)).toEqual({ message: ja["error.generic"] });
      expect(friendlyError(err, enT)).toEqual({ message: en["error.generic"] });
      expect(fetchFailedMessage(err, jaT)).toBe(ja["common.fetchFailedGeneric"]);
      expect(fetchFailedMessage(err, enT)).toBe(en["common.fetchFailedGeneric"]);
    }
  });

  test("DOMException TimeoutError and AbortError localize to generic copy", () => {
    for (const err of [
      new DOMException("The operation timed out.", "TimeoutError"),
      new DOMException("The operation was aborted.", "AbortError"),
    ]) {
      expect(friendlyError(err, jaT)).toEqual({ message: ja["error.generic"] });
      expect(friendlyError(err, enT)).toEqual({ message: en["error.generic"] });
    }
  });

  test("ControlReadTransportError localizes via name detection and actual class without leaking English", () => {
    const namedTransportError = Object.assign(
      new Error("Control read could not reach the server."),
      { name: "ControlReadTransportError" },
    );
    expect(friendlyError(namedTransportError, jaT)).toEqual({
      message: ja["error.generic"],
    });
    expect(friendlyError(namedTransportError, enT)).toEqual({
      message: en["error.generic"],
    });

    const classTransportError = new ControlReadTransportError(
      "Control read could not reach the server.",
    );
    expect(friendlyError(classTransportError, jaT)).toEqual({
      message: ja["error.generic"],
    });
    expect(friendlyError(classTransportError, enT)).toEqual({
      message: en["error.generic"],
    });
  });

  test("structured 4xx validation messages continue to pass through alongside mapped errors", () => {
    const actionable = new ControlApiError(
      400,
      "invalid_input",
      "Subdomain is already taken.",
    );
    expect(friendlyError(actionable, jaT)).toEqual({
      message: "Subdomain is already taken.",
    });
    expect(friendlyError(actionable, enT)).toEqual({
      message: "Subdomain is already taken.",
    });
  });

  test("dynamic chunk import errors and OfflineRouteError never leak asset URLs", () => {
    const offlineError = Object.assign(new Error(), { name: "OfflineRouteError" });
    expect(friendlyError(offlineError, jaT)).toEqual({
      message: ja["errorBoundary.routeOffline"],
    });
    expect(friendlyError(offlineError, enT)).toEqual({
      message: en["errorBoundary.routeOffline"],
    });

    const staleChunk = new TypeError(
      "Failed to fetch dynamically imported module: https://app.example.test/assets/app-secondary-actions-BF5bUOVG.js",
    );
    expect(friendlyError(staleChunk, jaT)).toEqual({
      message: ja["errorBoundary.routeInterrupted"],
    });
    expect(friendlyError(staleChunk, enT)).toEqual({
      message: en["errorBoundary.routeInterrupted"],
    });
    expect(friendlyError(staleChunk, enT).message).not.toContain("/assets/");
    expect(friendlyError(staleChunk, enT).detail).toBeUndefined();
  });
});
