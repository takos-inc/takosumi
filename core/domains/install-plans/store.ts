import type {
  GitInstallPlan,
  GitInstallPlanInitialConfiguration,
  GitInstallPlanModuleCandidate,
  GitInstallPlanPhase,
  GitInstallPlanProviderBindingRequest,
  GitInstallPlanVariablePresentation,
} from "takosumi-contract";
import type { JsonValue } from "takosumi-contract";
import type { CapsuleResourceSummary } from "takosumi-contract/capsules";
import type { CapsuleRequiredInterface } from "takosumi-contract/interfaces";
import type { ReviewedInitialInstallScope } from "../../../contract/internal-deploy-control-api.ts";
import {
  assertWorkspaceFreezeExpectation,
  assertWorkspaceManagementAuthorityInput,
  WorkspaceManagementAdmissionConflictError,
} from "../workspaces/management_admission.ts";
import type {
  FreezeWorkspaceManagementExpectation,
  WorkspaceManagementAdmissionValidator,
  WorkspaceManagementAuthority,
} from "../workspaces/management_admission.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId, deterministicPlanRunId } from "./source-reservation.ts";

export const GIT_INSTALL_PLAN_RECONCILE_LEASE_MS = 30_000;

/** A hosted owner may prepare the initial 10-minute job, plus handoff
 * overhead. This never extends either accepted execution price or limit. */
export const GIT_INSTALL_PREPARATION_WINDOW_MS = 12 * 60_000;

/** Idle lifetime of an install attempt before lazy expiry on read. */
export const GIT_INSTALL_ATTEMPT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

/** Upper bound for one actor's open-attempt listing. */
export const GIT_INSTALL_ATTEMPT_LIST_LIMIT = 20;

/** Value-free provider-credential policy axes used to offer connections. */
export interface GitInstallAttemptProviderPolicy {
  readonly allowedConnectionIds?: readonly string[];
  readonly forbiddenConnectionIds?: readonly string[];
  readonly allowedConnectionScopes?: readonly string[];
  readonly allowedCredentialRecipes?: readonly {
    readonly id: string;
    readonly authMode: string;
  }[];
  readonly requiredCredentialCapabilities?: readonly string[];
}

/** One provider identity that needs run-scoped credential material. */
export interface GitInstallAttemptRequirement {
  readonly provider: string;
  readonly moduleLocalName: string;
  readonly childAlias?: string;
  /** Exact analyzed release when host-delivered runtime bindings are needed. */
  readonly runtimeInputProviderVersion?: string;
}

/**
 * Private, value-free facts captured from immutable evidence when an attempt
 * pauses. Live data (connections, app names) is read again on every
 * projection; no variable value is ever captured here.
 */
export interface GitInstallAttemptFacts {
  readonly modules?: readonly GitInstallPlanModuleCandidate[];
  readonly inputs?: {
    readonly modulePath: string;
    readonly resources: readonly CapsuleResourceSummary[];
    readonly requirements: readonly GitInstallAttemptRequirement[];
    readonly variables: readonly GitInstallPlanVariablePresentation[];
    readonly requiredInterfaces?: readonly CapsuleRequiredInterface[];
    /** Candidate sets observed when this sheet was opened; reads never change them. */
    readonly autoInterfaceCandidates?: readonly {
      readonly requirementKey: string;
      readonly candidateIds: readonly string[];
    }[];
    /** Name only; captured for the accepted repository OIDC endpoint input. */
    readonly repositoryAccountsOidcPublicUrlVariable?: string;
    readonly providerPolicy?: GitInstallAttemptProviderPolicy;
  };
}

/** Keep the compatibility inventory with the attempt. It is evidence about
 * the module, not a list of resources the Run is authorized to create. */
export function initialInstallRunScope(scope: ReviewedInitialInstallScope) {
  const { declaredResources: _inventory, ...grant } = scope;
  return grant;
}

/** Host-reviewed resource envelope stored only on the private attempt. */
export interface ReviewedInitialCreation {
  readonly scope: ReviewedInitialInstallScope;
  readonly installSource: { readonly url: string; readonly ref: string;
    readonly path: string; readonly modulePath: string };
}

export interface StoredGitInstallPlan extends GitInstallPlan {
  /** Exact actor boundary used for idempotency; not projected separately. */
  readonly actorSubject: string;
  /** A manual answer/reconcile ended this attempt's unattended preparation. */
  readonly backgroundPreparationCutoff?: true;
  /** Private, value-free proof of the creator's reviewed paid pre-install choice. */
  readonly operatorExecutionReview?: {
    readonly scope: "account" | "workspace";
    readonly runnerProfileId: string;
    readonly runnerPreferenceRevision: number;
    readonly priceReviewId: string;
    /** Exact future Host quote, saved only by a new combined-price consent. */
    readonly installBudget?: {
      readonly totalMaximumMicros: 200_000;
      readonly planApplyPriceReviewId: string;
      readonly capsuleId: string;
      readonly planRunId: string;
      readonly createWhenReady?: ReviewedInitialCreation & {
        /** Explicit initial POST only; never inferred from a legacy consent. */
        readonly completeInBackground?: true;
      };
    };
  };
  /** Accepted once by an input-confirming PATCH; private and immutable afterward. */
  readonly operatorPlanApplyApproval?: {
    readonly scope: "account" | "workspace";
    readonly runnerProfileId: string;
    readonly runnerPreferenceRevision: number;
    readonly priceReviewId: string;
    readonly capsuleId: string;
    readonly planRunId: string;
    readonly confirmedGeneration: number;
    /** Separate input-sheet consent. It cannot extend the preparation approval. */
    readonly preparedCreate?: ReviewedInitialCreation & { readonly reviewId: string };
  };
  /** One reviewed operator revision, bound to the saved app execution profile. */
  readonly operatorRevisionApproval?: {
    /** A fresh, approved session asked to prepare the Plan even if it disconnects. */
    readonly prepareInBackground?: true;
    readonly runnerProfileId: string;
    readonly priceReviewId: string;
    readonly capsuleId: string;
  };
  /** Exact registered customer destination approved for this install/revision preparation. */
  readonly customerPreparationConsent?: {
    readonly phase: "source_preparation" | "revision";
    readonly scope: "account" | "workspace";
    /** Account selection of a registration confined to the installer's own personal Workspace. */
    readonly preferenceScope?: "account";
    readonly actorAccountId: string;
    readonly workspaceId: string;
    readonly runnerProfileId: string;
    readonly runnerPreferenceRevision?: number;
    readonly registrationId: string;
    readonly registrationRevision: number;
    readonly connectionId: string;
    readonly connectionRevision: `sha256:${string}`;
  };
  /** Private, bounded retry of a failed first-install inspection on the same snapshot. */
  readonly customerInspectionRetry?: {
    readonly generation: number;
    readonly previousRunId: string;
    readonly previousReportId: string;
    readonly originalPreferenceRevision: number;
    readonly archiveDigest: string;
  };
  /** The existing Install click approves this second work after input review. */
  readonly customerPlanApplyConsent?: {
    readonly phase: "plan_apply";
    readonly scope: "account" | "workspace";
    /** Account selection of a registration confined to the installer's own personal Workspace. */
    readonly preferenceScope?: "account";
    readonly actorAccountId: string;
    readonly workspaceId: string;
    readonly runnerProfileId: string;
    readonly runnerPreferenceRevision?: number;
    readonly registrationId: string;
    readonly registrationRevision: number;
    readonly connectionId: string;
    readonly connectionRevision: `sha256:${string}`;
    readonly capsuleId: string;
    readonly planRunId: string;
    readonly confirmedGeneration: number;
  };
  /**
   * Private: the operator-designated delegate app (Takos) whose own token
   * created this plan for its user (TASK-0118 P9.1-b). Copied to the Capsule.
   */
  readonly delegateCapsuleId?: string;
  /** SHA-256 digest of the caller's Idempotency-Key; raw key is never stored. */
  readonly idempotencyKeyHash: string;
  /** Original management admission; absent only on retained legacy rows. */
  readonly workspaceManagementAuthority?: WorkspaceManagementAuthority;
  /** Private Capsule execution-authority fence for revision coordination. */
  readonly capsuleExecutionAuthorityEpoch?: number;
  /**
   * Legacy private reviewed values. Records written before transient inputs
   * may still carry them; new records never do, and every terminal transition
   * scrubs them.
   */
  readonly initialVariables?: Readonly<Record<string, JsonValue>>;
  /**
   * Names (never values) of variables supplied in the request that started
   * atomic initial creation. While set, a reconcile without those values must
   * adopt an already committed Capsule or pause for resubmission instead of
   * creating authority without them.
   */
  readonly transientVariableNames?: readonly string[];
  /**
   * Set when a confirming request started atomic initial creation, with or
   * without variables. From then on a Capsule may exist: the attempt adopts
   * it by its deterministic id before any create, never expires, and accepts
   * only a resubmission until a definitive pre-commit failure proves no
   * Capsule was created.
   */
  readonly creationAttempted?: true;
  /** Set only when this attempt itself turned on polling for its Source. */
  readonly sourcePollingEnabledByAttempt?: true;
  /** Automatic bindings frozen at confirmation. Absent on older attempts. */
  readonly autoSelectedProviderBindings?: readonly GitInstallPlanProviderBindingRequest[];
  /** Implicit choices frozen at confirmation, including `later` with no provider. */
  readonly autoSelectedInterfaceKeys?: readonly string[];
  /** The specific first Plan acknowledged the handoff. Never permission to create or apply a Run. */
  readonly backgroundPlanAccepted?: true;
  /** Private attempt facts; projected only through `userAction`. */
  readonly attemptFacts?: GitInstallAttemptFacts;
  /** Private create-only configuration retained until atomic initial creation. */
  readonly initialConfiguration?: GitInstallPlanInitialConfiguration;
  /** Private digest pin for the exact config returned by install preflight. */
  readonly preflightInstallConfigDigest?: string;
}

export type GitInstallPlanScope = Pick<
  StoredGitInstallPlan,
  "workspaceId" | "actorSubject" | "idempotencyKeyHash"
>;

export interface ClaimedGitInstallPlan {
  readonly plan: StoredGitInstallPlan;
  readonly leaseToken: string;
  readonly leaseExpiresAt: string;
}

export type CreateGitInstallPlanResult =
  | { readonly status: "created"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "replayed"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "conflict"; readonly plan: StoredGitInstallPlan };

export type ClaimGitInstallPlanResult =
  | { readonly status: "claimed"; readonly claim: ClaimedGitInstallPlan }
  | { readonly status: "busy" | "conflict"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "not_found" };

export type CompleteGitInstallPlanResult =
  | { readonly status: "completed"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "conflict"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "not_found" };

/** Private settlement of an admitted coordinator that was never claimed. */
export interface FailUnclaimedGitInstallPlanInput {
  readonly id: string;
  readonly expectedWorkspaceManagement: FreezeWorkspaceManagementExpectation;
  readonly completedAt: string;
}

export function assertGitInstallPlanDrainFailureInput(
  input: FailUnclaimedGitInstallPlanInput,
): void {
  if (!input || typeof input !== "object" ||
    typeof input.id !== "string" || input.id.trim() === "") {
    throw new TypeError("Git drain settlement requires one existing plan ID");
  }
  assertWorkspaceFreezeExpectation(input.expectedWorkspaceManagement);
  if (typeof input.completedAt !== "string" ||
    !Number.isFinite(Date.parse(input.completedAt)) ||
    new Date(input.completedAt).toISOString() !== input.completedAt) {
    throw new TypeError("Git drain settlement requires an ISO UTC completion time");
  }
}

/** The caller also fences its physical row, lease columns and Workspace. */
export function gitInstallPlanForDrainFailure(
  plan: StoredGitInstallPlan,
  input: FailUnclaimedGitInstallPlanInput,
): StoredGitInstallPlan | undefined {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return undefined;
  const expected = input.expectedWorkspaceManagement;
  const original = plan.workspaceManagementAuthority;
  const operation = plan.operation === undefined ? "install" : plan.operation;
  // Normal creation has only these two initial states. Later phases require a
  // claim, even when a corrupt row still says generation zero.
  const initialPhase = plan.phase === "syncing_source"
    ? plan.preflight === undefined
    : plan.phase === "creating_capsule" && operation === "install" &&
      plan.preflight !== null && typeof plan.preflight === "object" &&
      !Array.isArray(plan.preflight);
  if (plan.id !== input.id || plan.workspaceId !== expected.workspaceId ||
    (operation !== "install" && operation !== "revision") ||
    plan.generation !== 0 || !initialPhase ||
    plan.completedAt !== undefined || plan.diagnostic !== undefined ||
    plan.sourceSyncRunId !== undefined || plan.planRunId !== undefined ||
    plan.compatibilityRequestDigest !== undefined ||
    !original || typeof original !== "object" || Array.isArray(original) ||
    original.workspaceId !== plan.workspaceId ||
    original.managementState !== "active" ||
    !Number.isSafeInteger(original.managementEpoch) || original.managementEpoch < 1 ||
    original.managementEpoch >= expected.managementEpoch) return undefined;
  if ([plan.actorSubject, plan.idempotencyKeyHash, plan.requestDigest].some(
    (value) => typeof value !== "string" || value.trim() === "",
  )) return undefined;
  const completedAt = Date.parse(input.completedAt);
  if (typeof plan.createdAt !== "string" ||
    !Number.isFinite(Date.parse(plan.createdAt)) ||
    new Date(plan.createdAt).toISOString() !== plan.createdAt ||
    plan.updatedAt !== plan.createdAt ||
    completedAt < Date.parse(plan.createdAt)) return undefined;
  // Existing request/configuration/provenance are retained, not recreated or
  // recaptured under the stopped Workspace's current epoch.
  const { initialVariables: _initialVariables, ...retained } = plan;
  return {
    ...retained,
    phase: "failed",
    diagnostic: {
      code: "workspace_management_draining",
      message: "Workspace management stopped before this install plan was claimed.",
    },
    updatedAt: input.completedAt,
    completedAt: input.completedAt,
  };
}

export type TransitionGitInstallPlanResult =
  | { readonly status: "updated"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "busy" | "conflict"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "not_found" };

/**
 * CAS transition of an unleased plan. `lease` acquires the reconcile lease in
 * the same write; `expectedWorkspaceManagementAuthority` fences the write on
 * the original active admission (required for any transition that can lead
 * to new canonical work). A terminal transition such as discard omits it.
 */
export interface TransitionGitInstallPlanInput {
  readonly id: string;
  readonly expectedGeneration: number;
  readonly expectedPhase: GitInstallPlanPhase;
  readonly plan: StoredGitInstallPlan;
  readonly at: string;
  readonly lease?: { readonly token: string; readonly expiresAt: string };
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
}

/**
 * At least one of `workspaceId` and `actorSubject` is required. Without a
 * Workspace the listing is the actor's own open attempts across every
 * internal namespace (the account-level `GET /api/v1/install-plans?open=1`).
 */
export type ListOpenGitInstallAttemptsInput = (
  | {
    readonly workspaceId: string;
    /** Absent lists every actor's open attempts (private cleanup checks). */
    readonly actorSubject?: string;
    readonly limit: number;
  }
  | {
    readonly workspaceId?: undefined;
    readonly actorSubject: string;
    readonly limit: number;
  }
) & {
  /** Opt-in owner recovery: failed install rows before any Capsule exists. */
  readonly includeFailed?: true;
  /** Exclusive keyset in the existing updatedAt-desc, id-asc order. */
  readonly after?: { readonly updatedAt: string; readonly id: string };
};

/** Rejects an unbounded listing that names neither a Workspace nor an actor. */
export function assertListOpenGitInstallAttemptsScope(
  input: ListOpenGitInstallAttemptsInput,
): void {
  if (
    (input.workspaceId === undefined || input.workspaceId === "") &&
    (input.actorSubject === undefined || input.actorSubject === "")
  ) {
    throw new TypeError("listOpenAttempts requires a workspaceId or an actorSubject");
  }
}

export function assertTransitionGitInstallPlanInput(
  current: StoredGitInstallPlan,
  input: TransitionGitInstallPlanInput,
): void {
  const next = input.plan;
  if (
    next.generation !== input.expectedGeneration + 1 ||
    next.id !== input.id ||
    typeof input.at !== "string" ||
    !Number.isFinite(Date.parse(input.at)) ||
    (input.lease !== undefined &&
      (typeof input.lease.token !== "string" || input.lease.token === "" ||
        typeof input.lease.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(input.lease.expiresAt))))
  ) {
    throw new TypeError("Git install plan transition input is invalid");
  }
  if (input.expectedWorkspaceManagementAuthority !== undefined) {
    assertWorkspaceManagementAuthorityInput(
      input.expectedWorkspaceManagementAuthority,
      current.workspaceId,
    );
  }
  if (next.workspaceManagementAuthority !== undefined) {
    assertWorkspaceManagementAuthorityInput(next.workspaceManagementAuthority, next.workspaceId);
  }
  if (customerInspectionRetryTransition(current, input)) return;
  if (current.phase === "failed" && next.phase !== "failed" && next.phase !== "discarded") {
    throw new TypeError("Git install plan immutable request scope changed");
  }
  // Answers may change the app name, module and connection selection; the
  // admission, actor, request identity and Git address never change.
  if (
    current.id !== next.id ||
    current.workspaceId !== next.workspaceId ||
    current.actorSubject !== next.actorSubject ||
    (current.backgroundPreparationCutoff === true && next.backgroundPreparationCutoff !== true) ||
    current.delegateCapsuleId !== next.delegateCapsuleId ||
    current.idempotencyKeyHash !== next.idempotencyKeyHash ||
    !sameWorkspaceManagementAuthority(
      current.workspaceManagementAuthority,
      next.workspaceManagementAuthority,
    ) ||
    current.capsuleExecutionAuthorityEpoch !== next.capsuleExecutionAuthorityEpoch ||
    current.preflightInstallConfigDigest !== next.preflightInstallConfigDigest ||
    current.requestDigest !== next.requestDigest ||
    current.createdBy !== next.createdBy ||
    current.createdAt !== next.createdAt ||
    (current.operation ?? "install") !== (next.operation ?? "install") ||
    current.mode !== next.mode ||
    canonicalJson(current.source) !== canonicalJson(next.source) ||
    canonicalJson(current.operatorExecutionReview) !== canonicalJson(next.operatorExecutionReview) ||
    canonicalJson(current.operatorRevisionApproval) !== canonicalJson(next.operatorRevisionApproval) ||
    !sameOrFirstOperatorPlanApplyApproval(current, next) ||
    current.customerApprovalRequired !== next.customerApprovalRequired ||
    canonicalJson(current.customerPreparationConsent) !== canonicalJson(next.customerPreparationConsent) ||
    canonicalJson(current.customerInspectionRetry) !== canonicalJson(next.customerInspectionRetry) ||
    !sameOrFirstCustomerPlanApplyConsent(current, next) ||
    current.capsule?.environment !== next.capsule?.environment ||
    canonicalJson(current.preflight) !== canonicalJson(next.preflight) ||
    canonicalJson(current.revision) !== canonicalJson(next.revision)
  ) {
    throw new TypeError("Git install plan immutable request scope changed");
  }
}

/** Only a fresh, same-actor customer inspection review may re-open a failed
 * pre-Capsule attempt. The caller proves the old Run, report and archive; this
 * store limits the durable transition and requires the original admission. */
function customerInspectionRetryTransition(
  current: StoredGitInstallPlan,
  input: TransitionGitInstallPlanInput,
): boolean {
  const next = input.plan;
  const prior = current.customerPreparationConsent;
  const updated = next.customerPreparationConsent;
  const marker = next.customerInspectionRetry;
  const previousMarker = current.customerInspectionRetry;
  const oldRevision = prior?.runnerPreferenceRevision;
  const newRevision = updated?.runnerPreferenceRevision;
  const originalRevision = previousMarker?.originalPreferenceRevision ?? oldRevision;
  if (input.expectedPhase !== "failed" || current.phase !== "failed" ||
    next.phase !== "compiling_install" || input.lease !== undefined ||
    input.expectedWorkspaceManagementAuthority === undefined ||
    input.expectedWorkspaceManagementAuthority.managementState !== "active" ||
    !sameWorkspaceManagementAuthority(current.workspaceManagementAuthority,
      input.expectedWorkspaceManagementAuthority) ||
    current.mode !== "attempt" || current.operation !== "install" ||
    current.runnerComputeProvider !== "customer" || current.customerApprovalRequired !== true ||
    current.delegateCapsuleId !== undefined || current.revision !== undefined ||
    current.operatorExecutionReview !== undefined || current.operatorPlanApplyApproval !== undefined ||
    current.operatorRevisionApproval !== undefined || current.backgroundPreparationCutoff !== undefined ||
    current.backgroundPlanAccepted !== undefined || current.preflight !== undefined ||
    current.initialConfiguration !== undefined || current.customerPlanApplyConsent !== undefined ||
    current.capsuleId !== undefined || current.planRunId !== undefined ||
    current.creationAttempted !== undefined || !current.sourceId ||
    current.sourceId !== deterministicInstallSourceId(current.id) || !current.sourceSnapshotId ||
    !current.sourceSyncRunId || !current.completedAt || !current.diagnostic ||
    (current.diagnostic.code !== "install_module_inspection_failed" &&
      current.diagnostic.code !== "generic_opentofu_compatibility_analysis_failed") ||
    !current.expiresAt || !(Date.parse(current.expiresAt) > Date.parse(input.at)) ||
    !prior || prior.phase !== "source_preparation" || !updated ||
    prior.actorAccountId !== current.actorSubject || current.createdBy !== current.actorSubject ||
    prior.workspaceId !== current.workspaceId || prior.runnerProfileId !== current.options.runnerProfileId ||
    typeof oldRevision !== "number" || !Number.isSafeInteger(oldRevision) || oldRevision < 1 ||
    typeof newRevision !== "number" || !Number.isSafeInteger(newRevision) || newRevision < oldRevision ||
    canonicalJson(updated) !== canonicalJson({ ...prior, runnerPreferenceRevision: newRevision }) ||
    !marker || !Number.isSafeInteger(marker.generation) || marker.generation !== next.generation ||
    !Number.isSafeInteger(marker.originalPreferenceRevision) ||
    marker.originalPreferenceRevision < 1 ||
    marker.originalPreferenceRevision !== originalRevision ||
    !/^ccr_[a-f0-9]{16}$/u.test(marker.previousRunId) ||
    !/^caprep_[a-f0-9]{16}$/u.test(marker.previousReportId) ||
    marker.previousRunId.slice(4) !== marker.previousReportId.slice(7) ||
    !/^sha256:[a-f0-9]{64}$/u.test(marker.archiveDigest) ||
    marker.previousRunId !== current.compatibilityCheckRunId ||
    marker.previousReportId !== current.compatibilityReportId ||
    !current.compatibilityRequestDigest ||
    current.compatibilityRequestDigest.slice(7, 23) !== marker.previousRunId.slice(4) ||
    !/^sha256:[a-f0-9]{64}$/u.test(current.compatibilityRequestDigest) ||
    (previousMarker !== undefined &&
      (!/^ccr_[a-f0-9]{16}$/u.test(previousMarker.previousRunId) ||
        !/^caprep_[a-f0-9]{16}$/u.test(previousMarker.previousReportId) ||
        previousMarker.previousRunId.slice(4) !== previousMarker.previousReportId.slice(7) ||
        !/^sha256:[a-f0-9]{64}$/u.test(previousMarker.archiveDigest) ||
        marker.archiveDigest !== previousMarker.archiveDigest ||
        marker.previousRunId === previousMarker.previousRunId ||
        marker.previousReportId === previousMarker.previousReportId ||
        !Number.isSafeInteger(previousMarker.generation) ||
        previousMarker.generation >= marker.generation))) return false;
  const {
    completedAt: _completedAt, diagnostic: _diagnostic,
    compatibilityCheckRunId: _compatibilityCheckRunId,
    compatibilityReportId: _compatibilityReportId,
    compatibilityRequestDigest: _compatibilityRequestDigest,
    ...retained
  } = current;
  return canonicalJson(next) === canonicalJson({
    ...retained, phase: "compiling_install", updatedAt: input.at,
    generation: current.generation + 1,
    customerPreparationConsent: updated, customerInspectionRetry: marker,
  });
}

/** Key-order independent JSON, because jsonb storage reorders object keys. */
function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>)
            .filter(([, entry]) => entry !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
        )
      : item
  );
}

/**
 * An idle attempt waiting for its actor holds no lease and no execution
 * authority, so it does not block Workspace management. Every advance out of
 * `awaiting_input` re-checks the original active admission atomically.
 */
export function gitInstallPlanPhaseBlocksWorkspaceManagement(
  phase: unknown,
): boolean {
  return !isTerminalGitInstallPlanPhase(phase) && phase !== "awaiting_input";
}

/** Pre-Capsule coordinator phases an unleased expired attempt may idle in. */
const EXPIRABLE_COORDINATOR_PHASES: ReadonlySet<string> = new Set([
  "syncing_source",
  "compiling_install",
  "analyzing_compatibility",
]);

/**
 * An unleased attempt past `expiresAt` before its Capsule exists can never
 * advance (reconcile refuses it and any claim re-checks the original
 * admission), so it stops blocking Workspace management instead of waiting
 * for its creator's discard. The SQL predicates encode the same rule with
 * ISO-8601 UTC string comparison against the database clock.
 */
export function isExpiredIdleGitInstallAttempt(
  plan: Pick<StoredGitInstallPlan, "mode" | "phase" | "expiresAt">,
  nowIso: string,
): boolean {
  return plan.mode === "attempt" &&
    EXPIRABLE_COORDINATOR_PHASES.has(plan.phase) &&
    typeof plan.expiresAt === "string" &&
    plan.expiresAt <= nowIso;
}

/** Attempts the actor may still resume (`reviewable` is filtered further). */
export function isOpenGitInstallAttemptPhase(phase: unknown): boolean {
  return phase !== "failed" && phase !== "discarded";
}

const UNFINISHED_NON_ATTEMPT_INSTALL_PHASES: ReadonlySet<string> = new Set([
  "syncing_source",
  "compiling_install",
  "analyzing_compatibility",
  "creating_capsule",
]);

/**
 * An install plan that is not an attempt and has not recorded its Capsule.
 * It is listed with the open attempts so its creator can see and discard it:
 * it never expires, and nothing else ends one that stopped making progress.
 * The SQL listings encode the same predicate.
 */
function isUnfinishedNonAttemptInstall(plan: StoredGitInstallPlan): boolean {
  return plan.mode !== "attempt" &&
    UNFINISHED_NON_ATTEMPT_INSTALL_PHASES.has(plan.phase) &&
    plan.capsuleId == null;
}

/** A coordinator row still preparing a Plan for one Capsule. */
export interface PreparingGitPlanCoordinator {
  readonly id: string;
  readonly operation: "install" | "revision";
  readonly phase: GitInstallPlanPhase;
  /** Who started it; only they answer an attempt that awaits input. */
  readonly actorSubject: string;
  readonly updatedAt: string;
}

/**
 * A revision coordinator that has not created its Plan Run after this long
 * has lost its client (the client's own deadline is two minutes): it no
 * longer holds the app as updating, a second revision is admitted, and the
 * app page offers to continue it.
 */
export const GIT_REVISION_PREPARATION_STALL_AFTER_MS = 10 * 60 * 1000;

/** Whether a preparing coordinator last moved at least the stall window ago. */
export function gitRevisionPreparationStalled(
  coordinator: Pick<PreparingGitPlanCoordinator, "updatedAt">,
  now: number,
): boolean {
  return now - Date.parse(coordinator.updatedAt) >= GIT_REVISION_PREPARATION_STALL_AFTER_MS;
}

/** The Capsule facts a preparing-coordinator lookup is pinned to. */
export interface PreparingCoordinatorCapsule {
  readonly id: string;
  readonly workspaceId: string;
  readonly currentStateGeneration: number;
  readonly installConfigId: string;
}

/**
 * The revision coordinator that holds this Capsule's version and
 * configuration changes, if any: still preparing its Plan, still moving (not
 * stalled), reconcilable, and pinned to the Capsule's current state
 * generation and InstallConfig. The app view, a second revision and configuration changes use
 * this one definition, so a row the app page no longer shows as updating
 * never blocks a change either.
 */
export async function activeGitRevisionPreparation(
  store: Pick<GitInstallPlanStore, "preparingCoordinatorForCapsule">,
  capsule: PreparingCoordinatorCapsule,
  now: number,
): Promise<PreparingGitPlanCoordinator | undefined> {
  const coordinator = await store.preparingCoordinatorForCapsule(
    capsule.id,
    capsule.workspaceId,
    {
      includeInstall: false,
      currentStateGeneration: capsule.currentStateGeneration,
      currentInstallConfigId: capsule.installConfigId,
    },
  );
  return coordinator?.operation === "revision" &&
      !gitRevisionPreparationStalled(coordinator, now)
    ? coordinator
    : undefined;
}

export interface GitInstallPlanStore {
  readonly durable: boolean;
  readRunnerPreference(actorSubject: string, workspaceId?: string): Promise<RunnerPreference>;
  saveRunnerPreference(input: {
    actorSubject: string;
    workspaceId?: string;
    expectedRevision: number;
    runnerProfileId: string | null;
  }): Promise<RunnerPreference | undefined>;
  supportsRunnerPreferences(): Promise<boolean>;
  create(
    plan: StoredGitInstallPlan,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<CreateGitInstallPlanResult>;
  get(id: string): Promise<StoredGitInstallPlan | undefined>;
  /** Observation only: an exact replay must not require new admission. */
  getByScope(scope: GitInstallPlanScope): Promise<StoredGitInstallPlan | undefined>;
  /** Read-only exact saved Plan link. Missing or ambiguous records have no hint. */
  revisionForPlanRun?(
    capsuleId: string,
    workspaceId: string,
    planRunId: string,
  ): Promise<StoredGitInstallPlan | undefined>;
  /**
   * The newest coordinator row still preparing a Plan for this Capsule: a
   * non-terminal row (not `failed`, `reviewable` or `discarded`) that has not
   * created its Plan Run yet. Once a Plan Run exists the Run itself says what
   * is happening, so a row a client never reconciled past `planning` does not
   * keep the Capsule busy. Rows written before management-authority
   * persistence (no authority, or JSON null) can never be reconciled again
   * and are not returned. A revision row counts only while its base is the
   * Capsule's current state generation and InstallConfig: once another change
   * was applied, or settings rebound the Capsule (which keeps the
   * generation), its reconcile fails on the moved base. Install rows count only with
   * `includeInstall` (a never-applied Capsule); an applied Capsule is never
   * held by an install row. Scoped to the Capsule's Workspace so the read
   * stays on its index.
   */
  preparingCoordinatorForCapsule(
    capsuleId: string,
    workspaceId: string,
    options: {
      readonly includeInstall: boolean;
      readonly currentStateGeneration: number;
      readonly currentInstallConfigId: string;
    },
  ): Promise<PreparingGitPlanCoordinator | undefined>;
  /**
   * Private Workspace-wide quiescence observation. A terminal plan is settled
   * only after both reconciliation lease columns have been cleared.
   */
  hasWorkspaceManagementBlockers(workspaceId: string): Promise<boolean>;
  /** Read-only protection for Source retirement candidate selection. */
  hasNonterminalPlanSourceReference(workspaceId: string, sourceId: string, expiredBefore: string): Promise<boolean>;
  /** No new reconcile lease or execution authority is granted by this command. */
  failUnclaimedDuringDrain(
    input: FailUnclaimedGitInstallPlanInput,
  ): Promise<CompleteGitInstallPlanResult>;
  claimReconcile(input: {
    readonly id: string;
    readonly expectedGeneration: number;
    readonly leaseToken: string;
    readonly claimedAt: string;
    readonly leaseExpiresAt: string;
    readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  }): Promise<ClaimGitInstallPlanResult>;
  completeReconcile(input: {
    readonly id: string;
    readonly expectedGeneration: number;
    readonly leaseToken: string;
    readonly plan: StoredGitInstallPlan;
  }): Promise<CompleteGitInstallPlanResult>;
  /** CAS write of an unleased plan (answers, continue claim, discard). */
  transitionUnleased(
    input: TransitionGitInstallPlanInput,
  ): Promise<TransitionGitInstallPlanResult>;
  /**
   * Newest-first attempt-mode install plans that are not failed/discarded and
   * whose reviewable Capsule was never applied, together with install plans
   * that are not attempts and have not recorded a Capsule yet (syncing the
   * Source through creating the Capsule), filtered before the limit.
   */
  listOpenAttempts(
    input: ListOpenGitInstallAttemptsInput,
  ): Promise<readonly StoredGitInstallPlan[]>;
}

export interface RunnerPreference {
  readonly revision: number;
  readonly runnerProfileId: string | null;
}

export function assertRunnerPreferenceInput(actorSubject: string, revision?: number, profileId?: string | null): void {
  if (typeof actorSubject !== "string" || actorSubject.trim() === "") throw new TypeError("Runner preference actor is invalid");
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) throw new TypeError("Runner preference revision is invalid");
  if (profileId !== undefined && profileId !== null && (typeof profileId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(profileId))) throw new TypeError("Runner profile ID is invalid");
}

export function runnerPreferenceScope(workspaceId?: string): string {
  if (workspaceId === undefined) return "account";
  if (typeof workspaceId !== "string" || workspaceId.trim() === "" || workspaceId.length > 256) throw new TypeError("Runner preference workspace is invalid");
  return `workspace:${workspaceId}`;
}

export function parseRunnerPreference(revision: unknown, runnerProfileId: unknown): RunnerPreference {
  const numericRevision = typeof revision === "number" ? revision : typeof revision === "string" && /^(0|[1-9][0-9]*)$/.test(revision) ? Number(revision) : NaN;
  if (!Number.isSafeInteger(numericRevision) || numericRevision < 1 ||
    (runnerProfileId !== null && (typeof runnerProfileId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(runnerProfileId)))) {
    throw new TypeError("Stored Runner preference is invalid");
  }
  return { revision: numericRevision, runnerProfileId: runnerProfileId as string | null };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

interface InMemoryEntry {
  plan: StoredGitInstallPlan;
  leaseToken?: string;
  leaseExpiresAt?: string;
}

/** Development/test realization with the same idempotency and CAS semantics. */
export class InMemoryGitInstallPlanStore implements GitInstallPlanStore {
  readonly durable = false;
  readonly #entries = new Map<string, InMemoryEntry>();
  readonly #runnerPreferences = new Map<string, RunnerPreference>();
  readonly #scopeIndex = new Map<string, string>();
  readonly #workspaceManagementValidator?: WorkspaceManagementAdmissionValidator;

  constructor(
    workspaceManagementValidator?: WorkspaceManagementAdmissionValidator,
  ) {
    this.#workspaceManagementValidator = workspaceManagementValidator;
  }

  async supportsRunnerPreferences(): Promise<boolean> { return true; }

  async readRunnerPreference(actorSubject: string, workspaceId?: string): Promise<RunnerPreference> {
    assertRunnerPreferenceInput(actorSubject);
    const key = `${actorSubject}\0${runnerPreferenceScope(workspaceId)}`;
    return clone(this.#runnerPreferences.get(key) ?? { revision: 0, runnerProfileId: null });
  }

  async saveRunnerPreference(input: { actorSubject: string; workspaceId?: string; expectedRevision: number; runnerProfileId: string | null }): Promise<RunnerPreference | undefined> {
    assertRunnerPreferenceInput(input.actorSubject, input.expectedRevision, input.runnerProfileId);
    const key = `${input.actorSubject}\0${runnerPreferenceScope(input.workspaceId)}`;
    const current = this.#runnerPreferences.get(key) ?? { revision: 0, runnerProfileId: null };
    if (current.revision !== input.expectedRevision || current.revision >= Number.MAX_SAFE_INTEGER) return undefined;
    const next = { revision: current.revision + 1, runnerProfileId: input.runnerProfileId };
    this.#runnerPreferences.set(key, next);
    return clone(next);
  }

  /** Whether this Git store shares the exact admission validator instance. */
  usesWorkspaceManagementAdmissionValidator(
    validator: WorkspaceManagementAdmissionValidator,
  ): boolean {
    return this.#workspaceManagementValidator === validator;
  }

  async create(
    plan: StoredGitInstallPlan,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<CreateGitInstallPlanResult> {
    if (plan.workspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(plan.workspaceManagementAuthority, plan.workspaceId);
    }
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        plan.workspaceId,
      );
    }
    const scope = scopeKey(plan);
    const existingId = this.#scopeIndex.get(scope);
    if (existingId) {
      const existing = this.#entries.get(existingId)!.plan;
      return {
        status:
          existing.requestDigest === plan.requestDigest
            ? "replayed"
            : "conflict",
        plan: clone(existing),
      };
    }
    if (this.#entries.has(plan.id)) {
      throw new Error("Git install plan id collision");
    }
    const authority = gitInstallPlanManagementAuthority(plan, expectedWorkspaceManagementAuthority);
    this.#assertNewAdmission(plan.workspaceId, authority);
    this.#entries.set(plan.id, { plan: clone(plan) });
    this.#scopeIndex.set(scope, plan.id);
    return { status: "created", plan: clone(plan) };
  }

  async get(id: string): Promise<StoredGitInstallPlan | undefined> {
    const entry = this.#entries.get(id);
    return entry ? clone(entry.plan) : undefined;
  }

  async getByScope(scope: GitInstallPlanScope): Promise<StoredGitInstallPlan | undefined> {
    const id = this.#scopeIndex.get(scopeKey(scope));
    return id === undefined ? undefined : await this.get(id);
  }

  revisionForPlanRun(capsuleId: string, workspaceId: string, planRunId: string): Promise<StoredGitInstallPlan | undefined> {
    const found: StoredGitInstallPlan[] = [];
    for (const { plan } of this.#entries.values()) {
      if (plan.workspaceId === workspaceId && plan.capsuleId === capsuleId &&
        plan.operation === "revision" && plan.planRunId === planRunId) {
        found.push(plan);
        if (found.length === 2) break;
      }
    }
    return Promise.resolve(found.length === 1 ? clone(found[0]!) : undefined);
  }

  preparingCoordinatorForCapsule(
    capsuleId: string,
    workspaceId: string,
    options: {
      readonly includeInstall: boolean;
      readonly currentStateGeneration: number;
      readonly currentInstallConfigId: string;
    },
  ): Promise<PreparingGitPlanCoordinator | undefined> {
    const candidates = Array.from(this.#entries.values())
      .map(({ plan }) => plan)
      .filter((plan) =>
        plan.workspaceId === workspaceId &&
        plan.capsuleId === capsuleId &&
        !isTerminalGitInstallPlanPhase(plan.phase) &&
        plan.planRunId === undefined &&
        // `!= null`: JSON null reads as absent, as in the SQL stores.
        plan.workspaceManagementAuthority != null &&
        (plan.operation === "revision"
          ? plan.revision?.base?.capsuleStateGeneration === options.currentStateGeneration &&
            plan.revision.base.installConfigId === options.currentInstallConfigId
          : options.includeInstall)
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    const newest = candidates[0];
    return Promise.resolve(
      newest
        ? {
            id: newest.id,
            operation: newest.operation === "revision" ? "revision" : "install",
            phase: newest.phase,
            actorSubject: newest.actorSubject,
            updatedAt: newest.updatedAt,
          }
        : undefined,
    );
  }

  hasWorkspaceManagementBlockersNow(workspaceId: string): boolean {
    for (const entry of this.#entries.values()) {
      if (entry.plan.workspaceId !== workspaceId) continue;
      const leased = entry.leaseToken !== undefined ||
        entry.leaseExpiresAt !== undefined;
      if (leased) return true;
      if (
        gitInstallPlanPhaseBlocksWorkspaceManagement(entry.plan.phase) &&
        !isExpiredIdleGitInstallAttempt(entry.plan, new Date().toISOString())
      ) {
        return true;
      }
    }
    return false;
  }

  async hasWorkspaceManagementBlockers(workspaceId: string): Promise<boolean> {
    return this.hasWorkspaceManagementBlockersNow(workspaceId);
  }

  async hasNonterminalPlanSourceReference(workspaceId: string, sourceId: string, expiredBefore: string): Promise<boolean> {
    for (const { plan } of this.#entries.values()) {
      if (plan.workspaceId === workspaceId && plan.sourceId === sourceId &&
        !isTerminalGitInstallPlanPhase(plan.phase) &&
        !(plan.expiresAt && plan.expiresAt <= expiredBefore)) return true;
    }
    return false;
  }

  async failUnclaimedDuringDrain(
    inputValue: FailUnclaimedGitInstallPlanInput,
  ): Promise<CompleteGitInstallPlanResult> {
    const input = clone(inputValue);
    assertGitInstallPlanDrainFailureInput(input);
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    const next = gitInstallPlanForDrainFailure(entry.plan, input);
    if (!next || entry.leaseToken !== undefined || entry.leaseExpiresAt !== undefined ||
      this.#workspaceManagementValidator?.isWorkspaceManagementDraining?.(
        input.expectedWorkspaceManagement,
      ) !== true) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    // There is no await between checking the co-located Workspace and writing
    // the existing entry. The command never acquires or clears a claim lease.
    entry.plan = clone(next);
    return { status: "completed", plan: clone(next) };
  }

  async claimReconcile(
    input: Parameters<GitInstallPlanStore["claimReconcile"]>[0],
  ): Promise<ClaimGitInstallPlanResult> {
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        entry.plan.workspaceId,
      );
    }
    if (entry.plan.generation !== input.expectedGeneration) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    if (!isReconcileableGitInstallPlanPhase(entry.plan.phase)) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    if (
      entry.leaseToken &&
      entry.leaseExpiresAt &&
      entry.leaseExpiresAt > input.claimedAt
    ) {
      return { status: "busy", plan: clone(entry.plan) };
    }
    this.#assertNewAdmission(
      entry.plan.workspaceId,
      gitInstallPlanManagementAuthority(entry.plan, input.expectedWorkspaceManagementAuthority),
    );
    entry.plan = {
      ...entry.plan,
      generation: entry.plan.generation + 1,
      updatedAt: input.claimedAt,
    };
    entry.leaseToken = input.leaseToken;
    entry.leaseExpiresAt = input.leaseExpiresAt;
    return {
      status: "claimed",
      claim: {
        plan: clone(entry.plan),
        leaseToken: input.leaseToken,
        leaseExpiresAt: input.leaseExpiresAt,
      },
    };
  }

  async completeReconcile(
    input: Parameters<GitInstallPlanStore["completeReconcile"]>[0],
  ): Promise<CompleteGitInstallPlanResult> {
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    if (
      entry.plan.generation !== input.expectedGeneration ||
      typeof entry.leaseToken !== "string" || entry.leaseToken.length === 0 ||
      entry.leaseToken !== input.leaseToken
    ) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    assertCompletionGeneration(input.expectedGeneration, input.plan);
    assertImmutableScope(entry.plan, input.plan);
    entry.plan = clone(input.plan);
    delete entry.leaseToken;
    delete entry.leaseExpiresAt;
    return { status: "completed", plan: clone(entry.plan) };
  }

  async transitionUnleased(
    inputValue: TransitionGitInstallPlanInput,
  ): Promise<TransitionGitInstallPlanResult> {
    const input = clone(inputValue);
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    assertTransitionGitInstallPlanInput(entry.plan, input);
    if (
      entry.plan.generation !== input.expectedGeneration ||
      entry.plan.phase !== input.expectedPhase
    ) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    if (entry.leaseExpiresAt !== undefined && entry.leaseExpiresAt > input.at) {
      return { status: "busy", plan: clone(entry.plan) };
    }
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      this.#assertNewAdmission(
        entry.plan.workspaceId,
        gitInstallPlanManagementAuthority(
          entry.plan,
          input.expectedWorkspaceManagementAuthority,
        ),
      );
    }
    entry.plan = clone(input.plan);
    if (input.lease) {
      entry.leaseToken = input.lease.token;
      entry.leaseExpiresAt = input.lease.expiresAt;
    } else {
      delete entry.leaseToken;
      delete entry.leaseExpiresAt;
    }
    return { status: "updated", plan: clone(entry.plan) };
  }

  async listOpenAttempts(
    input: ListOpenGitInstallAttemptsInput,
  ): Promise<readonly StoredGitInstallPlan[]> {
    assertListOpenGitInstallAttemptsScope(input);
    return Array.from(this.#entries.values())
      .map(({ plan }) => plan)
      .filter((plan) =>
        (input.workspaceId === undefined || plan.workspaceId === input.workspaceId) &&
        (input.actorSubject === undefined || plan.actorSubject === input.actorSubject) &&
        (plan.operation ?? "install") === "install" &&
        (input.after === undefined || plan.updatedAt < input.after.updatedAt ||
          (plan.updatedAt === input.after.updatedAt && plan.id > input.after.id)) &&
        ((input.includeFailed === true && plan.phase === "failed") ||
          (plan.mode === "attempt"
            ? isOpenGitInstallAttemptPhase(plan.phase) &&
              // A reviewable attempt stays open only while its Capsule was never
              // applied. Without a co-located Capsule reader the caller filters.
              (plan.phase !== "reviewable" || plan.capsuleId === undefined ||
                this.#workspaceManagementValidator?.isNeverAppliedCapsule?.(
                  plan.capsuleId,
                ) !== false)
            : isUnfinishedNonAttemptInstall(plan)))
      )
      .sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      )
      .slice(0, input.limit)
      .map((plan) => clone(plan));
  }

  #assertNewAdmission(
    workspaceId: string,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): void {
    if (
      this.#workspaceManagementValidator?.isWorkspaceManagementAdmissionAllowed(
        workspaceId,
        expectedWorkspaceManagementAuthority,
      ) !== true
    ) {
      throw new WorkspaceManagementAdmissionConflictError(workspaceId);
    }
  }
}

/** Terminal phases are clear only when no reconciliation lease is retained. */
export function isTerminalGitInstallPlanPhase(
  phase: unknown,
): phase is "reviewable" | "failed" | "discarded" {
  return phase === "reviewable" || phase === "failed" || phase === "discarded";
}

/** Only known nonterminal phases may be claimed for reconciliation. */
export function isReconcileableGitInstallPlanPhase(
  phase: unknown,
): boolean {
  return phase === "syncing_source" ||
    phase === "compiling_install" ||
    phase === "analyzing_compatibility" ||
    phase === "creating_capsule" ||
    phase === "planning";
}

export function publicGitInstallPlan(plan: StoredGitInstallPlan): GitInstallPlan {
  const {
    actorSubject: _actorSubject,
    backgroundPreparationCutoff: _backgroundPreparationCutoff,
    operatorExecutionReview: _operatorExecutionReview,
    operatorPlanApplyApproval: _operatorPlanApplyApproval,
    operatorRevisionApproval: _operatorRevisionApproval,
    customerPreparationConsent: _customerPreparationConsent,
    customerInspectionRetry: _customerInspectionRetry,
    customerPlanApplyConsent: _customerPlanApplyConsent,
    delegateCapsuleId: _delegateCapsuleId,
    idempotencyKeyHash: _idempotencyKeyHash,
    workspaceManagementAuthority: _workspaceManagementAuthority,
    capsuleExecutionAuthorityEpoch: _capsuleExecutionAuthorityEpoch,
    initialVariables: _initialVariables,
    initialConfiguration: _initialConfiguration,
    preflightInstallConfigDigest: _preflightInstallConfigDigest,
    transientVariableNames: _transientVariableNames,
    creationAttempted: _creationAttempted,
    sourcePollingEnabledByAttempt: _sourcePollingEnabledByAttempt,
    sourceCreatedByAttempt: _sourceCreatedByAttempt,
    autoSelectedProviderBindings: _autoSelectedProviderBindings,
    autoSelectedInterfaceKeys,
    backgroundPlanAccepted: _backgroundPlanAccepted,
    attemptFacts: _attemptFacts,
    ...publicPlan
  } = plan as StoredGitInstallPlan & { readonly sourceCreatedByAttempt?: boolean };
  return {
    ...publicPlan,
    // A revision's launch deadline and saved destination belong to its
    // private consent. The public expiry describes pending installs only.
    ...(plan.operation === "revision" && plan.customerPreparationConsent
      ? { options: {}, expiresAt: undefined }
      : {}),
    ...(autoSelectedInterfaceKeys !== undefined
      ? { implicitInterfaceKeys: autoSelectedInterfaceKeys }
      : {}),
  };
}

export function assertImmutableScope(
  current: StoredGitInstallPlan,
  next: StoredGitInstallPlan,
): void {
  if (next.workspaceManagementAuthority !== undefined) {
    assertWorkspaceManagementAuthorityInput(next.workspaceManagementAuthority, next.workspaceId);
  }
  if (
    current.id !== next.id ||
    current.workspaceId !== next.workspaceId ||
    current.actorSubject !== next.actorSubject ||
    (current.backgroundPreparationCutoff === true && next.backgroundPreparationCutoff !== true) ||
    current.delegateCapsuleId !== next.delegateCapsuleId ||
    current.idempotencyKeyHash !== next.idempotencyKeyHash ||
    !sameWorkspaceManagementAuthority(
      current.workspaceManagementAuthority,
      next.workspaceManagementAuthority,
    ) ||
    current.capsuleExecutionAuthorityEpoch !==
      next.capsuleExecutionAuthorityEpoch ||
    current.preflightInstallConfigDigest !==
      next.preflightInstallConfigDigest ||
    current.requestDigest !== next.requestDigest ||
    current.createdBy !== next.createdBy ||
    current.createdAt !== next.createdAt ||
    (current.operation ?? "install") !== (next.operation ?? "install") ||
    canonicalJson(current.source) !== canonicalJson(next.source) ||
    canonicalJson(current.capsule) !== canonicalJson(next.capsule) ||
    canonicalJson(current.options) !== canonicalJson(next.options) ||
    current.runnerComputeProvider !== next.runnerComputeProvider ||
    canonicalJson(current.operatorExecutionReview) !== canonicalJson(next.operatorExecutionReview) ||
    canonicalJson(current.operatorRevisionApproval) !== canonicalJson(next.operatorRevisionApproval) ||
    !sameOrFirstOperatorPlanApplyApproval(current, next) ||
    current.customerApprovalRequired !== next.customerApprovalRequired ||
    canonicalJson(current.customerPreparationConsent) !== canonicalJson(next.customerPreparationConsent) ||
    canonicalJson(current.customerInspectionRetry) !== canonicalJson(next.customerInspectionRetry) ||
    !sameOrFirstCustomerPlanApplyConsent(current, next) ||
    canonicalJson(current.preflight) !== canonicalJson(next.preflight) ||
    canonicalJson(current.revision) !== canonicalJson(next.revision) ||
    (current.preflight !== undefined &&
      (current.installConfigBaseId !== next.installConfigBaseId ||
        current.installConfigBaseDigest !== next.installConfigBaseDigest)) ||
    (current.operation === "revision" &&
      (current.expiresAt !== next.expiresAt ||
        current.sourceId !== next.sourceId ||
        current.capsuleId !== next.capsuleId ||
        current.installConfigId !== next.installConfigId ||
        current.installConfigBaseId !== next.installConfigBaseId ||
        current.installConfigBaseDigest !== next.installConfigBaseDigest ||
        current.installModulePath !== next.installModulePath))
  ) {
    throw new TypeError("Git install plan immutable request scope changed");
  }
}

function sameOrFirstOperatorPlanApplyApproval(
  current: StoredGitInstallPlan, next: StoredGitInstallPlan,
): boolean {
  const prior = current.operatorPlanApplyApproval;
  const candidate = next.operatorPlanApplyApproval;
  if (prior) return canonicalJson(prior) === canonicalJson(candidate);
  if (!candidate) return true;
  const preparation = current.operatorExecutionReview;
  return current.mode === "attempt" && current.phase === "awaiting_input" &&
    current.awaitingInput === "inputs" && next.phase === "creating_capsule" &&
    next.creationAttempted === true && next.generation === current.generation + 1 &&
    preparation !== undefined && candidate.scope === preparation.scope &&
    candidate.runnerProfileId === preparation.runnerProfileId &&
    candidate.runnerPreferenceRevision === preparation.runnerPreferenceRevision &&
    candidate.priceReviewId !== preparation.priceReviewId &&
    (!candidate.preparedCreate ||
      (!preparation.installBudget && !current.creationAttempted && !current.delegateCapsuleId &&
        !current.source.authConnectionId && !current.capsuleId && !current.planRunId &&
        current.sourceSnapshotId !== undefined && current.sourceSnapshotId === next.sourceSnapshotId &&
        current.source.ref === candidate.preparedCreate.scope.sourceCommit &&
        candidate.preparedCreate.scope.runnerProfileId === candidate.runnerProfileId &&
        candidate.preparedCreate.installSource.ref === current.source.ref &&
        candidate.preparedCreate.installSource.url === current.source.url &&
        candidate.preparedCreate.installSource.path === current.source.path &&
        candidate.preparedCreate.installSource.modulePath === current.installModulePath &&
        !next.transientVariableNames?.length && /^pcr_[0-9a-f]{64}$/u.test(candidate.preparedCreate.reviewId))) &&
    candidate.capsuleId === deterministicInitialCapsuleId(current.id) &&
    candidate.planRunId === deterministicPlanRunId(current.id) &&
    candidate.confirmedGeneration === current.generation;
}

/** Only a new Plan/Apply decision can use the current selection of the
 * original destination. The preparation receipt stays bound to its own
 * revision, including when an installer returns from settings. */
export function matchesCustomerInstallPreference(
  plan: StoredGitInstallPlan, revision: number | undefined,
): boolean {
  const preparation = plan.customerPreparationConsent;
  const original = preparation?.runnerPreferenceRevision;
  if (typeof original !== "number" || !Number.isSafeInteger(original) || original < 1 ||
    typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < original) return false;
  if (revision === original) return true;
  return plan.mode === "attempt" && plan.operation === "install" &&
    plan.runnerComputeProvider === "customer" && plan.customerApprovalRequired === true &&
    !plan.delegateCapsuleId && !plan.revision && !plan.preflight &&
    !plan.operatorExecutionReview && !plan.operatorPlanApplyApproval && !plan.operatorRevisionApproval &&
    plan.createdBy === plan.actorSubject && preparation?.actorAccountId === plan.actorSubject &&
    preparation.phase === "source_preparation" && preparation.workspaceId === plan.workspaceId &&
    preparation.runnerProfileId === plan.options.runnerProfileId &&
    plan.sourceId === deterministicInstallSourceId(plan.id) && Boolean(plan.sourceSnapshotId);
}

function sameOrFirstCustomerPlanApplyConsent(
  current: StoredGitInstallPlan, next: StoredGitInstallPlan,
): boolean {
  const prior = current.customerPlanApplyConsent;
  const candidate = next.customerPlanApplyConsent;
  if (prior) return canonicalJson(prior) === canonicalJson(candidate);
  if (!candidate) return true;
  const preparation = current.customerPreparationConsent;
  return current.mode === "attempt" && current.phase === "awaiting_input" &&
    current.awaitingInput === "inputs" && next.phase === "creating_capsule" &&
    next.creationAttempted === true && next.generation === current.generation + 1 &&
    preparation?.phase === "source_preparation" && candidate.phase === "plan_apply" &&
    candidate.scope === preparation.scope &&
    candidate.preferenceScope === preparation.preferenceScope &&
    candidate.actorAccountId === preparation.actorAccountId &&
    candidate.workspaceId === preparation.workspaceId &&
    candidate.runnerProfileId === preparation.runnerProfileId &&
    matchesCustomerInstallPreference(current, candidate.runnerPreferenceRevision) &&
    (candidate.runnerPreferenceRevision === preparation.runnerPreferenceRevision ||
      (!current.creationAttempted && !current.capsuleId && !current.planRunId &&
        current.sourceId === next.sourceId && current.sourceSnapshotId === next.sourceSnapshotId &&
        current.sourceSyncRunId === next.sourceSyncRunId && current.installModulePath === next.installModulePath &&
        current.compatibilityCheckRunId === next.compatibilityCheckRunId &&
        current.compatibilityReportId === next.compatibilityReportId)) &&
    candidate.registrationId === preparation.registrationId &&
    candidate.registrationRevision === preparation.registrationRevision &&
    candidate.connectionId === preparation.connectionId &&
    candidate.connectionRevision === preparation.connectionRevision &&
    candidate.capsuleId === deterministicInitialCapsuleId(current.id) &&
    candidate.planRunId === deterministicPlanRunId(current.id) &&
    candidate.confirmedGeneration === current.generation;
}

/** A caller may confirm the durable admission, never replace or recapture it. */
export function gitInstallPlanManagementAuthority(
  plan: StoredGitInstallPlan,
  expected?: WorkspaceManagementAuthority,
): WorkspaceManagementAuthority {
  const authority = plan.workspaceManagementAuthority;
  if (authority === undefined) {
    throw new WorkspaceManagementAdmissionConflictError(plan.workspaceId);
  }
  assertWorkspaceManagementAuthorityInput(authority, plan.workspaceId);
  if (expected !== undefined) {
    assertWorkspaceManagementAuthorityInput(expected, plan.workspaceId);
    if (!sameWorkspaceManagementAuthority(authority, expected)) {
      throw new WorkspaceManagementAdmissionConflictError(plan.workspaceId);
    }
  }
  return authority;
}

function sameWorkspaceManagementAuthority(
  left: WorkspaceManagementAuthority | undefined,
  right: WorkspaceManagementAuthority | undefined,
): boolean {
  return left?.workspaceId === right?.workspaceId &&
    left?.managementState === right?.managementState &&
    left?.managementEpoch === right?.managementEpoch;
}

export function assertCompletionGeneration(
  expectedGeneration: number,
  plan: StoredGitInstallPlan,
): void {
  if (plan.generation !== expectedGeneration) {
    throw new TypeError("Git install plan completion generation changed");
  }
}

function scopeKey(plan: GitInstallPlanScope): string {
  return `${plan.workspaceId}\0${plan.actorSubject}\0${plan.idempotencyKeyHash}`;
}
