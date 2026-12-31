import type { Capsule, CapsuleAppView, RunType } from "../../lib/control-api-core.ts";
import { ControlApiError, extractRunId } from "../../lib/control-api-core.ts";
import {
  abandonUnappliedCapsule, cancelCapsuleUninstall, deleteCapsule, forceRemoveCapsule,
  getCapsule, getCapsuleApp, readRemovalOffer, type RemovalIntent,
} from "../../lib/control-api-apps.ts";
import { getRun } from "../../lib/control-api-runs.ts";
import { appRemovalStateIssue, isAppRemovalRun, undispatchedRemoval } from "../../lib/app-access.ts";
import { confirmsCapsuleRemoval } from "./app-uninstall-flow-state.ts";
import {
  appUninstallConnectionNotice,
  appUninstallImpactMessage,
  appUninstallRecoveryMode,
  observeUninstallReadback,
} from "../../lib/capsule-uninstall.ts";
import type { ConfirmDialogOptions } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { isTakosEmbeddedRuntime } from "../../lib/runtime-capabilities.ts";
import type { reservedUninstallReview } from "../../lib/uninstall-review-hold.ts";
import type { AppPageSection } from "../../lib/app-url.ts";
import { locale, t } from "../../i18n/index.ts";
import type { AppManagementReads } from "./app-management-reads.ts";
import type { ActiveReview, ReviewSection } from "./AppReviewPanel.tsx";

const UNINSTALL_READ_TIMEOUT_MS = 5_000;

export type RemovalReceipt = NonNullable<ReturnType<typeof reservedUninstallReview>>;

export type ReservedReviewCheckState = {
  readonly receipt: RemovalReceipt;
  readonly state: "checking" | "unconfirmed" | "error";
  readonly message?: string;
};

export type UninstallAttempt = {
  readonly kind: "schedule" | "cancel";
  readonly managementOnly?: true;
  readonly before: Capsule;
  readonly accountId: string | undefined;
  readonly principalId: string | undefined;
  readonly sessionIsCurrent: () => boolean;
  readonly epoch: number;
  readonly message?: string;
};

export interface UninstallRuntimeRefs {
  readController: AbortController | undefined;
  confirmation: AbortController | undefined;
  readFlight: Promise<unknown> | undefined;
  immediateAttempt: { readonly scope: string; readonly key: string } | undefined;
}

export interface UninstallActionContext {
  readonly refs: UninstallRuntimeRefs;
  readonly capsule: () => Capsule | undefined;
  readonly app: () => CapsuleAppView | undefined;
  readonly applied: () => boolean;
  readonly displayName: () => string;
  readonly isOwner: () => boolean;
  readonly ownsPage: () => boolean;
  readonly uninstallBusy: () => boolean;
  readonly setUninstallBusy: (busy: boolean) => void;
  readonly setUninstallError: (message: string | undefined) => void;
  readonly uninstallRecovery: () => UninstallAttempt | undefined;
  readonly setUninstallRecovery: (attempt: UninstallAttempt | undefined) => void;
  readonly uninstallReadPending: () => boolean;
  readonly setUninstallReadPending: (pending: boolean) => void;
  readonly reviewBusy: () => boolean;
  readonly sectionError: () => { readonly uninstallPlanUnconfirmed?: true } | undefined;
  readonly setSectionError: (value: undefined) => void;
  readonly setNotice: (value: undefined) => void;
  readonly setReview: (next: ActiveReview | undefined) => void;
  readonly uninstallScope: () => string;
  readonly nextUninstallEpoch: () => number;
  readonly uninstallAttempt: (kind: UninstallAttempt["kind"], before: Capsule) => UninstallAttempt;
  readonly sameUninstallScope: (operation: UninstallAttempt) => boolean;
  readonly ownsUninstall: (operation: UninstallAttempt) => boolean;
  readonly clearCaches: () => void;
  readonly leaveRemovedApp: () => void;
  readonly leaveDetachedApp: () => void;
  readonly openSection: (section: AppPageSection) => void;
  readonly scrollToReview: () => void;
  readonly confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  readonly refetchContext: AppManagementReads["refetchContext"];
  readonly refetchApp: AppManagementReads["refetchApp"];
  readonly refetchHistory: (info?: { readonly isCurrent?: () => boolean; readonly signal?: AbortSignal }) => unknown;
  readonly startReview: (
    section: ReviewSection,
    purpose: "uninstall",
    create: (isCurrent: () => boolean) => Promise<string | null | undefined>,
    options: {
      readonly restartable?: boolean;
      readonly action?: "uninstall_now";
      readonly seamless?: true;
    },
  ) => Promise<void>;
}

/** One read-only pair; it never retries a mutation or waits indefinitely. */
export async function executeRereadUninstall(
  ctx: UninstallActionContext,
  operation: UninstallAttempt,
  mode: "observe" | "refresh-reservation" = "observe",
) {
  if (!ctx.ownsUninstall(operation) || ctx.refs.readFlight) return "unverified" as const;
  ctx.clearCaches();
  const controller = new AbortController();
  ctx.refs.readController = controller;
  const scope = { signal: controller.signal, isCurrent: () => ctx.ownsUninstall(operation) };
  // Refreshing the reactive view of a removed app unmounts this workspace
  // before both reads return. Observe a lost detach reply without publishing
  // half of the result or turning it into a cloud removal receipt.
  const observingDetach = mode === "observe" && operation.managementOnly && ctx.uninstallRecovery();
  const fresh = { ...scope, cache: "no-store" as const };
  const reads = Promise.allSettled([
    Promise.resolve().then(async () => {
      if (!scope.isCurrent()) return;
      return observingDetach
        ? { capsule: await getCapsule(operation.before.id, fresh) }
        : ctx.refetchContext(scope);
    }),
    Promise.resolve().then(() => {
      if (!scope.isCurrent()) return;
      return observingDetach
        ? getCapsuleApp(operation.before.id, { ...fresh, workspaceId: operation.before.workspaceId })
        : ctx.refetchApp(scope);
    }),
  ]);
  ctx.refs.readFlight = reads;
  ctx.setUninstallReadPending(true);
  // Keep a non-cooperative transport single-flight even after our deadline.
  void reads.finally(() => {
    if (ctx.refs.readFlight !== reads) return;
    ctx.refs.readFlight = undefined;
    ctx.setUninstallReadPending(false);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      reads,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { controller.abort(); resolve(undefined); }, UNINSTALL_READ_TIMEOUT_MS);
      }),
    ]);
    if (!ctx.ownsUninstall(operation) || !result) return "unverified" as const;
    const [context, view] = result;
    return context.status === "fulfilled" && context.value && view.status === "fulfilled" && view.value
      ? observeUninstallReadback(operation.kind, operation.before, context.value.capsule, view.value)
      : "unverified" as const;
  } finally {
    clearTimeout(timer);
    if (ctx.refs.readController === controller && !ctx.refs.readFlight) {
      ctx.refs.readController = undefined;
    }
  }
}

export async function executeRecoverUninstall(
  ctx: UninstallActionContext,
  operation: UninstallAttempt,
): Promise<void> {
  if (!ctx.ownsUninstall(operation)) return;
  ctx.setUninstallRecovery(operation);
  let observed = await executeRereadUninstall(ctx, operation);
  if (!ctx.ownsUninstall(operation)) return;
  if (operation.managementOnly && observed === "reservation") {
    // Observing a lost detach reply deliberately left both views untouched.
    // A concurrent cloud removal must be reflected in the page before we
    // clear recovery and let the owner act again. Never repeat the POST.
    observed = await executeRereadUninstall(ctx, operation, "refresh-reservation");
    if (!ctx.ownsUninstall(operation)) return;
  }
  if (observed === "removed") {
    ctx.setUninstallRecovery(undefined);
    if (operation.managementOnly) ctx.leaveDetachedApp();
    else ctx.leaveRemovedApp();
  } else if (observed === "cancelled" || observed === "reservation") {
    // Show the current reservation as fact without attributing it to this request.
    ctx.setUninstallRecovery(undefined);
    ctx.setUninstallError(undefined);
  } else {
    ctx.setUninstallError(operation.message);
  }
}

export async function executeRetryUninstallRead(ctx: UninstallActionContext): Promise<void> {
  const operation = ctx.uninstallRecovery();
  if (!operation || !ctx.ownsUninstall(operation) || ctx.uninstallBusy() || ctx.uninstallReadPending()) return;
  ctx.setUninstallBusy(true);
  try { await executeRecoverUninstall(ctx, operation); }
  finally { if (ctx.sameUninstallScope(operation)) ctx.setUninstallBusy(false); }
}

interface RemovalTerms {
  readonly approvalHeader?: string;
  readonly cost?: string;
  readonly details?: { readonly label: string; readonly text: string };
  readonly confirmText?: string;
}

function canAcceptCost(terms: RemovalTerms) {
  return !terms.approvalHeader || (!billingReadOnly() && !isTakosEmbeddedRuntime());
}

function sameRemoval(ctx: UninstallActionContext, request: UninstallAttempt, shown: CapsuleAppView): boolean {
  const current = ctx.capsule();
  const app = ctx.app();
  const prior = request.before;
  if (!current || !app || !ctx.ownsUninstall(request)) return false;
  const reviewedRun = request.managementOnly ? undispatchedRemoval(shown) : undefined;
  if (reviewedRun !== undefined) {
    if (undispatchedRemoval(app) !== reviewedRun || current.updatedAt !== prior.updatedAt) return false;
  } else if (appRemovalStateIssue(app) || appRemovalStateIssue(shown)) return false;
  const plan = (row: CapsuleAppView) =>
    row.progress.review?.runType === "destroy_plan" ? row.progress.review.runId : undefined;
  const removal = (row: CapsuleAppView) =>
    isAppRemovalRun(row.latestRun?.type) ? row.latestRun?.id : undefined;
  return current.currentStateVersionId === prior.currentStateVersionId &&
    current.currentStateGeneration === prior.currentStateGeneration &&
    current.installConfigId === prior.installConfigId &&
    current.customerApprovalRequired === prior.customerApprovalRequired &&
    current.operatorApprovalRequired === prior.operatorApprovalRequired &&
    current.uninstall?.id === prior.uninstall?.id && current.uninstall?.revision === prior.uninstall?.revision &&
    app.uninstall.mode === shown.uninstall.mode && app.uninstall.graceDays === shown.uninstall.graceDays &&
    plan(app) === plan(shown) && removal(app) === removal(shown) &&
    app.incomplete?.includes("links") === shown.incomplete?.includes("links") &&
    appUninstallConnectionNotice(app) === appUninstallConnectionNotice(shown) &&
    appUninstallImpactMessage(app.uninstall.impact?.usedBy, ctx.displayName(), locale()) ===
      appUninstallImpactMessage(shown.uninstall.impact?.usedBy, ctx.displayName(), locale());
}

/** Obtain the same terms the server will recheck on DELETE. Never probe a
 * destructive endpoint to find out whether the work costs money. */
async function removalTerms(
  ctx: UninstallActionContext, request: UninstallAttempt, shown: CapsuleAppView,
  confirmation: AbortController, intent: RemovalIntent | undefined,
): Promise<RemovalTerms | undefined> {
  const capsule = request.before;
  if (!intent) return {}; // An unapplied draft or an existing destroy Plan.
  const operator = capsule.operatorApprovalRequired;
  const customer = capsule.customerApprovalRequired;
  if (!operator && !customer) return {};
  const isCurrent = () => !confirmation.signal.aborted && ctx.refs.confirmation === confirmation &&
    sameRemoval(ctx, request, shown);
  if (operator === "unavailable" || customer === "unavailable" || (operator && customer)) {
    ctx.setUninstallError(t("app.uninstall.costUnavailable"));
    return;
  }
  if (billingReadOnly() || isTakosEmbeddedRuntime()) {
    ctx.setUninstallError(t("app.uninstall.costReadOnly"));
    return;
  }
  ctx.setUninstallBusy(true);
  ctx.setUninstallError(undefined);
  try {
    const result = await readRemovalOffer(capsule, intent, { isCurrent, signal: confirmation.signal });
    if (!isCurrent()) return;
    if ("existingPlanRunId" in result) {
      // A lost receipt is a readback, not permission to remove again.
      await executeRereadUninstall(ctx, request);
      if (ctx.ownsUninstall(request)) ctx.setUninstallError(t("app.uninstall.alreadyRequested"));
      return;
    }
    const review = result.review;
    if (billingReadOnly() || isTakosEmbeddedRuntime()) {
      ctx.setUninstallError(t("app.uninstall.costReadOnly"));
      return;
    }
    if (!review || review.computeProvider !== (operator ? "operator" : "customer")) {
      ctx.setUninstallError(t("app.uninstall.costUnavailable"));
      return;
    }
    const destination = review.destinationLabel.trim();
    return {
      approvalHeader: `confirm:${review.reviewId}`,
      cost: operator ? t("app.uninstall.operatorCost", {
        destination: destination === "Takoserver" ? destination : `Takoserver (${destination})`,
      }) : t("app.uninstall.customerCost", { destination }),
      ...(operator ? { details: {
        label: t("app.uninstall.costDetails"),
        text: t("app.uninstall.operatorCostDetails", {
          destination: destination === "Takoserver" ? destination : `Takoserver (${destination})`,
        }),
      } } : {}),
    };
  } catch (cause) {
    if (isCurrent()) ctx.setUninstallError(cause instanceof ControlApiError &&
      [401, 402, 403, 429].includes(cause.status)
      ? friendlyError(cause, t).message : t("app.uninstall.costUnavailable"));
    return;
  } finally {
    if (ctx.sameUninstallScope(request)) ctx.setUninstallBusy(false);
  }
}

export async function executeScheduleUninstall(ctx: UninstallActionContext): Promise<void> {
  const inst = ctx.capsule();
  if (!inst || !ctx.isOwner() || ctx.uninstallBusy() || ctx.sectionError()?.uninstallPlanUnconfirmed) return;
  const view = ctx.app();
  if (!view || appRemovalStateIssue(view)) return;
  const selection = ctx.uninstallAttempt("schedule", inst);
  const terms = view.uninstall;
  const days = terms.mode === "scheduled" ? terms.graceDays : undefined;
  const connectionNotice = view && appUninstallConnectionNotice(view);
  const uninstallImpact = appUninstallImpactMessage(view?.uninstall.impact?.usedBy, ctx.displayName(), locale());
  ctx.refs.confirmation?.abort();
  const confirmation = new AbortController();
  ctx.refs.confirmation = confirmation;
  const applied = ctx.applied();
  if (applied && (days === undefined || !Number.isSafeInteger(days) || days < 0)) {
    ctx.refs.confirmation = undefined;
    ctx.setUninstallError(t("app.uninstall.costUnavailable"));
    return;
  }
  const termsQuote = await removalTerms(ctx, selection, view, confirmation,
    applied && days !== undefined ? { action: "uninstall", graceDays: days } : undefined);
  if (!termsQuote || confirmation.signal.aborted || !sameRemoval(ctx, selection, view) ||
    ctx.applied() !== applied || !canAcceptCost(termsQuote)) {
    if (ctx.refs.confirmation === confirmation) ctx.refs.confirmation = undefined;
    return;
  }
  const messageKey = days === 0 ? "app.uninstall.confirmWithoutGrace" : "app.uninstall.confirmGrace";
  const ok = await ctx.confirm({
    signal: confirmation.signal,
    title: t("app.uninstall.confirmTitle"),
    message: [
      !ctx.applied()
        ? t("app.uninstall.confirmUnapplied", { name: ctx.displayName() })
        : days !== undefined
          ? t(messageKey, { name: ctx.displayName(), days })
          : t("app.uninstall.confirmMessage", { name: ctx.displayName() }),
      connectionNotice ? t(connectionNotice) : undefined,
      uninstallImpact,
      ctx.app()?.incomplete?.includes("links") ? t("app.links.unreadable") : undefined,
      termsQuote.cost,
    ].filter(Boolean).join("\n\n"),
    confirmText: termsQuote.confirmText ?? t(applied ? "app.uninstall.schedule" : "app.uninstall.cta"),
    details: termsQuote.details,
    cancelText: t("common.cancel"),
    danger: true,
  });
  if (ctx.refs.confirmation === confirmation) ctx.refs.confirmation = undefined;
  const current = ctx.app();
  if (!ok || !current || confirmation.signal.aborted || !sameRemoval(ctx, selection, view) ||
    applied !== ctx.applied() || !canAcceptCost(termsQuote) ||
    appRemovalStateIssue(current) || current.uninstall.mode !== terms.mode ||
    current.uninstall.graceDays !== terms.graceDays || !ctx.ownsUninstall(selection) ||
    ctx.uninstallBusy() || ctx.sectionError()?.uninstallPlanUnconfirmed) return;
  const operation = { ...selection, epoch: ctx.nextUninstallEpoch() };
  ctx.setUninstallBusy(true);
  ctx.setUninstallError(undefined);
  ctx.setUninstallRecovery(undefined);
  try {
    const isCurrent = () => ctx.ownsUninstall(operation);
    if (!applied) {
      const removed = await abandonUnappliedCapsule(inst, { isCurrent });
      if (!isCurrent()) return;
      if (removed) ctx.leaveRemovedApp();
      else await executeRecoverUninstall(ctx, operation);
      return;
    }
    const result = await deleteCapsule(inst.id, { isCurrent, approvalHeader: termsQuote.approvalHeader });
    if (!ctx.ownsUninstall(operation)) return;
    if (!result) return;
    if (confirmsCapsuleRemoval(result, inst)) {
      ctx.leaveRemovedApp();
      return;
    }
    await executeRecoverUninstall(ctx, operation);
  } catch (cause) {
    if (!ctx.ownsUninstall(operation)) return;
    if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
      ctx.setUninstallError(friendlyError(cause, t).message);
      await executeRereadUninstall(ctx, operation);
      return;
    }
    await executeRecoverUninstall(ctx, { ...operation, message: friendlyError(cause, t).message });
  } finally {
    if (ctx.sameUninstallScope(operation)) ctx.setUninstallBusy(false);
  }
}

export async function executeCancelUninstall(ctx: UninstallActionContext): Promise<void> {
  const inst = ctx.capsule();
  if (!inst || !ctx.isOwner() || ctx.uninstallBusy()) return;
  const uninstallId = ctx.app()?.uninstall.scheduled?.id;
  const operation = { ...ctx.uninstallAttempt("cancel", inst), epoch: ctx.nextUninstallEpoch() };
  const scope = { isCurrent: () => ctx.ownsUninstall(operation) };
  ctx.setUninstallBusy(true);
  ctx.setUninstallError(undefined);
  ctx.setUninstallRecovery(undefined);
  try {
    if (!uninstallId || inst.uninstall?.id !== uninstallId) {
      ctx.setUninstallError(t("app.uninstall.reservationChanged"));
      await executeRereadUninstall(ctx, operation);
      return;
    }
    await cancelCapsuleUninstall(inst.id, uninstallId, scope);
    if (!scope.isCurrent()) return;
    await executeRecoverUninstall(ctx, operation);
    if (scope.isCurrent()) {
      // The current app and reservation determine the outcome. History can refresh separately.
      void Promise.resolve(ctx.refetchHistory({ ...scope, signal: AbortSignal.timeout(UNINSTALL_READ_TIMEOUT_MS) }))
        .catch(() => undefined);
    }
  } catch (cause) {
    if (!scope.isCurrent()) return;
    if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
      ctx.setUninstallError(cause.reason === "capsule_uninstall_reservation_changed"
        ? t("app.uninstall.reservationChanged")
        : friendlyError(cause, t).message);
      await executeRereadUninstall(ctx, operation);
      return;
    }
    await executeRecoverUninstall(ctx, { ...operation, message: friendlyError(cause, t).message });
  } finally {
    if (ctx.sameUninstallScope(operation)) ctx.setUninstallBusy(false);
  }
}

export async function executeForceRemoveCapsule(ctx: UninstallActionContext): Promise<void> {
  const inst = ctx.capsule();
  const shown = ctx.app();
  if (!inst || !shown?.applied || shown.uninstall.scheduled || shown.progress.run ||
    shown.state === "uninstalling" || shown.state === "uninstall_scheduled" ||
    !ctx.isOwner() || ctx.uninstallBusy() || ctx.reviewBusy() ||
    ctx.uninstallRecovery() || ctx.sectionError()?.uninstallPlanUnconfirmed) return;
  const reviewedRun = undispatchedRemoval(shown);
  if (appRemovalStateIssue(shown) && !reviewedRun) return;
  const selection = { ...ctx.uninstallAttempt("schedule", inst), managementOnly: true as const };
  ctx.refs.confirmation?.abort();
  const confirmation = new AbortController();
  ctx.refs.confirmation = confirmation;
  const ok = await ctx.confirm({
    signal: confirmation.signal,
    title: t("app.uninstall.forceRemoveConfirmTitle", { name: ctx.displayName() }),
    message: t(reviewedRun ? "app.uninstall.undispatchedConfirm" : "app.uninstall.forceRemoveConfirmBody"),
    confirmText: t("app.uninstall.forceRemoveCta"),
    cancelText: t("common.cancel"),
    danger: true,
  });
  if (ctx.refs.confirmation === confirmation) ctx.refs.confirmation = undefined;
  if (!ok || !ctx.ownsUninstall(selection) || ctx.uninstallBusy() || ctx.reviewBusy() ||
    ctx.uninstallRecovery() || ctx.sectionError()?.uninstallPlanUnconfirmed ||
    !sameRemoval(ctx, selection, shown)) return;
  const operation = { ...selection, epoch: ctx.nextUninstallEpoch() };
  ctx.setUninstallBusy(true);
  ctx.setUninstallError(undefined);
  ctx.setUninstallRecovery(undefined);
  try {
    const result = await forceRemoveCapsule(inst.id, {
      isCurrent: () => ctx.ownsUninstall(operation), expected: operation.before,
      ...(reviewedRun ? { expectedUndispatchedDestroyRunId: reviewedRun } : {}),
    });
    if (!ctx.ownsUninstall(operation)) return;
    if (result.capsule?.status === "destroyed" && result.capsule.id === inst.id &&
      result.capsule.workspaceId === inst.workspaceId && (result.forceRemoved || result.alreadyDeleted)) {
      ctx.leaveDetachedApp();
      return;
    }
    await executeRecoverUninstall(ctx, operation);
  } catch (cause) {
    if (!ctx.ownsUninstall(operation)) return;
    if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
      ctx.setUninstallError(friendlyError(cause, t).message);
      await executeRereadUninstall(ctx, operation);
      return;
    }
    // A lost success response must never submit another removal or claim
    // that the provider destroyed the app. Recovery only re-reads the app.
    await executeRecoverUninstall(ctx, { ...operation, message: friendlyError(cause, t).message });
  } finally {
    if (ctx.sameUninstallScope(operation)) ctx.setUninstallBusy(false);
  }
}

function resolveImmediateUninstallKey(
  refs: UninstallRuntimeRefs,
  uninstallScope: string,
  stateVersionId: string | undefined,
  latestRemovalId: string | undefined,
): string {
  let immediateUninstallAttempt: { readonly scope: string; readonly key: string } | undefined = refs.immediateAttempt;
  const scope = JSON.stringify([uninstallScope, stateVersionId, latestRemovalId]);
  const storageKey = `takosumi.immediate-uninstall:${uninstallScope}`;
  if (immediateUninstallAttempt?.scope === scope) return immediateUninstallAttempt.key;
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "null");
    if (saved?.scope === scope && typeof saved.key === "string" &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(saved.key)) {
      immediateUninstallAttempt = { scope, key: saved.key };
      refs.immediateAttempt = immediateUninstallAttempt;
      return saved.key as string;
    }
  } catch {
    // Continue with the live page's key if session storage is unavailable.
  }
  const key = randomUuid();
  immediateUninstallAttempt = { scope, key };
  refs.immediateAttempt = immediateUninstallAttempt;
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify(immediateUninstallAttempt));
  } catch {
    // Keep the in-memory attempt when persistence is unavailable.
  }
  return key;
}

/**
 * 1-confirm seamless immediate uninstall: opens one clean confirmation dialog,
 * then either discards an unapplied draft or drives AppUninstallFlow through
 * the backend §10.6 destroy pipeline and returns cleanly to Home with a toast.
 */
export async function executeConfirmAndUninstall(ctx: UninstallActionContext): Promise<void> {
  const inst = ctx.capsule();
  const view = ctx.app();
  if (!inst || !view || !ctx.isOwner() || ctx.uninstallBusy() || ctx.reviewBusy() || ctx.uninstallRecovery() || ctx.sectionError()?.uninstallPlanUnconfirmed) return;
  const isDiscard = view.uninstall.mode === "discard" || !ctx.applied();
  if (!isDiscard && (appUninstallConnectionNotice(view) || appUninstallRecoveryMode(view) === "unavailable")) {
    ctx.openSection("danger");
    return;
  }
  if (appRemovalStateIssue(view)) return;
  const selection = ctx.uninstallAttempt("schedule", inst);
  const uninstallImpact = appUninstallImpactMessage(view.uninstall.impact?.usedBy, ctx.displayName(), locale());
  ctx.refs.confirmation?.abort();
  const confirmation = new AbortController();
  ctx.refs.confirmation = confirmation;
  const priorPlan = view.progress.review?.runType === "destroy_plan" ? view.progress.review.runId : undefined;
  const idempotencyKey = isDiscard || priorPlan ? undefined : resolveImmediateUninstallKey(
    ctx.refs, ctx.uninstallScope(), inst.currentStateVersionId,
    isAppRemovalRun(view.latestRun?.type) ? view.latestRun?.id : undefined,
  );
  const termsQuote = await removalTerms(ctx, selection, view, confirmation,
    idempotencyKey ? { action: "remove-now", idempotencyKey } : undefined);
  if (!termsQuote || confirmation.signal.aborted || !sameRemoval(ctx, selection, view)) {
    if (ctx.refs.confirmation === confirmation) ctx.refs.confirmation = undefined;
    return;
  }
  const ok = await ctx.confirm({
    signal: confirmation.signal,
    title: t("app.uninstall.confirmTitleNamed", { name: ctx.displayName() }),
    message: isDiscard
      ? t("app.uninstall.confirmUnapplied", { name: ctx.displayName() })
      : [
          t("app.uninstall.confirmBody"),
          uninstallImpact,
          view.incomplete?.includes("links") ? t("app.links.unreadable") : undefined,
          termsQuote.cost,
        ].filter(Boolean).join("\n\n"),
    confirmText: termsQuote.confirmText ?? t("app.uninstall.cta"),
    details: termsQuote.details,
    cancelText: t("common.cancel"),
    danger: true,
  });
  if (ctx.refs.confirmation === confirmation) ctx.refs.confirmation = undefined;
  const currentInst = ctx.capsule();
  const currentView = ctx.app();
  if (
    !ok || confirmation.signal.aborted || !sameRemoval(ctx, selection, view) ||
    !canAcceptCost(termsQuote) || !currentInst ||
    !currentView ||
    !ctx.isOwner() ||
    !ctx.ownsUninstall(selection) ||
    ctx.uninstallBusy() ||
    ctx.reviewBusy() ||
    Boolean(ctx.uninstallRecovery()) ||
    Boolean(ctx.sectionError()?.uninstallPlanUnconfirmed)
  ) {
    return;
  }
  const currentIsDiscard = currentView.uninstall.mode === "discard" || !ctx.applied();
  if (currentIsDiscard !== isDiscard || appRemovalStateIssue(currentView)) return;
  if (!currentIsDiscard) {
    if (appUninstallConnectionNotice(currentView) || appUninstallRecoveryMode(currentView) === "unavailable") {
      ctx.openSection("danger");
      return;
    }
  }
  if (currentIsDiscard) {
    const operation = { ...selection, epoch: ctx.nextUninstallEpoch() };
    ctx.setUninstallBusy(true);
    ctx.setUninstallError(undefined);
    ctx.setUninstallRecovery(undefined);
    try {
      const removed = await abandonUnappliedCapsule(currentInst, { isCurrent: () => ctx.ownsUninstall(operation) });
      if (!ctx.ownsUninstall(operation)) return;
      if (removed) {
        ctx.leaveRemovedApp();
        return;
      }
      await executeRecoverUninstall(ctx, operation);
    } catch (cause) {
      if (!ctx.ownsUninstall(operation)) return;
      if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
        ctx.setUninstallError(friendlyError(cause, t).message);
        await executeRereadUninstall(ctx, operation);
        return;
      }
      await executeRecoverUninstall(ctx, { ...operation, message: friendlyError(cause, t).message });
    } finally {
      if (ctx.sameUninstallScope(operation)) ctx.setUninstallBusy(false);
    }
    return;
  }
  const pending = currentView.progress.review?.runType === "destroy_plan"
    ? currentView.progress.review
    : undefined;
  if (pending) {
    ctx.setSectionError(undefined);
    ctx.setNotice(undefined);
    ctx.setReview({
      section: "attention",
      purpose: "uninstall",
      planRunId: pending.runId,
      seamless: true,
    });
    queueMicrotask(() => ctx.scrollToReview());
    return;
  }
  if (!idempotencyKey) return;
  void ctx.startReview(
    "attention",
    "uninstall",
    async (isCurrent) => {
      if (!isCurrent() || !sameRemoval(ctx, selection, view) || !canAcceptCost(termsQuote)) return;
      const result = await deleteCapsule(currentInst.id, {
        immediate: true, idempotencyKey, isCurrent, approvalHeader: termsQuote.approvalHeader,
      });
      return extractRunId(result);
    },
    { restartable: false, action: "uninstall_now", seamless: true },
  );
}

export async function executeCheckReservedRemovalReview(input: {
  readonly receipt: RemovalReceipt;
  readonly readReceipt: () => RemovalReceipt | undefined;
  readonly scope: readonly [string | undefined, string | undefined, string | undefined, string];
  readonly getScope: () => readonly [string | undefined, string | undefined, string | undefined, string];
  readonly activeReview: ActiveReview | undefined;
  readonly getReview: () => ActiveReview | undefined;
  readonly epoch: number;
  readonly getEpoch: () => number;
  readonly ownsPage: () => boolean;
  readonly isOwner: () => boolean;
  readonly isStarting: () => boolean;
  readonly uninstallBusy: () => boolean;
  readonly sameReceipt: (expected: RemovalReceipt, current: RemovalReceipt | undefined) => boolean;
  readonly check: ReservedReviewCheckState;
  readonly getReservedReviewCheck: () => ReservedReviewCheckState | undefined;
  readonly setReservedReviewCheck: (next: ReservedReviewCheckState | undefined) => void;
  readonly navigate: (path: string) => void;
}): Promise<void> {
  const { receipt, readReceipt, scope, activeReview, epoch, check } = input;
  const ownsRead = () => input.ownsPage() && input.isOwner() && input.getReview() === activeReview &&
    !input.isStarting() && !input.uninstallBusy() &&
    input.getEpoch() === epoch && input.getScope().every((part, index) => part === scope[index]) &&
    input.sameReceipt(receipt, readReceipt());
  const isCurrent = () => input.getReservedReviewCheck() === check && ownsRead();
  if (!isCurrent()) return;
  try {
    const run = await getRun(receipt.planRunId, { cache: "no-store", isCurrent });
    if (!isCurrent()) return;
    if (run?.id === receipt.planRunId && run.type === "destroy_plan" &&
      run.workspaceId === scope[2] && run.capsuleId === scope[3]) {
      input.navigate(`/runs/${encodeURIComponent(run.id)}`);
    } else {
      input.setReservedReviewCheck({ receipt, state: "unconfirmed" });
    }
  } catch {
    // A reservation does not mean the Plan has committed.
    if (isCurrent()) input.setReservedReviewCheck({ receipt, state: "unconfirmed" });
  } finally {
    if (input.getReservedReviewCheck() === check) input.setReservedReviewCheck(undefined);
  }
}

export type SwitchableRemovalReview = { readonly runId: string; readonly runType: RunType };
