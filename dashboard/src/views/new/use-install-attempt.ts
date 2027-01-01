/**
 * The install page's one attempt (TASK-0115): a thin client of the
 * install-plan coordinator behind one install screen.
 *
 * The page asks the coordinator, follows the `userAction` it returns and
 * answers with PATCH. Nothing here decides compatibility, modules or
 * connections. Reading the attempt named by the URL is a GET only; the
 * coordinator is advanced (reconcile) only after the person starts or
 * continues in this page view.
 *
 * An explicit Install may hand the first Plan to the service. Once accepted,
 * the browser only observes it. A change needing a decision stays in review.
 * A server without handoff support keeps the in-page Plan and Apply flow.
 *
 * Setting values are sent only inside a confirming answer. The authenticated
 * tab may restore explicitly editable, non-sensitive draft text on Back.
 * Secrets, connection suggestions and click authorization never travel with it.
 */
import { createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import { isCanonicalRepositoryDirectoryPath } from "takosumi-contract";
import type {
  CreateGitInstallAttemptRequest,
  GitInstallPlan,
  GitInstallPlanConnectionRequirement,
  GitInstallPlanInterfaceChoice,
  GitInstallPlanInterfaceLinkRequest,
  GitInstallPlanInterfaceRequirement,
  GitInstallPlanProviderBindingRequest,
  GitInstallPlanResponse,
  GitInstallPlanReviewSummary,
  GitInstallPlanUserAction,
  PatchGitInstallPlanRequest,
} from "takosumi-contract";
import {
  ControlApiError,
  isMissingControlRoute,
  resetAppOwnershipCache,
} from "../../lib/control-api-core.ts";
import {
  gitPlanReconcileDelayMs,
  isImmutableSourceRevision,
} from "../../lib/control-api-install.ts";
// Mocked in tests/dashboard/fixtures/install-attempt-controller.ts via the
// side-effect-free control-api.ts barrel (tree-shaken by Vite to core/install/connections).
import {
  answerGitInstallAttempt,
  appOwnershipAvailable,
  createGitInstallAttempt,
  discardGitInstallAttempt,
  getGitInstallPlan,
  legacyInstallWorkspaceId,
  listConnections,
  reconcileGitInstallPlan,
  resolveStableSourceTag,
} from "../../lib/control-api.ts";
import { STARTED_CHECK_FOLLOW_LIMIT_MS } from "../../lib/git-plan-reconcile.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import {
  rememberInstallActivity, forgetInstallActivity, rememberInstallRepository, type InstallRepositories,
} from "../../lib/install-activity.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import { t } from "../../i18n/index.ts";
import { readInstallRunnerSettings } from "../../lib/control-api-install-profiles.ts";
import { currentCustomerRunnerConsent, executionReviewProblemKey, installExecutionDecision } from "./install-destination.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import {
  installRestartReceiptKey,
  installStartReceiptKey,
  readInstallStartReceipt,
  releaseInstallStartReceipt,
  retainInstallStartReceipt,
  type ResolvedStoreVersion,
} from "./install-start-receipt.ts";
import {
  appNameValue,
  attemptBelongsHere,
  attemptPastInputs,
  planIncludedInInstall,
  canHandOffInstall,
  preparedCreateReview,
  attemptCreateRequest,
  attemptProblemKey,
  awaitingResubmission,
  bindingsWith,
  canAdvance,
  connectionKey,
  connectionSettingChoices,
  cloudflarePublicUrlDraft,
  isCloudflarePublicUrl,
  currentConnectionSetting,
  interfaceLinksWith,
  continueVariables,
  deriveInstallView,
  INSTALL_SCREEN_STAGES,
  overridesForBindings,
  overridesForInterfaceLinks,
  prepareReplanRequest,
  progressSignature,
  restartRequest,
  reviewSummarySheet,
  retainedBindings,
  retainedInterfaceLinks,
  sameBindings,
  sameInterfaceLinks,
  sheetVariables,
  withConnectionOverrides,
  withInterfaceOverrides,
  type ConnectionOverrides,
  type ConnectionSettingChoice,
  type ConnectionSettingOrigin,
  type InterfaceOverrides,
  type InstallCandidate,
  type InstallView,
  type VariableDrafts,
} from "./install-attempt.ts";

type ProvideInputs = Extract<GitInstallPlanUserAction, { kind: "provide_inputs" }>;

/** Only stable, user-visible selection and immutable preparation identity. */
function samePreparedCreateScope(before: GitInstallPlanResponse, after: GitInstallPlanResponse): boolean {
  if (before.userAction.kind !== "provide_inputs" || after.userAction.kind !== "provide_inputs") return false;
  const oldPlan = before.installPlan;
  const newPlan = after.installPlan;
  const oldSource = oldPlan.source;
  const newSource = newPlan.source;
  const oldName = before.userAction.name;
  const newName = after.userAction.name;
  const oldRows = before.userAction.connections;
  const newRows = after.userAction.connections;
  return oldPlan.workspaceId === newPlan.workspaceId && oldPlan.createdBy === newPlan.createdBy &&
    oldPlan.sourceSnapshotId === newPlan.sourceSnapshotId && oldPlan.sourceId === newPlan.sourceId &&
    oldPlan.installModulePath === newPlan.installModulePath &&
    oldPlan.compatibilityRequestDigest === newPlan.compatibilityRequestDigest &&
    oldPlan.installConfigBaseDigest === newPlan.installConfigBaseDigest &&
    oldSource.name === newSource.name && oldSource.url === newSource.url &&
    oldSource.ref === newSource.ref && oldSource.path === newSource.path &&
    oldSource.authConnectionId === newSource.authConnectionId &&
    oldPlan.capsule.name === newPlan.capsule.name && oldPlan.capsule.environment === newPlan.capsule.environment &&
    oldPlan.options.modulePath === newPlan.options.modulePath &&
    sameBindings(oldPlan.options.providerBindings ?? [], newPlan.options.providerBindings ?? []) &&
    before.userAction.modulePath === after.userAction.modulePath &&
    oldName.current === newName.current && oldName.proposed === newName.proposed &&
    oldName.conflict === newName.conflict &&
    oldRows.length === newRows.length && oldRows.every((oldRow) => {
      const next = newRows.find((row) => connectionKey(row) === connectionKey(oldRow));
      const oldSelected = oldRow.candidates.find((candidate) => candidate.id === oldRow.selectedConnectionId);
      const newSelected = next?.candidates.find((candidate) => candidate.id === next.selectedConnectionId);
      return next?.selectedConnectionId === oldRow.selectedConnectionId &&
        oldSelected?.status === "verified" && newSelected?.status === "verified" &&
        oldSelected.displayName === newSelected.displayName && oldSelected.scope === newSelected.scope;
    });
}

/**
 * Move straight to the next distinct command after an acknowledged checkpoint.
 * A queued sync, a poll of the same step or a retry still uses normal backoff.
 * The generation alone changes on every claim and is never progress here.
 */
function nextInstallCommandIsReady(
  before: GitInstallPlanResponse,
  after: GitInstallPlanResponse,
): boolean {
  const from = before.installPlan;
  const to = after.installPlan;
  if (before.userAction.kind !== "wait" || after.userAction.kind !== "wait" ||
    from.id !== to.id || to.generation <= from.generation || to.diagnostic) return false;
  switch (from.phase) {
    case "syncing_source":
      return to.phase === "compiling_install" ||
        (to.phase === from.phase && !from.sourceId && !!to.sourceId && !to.sourceSyncRunId);
    case "compiling_install":
      return to.phase === "analyzing_compatibility" || to.phase === "creating_capsule";
    case "analyzing_compatibility":
      return to.phase === "creating_capsule";
    case "creating_capsule":
      return to.phase === "planning";
    default:
      return false;
  }
}

/** Delay bounds for polls and retries; see gitPlanReconcileDelayMs. */
const RECONCILE_FLOOR_MS = 250;
const RECONCILE_CEILING_MS = 3_000;
/** Two minutes without visible progress: stop following and offer Continue. */
const STALL_LIMIT_MS = 120_000;
/** A hard bound on reconcile commands per following session. */
const MAX_FOLLOW_ROUNDS = 240;
/** The same bounds while a started compatibility check runs on its own. */
const MAX_CHECK_FOLLOW_ROUNDS = 1_000;
/** Consecutive failed or retryable reconciles before the page stops and says so. */
const MAX_RECONCILE_FAILURES = 3;
/**
 * How long a discard waits out a reconcile lease (a command the page let go
 * of may still be running on the server) before it says so: about fifteen
 * seconds in all, growing between tries. The server lease itself is longer.
 */
const DISCARD_LEASE_WAITS_MS = [1_000, 2_000, 3_000, 4_000, 5_000] as const;

/**
 * How long edits must rest before the sheet is confirmed on its own, or an
 * out-of-date Plan is prepared again.
 */
const SETTLE_MS = 900;

export type InstallMutation =
  | "start"
  | "answer"
  | "continue"
  | "discard"
  | "restart"
  | "replan";

/** How the page spends time between reconcile commands (replaceable in tests). */
export interface InstallAttemptPacing {
  readonly wait?: (milliseconds: number) => Promise<void>;
  readonly now?: () => number;
}

/** A failed request whose outcome the server may still have committed. */
function outcomeUnknown(cause: unknown): boolean {
  return !(cause instanceof ControlApiError) || cause.status === 0 || cause.status >= 500;
}

function errorCode(cause: unknown): string | undefined {
  return cause instanceof ControlApiError ? cause.code : undefined;
}

function reconcileBusyWaitMs(cause: unknown): number | undefined {
  if (!(cause instanceof ControlApiError) || cause.status !== 409 ||
    cause.code !== "reconcile_in_progress") return undefined;
  const hint = (cause.details as { readonly retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  return typeof hint === "number" && Number.isSafeInteger(hint) && hint > 0
    ? Math.min(hint, STALL_LIMIT_MS)
    : RECONCILE_CEILING_MS;
}

function isAbort(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "AbortError";
}

/** The server is still running a command for this attempt after the bounded wait. */
class InstallAttemptStillProcessingError extends Error {
  constructor() {
    super("The install attempt is still being processed");
    this.name = "InstallAttemptStillProcessingError";
  }
}

/** A fresh account has no legacy route when stable resolution is unavailable. */
class SourceRefRequiredError extends Error {
  constructor() {
    super("Stable source resolution is unavailable for this account");
    this.name = "SourceRefRequiredError";
  }
}

async function resolveStoreVersion(workspaceId: string | undefined, url: string): Promise<ResolvedStoreVersion> {
  try {
    const resolved = await resolveStableSourceTag(workspaceId, url);
    if (!isImmutableSourceRevision(resolved.commit)) {
      throw new ControlApiError(
        502,
        "invalid_stable_source_tag_response",
        "Stable source tag resolution did not return an immutable commit.",
      );
    }
    return resolved;
  } catch (cause) {
    if (!workspaceId && isMissingControlRoute(cause)) {
      throw new SourceRefRequiredError();
    }
    throw cause;
  }
}

/**
 * Discard one attempt. A newer generation (it moved on while the person
 * decided) is read again; a reconcile lease still held by an abandoned
 * command is waited out for a bounded time, after which the person is told
 * it is still processing. An unknown outcome is checked by GET only.
 */
async function discardInstallAttempt(
  plan: GitInstallPlan,
  pause: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  isCurrent: () => boolean = () => true,
  approvedGeneration?: number,
): Promise<GitInstallPlanResponse | undefined> {
  // An approved replacement applies only to the generation the user saw.
  // Only an ordinary cancellation can follow a newer coordinator response.
  if (approvedGeneration !== undefined && approvedGeneration !== plan.generation) {
    throw new ControlApiError(409, "install_plan_generation_conflict", "Install changed before replacement.");
  }
  const scope = { isCurrent };
  let expected = plan.generation;
  const confirmedDiscard = (reply: GitInstallPlanResponse | undefined) => {
    const saved = reply?.installPlan;
    // Invalidation explains why the prior attempt cannot advance; the
    // stored terminal phase establishes that discarding it succeeded.
    return saved?.phase === "discarded" && saved.id === plan.id &&
      saved.createdBy === plan.createdBy && saved.workspaceId === plan.workspaceId &&
      saved.mode === plan.mode && saved.operation === plan.operation &&
      Number.isSafeInteger(saved.generation) && saved.generation > expected ? reply : undefined;
  };
  let leaseWaits = 0;
  let conflicts = 0;
  while (isCurrent()) {
    try {
      const discarded = confirmedDiscard(await discardGitInstallAttempt(plan.id, expected, scope));
      if (discarded) return discarded;
      throw new ControlApiError(
        502,
        "discard_response_unconfirmed",
        "Discard response did not confirm the saved attempt",
        undefined,
        true,
      );
    } catch (cause) {
      if (!isCurrent()) return undefined;
      if (outcomeUnknown(cause)) {
        const saved = await getGitInstallPlan(plan.id, scope).catch(() => undefined);
        if (!isCurrent()) return undefined;
        const discarded = confirmedDiscard(saved);
        if (discarded) return discarded;
        throw cause;
      }
      const code = errorCode(cause);
      if (approvedGeneration !== undefined) throw cause;
      if (code === "reconcile_in_progress") {
        const waitMs = DISCARD_LEASE_WAITS_MS[leaseWaits];
        if (waitMs === undefined) throw new InstallAttemptStillProcessingError();
        leaseWaits += 1;
        await pause(waitMs);
      } else if (code !== "install_plan_generation_conflict" || ++conflicts > DISCARD_LEASE_WAITS_MS.length) {
        throw cause;
      }
      if (!isCurrent()) return undefined;
      const saved = await getGitInstallPlan(plan.id, scope);
      const discarded = confirmedDiscard(saved);
      if (discarded) return discarded;
      expected = saved.installPlan.generation;
    }
  }
  return undefined;
}

/** Localized words for a failed install request. */
export function installErrorMessage(cause: unknown): string {
  if (cause instanceof SourceRefRequiredError) {
    return t("installStore.error.sourceRefRequired");
  }
  if (cause instanceof InstallAttemptStillProcessingError) {
    return t("installStore.error.stillProcessing");
  }
  if (cause instanceof ControlApiError) {
    switch (cause.code) {
      case "paid_execution_review_required":
      case "paid_execution_review_changed":
      case "paid_plan_review_required":
      case "paid_install_budget_changed":
      case "paid_plan_review_changed":
      case "paid_plan_review_not_applicable":
      case "runner_preference_conflict":
        return t("installStore.executionReviewChanged");
      case "management_subscription_required":
        if (cause.status === 403 && !cause.isIndeterminate) return t("installStore.error.managementNeeded");
        break;
      case "management_authorization_unavailable":
        return t("installStore.error.managementUnavailable");
      case "install_plan_generation_conflict":
      case "reconcile_in_progress":
      case "install_plan_not_awaiting_input":
        return t("installStore.error.changed");
      case "install_attempt_invalid":
        return t(attemptProblemKey(cause.reason));
      case "install_inputs_incomplete":
        if (cause.reason === "interface_choice_required") return t("installStore.applyWait.interfaces");
        return cause.reason === "capsule_name_conflict"
          ? t("installStore.problem.nameTaken")
          : t("installStore.error.connectionsMissing");
      case "install_inputs_resubmission_only":
        return t("installStore.problem.resubmit");
      case "install_attempt_applied":
        return t("installStore.error.alreadyInstalled");
      case "install_attempt_discard_refused":
        return t("installStore.error.discardRefused");
      case "provider_binding_invalid":
        return t("installStore.problem.connection");
      case "interface_candidate_unavailable":
        return t("installStore.applyWait.interfaces");
      case "install_module_unavailable":
      case "install_module_required":
        return t("installStore.problem.module");
      default:
        if (
          cause.code === "invalid_request" &&
          cause.reason?.startsWith("install_variable_")
        ) {
          return t("installStore.error.settingsInvalid");
        }
    }
  }
  return friendlyError(cause, t).message;
}

export interface InstallAttemptOptions {
  readonly repositories?: InstallRepositories;
  readonly principalId: string;
  readonly accountId: string;
  /** A fresh GET may restore typing, never a confirmation or a click. */
  readonly restoreInputs?: (fresh: GitInstallPlanResponse) => VariableDrafts | undefined;
  /** The attempt the URL names, if any. */
  readonly attemptId: () => string | undefined;
  /** Put a new attempt's id into the URL. */
  readonly onStarted: (attemptId: string, plan: GitInstallPlan) => void;
  /** Take the attempt out of the URL; the page shows the same app again. */
  readonly onLeft: (plan: GitInstallPlan) => void;
  readonly pacing?: InstallAttemptPacing;
  /** How long edits rest before confirming or preparing again (tests shorten it). */
  readonly settleMs?: number;
  /**
   * The app comes from a Store listing (the page's own link says so), so an
   * emptied version means its newest release rather than the default branch.
   */
  readonly fromStore?: () => boolean;
  readonly storeRecoveryModule?: () => string | undefined;
}

export function useInstallAttempt(options: InstallAttemptOptions) {
  const [response, setResponse] = createSignal<GitInstallPlanResponse>();
  const [loading, setLoading] = createSignal(false);
  const [loadFailed, setLoadFailed] = createSignal(false);
  const [driving, setDriving] = createSignal(false);
  const [mutating, setMutating] = createSignal<InstallMutation>();
  const [paidReplacementPending, setPaidReplacementPending] = createSignal<
    { readonly kind: "replan" } | { readonly kind: "restart"; readonly scope: "original" | "module" | "billing" }
  >();
  const [customerReplacementPending, setCustomerReplacementPending] = createSignal<
    { readonly kind: "replan" } | { readonly kind: "restart"; readonly scope: "original" | "module" | "billing" }
  >();
  const [confirming, setConfirming] = createSignal(false);
  const [submitPending, setSubmitPending] = createSignal(false);
  const [submittingInstall, setSubmittingInstall] = createSignal(false);
  const [installDispatched, setInstallDispatched] = createSignal(false);
  const [backgroundReadFailed, setBackgroundReadFailed] = createSignal(false);
  const [backgroundRetrying, setBackgroundRetrying] = createSignal(false);
  const [backgroundRetry, setBackgroundRetry] = createSignal(0);
  /** A successful POST without a preparation receipt gets one read-only check. */
  const [backgroundReceiptUnconfirmedId, setBackgroundReceiptUnconfirmedId] = createSignal<string>();
  const pendingBackgroundId = createMemo(() => {
    const held = response();
    if (!held || held.invalidated || held.installPlan.phase === "discarded") return undefined;
    if (held?.backgroundInstall) {
      return held.backgroundInstall.stage === "preparing" ? held.installPlan.id : undefined;
    }
    return (held.backgroundPreparation && held.backgroundPreparation !== "paused") ||
      backgroundReceiptUnconfirmedId() === held.installPlan.id
      ? held.installPlan.id : undefined;
  });
  // Retain a billing action only for a definite refusal of this personal
  // install. A generic 403, a stale attempt and a Workspace-scoped start
  // must never offer the signed-in person's account as an alternative payer.
  const [issue, setError] = createSignal<string | { message: string; current: () => boolean }>();
  const error = () => {
    const value = issue();
    return typeof value === "string" ? value : value?.current() ? value.message : undefined;
  };
  const reviewManagement = () => {
    const value = issue();
    return typeof value === "object" && value.current();
  };
  const [drafts, setDrafts] = createSignal<VariableDrafts>({});
  const [nameDraft, setNameDraftSignal] = createSignal<string>();
  /** The name field has typing not yet left (Enter or blur). */
  const [nameEditing, setNameEditing] = createSignal(false);
  /** A version being typed, before it is left (Enter or blur). */
  const [versionDraft, setVersionDraftSignal] = createSignal<string>();
  /** Typed settings not yet left (Enter or blur); a choice counts at once. */
  const [settingsEditing, setSettingsEditing] = createSignal<ReadonlySet<string>>(new Set());
  // A pinned ref alone does not say that the person selected the Store default.
  const [acceptedLatest, setAcceptedLatest] = createSignal<{
    readonly attemptId: string;
    readonly version: ResolvedStoreVersion;
  }>();
  const resolvedVersion = createMemo(() => {
    const current = response()?.installPlan;
    const latest = acceptedLatest();
    return current && latest?.attemptId === current.id && latest.version.commit === current.source.ref
      ? latest.version
      : undefined;
  });
  const latestSelected = () => resolvedVersion() !== undefined;
  const [settingsChoices, setSettingsChoices] = createSignal<{
    readonly context: string; readonly choices: readonly ConnectionSettingChoice[];
  }>();
  const [settingsChoicesLoading, setSettingsChoicesLoading] = createSignal(false);
  let settingsRead = 0;
  const settingsContext = (): string | undefined => {
    const current = response();
    if (disposed || !current || current.userAction.kind !== "provide_inputs" || locked() ||
      current.installPlan.createdBy !== options.principalId || current.installPlan.id !== options.attemptId()) return undefined;
    return JSON.stringify([epoch, options.principalId, current.installPlan.id, current.installPlan.generation,
      current.installPlan.createdBy, current.installPlan.workspaceId,
      current.userAction.name.current,
      current.userAction.variables.map((field) => [field.name, field.publicEndpoint]),
      current.userAction.connections.map((row) => [connectionKey(row), row.selectedConnectionId ?? "",
        row.candidates.map((candidate) => [candidate.id, candidate.status])])]);
  };
  const connectionSettings = () => {
    const held = settingsChoices();
    const context = settingsContext();
    return held && context !== undefined && held.context === context ? held.choices : [];
  };
  const invalidatePublicUrls = () => setDrafts((held) => Object.fromEntries(Object.entries(held).map(([name, draft]) => [name,
    draft.publicEndpoint ? { ...draft, publicEndpoint: { ...draft.publicEndpoint, confirmed: false } } : draft])));
  const loadConnectionSettings = async () => {
    const current = response();
    const context = settingsContext();
    if (!context || current?.userAction.kind !== "provide_inputs") return;
    const read = ++settingsRead;
    setSettingsChoices(undefined);
    if (!awaitingResubmission(current.userAction)) invalidatePublicUrls();
    setSettingsChoicesLoading(true);
    const ids = [...new Set(current.userAction.connections.flatMap((row) =>
      row.candidates.some((candidate) => candidate.id === row.selectedConnectionId && candidate.status === "verified")
        ? [row.selectedConnectionId!] : []))];
    try {
      const rows = (ids.length ? await listConnections(current.installPlan.workspaceId).catch(() => []) : [])
        .filter((row) => ids.includes(row.id));
      if (!disposed && read === settingsRead && settingsContext() === context) {
        setSettingsChoices({ context, choices: connectionSettingChoices(current.userAction.connections,
          rows, current.installPlan.createdBy, current.installPlan.workspaceId) });
      }
    } finally {
      if (!disposed && read === settingsRead) setSettingsChoicesLoading(false);
    }
  };
  const applyConnectionSettings = (name: string, choice: ConnectionSettingChoice): boolean => {
    const current = response();
    if (locked() || current?.userAction.kind !== "provide_inputs" || awaitingResubmission(current.userAction) ||
      !connectionSettings().includes(choice)) return false;
    const variable = current.userAction.variables.find((field) => field.name === name);
    if (!variable || variable.type !== "json" || variable.sensitive || variable.defaultValue !== undefined || variable.derivedDefault) return false;
    const draft = drafts()[name];
    if (draft?.value && (!draft.connectionSetting || currentConnectionSetting(current.userAction.connections, draft.connectionSetting))) return false;
    setDraft(name, JSON.stringify(choice.value), { connectionSetting: {
      requirementKey: choice.requirementKey, connectionId: choice.connectionId,
    } });
    return true;
  };

  /** The last sheet the coordinator asked for, kept while it moves past it. */
  const [sheet, setSheet] = createSignal<ProvideInputs>();
  /** Committed choices on a GET-only reopen; never treated as live candidates. */
  const [reviewSummary, setReviewSummary] = createSignal<GitInstallPlanReviewSummary>();
  /** Connections chosen after the sheet went behind; the next attempt uses them. */
  const [overrides, setOverrides] = createSignal<ConnectionOverrides>({});
  /** Linked app edits made after the Plan, kept until the replacement receives them. */
  const [interfaceOverrides, setInterfaceOverrides] = createSignal<InterfaceOverrides>({});
  const [interfaceLinksToSend, setInterfaceLinksToSend] = createSignal<readonly GitInstallPlanInterfaceLinkRequest[]>();
  /** A failed answer waits for Continue or another choice, never an automatic retry. */
  const [interfaceSendBlocked, setInterfaceSendBlocked] = createSignal(false);
  /** A version typed for the next attempt (a version is read by a new attempt). */
  const [refDraft, setRefDraft] = createSignal<string>();
  /** Bumped by every edit the person makes. */
  const [editVersion, setEditVersion] = createSignal(0);
  /** The person acted in this page view; a complete sheet may be confirmed. */
  const [armed, setArmed] = createSignal(false);
  /**
   * In-memory only click-armed fast path: set ONLY when the user explicitly
   * clicks "Install" in this page view. Never persisted to URL or browser
   * storage so reloads and OAuth returns remain strictly read-only.
   */
  const [autoApplyArmed, setAutoApplyArmed] = createSignal(false);
  /** Attempt id created fresh in this browser session (never a reopened URL). */
  const [startedInSessionId, setStartedInSessionId] = createSignal<string>();
  /** True once the user manually edits an input on the sheet. */
  let hasManualEdit = false;
  // Ephemeral click intent for this visit only. The server must independently
  // authorize the fixed release, current connection and create-only changes.
  const [directInstallId, setDirectInstallId] = createSignal<string>();
  /** `editVersion` when this attempt's Plan was asked for. */
  const [planVersion, setPlanVersion] = createSignal<number>();
  /** The install is being prepared again until its new Plan (or the person) is needed. */
  const [replanning, setReplanning] = createSignal(false);
  /** An Apply started: the answers it applies can no longer change here. */
  const [answersLocked, setLocked] = createSignal(false);
  /** Pending saved-review reads hold edits without permanently locking a fresh Plan. */
  const [reviewHolds, setReviewHolds] = createSignal<ReadonlySet<symbol>>(new Set());
  const reviewHeld = () => reviewHolds().size > 0;
  const locked = () => answersLocked() || reviewHeld() || submittingInstall() || !!pendingBackgroundId();
  const holdReview = () => {
    const token = Symbol();
    setReviewHolds((held) => new Set([...held, token]));
    return () => setReviewHolds((held) => {
      if (!held.has(token)) return held;
      const next = new Set(held);
      next.delete(token);
      return next;
    });
  };
  /** Preparing again did not go through; Continue tries it again. */
  const [replanStalled, setReplanStalled] = createSignal(false);
  /**
   * The connections the person chose that the new attempt did not start
   * with (they changed them while its start was being sent again): its
   * sheet receives them before it is confirmed.
   */
  const [bindingsToSend, setBindingsToSend] =
    createSignal<readonly GitInstallPlanProviderBindingRequest[]>();
  const settleMs = options.settleMs ?? SETTLE_MS;
  /** The attempt and edit a confirmation was sent for on its own, never twice. */
  let autoSentFor: string | undefined;
  /** The edit the last preparation-again covered, never prepared twice. */
  let replannedVersion = -1;
  /**
   * `editVersion` when the earliest confirmation whose outcome is not known
   * yet was sent. A read that shows the attempt moved past its sheet adopts
   * it, so a confirmation whose answer was lost still dates its Plan.
   */
  let unconfirmedPlanVersion: number | undefined;
  /** `editVersion` when this page began following the attempt it holds. */
  let attemptBaseVersion = 0;
  /** The attempt preparing-again discarded before its replacement started. */
  let replanDiscarded: string | undefined;
  /**
   * The replacement whose start could not be confirmed: it is sent again
   * exactly as it was (and so with its idempotency key), never a new one
   * beside it that could leave the first behind.
   */
  let pendingReplan:
    | {
        readonly workspaceId?: string;
        readonly request: CreateGitInstallAttemptRequest;
        readonly name: string;
        readonly refText?: string;
        readonly latest?: ResolvedStoreVersion;
        readonly keepAutomaticConnections: boolean;
      }
    | undefined;

  const now = options.pacing?.now ?? (() => Date.now());
  const wait = options.pacing?.wait ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));

  let disposed = false;
  /** Only a page entered in an old Workspace context is bound to its selection. */
  let legacyWorkspaceContext: string | undefined;
  /** The old selector may be empty when the install discovers/creates its context. */
  let legacyWorkspaceSelection: string | undefined;
  /** Bumped whenever the attempt or workspace this page follows changes. */
  let epoch = 0;
  let driveRun: Promise<void> | undefined;
  let driveAbort: AbortController | undefined;
  let stopRequested = false;
  let wake: (() => void) | undefined;
  /** The sheet answer in flight, so Review can wait for it instead of failing. */
  let answerRun: Promise<GitInstallPlanResponse | undefined> | undefined;
  let answerAbort: AbortController | undefined;
  const waitForAnswerRun = async (): Promise<boolean> => {
    let ok = true;
    while (answerRun) {
      const current = answerRun;
      try {
        const result = await current;
        if (!result) ok = false;
      } catch {
        ok = false;
      }
    }
    return ok;
  };
  /** An unconfirmed start keeps its key and the release already sent to the server. */
  let pendingStart:
    | {
        readonly workspaceId?: string;
        readonly body: string;
        readonly key: string;
      readonly storageKey?: string;
        readonly latest?: ResolvedStoreVersion;
      }
    | undefined;

  /** Stop following now and abort any outstanding coordinator requests. */
  const halt = () => {
    stopRequested = true;
    driveAbort?.abort();
    answerAbort?.abort();
    wake?.();
  };

  onCleanup(() => {
    disposed = true;
    halt();
  });

  /** The URL names an attempt that has not been read (or refused) yet. */
  const awaitingLoad = () =>
    Boolean(options.attemptId()) && !response() && !loadFailed();

  /**
   * The Plan asked for no longer matches what the person chose: they changed
   * something after it was asked for, or chose another version.
   */
  const outdated = createMemo(() => {
    if (refDraft() !== undefined || (replanDiscarded !== undefined && replanStalled())) return true;
    const asked = planVersion();
    return asked !== undefined && editVersion() > asked &&
      attemptPastInputs(response()?.installPlan.phase);
  });

  /** A name, version or typed setting is still being typed in. */
  const editing = () =>
    nameEditing() || versionDraft() !== undefined || settingsEditing().size > 0;

  /** The typed app name is not one the API accepts (and differs from the current one). */
  const nameInvalid = () => {
    const typed = nameDraft()?.trim();
    const current = sheet()?.name.current ?? response()?.installPlan.capsule.name;
    return typed !== undefined && typed !== current && !appNameValue(typed);
  };

  const restartReceiptKey = (plan: GitInstallPlan, request = restartRequest(plan)) => installRestartReceiptKey(
    [options.principalId, options.accountId, legacyWorkspaceContext], plan.id, request,
  );

  /** Whether standard Cloudflare URL auto-resolution is still in flight. */
  const awaitingAutoPublicUrl = () => {
    const current = response();
    if (current?.userAction.kind !== "provide_inputs" || awaitingResubmission(current.userAction)) return false;
    if (!current.userAction.variables.some(isCloudflarePublicUrl)) return false;
    if (settingsChoicesLoading()) return true;
    const context = settingsContext();
    return Boolean(context && settingsChoices()?.context !== context);
  };

  const view = createMemo<InstallView>(() => {
    const current = mutating();
    const held = response();
    const derived = deriveInstallView(held, {
      starting: current === "start",
      driving: driving(),
      mutating: current !== undefined && current !== "answer",
      answering: current === "answer",
      loading: awaitingLoad(),
      loadFailed: loadFailed(),
      drafts: drafts(),
      name: nameDraft(),
      armed: armed(),
      confirming: confirming() || current === "continue",
      outdated: outdated(),
      replanning: replanning(),
      replanStalled: replanStalled(),
      editing: editing(),
      nameInvalid: nameInvalid(),
      answersKept: sheet() !== undefined,
      resolvingPublicUrl: awaitingAutoPublicUrl(),
    });
    if (derived.stage === "discarded" && held) {
      const storageKey = restartReceiptKey(held.installPlan);
      if (current === "restart" || pendingStart?.storageKey === storageKey || readInstallStartReceipt(storageKey)) {
        return { ...derived, primary: "restart", primaryBlocked: current !== undefined };
      }
    }
    return { ...derived, canDiscard: derived.canDiscard && !reviewHeld() };
  });

  /** The connection rows as the person last chose them. */
  const connectionRows = createMemo(() => {
    const retained = sheet();
    return retained ? withConnectionOverrides(retained.connections, overrides()) : [];
  });
  const interfaceRows = createMemo(() => {
    const retained = sheet();
    return retained ? withInterfaceOverrides(retained.interfaces, interfaceOverrides()) : [];
  });

  const clearCaches = (workspaceId?: string) => {
    resetAppOwnershipCache();
    clearCapsuleListCache(workspaceId);
  };

  const activityOwner = () => ({
    principalId: options.principalId, accountId: options.accountId,
    workspaceId: currentWorkspaceId() || undefined,
  });
  const dispatchSession = currentSessionCheck();
  const rememberDispatch = (plan: GitInstallPlan) => {
    const owner = activityOwner();
    // This attempt has already come from the coordinator. Never use the
    // selected card, a draft, or a URL parameter to classify a submission.
    const record = rememberInstallActivity(owner, plan.id);
    rememberInstallRepository(options.repositories, owner, record, plan, dispatchSession);
  };
  // Only a user-initiated, accepted preparation creates a local pointer.
  // Resume reads current permissions and prices, without restoring consent.
  let preparedPointer: string | undefined;
  // An explicit inspection retry can finish in a reopened tab. It may restore
  // a setup link, never the original install click or its spending consent.
  let inspectionRetry: Pick<GitInstallPlan, "id" | "generation" | "sourceSnapshotId" | "workspaceId"> | undefined;
  const rememberPrepared = (next: GitInstallPlanResponse) => {
    const plan = next.installPlan;
    const retried = inspectionRetry?.id === plan.id && plan.generation > inspectionRetry.generation &&
      plan.workspaceId === inspectionRetry.workspaceId && plan.sourceSnapshotId === inspectionRetry.sourceSnapshotId &&
      plan.runnerComputeProvider === "customer" && plan.customerApprovalRequired === true;
    if (preparedPointer === plan.id || (!retried && untrack(startedInSessionId) !== plan.id) ||
      !dispatchSession() || next.invalidated || plan.operation !== "install" || plan.planRunId ||
      (plan.runnerComputeProvider !== "operator" && !plan.customerApprovalRequired)) return;
    const accepted = plan.runnerComputeProvider === "operator" &&
      next.totalInstallMaximumMicros === 200_000 &&
      (next.backgroundPreparation === "active" || next.backgroundPreparation === "unknown" ||
        untrack(backgroundReceiptUnconfirmedId) === plan.id);
    const waiting = plan.phase === "awaiting_input" &&
      (next.userAction.kind === "provide_inputs" || next.userAction.kind === "choose_module");
    if (!accepted && !waiting) return;
    rememberDispatch(plan);
    preparedPointer = plan.id;
  };
  const rememberSubmission = () => {
    const plan = untrack(response)?.installPlan;
    if (!disposed && plan?.id === untrack(options.attemptId) && plan?.createdBy === options.principalId &&
      plan.capsuleId && plan.planRunId && plan.mode === "attempt") {
      rememberDispatch(plan);
    }
  };
  const forgetActivity = () => {
    const plan = untrack(response)?.installPlan;
    if (plan && plan.createdBy === options.principalId) {
      if (preparedPointer === plan.id) preparedPointer = undefined;
      options.repositories?.delete(plan.id);
      forgetInstallActivity(activityOwner(), plan.id);
    }
  };

  const forgetInputs = () => {
    setDrafts({});
    ++settingsRead;
    setSettingsChoices(undefined);
    setSettingsChoicesLoading(false);
    setNameDraftSignal(undefined);
    setNameEditing(false);
    setVersionDraftSignal(undefined);
    setSettingsEditing(new Set<string>());
  };

  /** Everything this page view kept for one install, values included. */
  const forgetSession = () => {
    setDirectInstallId(undefined);
    setBackgroundReceiptUnconfirmedId(undefined);
    forgetInputs();
    setSheet(undefined);
    setReviewSummary(undefined);
    setOverrides({});
    setInterfaceOverrides({});
    setInterfaceLinksToSend(undefined);
    setInterfaceSendBlocked(false);
    setRefDraft(undefined);
    setPlanVersion(undefined);
    setReplanning(false);
    setReplanStalled(false);
    setBindingsToSend(undefined);
    setArmed(false);
    setAutoApplyArmed(false);
    setStartedInSessionId(undefined);
    inspectionRetry = undefined;
    setLocked(false);
    setSubmitPending(false);
    setSubmittingInstall(false);
    setInstallDispatched(false);
    setBackgroundReadFailed(false);
    setBackgroundRetrying(false);
    setBackgroundRetry(0);
    hasManualEdit = false;
    autoSentFor = undefined;
    unconfirmedPlanVersion = undefined;
    replanDiscarded = undefined;
    pendingReplan = undefined;
  };

  /** The person changed something: count it, and let the page act on it. */
  const edited = () => {
    hasManualEdit = true;
    setDirectInstallId(undefined);
    setAutoApplyArmed(false);
    setEditVersion((value) => value + 1);
    setArmed(true);
  };

  /**
   * Accept a coordinator answer only for the attempt this page follows.
   * Returns the response the page now holds: an answer older than the one
   * held (a slow read overtaken by a newer answer) is ignored.
   */
  const accept = (
    next: GitInstallPlanResponse,
    expectedEpoch: number,
  ): GitInstallPlanResponse | undefined => {
    if (disposed || expectedEpoch !== epoch ||
      (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection)) return undefined;
    const held = response();
    const attemptId = held?.installPlan.id ?? untrack(options.attemptId);
    if (
      !attemptId ||
      !attemptBelongsHere(next, {
        attemptId,
        workspaceId: legacyWorkspaceContext,
        principalId: options.principalId,
      })
    ) {
      return undefined;
    }
    if (held && next.installPlan.generation < held.installPlan.generation) return held;
    if (next.backgroundPreparation !== undefined &&
      next.backgroundPreparation !== "active" && next.backgroundPreparation !== "paused" &&
      next.backgroundPreparation !== "unknown") return undefined;
    if (next.backgroundPreparation) {
      // This receipt is the server's work. A later GET that asks for input
      // must not inherit the browser's one-click authorization.
      setArmed(false);
      setAutoApplyArmed(false);
      setDirectInstallId(undefined);
    }
    const background = next.backgroundInstall;
    if (background) {
      const { installPlan, userAction } = next;
      if (next.invalidated || !installPlan.planRunId || !installPlan.capsuleId ||
        userAction.kind !== "review_run" || userAction.planRunId !== installPlan.planRunId ||
        userAction.capsuleId !== installPlan.capsuleId ||
        !["preparing", "review", "installing", "complete", "failed"].includes(background.stage) ||
        (["installing", "complete"].includes(background.stage) && !background.applyRunId) ||
        (["preparing", "review"].includes(background.stage) && background.applyRunId !== undefined) ||
        (held?.backgroundInstall && (held.installPlan.planRunId !== installPlan.planRunId ||
          held.installPlan.capsuleId !== installPlan.capsuleId ||
          held.installPlan.workspaceId !== installPlan.workspaceId))) return undefined;
      // Server acceptance replaces the click arm. Never race it with a
      // second browser-issued Apply, including after a lost PATCH response.
      setAutoApplyArmed(false);
      if (background.applyRunId) setLocked(true);
    } else if (held?.backgroundInstall && !next.invalidated && next.installPlan.phase !== "discarded") {
      return undefined;
    }
    if (next.installPlan.capsuleId && !held?.installPlan.capsuleId) {
      clearCaches(next.installPlan.workspaceId);
    }
    // The sheet is kept while the coordinator moves past it, so the screen
    // keeps showing (and editing) what the person chose. A fresh sheet is
    // the coordinator's word again: no Plan was asked for from it yet.
    if (next.userAction.kind === "provide_inputs") {
      setSheet(next.userAction);
      setReviewSummary(undefined);
      // Connections chosen but not yet received stay shown until they are.
      const unsent = untrack(bindingsToSend);
      setOverrides(unsent ? overridesForBindings(next.userAction.connections, unsent) : {});
      const pendingLinks = untrack(interfaceLinksToSend);
      const requirementKeys = new Set(next.userAction.interfaces.map((requirement) => requirement.requirementKey));
      const unsentLinks = pendingLinks?.filter((link) => requirementKeys.has(link.requirementKey));
      if (pendingLinks && unsentLinks && !sameInterfaceLinks(pendingLinks, unsentLinks)) setInterfaceLinksToSend(unsentLinks);
      setInterfaceOverrides(unsentLinks ? overridesForInterfaceLinks(next.userAction.interfaces, unsentLinks) : {});
      // A field the new sheet no longer has can never be left: stop waiting for it.
      const names = new Set(sheetVariables(next.userAction).map((variable) => variable.name));
      setSettingsEditing((current) => {
        const kept = [...current].filter((name) => names.has(name));
        return kept.length === current.size ? current : new Set(kept);
      });
      setPlanVersion(undefined);
      // Still asking for the sheet: no confirmation went through.
      unconfirmedPlanVersion = undefined;
    } else if (attemptPastInputs(next.installPlan.phase)) {
      if (!untrack(sheet) && next.reviewSummary) {
        const hydrated = reviewSummarySheet(next.reviewSummary);
        setSheet(hydrated.sheet);
        setDrafts(hydrated.drafts);
        setReviewSummary(next.reviewSummary);
      }
      // Past the sheet with no answer that dated the Plan (a lost answer, or
      // an attempt opened again): date it by the earliest confirmation that
      // may have made it, or else by when this page began following it, so
      // any later edit marks it out of date (never the other way round).
      if (untrack(planVersion) === undefined) {
        setPlanVersion(unconfirmedPlanVersion ?? attemptBaseVersion);
        unconfirmedPlanVersion = undefined;
      }
    }
    setResponse(next);
    if (backgroundReceiptUnconfirmedId() === next.installPlan.id) setBackgroundReceiptUnconfirmedId(undefined);
    rememberPrepared(next);
    setLoadFailed(false);
    return next;
  };

  // The Run service owns the work, not this component. An open, visible
  // detail screen follows only its receipt with GETs. Leaving cancels reads,
  // never the job. A stalled or refused read offers a read-only retry.
  createEffect(on([pendingBackgroundId, backgroundRetry], ([id, retry]) => {
    if (!id) {
      setBackgroundReadFailed(false);
      setBackgroundRetrying(false);
      return;
    }
    const expected = epoch;
    const session = currentSessionCheck();
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = () => !disposed && !signal.aborted && session() && expected === epoch &&
      pendingBackgroundId() === id && retry === backgroundRetry();
    // Keep the read-failed alert and Retry button mounted (with busy) while
    // a manual retry is in flight so focus is preserved until the read settles.
    const isManualRetry = retry > 0 && untrack(backgroundReadFailed);
    if (isManualRetry) {
      setBackgroundRetrying(true);
    } else {
      setBackgroundReadFailed(false);
      setBackgroundRetrying(false);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let polls = 0;
    const schedule = () => {
      if (document.hidden || !isCurrent() || backgroundReadFailed()) return;
      const preparing = response()?.backgroundPreparation !== undefined;
      timer = setTimeout(() => void read(), preparing
        ? Math.min(3_000 + polls * 1_000, 10_000)
        : Math.min(1_000 + polls * 500, 5_000));
    };
    const read = async (retrying = false) => {
      if (!isCurrent() || document.hidden || reading || (backgroundReadFailed() && !retrying)) {
        if (retrying && isCurrent()) setBackgroundRetrying(false);
        return;
      }
      reading = true;
      try {
        const receipt = await getGitInstallPlan(id, { signal, isCurrent });
        if (!isCurrent()) return;
        if (!accept(receipt, expected)) {
          setBackgroundReadFailed(true);
          return;
        }
        setBackgroundReadFailed(false);
        if (isCurrent() && ++polls >= 60) setBackgroundReadFailed(true);
      } catch {
        if (isCurrent()) setBackgroundReadFailed(true);
      } finally {
        reading = false;
        if (isCurrent()) setBackgroundRetrying(false);
        schedule();
      }
    };
    const visible = () => {
      clearTimeout(timer);
      if (!document.hidden) void read();
    };
    document.addEventListener("visibilitychange", visible);
    onCleanup(() => {
      clearTimeout(timer);
      controller.abort();
      document.removeEventListener("visibilitychange", visible);
      setBackgroundRetrying(false);
    });
    if (retry) void read(isManualRetry);
    else schedule();
  }));

  // The URL names the attempt; reading it never advances or answers it.
  createEffect(
    on([options.attemptId, currentWorkspaceId], ([attemptId, workspaceId]) => {
      const held = untrack(response);
      const leavesLegacyWorkspace = held && legacyWorkspaceContext && legacyWorkspaceSelection !== workspaceId;
      // A legacy attempt cannot stay active after leaving its Workspace, even with the same URL.
      if (!leavesLegacyWorkspace && attemptId && held?.installPlan.id === attemptId) return;

      epoch += 1;
      halt();
      setResponse(undefined);
      setAcceptedLatest(undefined);
      if (!leavesLegacyWorkspace) {
        setLoadFailed(false);
        setError(undefined);
      }
      forgetSession();
      if (leavesLegacyWorkspace) {
        setError(undefined);
        options.onLeft(held.installPlan);
        return;
      }
      if (!attemptId) return;
      legacyWorkspaceContext = undefined;
      legacyWorkspaceSelection = workspaceId;
      attemptBaseVersion = untrack(editVersion);
      const expected = epoch;
      const controller = new AbortController();
      const isCurrent = () => !disposed && expected === epoch;
      onCleanup(() => controller.abort());
      setLoading(true);
      Promise.all([
        getGitInstallPlan(attemptId, { signal: controller.signal, isCurrent }),
        appOwnershipAvailable(controller.signal),
      ])
        .then(([next, personal]) => {
          if (!isCurrent()) return;
          legacyWorkspaceContext = personal ? undefined : workspaceId || undefined;
          if (!accept(next, expected)) {
            setLoadFailed(true);
            return;
          }
          const restored = options.restoreInputs?.(next);
          if (restored) setDrafts(restored);
          followStartedCheck();
        })
        .catch(() => {
          if (isCurrent()) setLoadFailed(true);
        })
        .finally(() => {
          if (isCurrent()) setLoading(false);
        });
    }),
  );

  /** A pause between reconcile commands that Stop can cut short. */
  const pause = (milliseconds: number) =>
    new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        wake = undefined;
        resolve();
      };
      wake = finish;
      void wait(milliseconds).then(finish, finish);
    });

  /**
   * Follow the coordinator while it works on its own (`wait`), or try a step
   * again (`retry` without `restart`). Progress is a visible change of phase,
   * action or evidence — never the generation alone, which every claim
   * bumps. Without progress the pause grows to the ceiling, and after the
   * stall limit (or the round bound) the page stops and offers Continue.
   */
  const drive = () => {
    const current = response();
    if (driveRun || disposed || backgroundReceiptUnconfirmedId() || !current || !canAdvance(current)) return;
    stopRequested = false;
    const expected = epoch;
    const controller = new AbortController();
    driveAbort = controller;
    const scope = {
      signal: controller.signal,
      isCurrent: () => !disposed && !stopRequested && expected === epoch,
    };
    setDriving(true);
    setError(undefined);
    driveRun = (async () => {
      let stalled = 0;
      let failures = 0;
      let rounds = 0;
      let lastProgressAt = now();
      let observeUntil: number | undefined;
      try {
        while (!disposed && !stopRequested && expected === epoch) {
          const before = response();
          if (!before || !canAdvance(before)) break;
          const checking = before.compatibilityCheckStarted === true;
          if (rounds >= (checking ? MAX_CHECK_FOLLOW_ROUNDS : MAX_FOLLOW_ROUNDS) ||
            now() - lastProgressAt >= (checking ? STARTED_CHECK_FOLLOW_LIMIT_MS : STALL_LIMIT_MS)) break;
          rounds += 1;
          const observing = observeUntil !== undefined;
          const read = () => getGitInstallPlan(before.installPlan.id, scope);
          let next: GitInstallPlanResponse | undefined;
          let failed: unknown;
          try {
            next = observing
              ? await read()
              : await reconcileGitInstallPlan(before.installPlan.id, { ...scope, boundResponse: true });
          } catch (cause) {
            if (controller.signal.aborted || isAbort(cause)) break;
            failed = cause;
            if (!observing) next = await read().catch(() => undefined);
          }
          if (!scope.isCurrent()) break;
          const held = next ? accept(next, expected) : response();
          if (next && !held) break;
          const after = held ?? before;
          const ready = !observing && failed === undefined && next === held &&
            nextInstallCommandIsReady(before, after);
          const progressed = ready || progressSignature(after) !== progressSignature(before);
          const busyWait = reconcileBusyWaitMs(failed);
          const busyObserved = busyWait !== undefined && next === held && next !== undefined;
          const transportUnconfirmed = failed !== undefined &&
            (outcomeUnknown(failed) || errorCode(failed) === "request_timeout");
          if (progressed) {
            stalled = 0;
            lastProgressAt = now();
            observeUntil = undefined;
          } else {
            stalled += 1;
            // A busy response proves another reconcile holds the command.
            // Follow the saved attempt until it moves or the wait hint ends.
            if (busyObserved) observeUntil = now() + busyWait;
            // A lost response leaves the command's outcome unknown. Read
            // until it advances or the stall limit returns control to the person.
            // Following a started check runs nothing, so it may be sent again.
            else if (!observing && transportUnconfirmed && !checking) observeUntil = lastProgressAt + STALL_LIMIT_MS;
            else if (observeUntil !== undefined && next === held && next && now() >= observeUntil) {
              observeUntil = undefined;
            }
          }
          const retryable = !observing && after.userAction.kind === "retry" && !after.userAction.restart;
          // Temporary read failures during observation keep its existing bound.
          failures = !progressed && !busyObserved && !transportUnconfirmed && (failed !== undefined || retryable) ? failures + 1 : 0;
          if (failures >= MAX_RECONCILE_FAILURES) {
            if (failed !== undefined) setError(installErrorMessage(failed));
            break;
          }
          if (stopRequested || !canAdvance(after)) break;
          if (ready) continue;
          await pause(
            gitPlanReconcileDelayMs({
              stalledRounds: Math.max(stalled, failures),
              minDelayMs: RECONCILE_FLOOR_MS,
              maxDelayMs: RECONCILE_CEILING_MS,
              jitter: Math.random(),
            }),
          );
        }
      } finally {
        driveRun = undefined;
        if (driveAbort === controller) driveAbort = undefined;
        wake = undefined;
        if (!disposed) setDriving(false);
      }
    })();
  };

  /** A check that already runs needs no Continue after a reload. Following it
   * admits nothing new, and the sheet is still not confirmed on its own. */
  const followStartedCheck = () => {
    if (response()?.compatibilityCheckStarted) drive();
  };

  /** Stop following and wait until no reconcile command is in flight. */
  const stopDriving = async () => {
    halt();
    await driveRun?.catch(() => undefined);
  };

  const refresh = async (
    expected = epoch,
    signal?: AbortSignal,
    ownsRead = () => true,
    readOptions?: { readonly retryTransient: boolean },
  ): Promise<GitInstallPlanResponse | undefined> => {
    const current = response();
    if (!current) return undefined;
    const isCurrent = () => !disposed && expected === epoch && ownsRead();
    try {
      const fresh = await getGitInstallPlan(current.installPlan.id, { signal, isCurrent, ...readOptions });
      return isCurrent() ? accept(fresh, expected) : undefined;
    } catch {
      return undefined;
    }
  };

  const pendingInstallKey = (workspaceId: string | undefined, body: string, storageKey?: string) =>
    pendingStart && pendingStart.workspaceId === workspaceId && pendingStart.body === body && pendingStart.storageKey === storageKey
      ? pendingStart.key : undefined;

  /** POST one attempt; an unconfirmed POST is resent with the same key. */
  const postAttempt = async (
    workspaceId: string | undefined,
    request: CreateGitInstallAttemptRequest,
    isCurrent: () => boolean,
    latest?: ResolvedStoreVersion,
    receipt?: { readonly key: string; readonly replay: boolean; readonly storageKey: string },
  ): Promise<GitInstallPlanResponse> => {
    const body = JSON.stringify(request);
    const key = receipt?.key ?? pendingInstallKey(workspaceId, body) ?? randomUuid();
    pendingStart = { workspaceId, body, key, latest, storageKey: receipt?.storageKey };
    try {
      const created = await createGitInstallAttempt(workspaceId, request, key, {
        isCurrent,
        beforeDispatch: () => {
          // Session preflight can finish after this surface lost the ability to approve a new run.
          if ((request.executionReview || request.customerExecutionConsent) &&
            (!dispatchSession() || billingReadOnly())) {
            throw new ControlApiError(409, "paid_execution_review_changed", "Execution approval is no longer current.");
          }
          if (receipt) retainInstallStartReceipt(receipt.storageKey, { key, ...(latest ? { latest } : {}) });
        },
      });
      // A success status can reach the browser even when the receipt body is
      // lost. Keep the same key and pinned source until a receipt arrives.
      if (typeof created?.installPlan?.id !== "string" || !created.installPlan.id ||
        typeof created.userAction?.kind !== "string") {
        throw new ControlApiError(0, "install_attempt_unconfirmed", "The install attempt could not be confirmed.", undefined, true);
      }
      pendingStart = undefined;
      return created;
    } catch (cause) {
      if (!receipt?.replay && !outcomeUnknown(cause)) pendingStart = undefined;
      throw cause;
    }
  };

  const adoptNewAttempt = (
    created: GitInstallPlanResponse,
    expected: number,
    adoptOptions: {
      readonly keepAnswers?: boolean;
      readonly latest?: ResolvedStoreVersion;
      readonly autoApply?: boolean;
      readonly reviewOnly?: boolean;
      readonly backgroundRequested?: boolean;
    } = {},
  ): boolean => {
    if (disposed || expected !== epoch ||
      (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection)) return false;
    if (
      !attemptBelongsHere(created, {
        attemptId: created.installPlan.id,
        workspaceId: legacyWorkspaceContext,
        principalId: options.principalId,
      })
    ) {
      setError(t("installStore.error.unavailable"));
      return false;
    }
    // Preparing again keeps the person's answers (and the sheet they see)
    // for the new attempt; anything else starts from nothing.
    setDirectInstallId(undefined);
    if (!adoptOptions.keepAnswers) forgetSession();
    else if (reviewSummary()) {
      // A committed review belongs to its old attempt. Keep only public
      // drafts while the replacement obtains its own candidate/input sheet.
      setReviewSummary(undefined);
      setSheet(undefined);
    }
    setPlanVersion(undefined);
    unconfirmedPlanVersion = undefined;
    attemptBaseVersion = untrack(editVersion);
    hasManualEdit = false;
    setAcceptedLatest(adoptOptions.latest
      ? { attemptId: created.installPlan.id, version: adoptOptions.latest }
      : undefined);
    setResponse(created);
    // An idempotent start may return the attempt after it already reached
    // its sheet. Adopt that sheet just as a later GET or PATCH response.
    if (created.userAction.kind === "provide_inputs") accept(created, expected);
    if (adoptOptions.backgroundRequested && !created.backgroundPreparation && !created.backgroundInstall) {
      setBackgroundReceiptUnconfirmedId(created.installPlan.id);
    }
    if (created.userAction.kind !== "review_run") {
      setStartedInSessionId(created.installPlan.id);
      rememberPrepared(created);
    }
    if (adoptOptions.autoApply && created.installPlan.runnerComputeProvider === "customer" &&
      !created.installPlan.customerApprovalRequired &&
      created.userAction.kind !== "review_run") {
      setAutoApplyArmed(true);
    }
    setLoadFailed(false);
    setArmed(!adoptOptions.reviewOnly && !adoptOptions.backgroundRequested && !created.backgroundPreparation);
    options.onStarted(created.installPlan.id, created.installPlan);
    if (!adoptOptions.backgroundRequested) drive();
    return true;
  };

  const startWithReceipt = async ({
    workspaceId, request, storageKey, retainedKey, latest, expected, isCurrent, autoApply, reviewOnly,
  }: {
    readonly workspaceId: string | undefined;
    readonly request: CreateGitInstallAttemptRequest;
    readonly storageKey: string;
    readonly retainedKey?: string;
    readonly latest?: ResolvedStoreVersion;
    readonly expected: number;
    readonly isCurrent: () => boolean;
    readonly autoApply?: boolean;
    readonly reviewOnly?: boolean;
  }): Promise<boolean> => {
    const previousKey = retainedKey ?? pendingInstallKey(workspaceId, JSON.stringify(request), storageKey);
    const key = previousKey ?? randomUuid();
    try {
      const created = await postAttempt(workspaceId, request, isCurrent, latest, {
        key, replay: previousKey !== undefined, storageKey,
      });
      if (!isCurrent() || !adoptNewAttempt(created, expected, { latest, autoApply, reviewOnly,
        backgroundRequested: request.executionReview?.completeInBackground === true })) return false;
      if (!previousKey && !reviewOnly && request.executionReview?.completeInBackground !== true &&
        !created.backgroundPreparation &&
        request.executionReview?.createWhenReady === true &&
        created.totalInstallMaximumMicros === 200_000 && created.installPlan.runnerComputeProvider === "operator" &&
        created.installPlan.source.ref === request.source.ref && created.installPlan.source.url === request.source.url &&
        created.installPlan.options.runnerProfileId === request.executionReview.runnerProfileId &&
        created.installPlan.options.modulePath === request.options?.modulePath) {
        setDirectInstallId(created.installPlan.id);
      }
      releaseInstallStartReceipt(storageKey, key);
      return true;
    } catch (cause) {
      // A refusal of a replay does not resolve whether the first POST committed.
      if (!previousKey && isCurrent() && !outcomeUnknown(cause)) releaseInstallStartReceipt(storageKey, key);
      throw cause;
    }
  };

  /** Install: the only place an attempt begins. */
  const start = async (
    candidate: InstallCandidate,
    startOptions: import("./install-runner.ts").InstallStartOptions,
  ): Promise<void> => {
    // An attempt the URL already names (even one still loading) is the one
    // this page follows; Install never starts a second beside it.
    if (mutating() || response() || untrack(options.attemptId) || startOptions.isCurrent?.() === false) return;
    let expected = epoch;
    const stillOpening = () => !disposed && expected === epoch && !untrack(options.attemptId) &&
      (startOptions.isCurrent?.() ?? true);
    let personalStart = false;
    setMutating("start");
    setError(undefined);
    try {
      // The mount's initial URL effect runs after the first microtask. Let it
      // establish this page's epoch before a fast POST can resolve.
      await Promise.resolve();
      expected = epoch;
      const selectedWorkspace = currentWorkspaceId();
      const workspaceId = await legacyInstallWorkspaceId(selectedWorkspace || undefined, { isCurrent: stillOpening });
      const stillStartingHere = () => stillOpening() &&
        (!workspaceId || currentWorkspaceId() === selectedWorkspace);
      if (!stillStartingHere()) return;
      legacyWorkspaceContext = workspaceId;
      legacyWorkspaceSelection = selectedWorkspace;
      personalStart = workspaceId === undefined;
      const ref = candidate.ref.trim();
      const storeLatest = startOptions.fromStore && !ref;
      const storageKey = installStartReceiptKey(
        [options.principalId, options.accountId, workspaceId],
        startOptions.fromStore,
        attemptCreateRequest(candidate),
      );
      const saved = readInstallStartReceipt(storageKey);
      const retained = saved && Boolean(saved.latest) === storeLatest ? saved : undefined;
      let latest = retained?.latest;
      if (storeLatest && !latest) {
        const pending = pendingStart;
        // Retry an unconfirmed start with its original release if the rest of
        // the request still matches. A fresh start resolves the current release.
        if (pending?.latest && pending.workspaceId === workspaceId && pending.storageKey === storageKey) {
          const pinned = attemptCreateRequest({ ...candidate, ref: pending.latest.commit });
          if (JSON.stringify(pinned) === pending.body) latest = pending.latest;
        }
        latest ??= await resolveStoreVersion(workspaceId, candidate.url);
      }
      if (!stillStartingHere()) return;
      const reviewed = startOptions.expectedRelease;
      if (reviewed && (latest?.tag !== reviewed.tag || latest.commit !== reviewed.commit)) {
        startOptions.onReleaseChanged?.();
        setError(t("installStore.error.releaseChanged"));
        return;
      }
      const request = attemptCreateRequest({ ...candidate, ref: latest?.commit ?? ref });
      await startWithReceipt({
        workspaceId, request, storageKey, retainedKey: retained?.key, latest, expected,
        isCurrent: stillStartingHere, autoApply: startOptions.autoApply,
      });
    } catch (cause) {
      if (stillOpening()) {
        const message = installErrorMessage(cause);
        if (cause instanceof ControlApiError && !cause.isIndeterminate && startOptions.onRunnerUnavailable &&
          (cause.code === "runner_profile_unavailable" || cause.code === "runner_capability_missing" ||
            cause.code === "runner_settings_unavailable" || cause.code === "runner_connection_unavailable")) {
          startOptions.onRunnerUnavailable();
        } else if (personalStart && cause instanceof ControlApiError && !cause.isIndeterminate &&
          cause.status === 403 && cause.code === "management_subscription_required") {
          setError({ message, current: stillOpening });
        } else {
          setError(message);
        }
      }
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  /**
   * 「続ける」: continue a paused attempt, try a step again, confirm a
   * complete sheet that was waiting for the person (a reopened attempt, or a
   * confirmation that did not go through), prepare the install again after
   * that failed, or try a Plan that failed again with the same answers.
   */
  const resume = () => {
    if (mutating() || (response()?.backgroundPreparation && response()?.backgroundPreparation !== "paused") ||
      backgroundReceiptUnconfirmedId() || reviewHeld() ||
      paidReplacementPending() || customerReplacementPending()) return;
    setArmed(true);
    if (interfaceLinksToSend() !== undefined && response()?.userAction.kind === "provide_inputs") {
      setInterfaceSendBlocked(false);
      return;
    }
    if (replanStalled()) {
      void replan();
      return;
    }
    const current = response();
    if (current && view().stage === "failed" && sheet()) {
      void replan();
      return;
    }
    if (current?.userAction.kind === "provide_inputs") {
      if (view().readyToConfirm) {
        autoSentFor = `${current.installPlan.id}:${editVersion()}`;
        void confirm();
      }
      return;
    }
    drive();
  };

  /** One PATCH; a stale or refused answer shows the attempt as it is now. */
  const answer = async (
    patch: Omit<PatchGitInstallPlanRequest, "expectedGeneration">,
    kind: "answer" | "continue",
  ): Promise<GitInstallPlanResponse | undefined> => {
    const current = response();
    if (!current || (current.backgroundPreparation && current.backgroundPreparation !== "paused") ||
      backgroundReceiptUnconfirmedId() || mutating()) return undefined;
    const expected = epoch;
    const sameSession = currentSessionCheck();
    const isCurrent = () => !disposed && expected === epoch && sameSession() &&
      (!legacyWorkspaceContext || currentWorkspaceId() === legacyWorkspaceSelection);
    const controller = new AbortController();
    answerAbort = controller;
    setMutating(kind);
    setError(undefined);
    const run = (async () => {
      try {
        const next = await answerGitInstallAttempt(current.installPlan.id, {
          expectedGeneration: current.installPlan.generation,
          ...patch,
        }, {
          signal: controller.signal, isCurrent,
          ...(patch.installWhenReady ? {
            // Preflight must still belong to this screen. Once dispatched,
            // leaving the detail cannot revoke or resubmit the user's click.
            beforeDispatch: () => {
              if (answerAbort === controller) answerAbort = undefined;
              rememberDispatch(current.installPlan);
              setInstallDispatched(true);
            },
          } : {}),
        });
        if (!isCurrent()) return undefined;
        return accept(next, expected);
      } catch (cause) {
        if (controller.signal.aborted || !isCurrent()) return undefined;
        // Whatever happened, show the attempt as the server holds it now.
        const unconfirmed = outcomeUnknown(cause);
        const requestedModule = current.userAction.kind === "choose_module" ? patch.modulePath : undefined;
        const fresh = await refresh(expected, controller.signal, isCurrent, {
          retryTransient: unconfirmed && (kind === "continue" || requestedModule !== undefined),
        });
        if (controller.signal.aborted || !isCurrent()) return undefined;
        if (unconfirmed && kind === "continue" && fresh && !fresh.invalidated &&
          fresh.installPlan.generation > current.installPlan.generation && attemptPastInputs(fresh.installPlan.phase)) {
          return fresh;
        }
        // A saved module choice can resume preparation without sending it again.
        if (unconfirmed && requestedModule !== undefined && fresh && !fresh.invalidated &&
          fresh.installPlan.generation > current.installPlan.generation &&
          fresh.installPlan.options.modulePath === requestedModule &&
          (canAdvance(fresh) || fresh.userAction.kind === "provide_inputs")) {
          return fresh;
        }
        setError(
          unconfirmed && kind === "continue"
            ? t("installStore.error.continueUnconfirmed")
            : installErrorMessage(cause),
        );
        return undefined;
      } finally {
        if (answerAbort === controller) answerAbort = undefined;
        if (!disposed && epoch === expected) setMutating(undefined);
      }
    })();
    if (kind === "answer") answerRun = run;
    try {
      return await run;
    } finally {
      if (answerRun === run) answerRun = undefined;
    }
  };

  /** The repository has several apps: the person's choice, inline. */
  const chooseModule = async (modulePath: string): Promise<void> => {
    if (locked()) return;
    edited();
    const next = await answer({ modulePath }, "answer");
    if (next) drive();
  };

  /**
   * Choose a row's connection. While the coordinator asks for the sheet the
   * choice is its answer; once it moved past the sheet the choice is kept
   * here and the install is prepared again with it.
   */
  const chooseConnection = async (
    requirement: GitInstallPlanConnectionRequirement,
    connectionId: string,
  ): Promise<boolean> => {
    if (locked()) return false;
    const current = response();
    if (current?.userAction.kind === "provide_inputs") {
      edited();
      const next = await answer(
        { providerBindings: bindingsWith(current.userAction.connections, requirement, connectionId) },
        "answer",
      );
      return Boolean(next);
    }
    // Past the sheet the choice prepares the install again; while the
    // repository is read again there is no sheet to answer yet.
    if (!sheet() || !attemptPastInputs(current?.installPlan.phase)) return false;
    setOverrides((overridden) => ({ ...overridden, [connectionKey(requirement)]: connectionId }));
    edited();
    return true;
  };

  /** Send a full linked app answer; any failed send keeps the choice for Continue. */
  const sendInterfaceLinks = async (): Promise<boolean> => {
    const links = interfaceLinksToSend();
    const current = response();
    if (!links || mutating() || current?.userAction.kind !== "provide_inputs" || awaitingResubmission(current.userAction)) return false;
    setInterfaceSendBlocked(true);
    const next = await answer({ interfaceLinks: [...links] }, "answer");
    if (next) {
      const pending = interfaceLinksToSend();
      if (pending && sameInterfaceLinks(pending, links)) {
        setInterfaceLinksToSend(undefined);
        setInterfaceOverrides({});
      }
      setInterfaceSendBlocked(false);
      if (canAdvance(next)) drive();
      return true;
    }
    setArmed(false);
    return false;
  };

  /** One inline app choice; after a Plan it prepares the install again. */
  const chooseInterface = async (
    requirement: GitInstallPlanInterfaceRequirement,
    choice: GitInstallPlanInterfaceChoice | undefined,
  ): Promise<boolean> => {
    if (locked()) return false;
    const current = response();
    if (current?.userAction.kind === "provide_inputs") {
      if (mutating() || awaitingResubmission(current.userAction)) return false;
      const links = interfaceLinksWith(interfaceRows(), requirement.requirementKey, choice, current.installPlan.options.interfaceLinks);
      setInterfaceSendBlocked(true);
      setInterfaceOverrides((held) => ({ ...held, [requirement.requirementKey]: choice }));
      setInterfaceLinksToSend(links);
      edited();
      return await sendInterfaceLinks();
    }
    if (!sheet() || !attemptPastInputs(current?.installPlan.phase)) return false;
    setInterfaceOverrides((held) => ({ ...held, [requirement.requirementKey]: choice }));
    edited();
    return true;
  };

  /**
   * A connection made from the screen is chosen for its row once the
   * coordinator offers it there. A connection the install policy refuses is
   * reported, never silently left unselected. Once the coordinator moved
   * past the sheet, the new attempt it prepares checks the choice.
   */
  const adoptConnection = async (
    requirement: GitInstallPlanConnectionRequirement,
    connectionId: string,
    isCurrent = () => true,
  ): Promise<"selected" | "not_offered" | "unavailable"> => {
    if (!isCurrent()) return "unavailable";
    await waitForAnswerRun();
    if (disposed || !isCurrent()) return "unavailable";
    if (response()?.userAction.kind !== "provide_inputs") {
      return (await chooseConnection(requirement, connectionId)) ? "selected" : "unavailable";
    }
    const fresh = await refresh(epoch, undefined, isCurrent);
    if (!isCurrent() || fresh?.userAction.kind !== "provide_inputs") return "unavailable";
    const row = fresh.userAction.connections.find(
      (candidate) =>
        candidate.provider === requirement.provider &&
        candidate.moduleLocalName === requirement.moduleLocalName &&
        candidate.childAlias === requirement.childAlias &&
        candidate.rootAlias === requirement.rootAlias,
    );
    if (!row?.candidates.some((candidate) => candidate.id === connectionId)) {
      return "not_offered";
    }
    if (row.selectedConnectionId === connectionId) return "selected";
    await waitForAnswerRun();
    if (disposed || !isCurrent()) return "unavailable";
    return (await chooseConnection(row, connectionId)) ? "selected" : "unavailable";
  };

  /** The name the install uses now (before any typing is left). */
  const currentName = (): string | undefined =>
    sheet()?.name.current ?? response()?.installPlan.capsule.name;

  /** Typing in the name field; it counts as a change once the field is left. */
  const setNameDraft = (value: string | undefined) => {
    if (locked()) return;
    setNameDraftSignal(value);
    setNameEditing(value !== undefined);
    // A failed rename must not send the old generated URL with an unsaved
    // new name. Only the accepted server name can generate its replacement.
    if (value !== undefined) invalidatePublicUrls();
  };

  /**
   * The name field was left (blur or Enter). While the coordinator asks for
   * the sheet the new name is its answer; after that the install is
   * prepared again with it.
   */
  const saveName = async (): Promise<boolean> => {
    setNameEditing(false);
    if (locked()) return false;
    const typed = nameDraft()?.trim();
    if (typed === undefined) return true;
    const current = response();
    if (current?.userAction.kind === "provide_inputs" && awaitingResubmission(current.userAction)) return true;
    if (typed === currentName()) {
      setNameDraftSignal(undefined);
      return true;
    }
    // Any change counts, valid or not: an invalid name holds the apply (and
    // anything sent) until it is fixed.
    edited();
    if (!appNameValue(typed)) return false;
    if (current?.userAction.kind !== "provide_inputs") return true;
    const next = await answer({ capsuleName: typed }, "answer");
    if (!next) return false;
    // A name typed while this rename was in flight is kept for the next one.
    if (nameDraft()?.trim() === typed) setNameDraftSignal(undefined);
    return true;
  };

  /**
   * A setting entered on the screen; it stays in this page's memory only. A
   * choice counts at once; typed text counts when its field is left
   * (`commitDraft`), so no Plan is made from half-typed values.
   */
  const setDraft = (name: string, value: string, draftOptions: { readonly typing?: boolean; readonly composing?: boolean; readonly connectionSetting?: ConnectionSettingOrigin } = {}) => {
    if (locked()) return;
    // The input owns an IME's temporary text. Only compositionend can
    // replace the previous setting, including for a Back/Forward return.
    if (!draftOptions.composing) {
      setDrafts((current) => ({ ...current, [name]: { value, touched: true,
        ...(draftOptions.connectionSetting ? { connectionSetting: draftOptions.connectionSetting } : {}) } }));
    }
    if (draftOptions.typing) {
      setSettingsEditing((current) => new Set(current).add(name));
      return;
    }
    edited();
  };

  /** Explicitly return to the standard URL, without retaining a custom override. */
  const useStandardPublicUrl = (name: string) => {
    const current = sheet();
    if (locked() || !current || awaitingResubmission(current) ||
      !current.variables.some((variable) => variable.name === name && isCloudflarePublicUrl(variable))) return;
    setDrafts((held) => { const next = { ...held }; delete next[name]; return next; });
    commitDraft(name);
    edited();
  };

  /** A typed setting's field was left (blur or Enter). */
  const commitDraft = (name: string) => {
    if (!settingsEditing().has(name)) return;
    setSettingsEditing((current) => {
      const next = new Set(current);
      next.delete(name);
      return next;
    });
    if (!locked()) edited();
  };

  /**
   * Another version: it is read by a new attempt, so the install is
   * prepared again with it (empty means the default, or a Store listing's
   * newest release).
   */
  /** Typing in the version field; it counts once the field is left. */
  const setVersionDraft = (text: string) => {
    if (locked() || !response()) return;
    setVersionDraftSignal(text);
  };

  /** The version field was left (blur or Enter). */
  const commitVersion = () => {
    const typed = versionDraft();
    setVersionDraftSignal(undefined);
    if (typed !== undefined) changeVersion(typed);
  };

  /**
   * Another version. It is kept even while a request is in flight (it is
   * read by the next attempt), so the install is prepared again with it.
   */
  const changeVersion = (text: string) => {
    const current = response();
    if (!current || locked()) return;
    const next = text.trim();
    const pending = refDraft();
    const currentRef = current.installPlan.source.ref;
    if (next === pending) return;
    // The Store default edits as a blank value. Typing an explicit ref, even
    // its pinned commit, is a new selection; clearing an explicit Store HEAD
    // selects the latest release rather than the same default branch again.
    const unchanged = latestSelected()
      ? next === ""
      : next === currentRef || (next === "" && currentRef === "HEAD" && !options.fromStore?.());
    if (pending === undefined && unchanged) return;
    setRefDraft(next);
    edited();
  };

  /**
   * Confirm the sheet; setting values leave memory only here. A sheet answer
   * still in flight (leaving the name field starts one) is waited for first.
   * The page sends it on its own once the sheet is complete and edits
   * settle; it only makes a Plan.
   */
  const confirm = async (
    explicitInstall = false,
    planExecutionReview?: PatchGitInstallPlanRequest["planExecutionReview"],
    customerExecutionConsent?: PatchGitInstallPlanRequest["customerExecutionConsent"],
    includedQuote?: GitInstallPlanResponse,
    preparedCreateReviewId?: string,
    allowInstallerMcp = false,
  ): Promise<void> => {
    if (confirming() || locked()) return;
    const expected = epoch;
    setConfirming(true);
    try {
      while (answerRun) await answerRun.catch(() => undefined);
      if (disposed || expected !== epoch || locked()) return;
      if (interfaceLinksToSend() !== undefined) return;
      const current = response();
      if (current?.userAction.kind !== "provide_inputs") return;
      if (current.installPlan.runnerComputeProvider === "operator" &&
        (billingReadOnly() || (!planExecutionReview &&
          !(explicitInstall && includedQuote === current && planIncludedInInstall(current))))) return;
      if (current.installPlan.customerApprovalRequired && !customerExecutionConsent) return;
      if (!view().readyToConfirm || outdated()) return;
      const action = current.userAction;
      const values = continueVariables(action, drafts());
      if (!values.ok) {
        setError(t("installStore.error.settingsInvalid"));
        setArmed(false);
        return;
      }
      const typed = nameDraft()?.trim();
      const rename = typed !== undefined && typed !== action.name.current &&
        !awaitingResubmission(action);
      // A generated URL depends on this exact connection. Freeze it in the
      // same answer so a changed sole automatic candidate cannot substitute
      // another account after the page composed the URL.
      const endpointOrigin = awaitingResubmission(action) ? undefined : action.variables
        .map((variable) => drafts()[variable.name]?.publicEndpoint).find((origin) => origin !== undefined);
      const endpointRow = endpointOrigin && action.connections.find((row) => connectionKey(row) === endpointOrigin.requirementKey);
      // Snapshot every implicit candidate set shown on this sheet. This is
      // observation evidence for the final compatibility check, not a choice
      // to persist in the attempt's options. Resubmission cannot change it.
      const observedInterfaces = awaitingResubmission(action) ? [] : action.interfaces.flatMap((requirement) => {
        return current.installPlan.options.interfaceLinks?.some((answer) =>
          answer.requirementKey === requirement.requirementKey
        )
          ? []
          : [{ requirementKey: requirement.requirementKey,
            candidateIds: requirement.candidates.map((candidate) => candidate.id) }];
      });
      // Dated before it is sent: if the answer is lost but the server made
      // the Plan, a later read adopts this edit number for it.
      unconfirmedPlanVersion ??= untrack(editVersion);
      const preparedHandoff = explicitInstall && preparedCreateReviewId !== undefined &&
        preparedCreateReview(current, drafts()) === preparedCreateReviewId &&
        !editing() && !outdated() && nameDraft() === undefined && refDraft() === undefined &&
        bindingsToSend() === undefined && interfaceLinksToSend() === undefined &&
        planExecutionReview !== undefined;
      const handoff = explicitInstall && (canHandOffInstall(current, drafts()) || preparedHandoff);
      if (handoff) {
        setSubmittingInstall(true);
        setAutoApplyArmed(false);
      }
      const next = await answer(
        {
          continue: true,
          ...(planExecutionReview ? { planExecutionReview } : {}),
          ...(customerExecutionConsent ? { customerExecutionConsent } : {}),
          ...(handoff ? { installWhenReady: true as const } : {}),
          ...(preparedHandoff ? { preparedCreateReviewId } : {}),
          ...(preparedHandoff && allowInstallerMcp && current.preparedInstallerMcp === true
            ? { allowInstallerMcp: true as const } : {}),
          ...(endpointRow && endpointOrigin ? { providerBindings: bindingsWith(action.connections, endpointRow, endpointOrigin.connectionId) } : {}),
          ...(observedInterfaces.length > 0 ? { observedInterfaces } : {}),
          ...(Object.keys(values.variables).length > 0 ? { variables: values.variables } : {}),
          ...(rename ? { capsuleName: typed } : {}),
        },
        "continue",
      );
      if (disposed || expected !== epoch) return;
      if (!next) {
        // Not sent again on its own: the person continues or changes
        // something. (A read that shows it went through dated its Plan.)
        setArmed(false);
        if (attemptPastInputs(response()?.installPlan.phase)) drive();
        return;
      }
      if (rename && nameDraft()?.trim() === typed) setNameDraftSignal(undefined);
      drive();
    } finally {
      if (!disposed && expected === epoch) {
        setSubmittingInstall(false);
        setInstallDispatched(false);
        setConfirming(false);
      }
    }
  };

  /**
   * Prepare the install again after a change made once its Plan was asked
   * for: discard the attempt (its unapplied app goes with it) and start a
   * new one with the same repository, the person's name, version, module and
   * connections. Setting values stay here and go with the new attempt's
   * confirmation. Runs at most once per edit; a failure waits for Continue,
   * and a replacement that could not be confirmed is sent again exactly as
   * it was (same idempotency key), never a second one beside it.
   */
  const replan = async (
    reviewOnly = false,
    executionReview?: CreateGitInstallAttemptRequest["executionReview"],
    customerExecutionConsent?: CreateGitInstallAttemptRequest["customerExecutionConsent"],
  ): Promise<boolean> => {
    const current = response();
    if (!current || mutating() || locked()) return false;
    if (current.installPlan.runnerComputeProvider === "operator" && !executionReview) {
      setPaidReplacementPending({ kind: "replan" });
      setReplanStalled(true);
      return false;
    }
    if (current.installPlan.customerApprovalRequired && !customerExecutionConsent) {
      setCustomerReplacementPending({ kind: "replan" });
      setReplanStalled(true);
      return false;
    }
    let expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    replannedVersion = untrack(editVersion);
    setMutating("replan");
    setReplanning(true);
    setReplanStalled(false);
    setError(undefined);
    try {
      await stopDriving();
      if (!isCurrent()) return false;
      const latest = response() ?? current;
      const plan = latest.installPlan;
      const planWorkspaceId = legacyWorkspaceContext;
      const retained = sheet();
      const reviewed = reviewSummary();
      const rows = retained ? withConnectionOverrides(retained.connections, overrides()) : [];
      const linkedRows = retained ? withInterfaceOverrides(retained.interfaces, interfaceOverrides()) : [];
      let replacement = pendingReplan;
      if (!replacement || replacement.workspaceId !== planWorkspaceId) {
        const typed = nameDraft()?.trim();
        const name = typed && appNameValue(typed) ? typed : (currentName() ?? plan.capsule.name);
        const refText = refDraft();
        const selectedLatest = refText === "" && options.fromStore?.()
          ? await resolveStoreVersion(planWorkspaceId, plan.source.url)
          : refText === undefined ? resolvedVersion() : undefined;
        if (!isCurrent()) return false;
        const ref = selectedLatest?.commit ?? refText ?? plan.source.ref;
        const prepared = prepareReplanRequest(plan, {
          name,
          ref,
          retained,
          reviewed,
          rows,
          linkedRows,
        });
        if ((executionReview || customerExecutionConsent) && (!dispatchSession() || billingReadOnly())) return false;
        if (plan.phase !== "discarded" && replanDiscarded !== plan.id) {
          const discarded = await discardInstallAttempt(plan, wait, isCurrent,
            executionReview || customerExecutionConsent ? current.installPlan.generation : undefined);
          if (!discarded || !isCurrent()) return false;
          forgetActivity();
          replanDiscarded = plan.id;
        }
        const request = { ...prepared.request, ...(executionReview ? { executionReview } : {}),
          ...(customerExecutionConsent ? { customerExecutionConsent } : {}) };
        replacement = { workspaceId: planWorkspaceId, request, name, refText,
          latest: selectedLatest, keepAutomaticConnections: prepared.keepAutomaticConnections };
      }
      if (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection) return false;
      clearCaches(replacement.workspaceId);
      expected = ++epoch;
      pendingReplan = replacement;
      const created = await postAttempt(replacement.workspaceId, replacement.request, isCurrent);
      const latestLinkedRows = retained ? withInterfaceOverrides(retained.interfaces, interfaceOverrides()) : [];
      if (!adoptNewAttempt(created, expected, { keepAnswers: true, latest: replacement.latest, reviewOnly })) {
        if (isCurrent() && (!legacyWorkspaceContext || currentWorkspaceId() === legacyWorkspaceSelection)) {
          pendingReplan = undefined;
          setReplanning(false);
          setReplanStalled(true);
        }
        return false;
      }
      pendingReplan = undefined;
      setPaidReplacementPending(undefined);
      setCustomerReplacementPending(undefined);
      replanDiscarded = undefined;
      // A start sent again as it was may carry older connections than the
      // person chose meanwhile: the new sheet receives the current ones.
      if (retained && !reviewed) {
        const chosen = retainedBindings(rows, replacement.keepAutomaticConnections);
        if (!sameBindings(chosen, replacement.request.options?.providerBindings ?? [])) {
          setBindingsToSend(chosen);
        }
      }
      // Read again after the await: a choice made while the replacement
      // POST was in flight belongs to its first sheet, never its old Plan.
      if (retained && !reviewed) {
        const requirementKeys = created.userAction.kind === "provide_inputs"
          ? new Set(created.userAction.interfaces.map((requirement) => requirement.requirementKey)) : undefined;
        const chosen = retainedInterfaceLinks(latestLinkedRows, plan.options.interfaceLinks)
          .filter((link) => !requirementKeys || requirementKeys.has(link.requirementKey));
        if (!sameInterfaceLinks(chosen, replacement.request.options?.interfaceLinks ?? [])) {
          setInterfaceLinksToSend(chosen);
          setInterfaceSendBlocked(false);
        }
      }
      // The new attempt starts with these answers; until its own sheet
      // arrives the screen keeps showing them.
      if (retained && !reviewed && created.userAction.kind !== "provide_inputs") {
        setSheet({
          ...retained,
          connections: rows,
          interfaces: latestLinkedRows,
          name: { ...retained.name, current: replacement.name, conflict: false },
        });
      }
      setOverrides({});
      const unsentLinks = interfaceLinksToSend();
      setInterfaceOverrides(created.userAction.kind === "provide_inputs" && unsentLinks
        ? overridesForInterfaceLinks(created.userAction.interfaces, unsentLinks) : {});
      if (nameDraft()?.trim() === replacement.name) setNameDraftSignal(undefined);
      if (refDraft() === replacement.refText) setRefDraft(undefined);
      return true;
    } catch (cause) {
      if (!isCurrent()) return false;
      // Only a start whose outcome is unknown is sent again as it was; a
      // refused one is built again from the answers on the screen.
      if (pendingReplan && !outcomeUnknown(cause)) pendingReplan = undefined;
      setError(installErrorMessage(cause));
      setReplanning(false);
      setReplanStalled(true);
      // While the attempt still exists, show it as it is now; once it is
      // discarded, the screen keeps the person's answers for Continue.
      if (!replanDiscarded) await refresh(expected);
      return false;
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  /** Explicit editing obtains a fresh input sheet through the usual replan. */
  const editReviewSummary = async (): Promise<boolean> => {
    if (!reviewSummary() || mutating() || locked()) return false;
    edited();
    return await replan();
  };

  // Connections the new attempt did not start with are its sheet's first
  // answer (before any confirmation).
  createEffect(() => {
    const current = response();
    if (interfaceLinksToSend() === undefined || interfaceSendBlocked() || current?.userAction.kind !== "provide_inputs" || mutating() || confirming()) return;
    void sendInterfaceLinks();
  });

  createEffect(() => {
    const current = response();
    const unsent = bindingsToSend();
    if (!unsent || current?.userAction.kind !== "provide_inputs" || mutating() || confirming()) return;
    setBindingsToSend(undefined);
    if (awaitingResubmission(current.userAction)) return;
    void answer({ providerBindings: [...unsent] }, "answer").then((next) => {
      // An answer that moved the attempt on is followed like any other.
      if (next && canAdvance(next)) drive();
    });
  });

  // Disarm the 1-tap fast path whenever the install genuinely needs user input
  // or hits a problem; the user can explicitly click "Install" again once ready.
  createEffect(() => {
    if (!autoApplyArmed()) return;
    const current = view();
    const blockedOnUserInput =
      current.stage === "provide_inputs" &&
      !current.readyToConfirm &&
      (current.missingConnections.length > 0 ||
        current.missingInterfaces.length > 0 ||
        current.nameProblem !== undefined ||
        !awaitingAutoPublicUrl());
    if (
      current.stage === "choose_module" ||
      blockedOnUserInput ||
      current.stage === "failed" ||
      current.stage === "invalidated" ||
      current.stage === "discarded" ||
      current.stage === "unavailable"
    ) {
      setAutoApplyArmed(false);
    }
  });

  // A complete sheet is confirmed on its own once edits settle, at most once
  // per attempt and edit, and only after the person acted in this page view.
  // When click-armed with untouched defaults, confirm immediately (0ms delay).
  createEffect(() => {
    const current = response();
    const ready = view().readyToConfirm;
    const version = editVersion();
    if (current?.userAction.kind !== "provide_inputs" || !ready || locked()) return;
    if (current.installPlan.runnerComputeProvider === "operator" || current.installPlan.customerApprovalRequired) return;
    if (!armed() || mutating() || confirming() || editing() || nameInvalid() || outdated()) return;
    if (bindingsToSend() !== undefined || interfaceLinksToSend() !== undefined) return;
    const key = `${current.installPlan.id}:${version}`;
    if (autoSentFor === key) return;
    const direct = autoApplyArmed() && !hasManualEdit;
    // Editing can prepare a preview on older servers. It must never give the
    // server permission to install. Wait for the actual Install button.
    if (current.canInstallInBackground && !direct) return;
    const delay = direct ? 0 : settleMs;
    if (delay === 0) {
      autoSentFor = key;
      void confirm(direct);
      return;
    }
    const timer = setTimeout(() => {
      if (disposed || autoSentFor === key || untrack(editVersion) !== version) return;
      autoSentFor = key;
      void confirm();
    }, delay);
    onCleanup(() => clearTimeout(timer));
  });

  // Read once per exact live selection. A failed read waits for an explicit retry.
  let publicUrlReadContext: string | undefined;
  createEffect(() => {
    const current = response();
    const context = settingsContext();
    if (!context || current?.userAction.kind !== "provide_inputs" || awaitingResubmission(current.userAction) ||
      !current.userAction.variables.some(isCloudflarePublicUrl)) return;
    if (publicUrlReadContext === context) return;
    publicUrlReadContext = context;
    void loadConnectionSettings();
  });

  // Automatic suggestions do not arm a GET-only reopen or alter manual input.
  createEffect(() => {
    const current = response();
    if (current?.userAction.kind !== "provide_inputs" || locked() || awaitingResubmission(current.userAction) ||
      nameEditing() || nameDraft() !== undefined) return;
    const choices = connectionSettings();
    const held = drafts();
    const next = { ...held };
    let changed = false;
    for (const variable of current.userAction.variables) {
      const draft = held[variable.name];
      if (draft?.touched && !draft.publicEndpoint) continue;
      const candidate = cloudflarePublicUrlDraft(current.userAction, variable, choices);
      if (candidate && JSON.stringify(candidate) !== JSON.stringify(draft)) {
        next[variable.name] = candidate;
        changed = true;
      }
    }
    if (changed) { setDrafts(next); setEditVersion((version) => version + 1); }
  });

  // An out-of-date Plan is prepared again once edits settle, once per edit.
  createEffect(() => {
    if (!outdated() || locked() || replanStalled() || paidReplacementPending() || customerReplacementPending()) return;
    const stage = view().stage;
    const version = editVersion();
    if ((!INSTALL_SCREEN_STAGES.has(stage) && stage !== "failed") || stage === "starting") return;
    if (mutating() || confirming() || editing() || nameInvalid() || version <= replannedVersion) return;
    const timer = setTimeout(() => {
      if (disposed || untrack(editVersion) !== version) return;
      void replan();
    }, settleMs);
    onCleanup(() => clearTimeout(timer));
  });

  // Forget failed attempts from local activity pointers immediately while
  // keeping Retry/Discard available on this open attempt URL.
  createEffect(() => {
    if (view().stage === "failed") forgetActivity();
  });

  // Preparing again ends when the new Plan is there or the person is needed.
  createEffect(() => {
    if (!replanning() || mutating()) return;
    const current = view();
    if (
      current.stage === "review" || current.stage === "choose_module" || current.stage === "paused" ||
      (current.stage === "provide_inputs" && (!current.readyToConfirm || !armed() || response()?.canInstallInBackground === true)) ||
      !INSTALL_SCREEN_STAGES.has(current.stage)
    ) {
      setReplanning(false);
    }
  });

  /** 「やめる」: throw the whole attempt away. Never alongside another request. */
  const discard = async (): Promise<boolean> => {
    const current = response();
    if (!current || mutating() || reviewHeld()) return false;
    const expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    setMutating("discard");
    setError(undefined);
    try {
      // A reconcile in flight is aborted rather than awaited; the discard then
      // reads the generation it left behind (and waits out its lease).
      await stopDriving();
      if (!isCurrent()) return false;
      const latest = response() ?? current;
      const discarded = latest.installPlan.phase === "discarded"
        ? latest
        : await discardInstallAttempt(latest.installPlan, wait, isCurrent);
      if (!discarded || !isCurrent()) return false;
      forgetActivity();
      clearCaches(latest.installPlan.workspaceId);
      epoch += 1;
      setResponse(undefined);
      forgetSession();
      setAcceptedLatest(undefined);
      options.onLeft(discarded.installPlan);
      return true;
    } catch (cause) {
      if (isCurrent()) {
        setError(installErrorMessage(cause));
        await refresh(expected);
      }
      return false;
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  // The Store can corroborate a path, never supply a new source or revision.
  const recoveryModule = () => {
    const current = response();
    const plan = current?.installPlan;
    const path = plan?.options.modulePath;
    if (!options.fromStore?.() || !current || current.invalidated || !plan || plan.phase !== "failed" ||
      current.userAction.kind !== "retry" || !current.userAction.restart ||
      !["source_sync_failed", "source_sync_runner_rejected", "install_module_inspection_failed"].includes(current.userAction.code) ||
      plan.source.path !== "." || !isImmutableSourceRevision(plan.source.ref) ||
      !isCanonicalRepositoryDirectoryPath(path) || path === "." || path !== options.storeRecoveryModule?.() ||
      sheet() || reviewHeld()) return undefined;
    return path;
  };

  /**
   * Start over: discard this attempt and read the same app again. With the
   * person's answers still on the screen (a Plan that failed), they are
   * kept: the install is prepared again with them.
   */
  const restart = async (
    scope: "original" | "module" | "billing" = "original",
    executionReview?: CreateGitInstallAttemptRequest["executionReview"],
    customerExecutionConsent?: CreateGitInstallAttemptRequest["customerExecutionConsent"],
  ): Promise<boolean> => {
    const current = response();
    if (!current || mutating() || reviewHeld()) return false;
    if (current.installPlan.runnerComputeProvider === "operator" && !executionReview) {
      setPaidReplacementPending({ kind: "restart", scope });
      return false;
    }
    if (current.installPlan.customerApprovalRequired && !customerExecutionConsent) {
      setCustomerReplacementPending({ kind: "restart", scope });
      return false;
    }
    const module = scope === "module" ? recoveryModule() : undefined;
    if (scope === "module" && !module) return false;
    // A failed billing decision can only reopen the input sheet. Never
    // transfer the old consent or run the rejected Plan again.
    if (scope === "billing") {
      if (current.userAction.kind !== "review_run" || locked()) return false;
      setAutoApplyArmed(false);
      setArmed(false);
      if (sheet()) return await replan(true, executionReview, customerExecutionConsent);
    }
    if (sheet()) return await replan(false, executionReview, customerExecutionConsent);
    let expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    setMutating("restart");
    setError(undefined);
    try {
      await stopDriving();
      if (!isCurrent()) return false;
      const latest = response() ?? current;
      if (module && (latest !== current || recoveryModule() !== module)) return false;
      if ((executionReview || customerExecutionConsent) && (!dispatchSession() || billingReadOnly())) return false;
      const discarded = latest.installPlan.phase === "discarded"
        ? latest
        : await discardInstallAttempt(latest.installPlan, wait, isCurrent,
          executionReview || customerExecutionConsent ? current.installPlan.generation : undefined);
      const workspaceId = legacyWorkspaceContext;
      if (!discarded || !isCurrent() || (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection)) return false;
      if (module && recoveryModule() !== module) return false;
      const latestVersion = resolvedVersion();
      if (!accept(discarded, expected)) return false;
      forgetActivity();
      clearCaches(workspaceId);
      // A narrower snapshot needs fresh answers and its own receipt. Never
      // carry install consent or interface choices across the scope change.
      const request = module ? attemptCreateRequest({
        url: current.installPlan.source.url,
        ref: current.installPlan.source.ref,
        sourcePath: module,
        modulePath: ".",
        name: current.installPlan.capsule.name,
        environment: current.installPlan.capsule.environment,
        authConnectionId: current.installPlan.source.authConnectionId,
        runnerProfileId: current.installPlan.options.runnerProfileId,
      }) : restartRequest(discarded.installPlan);
      const reviewedRequest = { ...request, ...(executionReview ? { executionReview } : {}),
        ...(customerExecutionConsent ? { customerExecutionConsent } : {}) };
      const storageKey = restartReceiptKey(discarded.installPlan, reviewedRequest);
      const saved = readInstallStartReceipt(storageKey);
      expected = ++epoch;
      const started = await startWithReceipt({
        workspaceId, request: reviewedRequest, storageKey, retainedKey: saved?.key, latest: saved?.latest ?? latestVersion, expected, isCurrent, reviewOnly: scope === "billing",
      });
      if (started) setPaidReplacementPending(undefined);
      if (started) setCustomerReplacementPending(undefined);
      return started;
    } catch (cause) {
      if (isCurrent() && errorCode(cause) === "install_plan_generation_conflict") await refresh(expected);
      if (isCurrent()) setError(installErrorMessage(cause));
      return false;
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  const confirmPaidReplacement = async (executionReview: NonNullable<CreateGitInstallAttemptRequest["executionReview"]>) => {
    const pending = paidReplacementPending();
    if (!pending || mutating() || !dispatchSession() || billingReadOnly()) return false;
    setReplanStalled(false);
    return pending.kind === "replan"
      ? await replan(false, executionReview)
      : await restart(pending.scope, executionReview);
  };

  const confirmCustomerReplacement = async (
    customerExecutionConsent: NonNullable<CreateGitInstallAttemptRequest["customerExecutionConsent"]>,
  ) => {
    const pending = customerReplacementPending();
    if (!pending || mutating() || billingReadOnly()) return false;
    setReplanStalled(false);
    return pending.kind === "replan"
      ? await replan(false, undefined, customerExecutionConsent)
      : await restart(pending.scope, undefined, customerExecutionConsent);
  };

  /** A new, explicit consent retries only inspection of the captured source.
   * Re-read the attempt before the one PATCH; an uncertain reply is only read,
   * never submitted again or converted into a new install. */
  const retryInspection = async (
    customerExecutionConsent: NonNullable<CreateGitInstallAttemptRequest["customerExecutionConsent"]>,
  ): Promise<boolean> => {
    const current = response();
    if (!current || mutating() || billingReadOnly() || reviewHeld() ||
      current.installPlan.canRetryInspection !== true || current.installPlan.phase !== "failed") return false;
    const expected = epoch;
    const session = currentSessionCheck();
    const isCurrent = () => !disposed && expected === epoch && session() && response() === current &&
      (!legacyWorkspaceContext || currentWorkspaceId() === legacyWorkspaceSelection);
    let fresh: GitInstallPlanResponse;
    try {
      fresh = await getGitInstallPlan(current.installPlan.id, { isCurrent });
    } catch {
      if (isCurrent()) setError(t("installStore.executionUnavailable"));
      return false;
    }
    if (!isCurrent() || billingReadOnly()) return false;
    if (fresh.invalidated || fresh.installPlan.id !== current.installPlan.id ||
      fresh.installPlan.workspaceId !== current.installPlan.workspaceId ||
      fresh.installPlan.generation !== current.installPlan.generation ||
      fresh.installPlan.sourceSnapshotId !== current.installPlan.sourceSnapshotId ||
      fresh.installPlan.options.runnerProfileId !== current.installPlan.options.runnerProfileId ||
      fresh.installPlan.phase !== "failed" || fresh.installPlan.canRetryInspection !== true ||
      fresh.installPlan.customerApprovalRequired !== true || fresh.userAction.kind !== "retry") {
      accept(fresh, expected);
      setError(t("installStore.executionReviewChanged"));
      return false;
    }
    setArmed(false);
    setAutoApplyArmed(false);
    setDirectInstallId(undefined);
    const { id, generation, workspaceId, sourceSnapshotId } = fresh.installPlan;
    inspectionRetry = { id, generation, workspaceId, sourceSnapshotId };
    const next = await answer({ retryInspection: true, customerExecutionConsent }, "answer");
    if (!next) return false;
    drive();
    return true;
  };

  const reload = async (): Promise<void> => {
    const attemptId = options.attemptId();
    if (!attemptId || mutating()) return;
    const expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    setError(undefined);
    setLoading(true);
    try {
      const next = await getGitInstallPlan(attemptId, { isCurrent });
      if (isCurrent() && !accept(next, expected)) setLoadFailed(true);
    } catch {
      if (isCurrent()) setLoadFailed(true);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  /**
   * Explicit click on the primary "Install" button after supplying required
   * connections or settings: flush active edits, arm the in-memory fast path,
   * and confirm immediately without waiting for SETTLE_MS.
   */
  const submitInstall = async (
    fromStoreClick?: GitInstallPlanResponse,
    displayedCustomerConsent?: NonNullable<Awaited<ReturnType<typeof currentCustomerRunnerConsent>>>,
  ): Promise<void> => {
    if (submitPending() || (mutating() && mutating() !== "answer") || reviewHeld() || locked() || confirming()) return;
    const expected = epoch;
    const clickIsCurrent = () => fromStoreClick === undefined ||
      (response() === fromStoreClick && !hasManualEdit && fromStoreClick.canCreateInBackground === true &&
       fromStoreClick.canInstallInBackground === true && planIncludedInInstall(fromStoreClick));
    setSubmitPending(true);
    try {
      if (!(await waitForAnswerRun()) || !clickIsCurrent()) return;
      if (disposed || expected !== epoch || reviewHeld() || locked() || confirming() || (mutating() && mutating() !== "answer")) return;
      if (settingsEditing().size > 0) setSettingsEditing(new Set<string>());
      const nameSaved = nameEditing() ? await saveName() : true;
      if (versionDraft() !== undefined) commitVersion();
      if (!nameSaved) return;
      if (!(await waitForAnswerRun())) return;
      if (disposed || expected !== epoch || reviewHeld() || locked() || confirming() || mutating()) return;
      if (nameInvalid()) return;
      if (outdated()) {
        void replan();
        return;
      }
      const current = response();
      if (current?.userAction.kind === "provide_inputs" && view().readyToConfirm) {
        if (current.installPlan.runnerComputeProvider === "operator") {
          if (billingReadOnly()) {
            setError(t("installStore.runnerReadOnly"));
            return;
          }
          const included = planIncludedInInstall(current);
          const profileId = current.installPlan.options.runnerProfileId;
          const displayed = current.planExecutionReview;
          if (!profileId || !displayed || displayed.status !== "ready") {
            setError(t(executionReviewProblemKey(displayed?.status ?? "unavailable")));
            return;
          }
          const isCurrent = () => !disposed && expected === epoch && response()?.installPlan.id === current.installPlan.id;
          let fresh: GitInstallPlanResponse;
          let settings: Awaited<ReturnType<typeof readInstallRunnerSettings>>;
          try {
            [fresh, settings] = await Promise.all([
              getGitInstallPlan(current.installPlan.id, { isCurrent }),
              readInstallRunnerSettings(current.installPlan.workspaceId || undefined, { isCurrent }),
            ]);
          } catch {
            if (isCurrent()) setError(t("installStore.executionUnavailable"));
            return;
          }
          if (!isCurrent() || response() !== current || !clickIsCurrent()) return;
          const decision = installExecutionDecision(profileId, settings);
          const reviewed = fresh.planExecutionReview;
          const prepared = preparedCreateReview(current, drafts());
          if (fresh.installPlan.id !== current.installPlan.id || fresh.installPlan.workspaceId !== current.installPlan.workspaceId ||
            fresh.installPlan.generation !== current.installPlan.generation || fresh.installPlan.options.runnerProfileId !== profileId ||
            fresh.userAction.kind !== "provide_inputs" || !reviewed || reviewed.status !== "ready" ||
            planIncludedInInstall(fresh) !== included ||
            fresh.preparedCreateReviewId !== current.preparedCreateReviewId ||
            fresh.preparedInstallerMcp !== current.preparedInstallerMcp ||
            fresh.canCreateInBackground !== current.canCreateInBackground ||
            fresh.canInstallInBackground !== current.canInstallInBackground ||
            (prepared !== undefined && (!samePreparedCreateScope(current, fresh) ||
              preparedCreateReview(fresh, drafts()) !== prepared)) ||
            reviewed.priceReviewId !== displayed.priceReviewId ||
            reviewed.capsuleId !== displayed.capsuleId || reviewed.planRunId !== displayed.planRunId ||
            decision.kind !== "operator") {
            if (fresh.installPlan.id === current.installPlan.id &&
              fresh.installPlan.workspaceId === current.installPlan.workspaceId &&
              fresh.installPlan.generation === current.installPlan.generation &&
              fresh.userAction.kind === "provide_inputs" && response() === current) accept(fresh, expected);
            setError(t(decision.kind === "blocked"
              ? executionReviewProblemKey(decision.reason) : "installStore.executionReviewChanged"));
            return;
          }
          const acknowledgment: NonNullable<PatchGitInstallPlanRequest["planExecutionReview"]> = {
            runnerProfileId: profileId, runnerPreferenceRevision: decision.revision,
            payer: "operator", priceReviewId: reviewed.priceReviewId, acknowledged: true,
            capsuleId: reviewed.capsuleId, planRunId: reviewed.planRunId,
          };
          autoSentFor = `${current.installPlan.id}:${editVersion()}`;
          setArmed(true);
          setAutoApplyArmed(false);
          if (included) {
            // The button represents the input confirmation. Do not mint a new
            // spending acknowledgement, including on an old or resumed tab.
            await confirm(true, undefined, undefined, current);
          } else {
            const prepared = !editing() && !outdated() && nameDraft() === undefined &&
              refDraft() === undefined && bindingsToSend() === undefined &&
              interfaceLinksToSend() === undefined
              ? preparedCreateReview(current, drafts()) : undefined;
            await confirm(true, acknowledgment, undefined, undefined, prepared,
              fromStoreClick === undefined && prepared !== undefined && current.preparedInstallerMcp === true);
          }
          return;
        }
        if (current.installPlan.customerApprovalRequired) {
          if (billingReadOnly()) {
            setError(t("installStore.runnerReadOnly"));
            return;
          }
          const profileId = current.installPlan.options.runnerProfileId;
          if (!profileId) {
            setError(t("installStore.executionUnavailable"));
            return;
          }
          const isCurrent = () => !disposed && expected === epoch && response()?.installPlan.id === current.installPlan.id;
          const workspaceId = current.installPlan.workspaceId || undefined;
          let fresh: GitInstallPlanResponse;
          let settings: Awaited<ReturnType<typeof readInstallRunnerSettings>>;
          try {
            [fresh, settings] = await Promise.all([
              getGitInstallPlan(current.installPlan.id, { isCurrent }),
              readInstallRunnerSettings(workspaceId, { isCurrent }),
            ]);
          } catch {
            if (isCurrent()) setError(t("installStore.executionUnavailable"));
            return;
          }
          if (!isCurrent()) return;
          const decision = installExecutionDecision(profileId, settings);
          const approved = await currentCustomerRunnerConsent(profileId, settings, { isCurrent });
          if (!isCurrent() || response() !== current || !clickIsCurrent()) return;
          if (billingReadOnly()) {
            setError(t("installStore.runnerReadOnly"));
            return;
          }
          if (fresh.installPlan.id !== current.installPlan.id ||
            fresh.installPlan.workspaceId !== current.installPlan.workspaceId ||
            fresh.installPlan.options.runnerProfileId !== profileId ||
            fresh.installPlan.generation !== current.installPlan.generation ||
            fresh.userAction.kind !== "provide_inputs" || !fresh.installPlan.customerApprovalRequired ||
            decision.kind !== "customer" || !decision.approvalRequired || !approved ||
            !displayedCustomerConsent || JSON.stringify(approved) !== JSON.stringify(displayedCustomerConsent)) {
            setError(t(decision.kind === "blocked"
              ? executionReviewProblemKey(decision.reason) : "installStore.executionReviewChanged"));
            return;
          }
          autoSentFor = `${current.installPlan.id}:${editVersion()}`;
          setArmed(true);
          setAutoApplyArmed(true);
          await confirm(true, undefined, approved);
          return;
        }
        autoSentFor = `${current.installPlan.id}:${editVersion()}`;
        setArmed(true);
        setAutoApplyArmed(true);
        await confirm(true);
      }
    } finally {
      if (!disposed && expected === epoch) setSubmitPending(false);
    }
  };

  // A Store click can finish setup once, while its exact page is still open.
  // A replay, a pasted link, editing, or needing a choice all end that intent.
  createEffect(() => {
    const directId = directInstallId();
    if (!directId || disposed || submitPending() || mutating() || confirming() || loading()) return;
    const current = response();
    if (current?.installPlan.id !== directId || current.invalidated || hasManualEdit ||
      !armed() || billingReadOnly() || outdated() || locked()) {
      setDirectInstallId(undefined);
      return;
    }
    if (current.userAction.kind === "wait") return;
    setDirectInstallId(undefined);
    if (current.canCreateInBackground !== true || !canHandOffInstall(current, drafts()) ||
      !planIncludedInInstall(current) || !view().readyToConfirm || editing() ||
      bindingsToSend() !== undefined || interfaceLinksToSend() !== undefined || nameInvalid()) return;
    untrack(() => void submitInstall(current));
  });

  const disarmAutoApply = () => {
    setAutoApplyArmed(false);
  };

  const isFreshSession = () =>
    Boolean(startedInSessionId() && startedInSessionId() === response()?.installPlan.id);

  /**
   * An Apply started for the reviewed Plan: from now on nothing on the
   * screen changes what is being installed. The screen keeps showing what
   * it applies until the install finishes.
   */
  const lockAnswers = () => {
    setLocked(true);
  };

  /** Retire this view without dropping the original job on a mismatched link. */
  const leaveView = () => {
    halt();
    forgetSession();
  };

  const finish = () => {
    forgetActivity();
    leaveView();
  };

  return {
    response,
    view,
    loading,
    driving,
    mutating,
    confirming,
    submitPending,
    error,
    reviewManagement,
    setError,
    drafts,
    setDraft,
    connectionSettings,
    settingsChoicesLoading,
    loadConnectionSettings,
    applyConnectionSettings,
    useStandardPublicUrl,
    commitDraft,
    nameDraft,
    setNameDraft,
    versionDraft,
    setVersionDraft,
    commitVersion,
    resolvedVersion,
    latestSelected,
    sheet,
    reviewSummary,
    editReviewSummary,
    connectionRows,
    interfaceRows,
    refDraft,
    outdated,
    replanning,
    locked,
    lockAnswers,
    holdReview,
    autoApplyArmed,
    disarmAutoApply,
    submittingInstall,
    installDispatched,
    pendingBackgroundId,
    backgroundReceiptUnconfirmedId,
    backgroundReadFailed,
    backgroundRetrying,
    retryBackgroundRead: () => {
      if (backgroundRetrying() || !pendingBackgroundId()) return;
      setBackgroundRetrying(true);
      setBackgroundRetry((value) => value + 1);
    },
    rememberSubmission,
    isFreshSession,
    submitInstall,
    preparedCreateHandoffEligible: () => !editing() && !outdated() &&
      nameDraft() === undefined && refDraft() === undefined && bindingsToSend() === undefined &&
      interfaceLinksToSend() === undefined &&
      preparedCreateReview(response(), drafts()) !== undefined,
    start,
    paidReplacementPending,
    confirmPaidReplacement,
    customerReplacementPending,
    confirmCustomerReplacement,
    retryInspection,
    resume,
    chooseModule,
    chooseConnection,
    chooseInterface,
    adoptConnection,
    saveName,
    changeVersion,
    confirm,
    discard,
    recoveryModule,
    async refreshConnections() {
      if (locked() || mutating() || loading() || confirming() || response()?.userAction.kind !== "provide_inputs") return;
      const plan = response()!.installPlan;
      const expected = epoch;
      const session = currentSessionCheck();
      const isCurrent = () => !disposed && session() && expected === epoch &&
        response()?.installPlan.id === plan.id && response()?.installPlan.workspaceId === plan.workspaceId;
      setArmed(false);
      setAutoApplyArmed(false);
      setLoading(true);
      setError(undefined);
      try {
        const next = await getGitInstallPlan(plan.id, { isCurrent });
        if (isCurrent() && (next.installPlan.workspaceId !== plan.workspaceId || !accept(next, expected))) {
          setError(t("installStore.error.unavailable"));
        }
      } catch {
        if (isCurrent()) setError(t("installStore.error.unavailable"));
      } finally {
        if (!disposed && expected === epoch) setLoading(false);
      }
    },
    restart,
    reload,
    leaveView,
    finish,
  };
}

export type InstallAttempt = ReturnType<typeof useInstallAttempt>;
