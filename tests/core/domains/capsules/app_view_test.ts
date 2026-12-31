import { expect, test } from "bun:test";
import type { CapsuleAppLink, CapsuleUninstall } from "takosumi-contract/capsules";
import {
  CAPSULE_APP_ACTIONS,
  CAPSULE_APP_PROBLEM_CODES,
  CAPSULE_APP_STATES,
} from "takosumi-contract/capsules";
import {
  CAPSULE_APP_INSTALL_STALL_AFTER_MS,
  CAPSULE_APP_LIFECYCLE_RUN_TYPES,
  deriveCapsuleAppStatus,
  endedCurrentStateRetryPlanHint,
  isDismissibleReadOnlyPlanFailure,
  liveCapsuleUninstall,
  reviewablePlan,
  type CapsuleAppFacts,
  type CapsuleAppLatestRun,
} from "../../../../core/domains/capsules/app_view.ts";
import {
  advancedUninstallRecord,
  scheduledUninstallRecord,
  uninstallGraceMs,
} from "../../../../core/domains/capsules/uninstall.ts";
import { SCHEDULED_DESTROY_BLOCKED_REASONS } from "../../../../core/domains/capsules/uninstall_finalize.ts";
import { UNINSTALL_AUTHORIZATION_REASONS } from "../../../../core/domains/capsules/uninstall_authorization.ts";

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const RECENT = new Date(NOW - 60_000).toISOString();
const OLD = new Date(NOW - CAPSULE_APP_INSTALL_STALL_AFTER_MS - 1).toISOString();

type CapsuleFacts = CapsuleAppFacts["capsule"];

const APPLIED: CapsuleFacts = {
  status: "active",
  currentStateVersionId: "sv_1",
  currentStateGeneration: 1,
  updatedAt: RECENT,
};
const UNAPPLIED: CapsuleFacts = {
  status: "pending",
  currentStateGeneration: 0,
  updatedAt: RECENT,
};

const LINK: CapsuleAppLink = {
  linkId: "ifl_app",
  requirementKey: "data",
  consumerCapsuleId: "cap_consumer",
  providerCapsuleId: "cap_provider",
  providerInterfaceId: "if_data",
  interfaceType: "data",
  interfaceVersion: "1",
  permissions: ["data.read"],
  state: "active",
  generation: 1,
  health: "ok",
  canManage: true,
  candidateCount: 1,
};

/** An incoming link (`usedBy`) the caller may approve on this provider app. */
const REQUEST: CapsuleAppLink = {
  ...LINK,
  linkId: "ifl_request",
  consumerCapsuleId: "cap_requester",
  providerCapsuleId: "cap_app",
  state: "pending_approval",
  canApprove: true,
};

/** A record exactly as the schedule command writes it. */
const SCHEDULED: CapsuleUninstall = scheduledUninstallRecord({
  id: "uninstall_1",
  previous: undefined,
  previousStatus: "active",
  now: new Date(NOW - 8 * 24 * 60 * 60 * 1000),
  graceMs: uninstallGraceMs(7),
  requester: { subject: "user_test" },
});
/** The finalizer's own transitions on that record. */
const advance = (
  record: CapsuleUninstall,
  changes: Parameters<typeof advancedUninstallRecord>[1],
) => advancedUninstallRecord(record, changes);
const WITH_PLAN = advance(advance(SCHEDULED, {
  preDestroyExportStartedAt: RECENT,
}), {
  preDestroyExport: { status: "skipped", reason: "backups_unavailable", at: RECENT },
  destroyPlanRunId: "plan_finalizer",
  destroyPlanRequestedAt: RECENT,
  destroyAttempts: 1,
});
const DESTROYING = advance(WITH_PLAN, { phase: "destroying", destroyStartedAt: RECENT });

function run(over: Partial<CapsuleAppLatestRun>): CapsuleAppLatestRun {
  return {
    id: "run_1",
    type: "apply",
    status: "succeeded",
    createdAt: RECENT,
    ...over,
  };
}

function facts(over: Partial<CapsuleAppFacts>): CapsuleAppFacts {
  return {
    capsule: APPLIED,
    revisionPreparing: false,
    connectionIssues: [],
    screenCount: 0,
    uninstallCancellable: false,
    now: NOW,
    ...over,
  };
}

const uninstalled = (record: CapsuleUninstall): CapsuleFacts => ({
  ...APPLIED,
  status: "uninstalled",
  uninstall: record,
});
/** The row after a teardown that reached the provider failed (run engine). */
const TEARDOWN_FAILED: CapsuleFacts = {
  ...APPLIED,
  status: "error",
  uninstall: DESTROYING,
};

interface Row {
  readonly name: string;
  readonly facts: CapsuleAppFacts;
  readonly state: (typeof CAPSULE_APP_STATES)[number];
  readonly action: (typeof CAPSULE_APP_ACTIONS)[number];
  readonly problems: readonly (typeof CAPSULE_APP_PROBLEM_CODES)[number][];
}

const ROWS: readonly Row[] = [
  // installing
  {
    name: "a first plan running",
    facts: facts({ capsule: UNAPPLIED, latestRun: run({ type: "plan", status: "running" }) }),
    state: "installing",
    action: "none",
    problems: [],
  },
  {
    name: "a first plan waiting for review",
    facts: facts({ capsule: UNAPPLIED, latestRun: run({ type: "plan", status: "succeeded" }) }),
    state: "installing",
    action: "review",
    problems: [],
  },
  {
    name: "a fresh Capsule before its first plan",
    facts: facts({ capsule: UNAPPLIED }),
    state: "installing",
    action: "none",
    problems: [],
  },
  {
    name: "a never-applied app being prepared stays installing past the stall threshold",
    facts: facts({ capsule: { ...UNAPPLIED, updatedAt: OLD }, revisionPreparing: true }),
    state: "installing",
    action: "none",
    problems: [],
  },
  {
    name: "a failed first plan being prepared again does not offer a racing retry",
    facts: facts({
      capsule: UNAPPLIED,
      revisionPreparing: true,
      latestRun: run({ type: "plan", status: "failed", errorCode: "plan_failed" }),
    }),
    state: "installing",
    action: "none",
    problems: ["run_failed"],
  },
  // installed
  {
    name: "applied with screens",
    facts: facts({ latestRun: run({}), screenCount: 2 }),
    state: "installed",
    action: "open",
    problems: [],
  },
  {
    name: "applied without screens",
    facts: facts({ latestRun: run({}) }),
    state: "installed",
    action: "view_resources",
    problems: [],
  },
  {
    name: "an unread screen list does not downgrade Open",
    facts: facts({ latestRun: run({}), screenCount: undefined }),
    state: "installed",
    action: "open",
    problems: [],
  },
  {
    name: "an applied app whose later plan was left unreviewed stays installed",
    facts: facts({ latestRun: run({ type: "plan", status: "succeeded" }), screenCount: 1 }),
    state: "installed",
    action: "open",
    problems: [],
  },
  {
    name: "a stale app is still installed (update is a version fact)",
    facts: facts({ capsule: { ...APPLIED, status: "stale" }, screenCount: 1 }),
    state: "installed",
    action: "open",
    problems: [],
  },
  {
    name: "an old uninstall record no longer counts after the status was restored",
    facts: facts({
      capsule: { ...APPLIED, status: "active", uninstall: DESTROYING },
      latestRun: run({ type: "apply", status: "succeeded" }),
      screenCount: 1,
    }),
    state: "installed",
    action: "open",
    problems: [],
  },
  // updating
  {
    name: "an update plan running",
    facts: facts({ latestRun: run({ type: "plan", status: "queued" }) }),
    state: "updating",
    action: "none",
    problems: [],
  },
  {
    name: "the revision coordinator preparing",
    facts: facts({ revisionPreparing: true, latestRun: run({}) }),
    state: "updating",
    action: "none",
    problems: [],
  },
  {
    name: "a retry in flight hides the old failure but keeps a broken connection listed",
    facts: facts({
      latestRun: run({ status: "running" }),
      connectionIssues: [{ provider: "registry.opentofu.org/hashicorp/aws", status: "revoked" }],
    }),
    state: "updating",
    action: "none",
    problems: ["connection_unavailable"],
  },
  // needs_attention
  {
    name: "a removed Interface link provider needs a new selection",
    facts: facts({ interfaceLinks: [{ ...LINK, health: "provider_removed" }] }),
    state: "needs_attention",
    action: "fix_interface_link",
    problems: ["interface_link_unavailable"],
  },
  {
    name: "a not-ready Interface link provider warns without blocking the app",
    facts: facts({ interfaceLinks: [{ ...LINK, health: "provider_not_ready" }] }),
    state: "installed",
    action: "view_resources",
    problems: ["interface_link_unavailable"],
  },
  {
    name: "a scheduled provider uninstall warns while the app keeps opening",
    facts: facts({ interfaceLinks: [{ ...LINK, health: "provider_uninstall_scheduled" }], screenCount: 1 }),
    state: "installed",
    action: "open",
    problems: ["interface_link_degraded"],
  },
  {
    name: "an unset requirement warns without stopping the app",
    facts: facts({ interfaceLinks: [{ ...LINK, state: "unset", health: "provider_not_ready", generation: 0 }], screenCount: 1 }),
    state: "installed",
    action: "open",
    problems: ["interface_link_unset"],
  },
  {
    name: "a link request waiting for this provider's approval informs without replacing Open",
    facts: facts({ interfaceLinkRequests: [REQUEST], screenCount: 1 }),
    state: "installed",
    action: "open",
    problems: ["interface_link_approval_pending"],
  },
  {
    name: "an Interface repair in progress does not offer a racing action",
    facts: facts({ interfaceLinks: [{ ...LINK, health: "provider_removed" }], revisionPreparing: true }),
    state: "updating",
    action: "none",
    problems: ["interface_link_unavailable"],
  },
  {
    name: "a failed apply",
    facts: facts({ latestRun: run({ status: "failed", errorCode: "apply_failed" }) }),
    state: "needs_attention",
    action: "retry",
    problems: ["run_failed"],
  },
  {
    name: "a first install whose plan failed",
    facts: facts({ capsule: UNAPPLIED, latestRun: run({ type: "plan", status: "failed" }) }),
    state: "needs_attention",
    action: "retry",
    problems: ["run_failed"],
  },
  {
    name: "a policy-denied first install plan",
    facts: facts({
      capsule: UNAPPLIED,
      latestRun: run({ type: "plan", status: "failed", policyStatus: "deny", errorCode: "policy_denied" }),
    }),
    state: "needs_attention",
    action: "review",
    problems: ["policy_blocked"],
  },
  {
    name: "a policy-denied update plan on a healthy running app warns without demoting Open",
    facts: facts({
      screenCount: 1,
      latestRun: run({ type: "plan", status: "failed", policyStatus: "deny", errorCode: "policy_denied" }),
    }),
    state: "installed",
    action: "open",
    problems: ["policy_blocked"],
  },
  {
    name: "drift detected on a running app warns without blocking Open",
    facts: facts({
      screenCount: 1,
      latestRun: run({ type: "apply", status: "succeeded" }),
      driftDetected: { runId: "run_drift_1", summary: { add: 0, change: 1, destroy: 0 } },
    }),
    state: "installed",
    action: "open",
    problems: ["drift_detected"],
  },
  {
    name: "a revoked connection outranks a failed run",
    facts: facts({
      latestRun: run({ status: "failed" }),
      connectionIssues: [
        { provider: "registry.opentofu.org/hashicorp/aws", connectionId: "conn_1", status: "revoked" },
      ],
    }),
    state: "needs_attention",
    action: "fix_connection",
    problems: ["connection_unavailable", "run_failed"],
  },
  {
    name: "Capsule error without a failed run",
    facts: facts({ capsule: { ...APPLIED, status: "error" }, latestRun: run({}) }),
    state: "needs_attention",
    action: "retry",
    problems: ["capsule_error"],
  },
  {
    name: "a dead-lettered screen",
    facts: facts({
      latestRun: run({}),
      screenFailure: {
        id: "intent_1",
        failureDigest: `sha256:${"a".repeat(64)}`,
        stateVersionId: "sv_1",
        stateGeneration: 1,
        errorCode: "interface_owner_missing",
      },
    }),
    state: "needs_attention",
    action: "retry_screen",
    problems: ["screen_unavailable"],
  },
  {
    name: "a never-applied app with no recent progress",
    facts: facts({ capsule: { ...UNAPPLIED, updatedAt: OLD } }),
    state: "needs_attention",
    action: "continue_install",
    problems: ["install_incomplete"],
  },
  {
    name: "a cancelled first plan long ago",
    facts: facts({
      capsule: { ...UNAPPLIED, updatedAt: OLD },
      latestRun: run({ type: "plan", status: "cancelled" }),
    }),
    state: "needs_attention",
    action: "continue_install",
    problems: ["install_incomplete"],
  },
  // stopped
  {
    name: "operator-disabled",
    facts: facts({ capsule: { ...APPLIED, status: "disabled" } }),
    state: "stopped",
    action: "none",
    problems: [],
  },
  {
    name: "operator-disabled with an old teardown record is still stopped",
    facts: facts({
      capsule: { ...APPLIED, status: "disabled", uninstall: DESTROYING },
      latestRun: run({ type: "destroy_apply", status: "failed" }),
    }),
    state: "stopped",
    action: "none",
    problems: [],
  },
  // two-stage uninstall: grace period
  {
    name: "inside the grace period",
    facts: facts({ capsule: uninstalled(SCHEDULED), uninstallCancellable: true }),
    state: "uninstall_scheduled",
    action: "cancel_uninstall",
    problems: ["uninstall_scheduled"],
  },
  {
    name: "the grace period reports a missing bound connection as needs_attention before the finalizer runs",
    facts: facts({
      capsule: uninstalled(SCHEDULED),
      uninstallCancellable: true,
      connectionIssues: [{ provider: "test/provider", connectionId: "conn_removed", status: "missing" }],
    }),
    state: "needs_attention",
    action: "fix_connection",
    problems: ["connection_unavailable", "uninstall_scheduled"],
  },
  {
    name: "the finalizer's teardown plan is waiting for the finalizer, not the person",
    facts: facts({
      capsule: uninstalled(WITH_PLAN),
      latestRun: run({ id: "plan_finalizer", type: "destroy_plan", status: "waiting_approval" }),
      uninstallCancellable: true,
    }),
    state: "uninstalling",
    action: "none",
    problems: [],
  },
  {
    name: "a manual removal Plan failed after scheduling, with the reservation still cancellable",
    facts: facts({
      capsule: uninstalled(SCHEDULED),
      latestRun: run({ type: "destroy_plan", status: "failed", errorCode: "opentofu_plan_failed" }),
      uninstallCancellable: true,
    }),
    state: "needs_attention",
    action: "cancel_uninstall",
    problems: ["uninstall_failed"],
  },
  {
    name: "a manual removal Plan denied by policy stays a policy block",
    facts: facts({
      capsule: uninstalled(SCHEDULED),
      latestRun: run({ type: "destroy_plan", status: "failed", policyStatus: "deny" }),
      uninstallCancellable: true,
    }),
    state: "needs_attention",
    action: "cancel_uninstall",
    problems: ["policy_blocked"],
  },
  {
    name: "a removal Plan from before this reservation does not describe its status",
    facts: facts({
      capsule: uninstalled(SCHEDULED),
      latestRun: run({ type: "destroy_plan", status: "failed",
        createdAt: new Date(Date.parse(SCHEDULED.requestedAt) - 60_000).toISOString() }),
      uninstallCancellable: true,
    }),
    state: "uninstall_scheduled",
    action: "cancel_uninstall",
    problems: ["uninstall_scheduled"],
  },
  {
    name: "an unblocked finalizer keeps ownership of its failed teardown Plan",
    facts: facts({
      capsule: uninstalled(WITH_PLAN),
      latestRun: run({ id: "plan_finalizer", type: "destroy_plan", status: "failed" }),
      uninstallCancellable: true,
    }),
    state: "uninstall_scheduled",
    action: "cancel_uninstall",
    problems: ["uninstall_scheduled"],
  },
  {
    name: "a prior finalizer failure is not a manual attempt after the next Plan ID is recorded",
    facts: facts({
      capsule: uninstalled(advance(WITH_PLAN, { destroyPlanRunId: "plan_next_finalizer" })),
      latestRun: run({
        id: "plan_finalizer",
        type: "destroy_plan",
        status: "failed",
        origin: { kind: "scheduled_uninstall", uninstallId: SCHEDULED.id },
      }),
      uninstallCancellable: true,
    }),
    state: "uninstall_scheduled",
    action: "cancel_uninstall",
    problems: ["uninstall_scheduled"],
  },
  {
    name: "a legacy finalizer failure is superseded by a newer finalizer attempt",
    facts: facts({
      capsule: uninstalled(advance(WITH_PLAN, {
        destroyPlanRunId: "plan_next_finalizer",
        destroyPlanRequestedAt: new Date(NOW).toISOString(),
      })),
      latestRun: run({ id: "plan_finalizer", type: "destroy_plan", status: "failed" }),
      uninstallCancellable: true,
    }),
    state: "uninstall_scheduled",
    action: "cancel_uninstall",
    problems: ["uninstall_scheduled"],
  },
  {
    name: "a newer manual removal failure remains visible after an earlier finalizer attempt",
    facts: facts({
      capsule: uninstalled(WITH_PLAN),
      latestRun: run({ type: "destroy_plan", status: "failed", createdAt: new Date(NOW).toISOString() }),
      uninstallCancellable: true,
    }),
    state: "needs_attention",
    action: "cancel_uninstall",
    problems: ["uninstall_failed"],
  },
  // two-stage uninstall: the finalizer stopped while still `scheduled`
  ...[
    SCHEDULED_DESTROY_BLOCKED_REASONS.exportIncomplete,
    SCHEDULED_DESTROY_BLOCKED_REASONS.planCancelled,
    SCHEDULED_DESTROY_BLOCKED_REASONS.planNotDeleteOnly,
    SCHEDULED_DESTROY_BLOCKED_REASONS.finalizeFailed,
    UNINSTALL_AUTHORIZATION_REASONS.denied,
  ].map((blockedReason): Row => ({
    name: `a scheduled uninstall blocked by ${blockedReason}`,
    facts: facts({
      capsule: uninstalled(advance(WITH_PLAN, { blockedReason })),
      latestRun: run({ id: "plan_finalizer", type: "destroy_plan", status: "waiting_approval" }),
      uninstallCancellable: true,
    }),
    state: "needs_attention",
    action: "cancel_uninstall",
    problems: ["uninstall_blocked"],
  })),
  {
    name: "a new removal plan after a removal that was refused before it started",
    facts: facts({
      capsule: { ...APPLIED, status: "error" },
      latestRun: run({ type: "destroy_plan", status: "waiting_approval" }),
    }),
    state: "uninstalling",
    action: "review",
    problems: [],
  },
  // two-stage uninstall: teardown
  {
    name: "teardown running",
    facts: facts({
      capsule: uninstalled(DESTROYING),
      latestRun: run({ type: "destroy_apply", status: "running" }),
    }),
    state: "uninstalling",
    action: "none",
    problems: [],
  },
  {
    name: "teardown approved, apply not yet created",
    facts: facts({ capsule: uninstalled(DESTROYING) }),
    state: "uninstalling",
    action: "none",
    problems: [],
  },
  {
    name: "teardown blocked before dispatch can still be cancelled",
    facts: facts({
      capsule: uninstalled(advance(DESTROYING, { blockedReason: SCHEDULED_DESTROY_BLOCKED_REASONS.applyRefused })),
      uninstallCancellable: true,
    }),
    state: "needs_attention",
    action: "cancel_uninstall",
    problems: ["uninstall_blocked"],
  },
  {
    name: "teardown blocked after the runtime became unsafe can only be uninstalled now",
    facts: facts({
      capsule: uninstalled(advance(DESTROYING, { blockedReason: SCHEDULED_DESTROY_BLOCKED_REASONS.applyRefused })),
      latestRun: run({ type: "apply", status: "failed", errorCode: "provider_apply_failed" }),
      uninstallCancellable: false,
    }),
    state: "needs_attention",
    action: "uninstall_now",
    problems: ["uninstall_blocked"],
  },
  {
    name: "the person's own teardown plan during a blocked uninstall waits for their review",
    facts: facts({
      capsule: uninstalled(advance(WITH_PLAN, { blockedReason: SCHEDULED_DESTROY_BLOCKED_REASONS.planNotDeleteOnly })),
      latestRun: run({ id: "plan_now", type: "destroy_plan", status: "waiting_approval" }),
      uninstallCancellable: true,
    }),
    state: "uninstalling",
    action: "review",
    problems: [],
  },
  // a teardown that reached the provider failed (`error` + `destroying`)
  {
    name: "teardown failed",
    facts: facts({
      capsule: TEARDOWN_FAILED,
      latestRun: run({ type: "destroy_apply", status: "failed", errorCode: "provider_destroy_failed" }),
    }),
    state: "needs_attention",
    action: "retry",
    problems: ["uninstall_failed"],
  },
  {
    name: "a retried teardown apply is running",
    facts: facts({
      capsule: TEARDOWN_FAILED,
      latestRun: run({ type: "destroy_apply", status: "running" }),
    }),
    state: "uninstalling",
    action: "none",
    problems: [],
  },
  {
    name: "a retried teardown plan waits for approval",
    facts: facts({
      capsule: TEARDOWN_FAILED,
      latestRun: run({ type: "destroy_plan", status: "waiting_approval" }),
    }),
    state: "uninstalling",
    action: "review",
    problems: [],
  },
  {
    name: "a later ordinary plan failure is a run failure, not an uninstall failure",
    facts: facts({
      capsule: TEARDOWN_FAILED,
      latestRun: run({ type: "plan", status: "failed", errorCode: "plan_failed" }),
    }),
    state: "needs_attention",
    action: "retry",
    problems: ["run_failed"],
  },
  {
    name: "an immediate destroy apply running",
    facts: facts({ latestRun: run({ type: "destroy_apply", status: "running" }) }),
    state: "uninstalling",
    action: "none",
    problems: [],
  },
  {
    name: "destroyed",
    facts: facts({ capsule: { ...APPLIED, status: "destroyed" } }),
    state: "uninstalled",
    action: "reinstall",
    problems: [],
  },
  {
    name: "managed OIDC login issuer mismatch",
    facts: facts({ oidcIssuerMismatch: true, screenCount: 1 }),
    state: "needs_attention",
    action: "none",
    problems: ["oidc_issuer_mismatch"],
  },
];

for (const row of ROWS) {
  test(`app state: ${row.name}`, () => {
    const derived = deriveCapsuleAppStatus(row.facts);
    expect(derived.state).toBe(row.state);
    expect(derived.primaryAction).toBe(row.action);
    expect(derived.problems.map((problem) => problem.code)).toEqual([...row.problems]);
  });
}

test("every state and every primary action is reachable from the table", () => {
  expect(new Set(ROWS.map((row) => row.state))).toEqual(new Set(CAPSULE_APP_STATES));
  // `review_interface_link` is a problem card's own action only: an info
  // problem never decides the primary action.
  expect(new Set(ROWS.map((row) => row.action))).toEqual(
    new Set(CAPSULE_APP_ACTIONS.filter((action) => action !== "review_interface_link")),
  );
  expect(new Set(ROWS.flatMap((row) => row.problems))).toEqual(
    new Set(CAPSULE_APP_PROBLEM_CODES),
  );
});

test("link problems identify the requirement to repair and preserve approval warnings", () => {
  const derived = deriveCapsuleAppStatus(facts({
    interfaceLinks: [
      { ...LINK, health: "provider_removed" },
      { ...LINK, linkId: "ifl_pending", requirementKey: "pending", state: "pending_approval" },
      { ...LINK, linkId: "ifl_revoked", requirementKey: "revoked", state: "revoked" },
      { ...LINK, linkId: "ifl_declined", requirementKey: "declined", state: "declined" },
    ],
  }));
  expect(derived.primaryAction).toBe("fix_interface_link");
  expect(derived.problems[0]).toEqual({
    code: "interface_link_unavailable",
    severity: "error",
    requirementKey: "data",
    interfaceLinkId: "ifl_app",
    providerCapsuleId: "cap_provider",
  });
  expect(derived.problems.slice(1).map((problem) => [problem.code, problem.severity])).toEqual([
    ["interface_link_unset", "warning"],
    ["interface_link_unset", "warning"],
    ["interface_link_unset", "warning"],
  ]);
});

test("a link request stays below run, install and link problems and is offered only when approvable", () => {
  const failed = deriveCapsuleAppStatus(facts({
    latestRun: run({ status: "failed" }),
    interfaceLinks: [{ ...LINK, state: "unset", generation: 0 }],
    interfaceLinkRequests: [REQUEST, { ...REQUEST, linkId: "ifl_request_two", consumerCapsuleId: "cap_requester_two" }],
  }));
  expect(failed.primaryAction).toBe("retry");
  expect(failed.problems.map((problem) => problem.code)).toEqual([
    "run_failed", "interface_link_unset", "interface_link_approval_pending", "interface_link_approval_pending",
  ]);
  expect(failed.problems.slice(2)).toEqual([
    { code: "interface_link_approval_pending", severity: "info", requirementKey: "data", interfaceLinkId: "ifl_request", consumerCapsuleId: "cap_requester" },
    { code: "interface_link_approval_pending", severity: "info", requirementKey: "data", interfaceLinkId: "ifl_request_two", consumerCapsuleId: "cap_requester_two" },
  ]);
  const stalled = deriveCapsuleAppStatus(facts({ capsule: UNAPPLIED, interfaceLinkRequests: [REQUEST], now: Date.parse(UNAPPLIED.updatedAt) + 24 * 60 * 60 * 1000 }));
  expect(stalled.problems.map((problem) => problem.code)).toEqual(["install_incomplete", "interface_link_approval_pending"]);
  expect(stalled.primaryAction).toBe("continue_install");
  const notApprovable = deriveCapsuleAppStatus(facts({ interfaceLinkRequests: [{ ...REQUEST, canApprove: false }, { ...REQUEST, state: "active" }] }));
  expect(notApprovable.problems).toEqual([]);
});

test("a failed run takes priority over link repair, while an unapplied plan keeps review primary", () => {
  const failed = deriveCapsuleAppStatus(facts({
    latestRun: run({ status: "failed" }),
    interfaceLinks: [{ ...LINK, health: "provider_removed" }],
  }));
  expect(failed.primaryAction).toBe("retry");
  expect(failed.problems.map((problem) => problem.code)).toEqual([
    "run_failed", "interface_link_unavailable",
  ]);
  const reviewing = deriveCapsuleAppStatus(facts({
    capsule: UNAPPLIED,
    latestRun: run({ type: "plan", status: "succeeded" }),
    interfaceLinks: [{ ...LINK, health: "provider_removed" }],
  }));
  expect(reviewing.primaryAction).toBe("review");
  expect(reviewing.state).toBe("installing");
  const transient = deriveCapsuleAppStatus(facts({
    interfaceLinks: [{ ...LINK, health: "provider_not_ready" }],
  }));
  expect(transient.problems[0]?.severity).toBe("warning");
});

test("a cancelled partial-state retry still points to the failed first Apply", () => {
  const cancelled = run({ id: "plan_cancelled", type: "plan", status: "cancelled",
    finishedAt: RECENT, origin: { kind: "rollback", stateVersionId: "sv_partial" },
    baseStateGeneration: 1 });
  const original = run({ id: "apply_partial", type: "apply", status: "failed",
    errorCode: "provider_apply_failed" });
  const capsule = { ...APPLIED, status: "error" as const, currentStateVersionId: "sv_partial" };
  const repaired = deriveCapsuleAppStatus(facts({ capsule, latestRun: cancelled,
    currentStateFailedApply: original }));
  expect(repaired).toMatchObject({ state: "needs_attention", primaryAction: "retry",
    problems: [{ code: "run_failed", runId: original.id, runType: "apply" }] });
  for (const changed of [
    { currentStateFailedApply: undefined },
    { latestRun: { ...cancelled, finishedAt: undefined } },
    { latestRun: { ...cancelled, origin: { kind: "rollback" as const, stateVersionId: "sv_else" } } },
    { capsule: { ...capsule, currentStateGeneration: 2 } },
  ]) {
    const result = deriveCapsuleAppStatus(facts({ capsule, latestRun: cancelled,
      currentStateFailedApply: original, ...changed }));
    expect(result.problems).not.toContainEqual(expect.objectContaining({ runId: original.id }));
  }
});

test("a runner-rejected rollback is only a public hint for the current partial State", () => {
  const capsule = { ...APPLIED, status: "error" as const, currentStateVersionId: "sv_partial" };
  const failed = run({ id: "plan_failed", type: "plan", status: "failed",
    errorCode: "runner_rejected", finishedAt: RECENT,
    origin: { kind: "rollback", stateVersionId: "sv_partial" }, baseStateGeneration: 1 });
  expect(endedCurrentStateRetryPlanHint(capsule, failed)).toBe(true);
  const original = run({ id: "apply_partial", type: "apply", status: "failed",
    errorCode: "provider_apply_failed" });
  expect(deriveCapsuleAppStatus(facts({ capsule, latestRun: failed,
    currentStateFailedApply: original })).problems).toContainEqual(
      expect.objectContaining({ runId: original.id, runType: "apply" }));
  for (const changed of [
    { errorCode: "plan_failed" }, { status: "running" as const },
    { finishedAt: undefined }, { baseStateGeneration: 2 },
    { origin: { kind: "rollback" as const, stateVersionId: "sv_other" } },
  ]) expect(endedCurrentStateRetryPlanHint(capsule, { ...failed, ...changed })).toBe(false);
  expect(endedCurrentStateRetryPlanHint({ ...capsule, currentStateGeneration: 2 }, failed)).toBe(false);
});

test("an unapplied review does not hide connection or Capsule errors", () => {
  const review = run({ type: "plan", status: "succeeded" });
  const connection = deriveCapsuleAppStatus(facts({
    capsule: UNAPPLIED,
    latestRun: review,
    connectionIssues: [{ provider: "test/provider", status: "missing" }],
    interfaceLinks: [{ ...LINK, health: "provider_removed" }],
  }));
  expect(connection.state).toBe("needs_attention");
  expect(connection.primaryAction).toBe("fix_connection");
  expect(connection.problems.map((problem) => problem.code)).toEqual([
    "connection_unavailable", "interface_link_unavailable",
  ]);
  const errored = deriveCapsuleAppStatus(facts({
    capsule: { ...UNAPPLIED, status: "error" },
    latestRun: review,
  }));
  expect(errored.state).toBe("needs_attention");
  expect(errored.primaryAction).toBe("retry");
  expect(errored.problems[0]?.code).toBe("capsule_error");
});

test("a runtime safety mismatch does not dismiss the problem or reassure the owner", () => {
  for (const type of ["plan", "destroy_plan", "apply", "destroy_apply"] as const) {
    const latestRun = run({ type, status: "failed", errorCode: "runtime_safety_mismatch" });
    expect(isDismissibleReadOnlyPlanFailure(APPLIED, latestRun)).toBe(false);
    expect(deriveCapsuleAppStatus(facts({ latestRun, dismissedPlanRunId: latestRun.id }))).toMatchObject({
      state: "needs_attention", primaryAction: "none",
      problems: [{ severity: "error", errorCode: "runtime_safety_mismatch" }],
    });
  }
});

test("the app keeps an indeterminate mutation visible without offering a retry", () => {
  for (const [type, capsule, problem] of [
    ["apply", APPLIED, "run_failed"],
    ["destroy_apply", TEARDOWN_FAILED, "uninstall_failed"],
    ["destroy_apply", uninstalled(SCHEDULED), "uninstall_failed"],
  ] as const) {
    const latestRun = run({ type, status: "failed", errorCode: "runner_mutation_indeterminate",
      planRunId: "manual_plan" });
    expect(deriveCapsuleAppStatus(facts({ capsule, latestRun }))).toMatchObject({
      state: "needs_attention", primaryAction: "none",
      problems: [{ code: problem, runId: latestRun.id, errorCode: latestRun.errorCode }],
    });
  }
});

test("problems carry the exact Run, connection, blocked reason and teardown Run", () => {
  const failed = deriveCapsuleAppStatus(facts({
    latestRun: run({ id: "run_failed_1", type: "apply", status: "failed", errorCode: "credential_mint_failed" }),
    connectionIssues: [
      { provider: "registry.opentofu.org/cloudflare/cloudflare", connectionId: "conn_cf", status: "missing" },
    ],
  }));
  expect(failed.problems).toEqual([
    {
      code: "connection_unavailable",
      severity: "error",
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      connectionId: "conn_cf",
      connectionStatus: "missing",
    },
    {
      code: "run_failed",
      severity: "error",
      runId: "run_failed_1",
      runType: "apply",
      errorCode: "credential_mint_failed",
    },
  ]);
  const teardown = deriveCapsuleAppStatus(facts({
    capsule: TEARDOWN_FAILED,
    latestRun: run({ id: "run_destroy", type: "destroy_apply", status: "failed" }),
  }));
  expect(teardown.problems[0]).toEqual({
    code: "uninstall_failed",
    severity: "error",
    runId: "run_destroy",
    runType: "destroy_apply",
  });
  const blocked = deriveCapsuleAppStatus(facts({
    capsule: uninstalled(
      advance(WITH_PLAN, { blockedReason: SCHEDULED_DESTROY_BLOCKED_REASONS.planNotDeleteOnly }),
    ),
    uninstallCancellable: true,
  }));
  expect(blocked.problems).toEqual([
    {
      code: "uninstall_blocked",
      severity: "error",
      reason: "destroy_plan_not_delete_only",
      runId: "plan_finalizer",
      runType: "destroy_plan",
    },
  ]);
});

test("an uninstall record is live only while uninstalled or right after a failed teardown", () => {
  expect(liveCapsuleUninstall({ status: "uninstalled", uninstall: SCHEDULED }, undefined)).toBe(SCHEDULED);
  expect(
    liveCapsuleUninstall({ status: "error", uninstall: DESTROYING }, { type: "destroy_apply" }),
  ).toBe(DESTROYING);
  expect(
    liveCapsuleUninstall({ status: "error", uninstall: DESTROYING }, { type: "plan" }),
  ).toBeUndefined();
  expect(
    liveCapsuleUninstall({ status: "active", uninstall: DESTROYING }, { type: "destroy_apply" }),
  ).toBeUndefined();
  expect(
    liveCapsuleUninstall(
      { status: "active", uninstall: advance(SCHEDULED, { phase: "destroying" }) },
      undefined,
    ),
  ).toBeUndefined();
});

test("healthy running app demotes failed read-only plan/destroy_plan to dismissible warning", () => {
  for (const runType of ["plan", "destroy_plan"] as const) {
    const failed = run({ id: `run_${runType}`, type: runType, status: "failed", errorCode: "plan_failed" });
    const appFacts = facts({ latestRun: failed, screenCount: 1 });
    expect(isDismissibleReadOnlyPlanFailure(appFacts.capsule, appFacts.latestRun)).toBe(true);
    const derived = deriveCapsuleAppStatus(appFacts);
    expect(derived.state).toBe("installed");
    expect(derived.primaryAction).toBe("open");
    expect(derived.problems).toEqual([
      {
        code: "run_failed",
        severity: "warning",
        runId: failed.id,
        runType,
        errorCode: "plan_failed",
        dismissible: true,
      },
    ]);

    const dismissed = deriveCapsuleAppStatus(facts({
      latestRun: failed,
      screenCount: 1,
      dismissedPlanRunId: failed.id,
    }));
    expect(dismissed.state).toBe("installed");
    expect(dismissed.primaryAction).toBe("open");
    expect(dismissed.problems).toEqual([]);
  }

  // Policy-blocked read-only plan on a healthy running app is also a dismissible warning.
  const policyFailed = run({
    id: "run_policy_plan",
    type: "plan",
    status: "failed",
    policyStatus: "deny",
    errorCode: "policy_denied",
  });
  const policyDerived = deriveCapsuleAppStatus(facts({ latestRun: policyFailed, screenCount: 1 }));
  expect(policyDerived.state).toBe("installed");
  expect(policyDerived.primaryAction).toBe("open");
  expect(policyDerived.problems[0]).toMatchObject({
    code: "policy_blocked",
    severity: "warning",
    dismissible: true,
  });
  expect(
    deriveCapsuleAppStatus(facts({ latestRun: policyFailed, screenCount: 1, dismissedPlanRunId: policyFailed.id })).problems,
  ).toEqual([]);
});

test("zero-change succeeded plans are suppressed from review on applied apps but kept when unapplied or requiring approval", () => {
  const zeroPlan = run({
    id: "run_zero",
    type: "plan",
    status: "succeeded",
    summary: { add: 0, change: 0, destroy: 0 },
  });
  expect(reviewablePlan(zeroPlan, true)).toBeUndefined();

  const nonZeroPlan = run({
    id: "run_change",
    type: "plan",
    status: "succeeded",
    summary: { add: 0, change: 1, destroy: 0 },
  });
  expect(reviewablePlan(nonZeroPlan, true)?.id).toBe("run_change");

  const approvalZeroPlan = run({
    id: "run_approval",
    type: "plan",
    status: "waiting_approval",
    summary: { add: 0, change: 0, destroy: 0 },
  });
  expect(reviewablePlan(approvalZeroPlan, true)?.id).toBe("run_approval");

  // Unapplied initial install keeps a zero-change plan reviewable so the user can finish setup.
  expect(reviewablePlan(zeroPlan, false)?.id).toBe("run_zero");
});

test("restore runs are lifecycle runs: succeeded restore clears failure, failed restore stays needs_attention", () => {
  expect(CAPSULE_APP_LIFECYCLE_RUN_TYPES).toContain("restore");
  const restored = deriveCapsuleAppStatus(facts({
    latestRun: run({ id: "run_restore_ok", type: "restore", status: "succeeded" }),
    screenCount: 1,
  }));
  expect(restored.state).toBe("installed");
  expect(restored.primaryAction).toBe("open");
  expect(restored.problems).toEqual([]);

  const restoreFailed = deriveCapsuleAppStatus(facts({
    latestRun: run({ id: "run_restore_fail", type: "restore", status: "failed", errorCode: "restore_failed" }),
    screenCount: 1,
  }));
  expect(restoreFailed.state).toBe("needs_attention");
  expect(restoreFailed.primaryAction).toBe("retry");
  expect(restoreFailed.problems[0]).toMatchObject({
    code: "run_failed",
    severity: "error",
    runType: "restore",
  });
});

test("unused connection bindings warn without triggering needs_attention, while required bindings stay error", () => {
  const unused = deriveCapsuleAppStatus(facts({
    screenCount: 1,
    connectionIssues: [
      { provider: "registry.opentofu.org/hashicorp/aws", connectionId: "conn_unused", status: "expired", required: false },
    ],
  }));
  expect(unused.state).toBe("installed");
  expect(unused.primaryAction).toBe("open");
  expect(unused.problems).toEqual([
    {
      code: "connection_unavailable",
      severity: "warning",
      provider: "registry.opentofu.org/hashicorp/aws",
      connectionId: "conn_unused",
      connectionStatus: "expired",
    },
  ]);

  const unusedDuringUninstall = deriveCapsuleAppStatus(facts({
    capsule: uninstalled(SCHEDULED),
    uninstallCancellable: true,
    connectionIssues: [
      { provider: "registry.opentofu.org/hashicorp/aws", connectionId: "conn_unused", status: "expired", required: false },
    ],
  }));
  expect(unusedDuringUninstall.state).toBe("uninstall_scheduled");
  expect(unusedDuringUninstall.primaryAction).toBe("cancel_uninstall");

  const requiredPending = deriveCapsuleAppStatus(facts({
    screenCount: 1,
    connectionIssues: [
      { provider: "registry.opentofu.org/hashicorp/aws", connectionId: "conn_req", status: "pending", required: true },
    ],
  }));
  expect(requiredPending.state).toBe("needs_attention");
  expect(requiredPending.primaryAction).toBe("fix_connection");
  expect(requiredPending.problems[0]).toMatchObject({
    code: "connection_unavailable",
    severity: "error",
    connectionStatus: "pending",
  });
});

test("untouched unapplied drafts downgrade 30m install_incomplete to warning instead of needs_attention", () => {
  const untouched = deriveCapsuleAppStatus(facts({
    capsule: { ...UNAPPLIED, updatedAt: OLD },
    untouchedDraft: true,
  }));
  expect(untouched.state).toBe("installing");
  expect(untouched.primaryAction).toBe("continue_install");
  expect(untouched.problems).toEqual([{ code: "install_incomplete", severity: "warning" }]);

  // An errored draft or a draft with a failed apply stays needs_attention.
  const erroredDraft = deriveCapsuleAppStatus(facts({
    capsule: { ...UNAPPLIED, status: "error", updatedAt: OLD },
    untouchedDraft: true,
  }));
  expect(erroredDraft.state).toBe("needs_attention");
  expect(erroredDraft.problems[0]?.code).toBe("capsule_error");
});

test("honesty red lines are NEVER demoted or dismissible", () => {
  const redLineCases: readonly { readonly name: string; readonly input: CapsuleAppFacts; readonly code: string }[] = [
    {
      name: "failed apply",
      input: facts({ latestRun: run({ id: "r1", type: "apply", status: "failed", errorCode: "apply_failed" }), screenCount: 1 }),
      code: "run_failed",
    },
    {
      name: "runner_mutation_indeterminate",
      input: facts({ latestRun: run({ id: "r2", type: "apply", status: "failed", errorCode: "runner_mutation_indeterminate" }), screenCount: 1 }),
      code: "run_failed",
    },
    {
      name: "apply_output_projection_failed even on plan code",
      input: facts({ latestRun: run({ id: "r3", type: "plan", status: "failed", errorCode: "apply_output_projection_failed" }), screenCount: 1 }),
      code: "run_failed",
    },
    {
      name: "capsule_lifecycle_action_failed",
      input: facts({ latestRun: run({ id: "r4", type: "plan", status: "failed", errorCode: "capsule_lifecycle_action_failed" }), screenCount: 1 }),
      code: "run_failed",
    },
    {
      name: "capsule.status === error with failed plan",
      input: facts({ capsule: { ...APPLIED, status: "error" }, latestRun: run({ id: "r5", type: "plan", status: "failed", errorCode: "plan_failed" }), screenCount: 1 }),
      code: "run_failed",
    },
    {
      name: "failed destroy_plan during uninstall_scheduled",
      input: facts({ capsule: uninstalled(SCHEDULED), latestRun: run({ id: "r6", type: "destroy_plan", status: "failed", errorCode: "plan_failed" }), uninstallCancellable: true }),
      code: "uninstall_failed",
    },
    {
      name: "uninstall_blocked",
      input: facts({ capsule: uninstalled(advance(WITH_PLAN, { blockedReason: SCHEDULED_DESTROY_BLOCKED_REASONS.finalizeFailed })), uninstallCancellable: true }),
      code: "uninstall_blocked",
    },
    {
      name: "failed destroy_apply",
      input: facts({ capsule: TEARDOWN_FAILED, latestRun: run({ id: "r7", type: "destroy_apply", status: "failed", errorCode: "destroy_failed" }) }),
      code: "uninstall_failed",
    },
    {
      name: "broken required connection",
      input: facts({ connectionIssues: [{ provider: "test/p", connectionId: "c1", status: "revoked", required: true }], screenCount: 1 }),
      code: "connection_unavailable",
    },
    {
      name: "screen_unavailable",
      input: facts({
        screenCount: 1,
        screenFailure: {
          id: "intent_1",
          failureDigest: `sha256:${"b".repeat(64)}`,
          stateVersionId: "sv_1",
          stateGeneration: 1,
          errorCode: "materialization_failed",
        },
      }),
      code: "screen_unavailable",
    },
    {
      name: "interface_link_unavailable (provider_removed)",
      input: facts({ interfaceLinks: [{ ...LINK, health: "provider_removed" }], screenCount: 1 }),
      code: "interface_link_unavailable",
    },
  ];

  for (const tc of redLineCases) {
    expect(isDismissibleReadOnlyPlanFailure(tc.input.capsule, tc.input.latestRun), tc.name).toBe(false);
    const derived = deriveCapsuleAppStatus(tc.input);
    expect(derived.state, tc.name).toBe("needs_attention");
    const problem = derived.problems.find((p) => p.code === tc.code);
    expect(problem?.severity, tc.name).toBe("error");
    expect(problem?.dismissible, tc.name).toBeUndefined();
  }
});

test("a verified app OIDC issuer mismatch blocks Open without hiding lifecycle or connection priority", () => {
  const mismatch = facts({ oidcIssuerMismatch: true, screenCount: 1 });
  expect(deriveCapsuleAppStatus(mismatch)).toMatchObject({
    state: "needs_attention",
    primaryAction: "none",
    problems: [{ code: "oidc_issuer_mismatch", severity: "error" }],
  });
  expect(deriveCapsuleAppStatus(facts({
    capsule: { ...APPLIED, status: "stale" },
    oidcIssuerMismatch: true,
    screenCount: 1,
  })).problems.map((problem) => problem.code)).toContain("oidc_issuer_mismatch");

  const connection = deriveCapsuleAppStatus(facts({
    oidcIssuerMismatch: true,
    screenCount: 1,
    connectionIssues: [{ provider: "cloudflare", connectionId: "conn_missing", status: "missing" }],
  }));
  expect(connection).toMatchObject({ state: "needs_attention", primaryAction: "fix_connection" });
  expect(connection.problems.map((problem) => problem.code)).toEqual([
    "connection_unavailable", "oidc_issuer_mismatch",
  ]);

  const failedUpdate = deriveCapsuleAppStatus(facts({
    oidcIssuerMismatch: true,
    latestRun: run({ id: "update_failed", type: "apply", status: "failed", errorCode: "apply_failed" }),
    screenCount: 1,
  }));
  expect(failedUpdate.state).toBe("needs_attention");
  expect(failedUpdate.primaryAction).toBe("retry");
  expect(failedUpdate.problems.map((problem) => problem.code)).toEqual([
    "run_failed", "oidc_issuer_mismatch",
  ]);

  const preparing = deriveCapsuleAppStatus(facts({
    oidcIssuerMismatch: true,
    revisionPreparing: true,
    screenCount: 1,
  }));
  expect(preparing.state).toBe("updating");
  expect(preparing.primaryAction).toBe("none");
  expect(preparing.problems.map((problem) => problem.code)).toContain("oidc_issuer_mismatch");

  const stopped = deriveCapsuleAppStatus(facts({
    capsule: { ...APPLIED, status: "disabled" }, oidcIssuerMismatch: true,
  }));
  expect(stopped).toMatchObject({ state: "stopped", primaryAction: "none", problems: [] });
  const unapplied = deriveCapsuleAppStatus(facts({
    capsule: UNAPPLIED, oidcIssuerMismatch: true,
  }));
  expect(unapplied.problems.map((problem) => problem.code)).not.toContain("oidc_issuer_mismatch");
});
