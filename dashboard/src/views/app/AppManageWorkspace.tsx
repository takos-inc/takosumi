/**
 * Lazy management workspace for `/apps/:id` (Wave 14A).
 *
 * Owns all non-Overview state, data reads, and interactive controllers for the
 * installed-app page: attention/problems, in-page review state machine,
 * version/rollback/auto-update, settings/connections, links, created
 * resources/cost, phone chooser pane, paginated history & return restoration,
 * sharing, uninstall/danger/connection-recovery, and working-state polling.
 *
 * Cold healthy `/apps/:id` Overview renders synchronously from
 * `AppManagePage.tsx` without fetching this chunk or its heavy helpers
 * (`app-page-details`, `capsule-uninstall`, `app-attention-problems`,
 * `run-errors`, `app-history-return`, `uninstall-review-hold`,
 * `app-pane-loading`).
 */
import "./app-page-panes.css";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  ErrorBoundary,
  lazy,
  on,
  onCleanup,
  Show,
  Suspense,
  type JSX,
} from "solid-js";
import { useIsRouting, useLocation, useNavigate } from "@solidjs/router";
import { installedReleaseRef, type DestroyProviderConnectionReplacement, type GitRevisionPlan } from "takosumi-contract";
import LazySectionError from "../../components/LazySectionError.tsx";
import { Button, Toast } from "../../components/ui/index.ts";
import {
  type AppRole,
  type Capsule,
  type CapsuleAppAction,
  type CapsuleAppProblem,
  type CapsuleAppView,
  ControlApiError,
  extractRunId,
  type InstallConfig,
  type PublicStateVersion,
  resetAppOwnershipCache,
  type Run,
  type RunType,
} from "../../lib/control-api-core.ts";
import {
  getCapsule,
  getCapsuleProviderBindingSet,
  getStateVersion,
  listStateVersions,
} from "../../lib/control-api-apps-read.ts";
import { getInstallConfig } from "../../lib/control-api-source-read.ts";
import { readRevisionRunnerDestination, type RevisionRunnerDestination } from "../../lib/control-api-revision-runner.ts";
import { AppExecutionReviewCancelled, withAppExecutionReview, type ReviewedAction } from "../../lib/app-execution-review.ts";
import type { CapsuleCurrentResourceInventory } from "../../lib/control-api-apps-manage.ts";
import type { CapsuleRunPage } from "../../lib/control-api-runs-read.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { createAppPaneLoading, type PaneLoaders } from "./app-pane-loading.tsx";
import { chunkLoadErrorMessage, isChunkLoadError } from "../../lib/chunk-error.ts";
import { routeModule } from "../../lib/route-module.ts";
import { type AppManagementReads, type AppReadTrigger, isAppReadRefusal } from "./app-management-reads.ts";
import { checkPinnedStableRelease, resolvePinnedStableRevisionTarget, type PublishedTag, type StableReleaseCheck } from "./pinned-stable-revision.ts";
import type {
  RevisionPlanAttemptScope,
  RevisionPlanAttemptStore,
} from "../../lib/revision-plan-attempt.ts";
import {
  appUninstallConnectionNotice,
  appUninstallFailure,
  appUninstallRecoveryConnections,
  appUninstallRecoveryMode,
  readUninstallPreflight,
} from "../../lib/capsule-uninstall.ts";
import {
  type holdUninstallReview,
  submittedUninstallReview,
  trackSubmittedUninstallReview,
} from "../../lib/uninstall-review-hold.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import {
  appInstalledRef,
  appPrimaryActionLabel,
  appPrimaryStep,
  pendingRecoveryReview,
  appVersionChangeBusy,
  appViewIncomplete,
  isSettled,
  type OpenableAppScreen,
  primaryProblem,
  settledValue,
} from "../../lib/app-page.ts";
import {
  APP_HISTORY_RUN_TYPES,
  mergeAppHistoryPages,
  reviewPurposeForRun,
  stateVersionLabels,
} from "../../lib/app-page-details.ts";
import {
  APP_PAGE_SECTIONS,
  appPageHref,
  installAttemptHref,
  uninstallConnectionsHref,
  type AppPageSection,
} from "../../lib/app-url.ts";
import { clearLoadedCapsuleListCache } from "../../lib/capsule-list-reset.ts";
import type { RetryPlanApi } from "../../lib/run-retry.ts";
import type { InitialRetryOffer, InitialRetryScope } from "../../lib/initial-retry-offer.ts";
import { createCustomerPlanPreview, type CustomerPlanOffer } from "./customer-plan-offer.ts";
import { createRevisionRetry, revisionDestinationIssue, type RetryRevisionOffer } from "./revision-offers.ts";
import { ensurePageMessages, locale, t, type MessageKey } from "../../i18n/index.ts";
import type { ReviewPurpose } from "../new/InstallExecution.tsx";
import { AppSection } from "./app-ui.tsx";
import { attentionBannerRendersPrimaryAction, consolidateAttentionProblems } from "./app-attention-problems.ts";
import { hasPlatformExtensionCapability, isTakosEmbeddedRuntime } from "../../lib/runtime-capabilities.ts";
import { forgetAppHistory, historyReturnKey } from "./app-history-return.ts";
import { appPrimaryAllowed, appRemovalStateIssue, isAppRemovalRun, undispatchedRemoval } from "../../lib/app-access.ts";
import type { AppDangerActionKind, AppDangerController } from "./AppDangerSection.tsx";
import type { ActiveReview, AppReviewPanelController, ReviewSection } from "./AppReviewPanel.tsx";
import type { OwnedOlderHistory } from "./app-secondary-actions.ts";
import type {
  RemovalReceipt,
  ReservedReviewCheckState,
  UninstallActionContext,
  UninstallAttempt,
  UninstallRuntimeRefs,
} from "./app-uninstall-actions.ts";

const loadSecondaryActions = routeModule(() => import("./app-secondary-actions.ts"));
const loadAppsManageApi = routeModule(() => import("../../lib/control-api-apps-manage.ts"));
const loadRunsReadApi = routeModule(() => import("../../lib/control-api-runs-read.ts"));
const loadRunsManageApi = routeModule(() => import("../../lib/control-api-runs-manage.ts"));
const loadConnectionsReadApi = routeModule(() => import("../../lib/control-api-connections-read.ts"));
const loadNotifications = routeModule(() => import("../../lib/notifications.ts"));

const createCapsuleDestroyRecoveryPlan = async (
  ...args: Parameters<typeof import("../../lib/control-api-apps-manage.ts").createCapsuleDestroyRecoveryPlan>
) => {
  const { createCapsuleDestroyRecoveryPlan: run } = await loadAppsManageApi();
  if (args[2]?.isCurrent && !args[2].isCurrent()) return undefined;
  return await run(...args);
};
const getAppConnectionChoices = async (
  ...args: Parameters<typeof import("../../lib/control-api-apps-manage.ts").getAppConnectionChoices>
) => (await loadAppsManageApi()).getAppConnectionChoices(...args);
const getCapsuleUsageSummary = async (
  ...args: Parameters<typeof import("../../lib/control-api-apps-manage.ts").getCapsuleUsageSummary>
) => (await loadAppsManageApi()).getCapsuleUsageSummary(...args);
const getCurrentResourceInventory = async (
  ...args: Parameters<typeof import("../../lib/control-api-apps-manage.ts").getCurrentResourceInventory>
) => (await loadAppsManageApi()).getCurrentResourceInventory(...args);
const getRun = async (
  ...args: Parameters<typeof import("../../lib/control-api-runs-read.ts").getRun>
) => (await loadRunsReadApi()).getRun(...args);
const listCapsuleRuns = async (
  ...args: Parameters<typeof import("../../lib/control-api-runs-manage.ts").listCapsuleRuns>
) => (await loadRunsManageApi()).listCapsuleRuns(...args);
const planCapsule = async (
  ...args: Parameters<typeof import("../../lib/control-api-runs-manage.ts").planCapsule>
) => {
  const { planCapsule: run } = await loadRunsManageApi();
  if (args[1]?.isCurrent && !args[1].isCurrent()) return undefined;
  return await run(...args);
};

/** The server binds this optional locator to the latest failed revision Plan. */
function reAdoptionRevisionFromApp(app: CapsuleAppView | undefined): string | undefined {
  const run = app?.latestRun;
  return run?.type === "plan" && run.status === "failed" && typeof run.revisionPlanId === "string" && run.revisionPlanId.length > 0
    ? run.revisionPlanId : undefined;
}

/** Only a structured, same-app/source target can offer its input context. */
function reAdoptionRevisionFromError(cause: unknown, capsuleId: string, sourceId: string | undefined): string | undefined {
  if (!(cause instanceof ControlApiError) || !sourceId || !cause.body || typeof cause.body !== "object") return undefined;
  const body = cause.body as {
    nextAction?: unknown;
    revisionPlan?: {
      id?: unknown; operation?: unknown; capsuleId?: unknown; sourceId?: unknown; sourceSnapshotId?: unknown;
      compatibilityReportId?: unknown; phase?: unknown; diagnostic?: { code?: unknown }; revision?: { targetRef?: unknown };
    };
  };
  const plan = body.revisionPlan;
  if (!plan || plan.operation !== "revision" || plan.capsuleId !== capsuleId || plan.sourceId !== sourceId ||
    typeof plan.id !== "string" || !plan.id || typeof plan.sourceSnapshotId !== "string" || !plan.sourceSnapshotId ||
    typeof plan.revision?.targetRef !== "string" || !plan.revision.targetRef) return undefined;
  if (cause.code === "revision_already_current" &&
    (typeof plan.compatibilityReportId !== "string" || !plan.compatibilityReportId)) return undefined;
  if (cause.code === "revision_protected_input_required") {
    return cause.status === 409 && plan.diagnostic?.code === "revision_protected_input_required" &&
      body.nextAction === "none" && plan.phase === "failed" ? plan.id : undefined;
  }
  if (cause.code === "revision_protected_input_changed" || cause.code === "capsule_update_held" ||
    cause.code === "revision_compatibility_check_failed") return undefined;
  return plan.phase === "failed" || (cause.code === "re_adoption_target_changed" && body.nextAction === "review_run")
    ? plan.id : undefined;
}

const RevisionRunnerReview = lazy(routeModule(() => import("./RevisionRunnerReview.tsx"), () => ensurePageMessages("install")));
const loadRunReviewMessages = () => ensurePageMessages("run-review");
const AppAttentionSection = lazy(routeModule(() => import("./AppAttentionSection.tsx"), loadRunReviewMessages));
const AppUninstallConnectionRecovery = lazy(routeModule(() => import("./AppUninstallConnectionRecovery.tsx")));
const AppReviewPanel = lazy(routeModule(() => import("./AppReviewPanel.tsx"), loadRunReviewMessages));

function isRevisionAlreadyCurrent(error: unknown): boolean {
  return error instanceof ControlApiError && error.code === "revision_already_current";
}

const paneTitles: Partial<Record<AppPageSection, MessageKey>> = {
  version: "app.version.title",
  history: "app.history.title",
  sharing: "app.sharing.title",
  links: "app.links.title",
  phone: "app.phone.title",
  created: "app.created.title",
  danger: "app.uninstall.title",
};

const sectionTitles: Readonly<Record<AppPageSection, MessageKey>> = {
  attention: "app.problem.title",
  phone: "app.phone.title",
  version: "app.version.title",
  settings: "app.settings.title",
  connections: "app.manage.connections",
  links: "app.links.title",
  created: "app.created.title",
  history: "app.history.title",
  sharing: "app.sharing.title",
  danger: "app.uninstall.title",
};

/** Runs read per history page (the server accepts at most 100). */
export const APP_HISTORY_PAGE_SIZE = 20;

export type { ReviewSection };

const DONE_MESSAGE: Readonly<Record<ReviewPurpose, MessageKey>> = {
  install: "app.review.doneInstall",
  update: "app.review.doneUpdate",
  apply: "app.review.doneApply",
  uninstall: "app.review.doneUninstall",
};

/** States in which the server is still working on the app. */
const IN_PROGRESS_STATES = new Set<CapsuleAppView["state"]>([
  "installing",
  "updating",
  "uninstalling",
]);

/** True only when `AppAttentionSection` has content to show (mirrors `visible()`). */
export function hasAttentionContent(input: {
  readonly app: CapsuleAppView;
  readonly canUninstall?: boolean;
  readonly reviewRunId?: string;
  readonly error?: string;
  readonly notice?: string;
}): boolean {
  const { app } = input;
  if (app.state === "uninstalled") return false;
  if (input.reviewRunId !== undefined || Boolean(input.error) || Boolean(input.notice)) {
    return true;
  }
  const uninstallFailed = appUninstallFailure(app);
  const uninstallBlocked = app.problems.some((problem) => problem.code === "uninstall_blocked");
  if (Boolean(app.uninstall.scheduled || uninstallFailed || uninstallBlocked)) return true;
  if (consolidateAttentionProblems(app.problems, uninstallFailed, false).length > 0) return true;
  if (appViewIncomplete(app, "screen_problems")) return true;
  const awaitingInput = app.progress.installPlanAwaitingInput;
  if (awaitingInput) return true;
  const review = app.progress.review;
  const latest = app.latestRun;
  const awaitingRemovalReview =
    app.state === "needs_attention" &&
    app.applied &&
    !app.uninstall.scheduled &&
    review?.runType === "destroy_plan" &&
    latest?.id === review.runId &&
    latest.type === "destroy_plan" &&
    (latest.status === "waiting_approval" || latest.status === "succeeded");
  if (
    review &&
    (input.canUninstall !== false || !isAppRemovalRun(review.runType)) &&
    review.runId !== input.reviewRunId &&
    (app.state === "installed" || awaitingRemovalReview || pendingRecoveryReview(app))
  ) {
    return true;
  }
  const preparing =
    app.progress.revisionPreparing &&
    !app.progress.run &&
    !app.progress.review &&
    !awaitingInput &&
    input.reviewRunId === undefined;
  if (preparing) return true;
  const stalledRevision =
    !app.progress.revisionPreparing && input.reviewRunId === undefined
      ? app.progress.revisionPlanId
      : undefined;
  return Boolean(stalledRevision);
}

function scrollToSection(section: AppPageSection | "review") {
  const id = section === "review" ? "app-review" : APP_PAGE_SECTIONS[section];
  const target = document.getElementById(id);
  target?.scrollIntoView({ block: "start", behavior: "instant" });
  if (section === "review") target?.focus({ preventScroll: true });
}

export interface AppWorkspacePanes {
  readonly loadDangerBundle: () => Promise<typeof import("./AppDangerSection.tsx")>;
  readonly loadCreatedSection: () => Promise<typeof import("./AppCreatedSection.tsx")>;
  readonly AppSettingsSection: ReturnType<typeof lazy<typeof import("./AppSettingsSection.tsx").default>>;
  readonly AppVersionSection: ReturnType<typeof lazy<typeof import("./AppVersionSection.tsx").default>>;
  readonly AppReAdoptionInputs: ReturnType<typeof lazy<typeof import("./AppReAdoptionInputs.tsx").default>>;
  readonly AppCreatedSection: ReturnType<typeof lazy<typeof import("./AppCreatedSection.tsx").default>>;
  readonly AppHistorySection: ReturnType<typeof lazy<typeof import("./AppHistorySection.tsx").default>>;
  readonly AppLinkedSection: ReturnType<typeof lazy<typeof import("./AppLinkedSection.tsx").default>>;
  readonly AppPhoneSection: ReturnType<typeof lazy<typeof import("./AppPhoneSection.tsx").default>>;
  readonly AppSharingSection: ReturnType<typeof lazy<typeof import("./AppSharingSection.tsx").default>>;
  readonly AppDangerSection: ReturnType<typeof lazy<typeof import("./AppDangerSection.tsx").default>>;
  readonly appPanePreloads: PaneLoaders;
}

export interface AppWorkspaceHandle {
  readonly renderTop: () => JSX.Element;
  readonly sectionVisible: (id: string) => boolean;
  readonly installConfigValue: () => InstallConfig | undefined;
  readonly review: () => ActiveReview | undefined;
  readonly starting: () => {
    readonly section: ReviewSection;
    readonly action?: CapsuleAppAction | "continue_revision";
    readonly target?: string;
  } | undefined;
  readonly startingIn: (section: ReviewSection) => boolean;
  readonly reviewBusy: () => boolean;
  readonly uninstallActionBusy: () => boolean;
  readonly busyDangerAction: () => AppDangerActionKind | undefined;
  readonly switchableUninstallReview: (view: CapsuleAppView | undefined) => CapsuleAppView["progress"]["review"];
  readonly primaryLabel: (view: CapsuleAppView) => MessageKey | undefined;
  readonly primaryOpenInPlace: (view: CapsuleAppView) => boolean;
  readonly primaryBusy: (view: CapsuleAppView) => boolean;
  /** This view needed attention only for a failure that a later change resolved. */
  readonly attentionResolved: (view: CapsuleAppView) => boolean;
  readonly overviewUninstallBusy: () => boolean;
  readonly overviewUninstallBlocked: (view: CapsuleAppView) => boolean;
  readonly runPrimary: (view: CapsuleAppView) => void;
  readonly startUpdate: (ref?: string) => void;
  readonly confirmAndUninstall: () => Promise<void>;
}

export interface AppManageWorkspaceProps {
  readonly capsuleId: string;
  readonly routeIsCurrent?: () => boolean;
  readonly principalId?: string;
  readonly accountId?: string;
  readonly section?: AppPageSection | undefined;
  readonly initialHashSection?: AppPageSection | undefined;
  readonly onInitialSectionSettled?: () => void;
  readonly initialAction?: "uninstall" | undefined;
  readonly reads: AppManagementReads;
  readonly panes: AppWorkspacePanes;
  readonly capsule: () => Capsule | undefined;
  readonly authorityGuard: () => string | undefined;
  readonly workspaceId: () => string | undefined;
  readonly appRole: () => AppRole | undefined;
  readonly isOwner: () => boolean;
  readonly roleLoading: () => boolean;
  readonly refetchRole: () => unknown;
  readonly destroyed: () => boolean;
  readonly applied: () => boolean;
  readonly managed: () => boolean;
  readonly displayName: () => string;
  readonly secondaryScreens: (view: CapsuleAppView) => boolean;
  readonly chooserScreen: () => OpenableAppScreen | undefined;
  readonly missingScreenId: string | undefined;
  readonly hasSettingsDraft: () => boolean;
  readonly setHasSettingsDraft: (dirty: boolean) => void;
  readonly setSharingAvailable: (available: boolean | undefined) => void;
  readonly appPaneHref: (section?: AppPageSection) => string;
  readonly openSection: (section: AppPageSection) => void;
  readonly isPlainClick: (event: MouseEvent) => boolean;
  readonly backToOverview: (event: MouseEvent) => void;
  readonly sectionLoading: (section?: AppPageSection) => JSX.Element;
  readonly onReady: (handle: AppWorkspaceHandle | undefined) => void;
}

export default function AppManageWorkspace(props: AppManageWorkspaceProps): JSX.Element {
  const { context, contextLatest, refetchContext, appView, app, refetchApp } = props.reads;
  const {
    loadDangerBundle,
    loadCreatedSection,
    AppSettingsSection,
    AppVersionSection,
    AppReAdoptionInputs,
    AppCreatedSection,
    AppHistorySection,
    AppLinkedSection,
    AppPhoneSection,
    AppSharingSection,
    AppDangerSection,
    appPanePreloads,
  } = props.panes;
  const navigate = useNavigate();
  const location = useLocation();
  const isRouting = useIsRouting();
  const { confirm } = useConfirmDialog();
  const reviewExecution = <T,>(action: ReviewedAction, id: string,
    isCurrent: () => boolean, send: (approvalHeader?: string) => Promise<T>) =>
    withAppExecutionReview({ action, capsuleId: id, isCurrent, confirm, send });
  let disposed = false;
  const uninstallRefs: UninstallRuntimeRefs = {
    readController: undefined,
    confirmation: undefined,
    readFlight: undefined,
    immediateAttempt: undefined,
  };
  onCleanup(() => {
    disposed = true;
    uninstallRefs.readController?.abort();
    uninstallRefs.confirmation?.abort();
    props.onReady(undefined);
  });
  const ownsPage = () => !disposed && (props.routeIsCurrent?.() ?? true);
  const capsuleId = () => props.capsuleId;
  const activeSection = () => props.section;
  const {
    capsule,
    authorityGuard,
    workspaceId,
    appRole,
    isOwner,
    destroyed,
    applied,
    managed,
    displayName,
    secondaryScreens,
    chooserScreen,
    hasSettingsDraft,
    setHasSettingsDraft,
    setSharingAvailable,
    appPaneHref,
    openSection,
    isPlainClick,
    backToOverview,
    sectionLoading,
  } = props;
  const [failedPaneLoaders, setFailedPaneLoaders] = createSignal<ReadonlySet<() => Promise<unknown>>>(new Set());
  const trackedPanePreloads = (() => {
    const wrapped = new Map<() => Promise<unknown>, () => Promise<unknown>>();
    const next: PaneLoaders = {};
    for (const [section, load] of Object.entries(appPanePreloads) as [
      AppPageSection,
      (() => Promise<unknown>) | undefined,
    ][]) {
      if (!load) continue;
      let wrapper = wrapped.get(load);
      if (!wrapper) {
        let latestAttempt = 0;
        const tracked: () => Promise<unknown> = async () => {
          const attempt = ++latestAttempt;
          if (!disposed) {
            setFailedPaneLoaders((seen) => {
              if (!seen.has(tracked)) return seen;
              const copy = new Set(seen);
              copy.delete(tracked);
              return copy;
            });
          }
          try {
            return await load();
          } catch (cause) {
            if (!disposed && attempt === latestAttempt) {
              setFailedPaneLoaders((seen) => (seen.has(tracked) ? seen : new Set(seen).add(tracked)));
            }
            throw cause;
          }
        };
        wrapper = tracked;
        wrapped.set(load, wrapper);
      }
      next[section] = wrapper;
    }
    return next;
  })();
  const { paneLoaded, requestedSection, waitingForCode, focusPaneReady, paneStatus } = createAppPaneLoading(
    trackedPanePreloads, activeSection, ownsPage, hasSettingsDraft,
  );
  const paneFailure = (): boolean => {
    const section = waitingForCode();
    if (!section) return false;
    if (!requestedSection()) return true;
    const load = trackedPanePreloads[section];
    return Boolean(load && failedPaneLoaders().has(load));
  };
  const [visited, setVisited] = createSignal<{
    readonly capsuleId: string;
    readonly sections: ReadonlySet<AppPageSection>;
  }>({ capsuleId: capsuleId(), sections: new Set() });
  // Memoize per-section visited flags and check the recorded set before the
  // current fragment so already-visited sections do not re-notify on pane switches.
  const visitedSectionMemos = Object.fromEntries(
    (Object.keys(APP_PAGE_SECTIONS) as AppPageSection[]).map((section) => [
      section,
      createMemo(() =>
        (visited().capsuleId === capsuleId() && visited().sections.has(section)) ||
        requestedSection() === section
      ),
    ]),
  ) as Record<AppPageSection, () => boolean>;
  const sectionVisited = (...sections: readonly AppPageSection[]) =>
    sections.some((section) => visitedSectionMemos[section]());
  createEffect(on([capsuleId, requestedSection], ([id, section]) => {
    setVisited((previous) => {
      const seen = previous.capsuleId === id ? previous.sections : new Set<AppPageSection>();
      if (!section || seen.has(section)) return previous.capsuleId === id ? previous : { capsuleId: id, sections: seen };
      return { capsuleId: id, sections: new Set([...seen, section]) };
    });
  }));
  const settingsVisited = createMemo(() => sectionVisited("settings", "connections"));
  const settingsPane = () => activeSection() === "connections" ? "connections" : "settings";
  const resourcesVisited = () => sectionVisited("created");
  const [previousVersionsVisited, setPreviousVersionsVisited] = createSignal(false);
  const [shownVersionIds, setShownVersionIds] = createSignal<readonly string[]>([]);
  const versionHistoryNeeded = createMemo(() => sectionVisited("history") || previousVersionsVisited());
  const onPreviousVersionsOpen = (open: boolean) => {
    if (open) setPreviousVersionsVisited(true);
  };

  const [memberChoices, { refetch: refetchMemberChoices }] = createResource(
    () => appRole() === "member" && settingsVisited() ? capsuleId() : null,
    (id) => getAppConnectionChoices(id),
  );

  const [installConfig, { refetch: refetchInstallConfig }] = createResource(
    () => {
      const view = app();
      // A complete App view already owns its projection. Missing optional
      // Store metadata there means the app uses its name and generated icon.
      const recoverDisplay = appViewIncomplete(view, "display") &&
        (!view?.displayName?.[locale()] || !(view?.screens[0]?.icon ?? view?.iconUrl));
      return settingsVisited() || recoverDisplay
        ? capsule()?.installConfigId ?? null
        : null;
    },
    (id) => getInstallConfig(id, { reuseRecentSharedAuthProbe: true }),
  );
  const installConfigValue = () => {
    const value = settledValue(installConfig);
    return value?.id === capsule()?.installConfigId ? value : undefined;
  };
  const [revisionRunnerApproval, { refetch: refetchRevisionRunnerApproval }] = createResource(
    () => sectionVisited("version") && managed() &&
      (capsule()?.customerApprovalRequired === true || capsule()?.operatorApprovalRequired === true)
      ? capsuleId() : null,
    async (id) => {
      try { return await readRevisionRunnerDestination(id); } catch { return undefined; }
    },
  );

  const [stateVersions, { refetch: refetchStateVersions }] = createResource<readonly PublicStateVersion[], string>(
    () => (applied() && versionHistoryNeeded() ? capsuleId() : null),
    (id, { refetching }) => {
      const scope = props.reads.readOptions(id, refetching !== false);
      return listStateVersions(id, {
        ...scope, cache: "no-store", withDeadline: true,
        isCurrent: () => !disposed && scope.isCurrent(),
      });
    },
  );
  // Both the point read and the history feed the export link. Reject a
  // mixed history as a whole so it cannot also supply a rollback target.
  const versionBelongs = (version: PublicStateVersion) => {
    const inst = capsule();
    return Boolean(inst && version?.workspaceId && version.workspaceId === (inst.workspaceId ?? app()?.workspaceId) &&
      version.capsuleId === inst.id && version.environment === inst.environment);
  };
  const stateVersionsFailed = createMemo(() => {
    if (stateVersions.error) return true;
    const versions = settledValue(stateVersions);
    return versions !== undefined && (!Array.isArray(versions) || !versions.every(versionBelongs));
  });
  const stateVersionList = () => stateVersionsFailed() ? [] : settledValue(stateVersions) ?? [];
  const [currentVersionFact, { refetch: refetchCurrentVersion }] = createResource<PublicStateVersion, string>(
    () => requestedSection() === "version" && !versionHistoryNeeded() ? capsule()?.currentStateVersionId : undefined,
    (id, { refetching }) => {
      const scope = props.reads.readOptions(capsuleId(), refetching !== false);
      return getStateVersion(id, {
        ...scope, cache: "no-store",
        isCurrent: () => !disposed && scope.isCurrent() && capsule()?.currentStateVersionId === id && !versionHistoryNeeded(),
      });
    },
  );
  const currentStateVersion = createMemo(() => {
    const id = capsule()?.currentStateVersionId;
    if (!id) return undefined;
    const fact = stateVersionList().find((version) => version.id === id) ?? readyOrUndefined(currentVersionFact);
    return fact?.id === id && versionBelongs(fact) ? fact : undefined;
  });
  const retryCurrentVersion = () => {
    if (!ownsPage() || activeSection() !== "version" || !capsule()?.currentStateVersionId ||
      versionHistoryNeeded() || currentVersionFact.loading) return;
    void Promise.resolve(refetchCurrentVersion()).catch(() => undefined);
  };

  const [bindingSet, { refetch: refetchBindings }] = createResource(
    () => (managed() && (settingsVisited() || resourcesVisited()) ? capsuleId() : null),
    (id) => getCapsuleProviderBindingSet(id, { reuseRecentSharedAuthProbe: true }),
  );
  const [connections, { refetch: refetchConnections }] = createResource(
    () => (isOwner() && ((!destroyed() && sectionVisited("sharing")) || (managed() && (settingsVisited() || resourcesVisited())))
      ? (workspaceId() ?? "")
      : null),
    async (key) => {
      const { listProviderConnections } = await loadConnectionsReadApi();
      return listProviderConnections(key || undefined, { reuseRecentSharedAuthProbe: true });
    },
  );
  let inventoryRequest: symbol | undefined;
  const [inventory, { refetch: refetchInventory }] = createResource<
    { readonly value: CapsuleCurrentResourceInventory; readonly isCurrent: () => boolean },
    string
  >(
    () => (managed() && resourcesVisited() ? capsuleId() : null),
    async (id, { refetching }) => {
      const scope = props.reads.readOptions(id, refetching !== false);
      const forWorkspace = workspaceId();
      const request = Symbol();
      inventoryRequest = request;
      const isCurrent = () => !disposed && inventoryRequest === request &&
        scope.isCurrent() && workspaceId() === forWorkspace;
      const value = await getCurrentResourceInventory(id, {
        isCurrent, workspaceId: forWorkspace,
        ...(refetching ? { cache: "no-store" } : {}),
      });
      return { value, isCurrent };
    },
  );
  const inventoryValue = () => {
    const result = readyOrUndefined(inventory);
    return result?.isCurrent() ? result.value : undefined;
  };
  const retryInventory = () => {
    if (!ownsPage() || activeSection() !== "created" || inventory.loading) return;
    void Promise.resolve(refetchInventory()).catch(() => undefined);
  };
  const [usage, { refetch: refetchUsage }] = createResource(
    () => (managed() && resourcesVisited() ? capsuleId() : null),
    getCapsuleUsageSummary,
  );
  const retryUsage = () => {
    if (!ownsPage() || activeSection() !== "created" || usage.loading) return;
    void Promise.resolve(refetchUsage()).catch(() => undefined);
  };
  const [hosted, { refetch: refetchHosted }] = createResource(
    () => {
      const inst = capsule();
      return inst && managed() && inst.workspaceId && resourcesVisited()
        ? JSON.stringify([inst.workspaceId, inst.id])
        : null;
    },
    async (key) => {
      const [workspace, id] = JSON.parse(key) as [string, string];
      const { listAppHostedResources } = await loadCreatedSection();
      return listAppHostedResources(workspace, id);
    },
  );
  const retryHosted = () => {
    if (!ownsPage() || activeSection() !== "created" || hosted.loading) return;
    void Promise.resolve(refetchHosted()).catch(() => undefined);
  };

  // --- history: the app's own Runs, page by page --------------------------------
  type FirstHistoryPage = {
    readonly page: CapsuleRunPage;
    readonly epoch: number;
    readonly ownerIsCurrent: () => boolean;
  };
  const [historyReadEpoch, setHistoryReadEpoch] = createSignal(0);
  const [olderRuns, setOlderRuns] = createSignal<OwnedOlderHistory>();
  const [moreBusy, setMoreBusy] = createSignal(false);
  const [moreError, setMoreError] = createSignal<string>();
  let firstHistoryRequest: AbortController | undefined;
  let olderHistoryRequest: AbortController | undefined;
  let openHistoryToken = 0;
  let moreLoadToken = 0;
  onCleanup(() => {
    firstHistoryRequest?.abort();
    olderHistoryRequest?.abort();
  });

  // A refusal also invalidates a first-page refresh already in flight.
  const retireHistory = () => {
    forgetAppHistory(capsuleId());
    firstHistoryRequest?.abort();
    olderHistoryRequest?.abort();
    moreLoadToken += 1;
    batch(() => {
      setHistoryReadEpoch((epoch) => epoch + 1);
      setOlderRuns(undefined);
      setMoreBusy(false);
      setMoreError(undefined);
    });
  };

  const [historyFirst, { refetch: refetchHistory }] = createResource<
    FirstHistoryPage,
    string,
    AppReadTrigger
  >(
    () => versionHistoryNeeded() ? capsuleId() : null,
    async (id, { refetching }) => {
      const owner = props.reads.readOptions(id, refetching !== false);
      const scope = typeof refetching === "object" ? props.reads.readOptions(id, refetching) : owner;
      const ownerIsCurrent = () => !disposed && owner.isCurrent();
      const epoch = historyReadEpoch();
      firstHistoryRequest?.abort();
      const request = new AbortController();
      firstHistoryRequest = request;
      const signal = scope.signal ? AbortSignal.any([scope.signal, request.signal]) : request.signal;
      const isCurrent = () => !disposed && scope.isCurrent() &&
        epoch === historyReadEpoch() && firstHistoryRequest === request;
      try {
        const page = await listCapsuleRuns(id, {
          limit: APP_HISTORY_PAGE_SIZE, types: APP_HISTORY_RUN_TYPES,
          signal, isCurrent, withDeadline: true, cache: "no-store",
          reuseRecentSharedAuthProbe: !refetching,
          onReadRefusal: () => { if (isCurrent()) retireHistory(); },
        });
        return { page, epoch, ownerIsCurrent };
      } catch (cause) {
        if (isCurrent() && isAppReadRefusal(cause)) retireHistory();
        throw cause;
      } finally {
        if (firstHistoryRequest === request) firstHistoryRequest = undefined;
      }
    },
  );
  const historyFirstObserved = createMemo<FirstHistoryPage | undefined>((previous) => {
    const failure: unknown = historyFirst.error;
    const interrupted = failure instanceof DOMException &&
      (failure.name === "AbortError" || failure.name === "TimeoutError");
    const transient = interrupted || failure instanceof TypeError || (failure instanceof ControlApiError &&
      (failure.status === 0 || failure.status === 408 || failure.status === 429 || failure.status >= 500));
    const current = readyOrUndefined(historyFirst) ?? (historyFirst.loading || transient ? previous : undefined);
    return current?.epoch === historyReadEpoch() && current.ownerIsCurrent() ? current : undefined;
  });
  const historyFirstValue = () => historyFirstObserved()?.page;
  const historyFailed = () => !historyFirstValue() && (Boolean(historyFirst.error) || historyReadEpoch() > 0);
  const historyRefreshFailed = () => Boolean(historyFirstValue() && historyFirst.error) && !historyFirst.loading;
  const retryHistory = () => {
    if (!historyFirst.loading) void Promise.resolve(refetchHistory()).catch(() => undefined);
  };
  // Keep older pages while a refreshed first page still reaches them.
  const currentOlderRuns = (): OwnedOlderHistory | undefined => {
    const older = olderRuns();
    return older?.ownerIsCurrent() ? older : undefined;
  };
  const historyPages = createMemo(() => mergeAppHistoryPages(historyFirstValue(), currentOlderRuns()));
  const historyRuns = () => historyPages().runs;
  const historyCursor = () => historyPages().nextCursor;
  const historyOwner = () => {
    const currentRole = appRole();
    const workspace = workspaceId();
    return props.principalId && workspace && currentRole
      ? JSON.stringify([props.principalId, props.accountId, workspace, currentRole])
      : undefined;
  };
  const openHistoryRun = (runId: string, event: MouseEvent & { currentTarget: HTMLAnchorElement }) => {
    if (!isPlainClick(event)) return;
    const first = historyFirstValue();
    const owner = historyOwner();
    const state: unknown = window.history.state;
    if (!ownsPage() || !first || !owner || activeSection() !== "history" || isRouting() ||
      (state !== null && (typeof state !== "object" || Array.isArray(state)))) return;
    const href = event.currentTarget.getAttribute("href");
    if (!href) return;
    const forCapsule = capsuleId();
    const forEpoch = reviewScopeEpoch;
    const token = ++openHistoryToken;
    const viewTop = event.currentTarget.getBoundingClientRect().top;
    const older = currentOlderRuns();
    event.preventDefault();
    const isStillCurrent = () =>
      token === openHistoryToken &&
      ownsPage() &&
      reviewScopeEpoch === forEpoch &&
      capsuleId() === forCapsule &&
      activeSection() === "history" &&
      !isRouting();
    void loadSecondaryActions()
      .then(({ executeOpenHistoryRun }) => {
        if (!isStillCurrent()) return;
        executeOpenHistoryRun({
          capsuleId: forCapsule,
          owner,
          runId,
          first,
          older,
          state: state as Record<string, unknown> | null,
          viewTop,
          href,
          navigate,
        });
      })
      .catch(() => {
        if (isStillCurrent()) navigate(href);
      });
  };
  createEffect(on(historyFirstValue, () => {
    // Retire a request for the old page before restoring the new entry.
    olderHistoryRequest?.abort();
    setMoreError(undefined);
  }, { defer: true }));
  const readOlderPage = (cursor: string, signal: AbortSignal, isCurrent: () => boolean) =>
    listCapsuleRuns(capsuleId(), {
      limit: APP_HISTORY_PAGE_SIZE,
      cursor,
      types: APP_HISTORY_RUN_TYPES,
      signal, isCurrent, withDeadline: true, cache: "no-store",
      onReadRefusal: () => { if (isCurrent()) retireHistory(); },
    });
  const loadMoreHistory = async () => {
    const first = historyFirstValue();
    const cursor = historyCursor();
    const forCapsule = capsuleId();
    if (!first || !cursor || moreBusy() || !ownsPage()) return;
    const token = ++moreLoadToken;
    const isStillCurrent = () =>
      !disposed &&
      ownsPage() &&
      capsuleId() === forCapsule &&
      first === historyFirstValue() &&
      cursor === historyCursor();
    setMoreBusy(true);
    setMoreError(undefined);
    let delegated = false;
    try {
      const { executeLoadMoreHistory } = await loadSecondaryActions();
      if (!isStillCurrent() || token !== moreLoadToken) return;
      delegated = true;
      await executeLoadMoreHistory({
        first,
        cursor,
        capsuleId: forCapsule,
        reads: props.reads,
        isDisposed: () => disposed,
        getHistoryFirstValue: historyFirstValue,
        getHistoryCursor: historyCursor,
        getCurrentOlderRuns: currentOlderRuns,
        setOlderRuns,
        setMoreBusy,
        setMoreError,
        getOlderHistoryRequest: () => olderHistoryRequest,
        setOlderHistoryRequest: (controller) => { olderHistoryRequest = controller; },
        readOlderPage,
        retireHistory,
      });
    } catch (cause) {
      if (isStillCurrent()) {
        setMoreError(chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message);
      }
    } finally {
      if (!delegated && !disposed && token === moreLoadToken && !olderHistoryRequest) {
        setMoreBusy(false);
      }
    }
  };

  let restoredEntry: string | undefined;
  let restoredFocus: string | undefined;
  createEffect(() => {
    if (activeSection() !== "history" || isRouting()) return;
    const state = location.state;
    const key = historyReturnKey(state);
    const first = readyOrUndefined(historyFirst);
    const owner = historyOwner();
    if (!first || !first.ownerIsCurrent() || !owner || !key || key === restoredEntry) return;
    let cancelled = false;
    let stopRestore: (() => void) | undefined;
    onCleanup(() => {
      cancelled = true;
      stopRestore?.();
    });
    void loadSecondaryActions().then(({ startRestoreHistoryReturn }) => {
      if (cancelled || key === restoredEntry) return;
      stopRestore = startRestoreHistoryReturn({
        state,
        key,
        capsuleId: capsuleId(),
        owner,
        first,
        getFirstReady: () => readyOrUndefined(historyFirst),
        getHistoryReadEpoch: historyReadEpoch,
        getHistoryOwner: historyOwner,
        getLocationState: () => location.state,
        getActiveSection: activeSection,
        ownsPage,
        isDisposed: () => disposed,
        setRestoredEntry: (next) => { restoredEntry = next; },
        setRestoredFocus: (next) => { restoredFocus = next; },
        setOlderRuns,
        getOlderHistoryRequest: () => olderHistoryRequest,
        setOlderHistoryRequest: (controller) => { olderHistoryRequest = controller; },
        setMoreBusy,
        setMoreError,
        readOlderPage,
        retireHistory,
      });
    }).catch(() => {});
  });

  const snapshotQuery = createMemo(() => {
    const source = capsule()?.sourceId;
    const inHistory = activeSection() === "history";
    if (!source || (!inHistory && !(activeSection() === "version" && previousVersionsVisited()))) return;
    const runs = historyRuns();
    let relevantRuns: readonly Run[];
    if (inHistory) {
      relevantRuns = runs.filter((run) => run.type === "apply" && run.status === "succeeded");
    } else {
      const shown = new Set(shownVersionIds());
      const runIds = new Set(
        stateVersionList().filter((version) => shown.has(version.id)).map((version) => version.createdByRunId),
      );
      relevantRuns = runs.filter((run) => runIds.has(run.id));
    }
    const runsById = new Map(runs.map((run) => [run.id, run]));
    const ids = new Set<string>();
    for (const run of relevantRuns) {
      const snapshotId = run.sourceSnapshotId ?? (run.planRunId ? runsById.get(run.planRunId)?.sourceSnapshotId : undefined);
      if (snapshotId) ids.add(snapshotId);
    }
    if (ids.size > 0) return JSON.stringify([source, [...ids].sort()]);
  });
  let snapshotRequest: AbortController | undefined;
  onCleanup(() => snapshotRequest?.abort());
  createEffect(() => {
    if (!snapshotQuery()) snapshotRequest?.abort();
  });
  const [snapshots] = createResource(snapshotQuery, async (key) => {
    const [source, ids] = JSON.parse(key) as [string, string[]];
    snapshotRequest?.abort();
    const request = new AbortController();
    snapshotRequest = request;
    const scope = props.reads.readOptions(capsuleId(), false);
    const isCurrent = () => scope.isCurrent() && snapshotQuery() === key && snapshotRequest === request;
    const { executeReadSnapshots } = await loadSecondaryActions();
    if (!isCurrent()) return { source, value: [] };
    return await executeReadSnapshots({
      source,
      ids,
      signal: request.signal,
      isCurrent,
    });
  });
  const snapshotList = () => {
    const snapshotsValue = settledValue(snapshots);
    return snapshotsValue && snapshotsValue.source === capsule()?.sourceId ? snapshotsValue.value : [];
  };

  const versionLabels = createMemo(() =>
    stateVersionLabels({
      stateVersions: stateVersionList(),
      runs: historyRuns(),
      snapshots: snapshotList(),
    }),
  );
  const currentHistoryVersion = () => {
    const version = app()?.version;
    const current = version?.current;
    if (!current) return undefined;
    // After a failed change the current state is not the current version's.
    const stateVersionId = version.lastChangeFailed ? undefined : capsule()?.currentStateVersionId;
    return {
      ...(stateVersionId ? { stateVersionId } : {}),
      ref: current.ref,
      commit: current.commit,
    };
  };

  // The workspace owns pane headings. The outer page restores Overview focus.
  createEffect(on([
    activeSection,
    () => Boolean(capsule() && app()),
    focusPaneReady,
  ], ([section, ready, codeReady]) => {
    if (!section || !ready || !codeReady) return;
    const frame = requestAnimationFrame(() => {
      if (!ownsPage() || activeSection() !== section) return;
      if (section === "history" && restoredFocus && restoredFocus === historyReturnKey(location.state)) return;
      const heading = document.getElementById(`${APP_PAGE_SECTIONS[section]}-title`) ??
        document.querySelector<HTMLElement>("[data-testid=app-section-back]") ??
        document.getElementById("ap-app-title");
      heading?.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: "instant" });
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }));

  const clearCaches = () => {
    const workspace = workspaceId();
    if (workspace) clearLoadedCapsuleListCache(workspace);
  };

  const refreshNotificationsInBackground = (stillCurrent: () => boolean) => {
    if ((typeof navigator !== "undefined" && navigator.onLine === false) || !stillCurrent()) return;
    void loadNotifications()
      .then(({ refreshNotificationFeed }) => {
        if (!stillCurrent() || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
        return refreshNotificationFeed({ force: true });
      })
      .catch(() => {});
  };

  let activeRefreshAll = 0;
  const refreshAll = async () => {
    resetAppOwnershipCache();
    clearCaches();
    const appRefresh = (async () => {
      activeRefreshAll += 1;
      try {
        return await refetchApp();
      } finally {
        activeRefreshAll -= 1;
      }
    })();
    await Promise.allSettled([
      appRefresh,
      props.refetchRole(),
      refetchMemberChoices(),
      refetchContext(),
      refetchStateVersions(),
      refetchHistory(),
      refetchBindings(),
      refetchConnections(),
      refetchInventory(),
      refetchUsage(),
      refetchHosted(),
    ]);
  };

  // While the server is working on the app, keep its view current; when that
  // work ends, re-read every section so they show what it changed.
  createEffect(() => {
    const view = app();
    if (!view || typeof document === "undefined") return;
    const working = IN_PROGRESS_STATES.has(view.state) || view.progress.revisionPreparing ||
      view.uninstall.scheduled?.phase === "destroying";
    if (!working) return;
    const fast = view.progress.run !== undefined || view.uninstall.scheduled?.phase === "destroying";
    const pollIfVisible = () => {
      if (
        !document.hidden &&
        (typeof navigator === "undefined" || navigator.onLine !== false) &&
        !appView.loading &&
        ownsPage()
      ) {
        void refetchApp();
      }
    };
    const timer = setInterval(pollIfVisible, fast ? 5_000 : 15_000);
    const onVisibility = () => {
      if (!document.hidden) pollIfVisible();
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    });
  });
  createEffect(
    on(
      () => {
        const view = app();
        return view ? IN_PROGRESS_STATES.has(view.state) : undefined;
      },
      (working, wasWorking) => {
        if (wasWorking === true && working === false && activeRefreshAll === 0) void refreshAll();
      },
      { defer: true },
    ),
  );

  // --- in-page reviews ---------------------------------------------------------
  const [review, setReview] = createSignal<ActiveReview>();
  const [revisionReadback, setRevisionReadback] = createSignal<{ readonly id: string; readonly capsuleId: string }>();
  const [initialRetryInProgress, setInitialRetryInProgress] = createSignal<InitialRetryScope>();
  const [checkingUninstallReview, setCheckingUninstallReview] = createSignal<{ readonly review: ActiveReview }>();
  const [reservedReviewCheck, setReservedReviewCheck] = createSignal<ReservedReviewCheckState>();
  const revisionAttempts: RevisionPlanAttemptStore = new Map();
  const rollbackAttemptKeys = new Map<string, string>();
  let reviewScopeEpoch = 0;
  const [reAdoptionRevisionId, setReAdoptionRevisionId] = createSignal<string>();
  const [reAdoptionProtectedInputRevisionId, setReAdoptionProtectedInputRevisionId] = createSignal<string>();
  const [autoUpdateBusy, setAutoUpdateBusy] = createSignal(false);
  const [autoUpdateError, setAutoUpdateError] = createSignal<string>();
  const [autoUpdateReadPending, setAutoUpdateReadPending] = createSignal<boolean>();
  const [screenRetryBusy, setScreenRetryBusy] = createSignal(false);
  const [screenRetryMessage, setScreenRetryMessage] = createSignal<string>();
  const [dismissBusy, setDismissBusy] = createSignal(false);
  const reAdoptionTargetId = () => reAdoptionRevisionId() ?? reAdoptionRevisionFromApp(app());
  const uninstallReviewAppScope = () => [props.principalId, props.accountId, workspaceId(), capsuleId()] as const;
  const uninstallReviewScope = (planRunId: string) => [...uninstallReviewAppScope(), planRunId] as const;
  const [starting, setStarting] = createSignal<
    {
      readonly section: ReviewSection;
      readonly action?: CapsuleAppAction | "continue_revision";
      readonly target?: string;
    }
  >();
  const [sectionError, setSectionError] = createSignal<
    {
      readonly section: ReviewSection;
      readonly message: string;
      readonly revisionTimeoutRunId?: string;
      readonly configurationUnconfirmed?: true;
      readonly uninstallPlanUnconfirmed?: true;
    }
  >();
  const [notice, setNotice] = createSignal<
    { readonly section: ReviewSection } &
      ({ readonly key: MessageKey; readonly message?: never } |
        { readonly message: string; readonly key?: never })
  >();
  // An automatically opened review of a first install never blocks other
  // actions, such as uninstalling an app that was never applied. A change the
  // server is applying to an installed app does.
  const reviewBusy = () =>
    starting() !== undefined ||
    (review() !== undefined && (review()!.auto !== true || app()?.state !== "installing"));
  const hiddenReview = createMemo(() => {
    if (!managed()) return undefined;
    const active = review();
    if (!active || active.section === "attention") return undefined;
    const current = activeSection();
    if (active.section === "settings") {
      return current === "settings" || current === "connections" ? undefined : active;
    }
    return current === active.section ? undefined : active;
  });
  // Bumped when a settings review closes unapplied, so the form shows what
  // the app actually runs rather than edits that were never applied.
  const [settingsSeed, setSettingsSeed] = createSignal(0);
  // Reviews of in-progress work the person closed are not reopened for them.
  const dismissedRuns = new Set<string>();
  const reviewHasOrLostFocus = (): boolean => {
    if (typeof document === "undefined") return false;
    const focused = document.activeElement;
    if (focused === null || focused === document.body) return true;
    const reviewEl = document.getElementById("app-review");
    return Boolean(reviewEl?.contains(focused));
  };
  const restoreFocusAfterReview = (section: ReviewSection, shouldRestore: boolean) => {
    if (!shouldRestore) return;
    const forEpoch = reviewScopeEpoch;
    const forCapsule = capsuleId();
    const sectionAtClose = activeSection();
    queueMicrotask(() => {
      if (
        !ownsPage() ||
        reviewScopeEpoch !== forEpoch ||
        capsuleId() !== forCapsule ||
        activeSection() !== sectionAtClose ||
        typeof document === "undefined"
      ) {
        return;
      }
      const focused = document.activeElement;
      const reviewEl = document.getElementById("app-review");
      if (focused !== null && focused !== document.body && !reviewEl?.contains(focused)) {
        return;
      }
      const visibleHeading = (id: string) => {
        const el = document.getElementById(id);
        return el && el.isConnected && !el.closest("[hidden]") ? el : undefined;
      };
      const target = !sectionAtClose
        ? visibleHeading(`${APP_PAGE_SECTIONS[section]}-title`) ?? document.getElementById("ap-app-title")
        : visibleHeading(`${APP_PAGE_SECTIONS[section]}-title`) ??
          visibleHeading(`${APP_PAGE_SECTIONS[sectionAtClose]}-title`) ??
          document.getElementById("ap-app-title");
      target?.focus({ preventScroll: true });
    });
  };
  const closeReview = (active: ActiveReview) => {
    const shouldRestore = reviewHasOrLostFocus();
    // Clearing the signal wakes the auto-open effect synchronously, while
    // the last app read may still carry this exact pending review.
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
    setInitialRetryInProgress(undefined);
    setReview(undefined);
    setReservedReviewCheck(undefined);
    if (active.section === "settings") setSettingsSeed((value) => value + 1);
    restoreFocusAfterReview(active.section, shouldRestore);
  };
  // A review, its errors and notices belong to one app. If this page is
  // handed another app, none of them carry over.
  createEffect(
    on(
      () => [capsuleId(), props.accountId, props.principalId] as const,
      () => {
        reviewScopeEpoch += 1;
        revisionAttempts.clear();
        rollbackAttemptKeys.clear();
        setReview(undefined);
        setInitialRetryInProgress(undefined);
        setReservedReviewCheck(undefined);
        setReAdoptionRevisionId(undefined);
        setReAdoptionProtectedInputRevisionId(undefined);
        setPendingRevision(undefined);
        setRevisionReadback(undefined);
        setStarting(undefined);
        setSectionError(undefined);
        setNotice(undefined);
        setUninstallError(undefined);
        setAutoUpdateBusy(false);
        setAutoUpdateError(undefined);
        setAutoUpdateReadPending(undefined);
        setScreenRetryBusy(false);
        setScreenRetryMessage(undefined);
        setDismissBusy(false);
        moreLoadToken += 1;
        setMoreBusy(false);
        setOlderRuns(undefined);
        setMoreError(undefined);
        dismissedRuns.clear();
      },
      { defer: true },
    ),
  );
  const errorFor = (section: ReviewSection) =>
    sectionError()?.section === section ? sectionError()!.message : undefined;
  const noticeFor = (section: ReviewSection) => {
    const current = notice();
    return current?.section === section
      ? current.key ? t(current.key) : current.message
      : undefined;
  };
  const startingIn = (section: ReviewSection) => starting()?.section === section;

  const startReview = async (
    section: ReviewSection,
    purpose: ReviewPurpose,
    /** The Plan Run to review; `null` when the work continues elsewhere. */
    create: (isCurrent: () => boolean) => Promise<string | null | undefined>,
    options: {
      readonly restartable?: boolean;
      readonly action?: CapsuleAppAction | "continue_revision";
      readonly target?: string;
      readonly isCurrent?: () => boolean;
      readonly seamless?: true;
      readonly replaceReview?: { readonly previous: ActiveReview; readonly hold: () => ReturnType<typeof holdUninstallReview> | undefined };
      readonly submittedRemoval?: () => ReturnType<typeof trackSubmittedUninstallReview> | undefined;
      readonly privateInput?: boolean;
    } = {},
  ) => {
    const busy = options.replaceReview ? starting() !== undefined || review() !== options.replaceReview.previous : reviewBusy();
    if (busy || appRole() === undefined || (purpose === "uninstall" && !isOwner())) return;
    // A result that arrives after the page moved to another app is dropped.
    const forCapsule = capsuleId();
    const forAccount = props.accountId;
    const forPrincipal = props.principalId;
    const forEpoch = reviewScopeEpoch;
    // A rollback from version history uses the ordinary "apply" review.
    const isRollback = section === "version" && purpose === "apply";
    const isOrdinaryUninstall = purpose === "uninstall" && options.action === "uninstall_now" &&
      !options.replaceReview && !options.submittedRemoval;
    const readbackWorkspace = isRollback || isOrdinaryUninstall ? capsule()?.workspaceId : undefined;
    const heldStarting = {
      section,
      ...(options.action ? { action: options.action } : {}),
      ...(options.target ? { target: options.target } : {}),
    };
    setReservedReviewCheck(undefined);
    setPendingRevision(undefined);
    setRevisionReadback(undefined);
    setStarting(heldStarting);
    const isCurrent = () => ownsPage() && reviewScopeEpoch === forEpoch && capsuleId() === forCapsule &&
      props.accountId === forAccount && props.principalId === forPrincipal &&
      appRole() !== undefined && (purpose !== "uninstall" || isOwner()) &&
      (!options.isCurrent || options.isCurrent());
    setSectionError(undefined);
    setNotice(undefined);
    let missingPlanId = false;
    let submittedOutcome: Parameters<ReturnType<typeof trackSubmittedUninstallReview>>[0];
    try {
      const planRunId = await create(isCurrent);
      if (!isCurrent()) return;
      // The work continues elsewhere (an install that waits on its own page).
      if (planRunId === null) return;
      if (!planRunId) {
        missingPlanId = true;
        throw new Error(t("app.review.notStarted"));
      }
      submittedOutcome = { saved: true };
      setReview({
        section,
        purpose,
        planRunId,
        ...(options.seamless ? { seamless: true } : {}),
        ...(options.restartable === false ? {} : { restart: () => create(isCurrent) }),
      });
      if (purpose === "update") setReAdoptionRevisionId(undefined);
      if (purpose === "update") setReAdoptionProtectedInputRevisionId(undefined);
      queueMicrotask(() => {
        const reviewEl = typeof document !== "undefined" ? document.getElementById("app-review") : null;
        reviewEl?.scrollIntoView({ block: "nearest", behavior: "instant" });
        reviewEl?.focus({ preventScroll: true });
      });
    } catch (cause) {
      if (cause instanceof AppExecutionReviewCancelled) return;
      if (isCurrent()) {
        if (purpose === "update" && cause instanceof ControlApiError && cause.code === "revision_protected_input_required") {
          const target = reAdoptionRevisionFromError(cause, forCapsule, capsule()?.sourceId);
          if (target) {
            setReAdoptionRevisionId(target);
            setReAdoptionProtectedInputRevisionId(target);
            setSectionError(undefined);
            setNotice(undefined);
            return;
          }
        }
        const preparing = cause instanceof ControlApiError && cause.name === "RevisionPlanPreparingError" &&
          cause.code === "revision_plan_preparing"
          ? cause.details as { readonly revisionPlanId?: unknown; readonly capsuleId?: unknown } | undefined
          : undefined;
        if (purpose === "update" && preparing?.capsuleId === forCapsule &&
          typeof preparing.revisionPlanId === "string" && preparing.revisionPlanId.length > 0) {
          // The exact coordinator is still unfinished. The next read is GET
          // only; a second reconcile command needs an explicit user action.
          setRevisionReadback({ id: preparing.revisionPlanId, capsuleId: forCapsule });
          void Promise.resolve(refetchApp({ isCurrent, cache: "no-store" })).catch(() => {});
          return;
        }
        // Show the current destination. The person presses again; nothing is resent.
        if (purpose === "update" && cause instanceof ControlApiError &&
          (cause.code === "operator_revision_review_changed" || cause.code === "runner_registration_changed")) {
          void Promise.resolve(refetchRevisionRunnerApproval()).catch(() => {});
        }
        const chunkFailure = isChunkLoadError(cause);
        const uninstallConnectionRefused = purpose === "uninstall" && cause instanceof ControlApiError &&
          cause.status === 409 && cause.code === "failed_precondition" && cause.reason === "provider_connection_not_ready";
        const isConfigurationChange = section === "settings" && purpose === "apply";
        const hold = purpose === "uninstall" ? options.replaceReview?.hold() : undefined;
        const removalSubmitted = Boolean(hold || options.submittedRemoval?.());
        const details = (isRollback || isOrdinaryUninstall || removalSubmitted) && cause instanceof ControlApiError
          ? cause.details : undefined;
        const planCreationTimedOut = cause instanceof ControlApiError && cause.status === 409 &&
          cause.code === "failed_precondition" && cause.reason === "capsule_plan_creation_timeout";
        const savingTimedOut = planCreationTimedOut && typeof details === "object" && details !== null &&
          "stage" in details && details.stage === "plan_run_create";
        // Configuration authority is committed before the server begins creating its Plan.
        const reviewTimedOut = ((isRollback || isOrdinaryUninstall) && savingTimedOut) ||
          (isConfigurationChange && planCreationTimedOut);
        if (purpose === "update") {
          const target = reAdoptionRevisionFromError(cause, forCapsule, capsule()?.sourceId);
          if (target) setReAdoptionRevisionId(target);
        }
        const responseUncertain = !chunkFailure &&
          (purpose === "update" || purpose === "uninstall" || isRollback || isConfigurationChange) &&
          (reviewTimedOut || (cause instanceof ControlApiError
            ? cause.isIndeterminate || cause.status === 0 || cause.status >= 500
            : cause instanceof TypeError));
        // Finding no newer version is an answer, not a failure.
        if (isRevisionAlreadyCurrent(cause)) {
          setNotice({ section, key: "controlError.revisionAlreadyCurrent" });
        } else {
          const message = options.privateInput ? t("app.reAdoption.secretChangeFailed")
            : uninstallConnectionRefused ? t("app.uninstall.connectionUnavailable")
            : reviewTimedOut ? t("app.review.notStarted")
            : chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message;
          const revisionTimeoutRunId = purpose === "update" && cause instanceof ControlApiError &&
            cause.code === "revision_plan_reconcile_timeout" ? pendingRevision()?.planRunId : undefined;
          setSectionError({
            section,
            message,
            ...(revisionTimeoutRunId ? { revisionTimeoutRunId } : {}),
            ...(isConfigurationChange && responseUncertain ? { configurationUnconfirmed: true } : {}),
            ...(isOrdinaryUninstall && responseUncertain ? { uninstallPlanUnconfirmed: true } : {}),
          });
        }
        // A concurrent change or active configuration plan can advance the
        // authority guard before submit; refresh context/bindings so the
        // settings draft conflict reload prompt surfaces instead of looping 409.
        const configurationAuthorityConflict = isConfigurationChange && cause instanceof ControlApiError &&
          cause.status === 409 && cause.code === "failed_precondition" &&
          (cause.reason === "capsule_install_config_rebind_conflict" ||
            cause.reason === "capsule_install_config_rebind_busy");
        // A selected Connection can be removed between the inventory read and Plan admission.
        const replacementRefused = hold && cause instanceof ControlApiError && (
          (cause.status === 404 && cause.code === "not_found" && cause.reason === "provider_connection_setup_required") ||
          (cause.status === 409 && cause.code === "failed_precondition" &&
            (uninstallConnectionRefused || cause.reason === "provider_connection_setup_required" ||
              cause.reason === "destroy_connection_recovery_unproven"))
        );
        if (removalSubmitted && savingTimedOut && "reservedPlanRunId" in details) {
          hold?.recordReservation(details.reservedPlanRunId);
          submittedOutcome = { reservedPlanRunId: details.reservedPlanRunId };
        }
        if (hold && (responseUncertain || missingPlanId || savingTimedOut)) {
          // The old Plan can still be the latest while the replacement request is in flight.
          try {
            await readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent });
          } catch {
            // Keep the approval held when the readback also fails.
          }
        } else if ((isOrdinaryUninstall || isRollback) && responseUncertain) {
          // The Plan may already be saved. Retry only the app read and let the
          // normal pending-review action open it.
          void Promise.resolve(refetchApp({ isCurrent, workspaceId: readbackWorkspace, retryTransient: true })).catch(() => {});
        } else if (uninstallConnectionRefused || replacementRefused || responseUncertain || configurationAuthorityConflict) {
          if (replacementRefused) hold.release();
          // The app view can report unavailable connections or work accepted
          // before a lost response; this fetch never repeats the mutation.
          try {
            void Promise.resolve(refetchApp({ isCurrent })).catch(() => {});
            if (isConfigurationChange) {
              void Promise.resolve(refetchContext({ isCurrent })).catch(() => {});
              void Promise.resolve(refetchBindings()).catch(() => {});
            }
          } catch {
            // Keep the original error when the readback also fails.
          }
        }
      }
    } finally {
      options.submittedRemoval?.()?.(isCurrent() ? submittedOutcome : undefined);
      // A retired replacement intent may release its own busy state, but
      // must never clear an action that replaced it on the same app.
      if (starting() === heldStarting) {
        setPendingRevision(undefined);
        setStarting(undefined);
      }
    }
  };

  // After a review ends, a poll that started before it ended may still report
  // the run it followed as in progress. Work is not followed again until the
  // fresh read that the end triggers has landed.
  const [autoOpenHeld, setAutoOpenHeld] = createSignal(false);
  const refreshAfterReview = () => {
    setAutoOpenHeld(true);
    void refreshAll().finally(() => setAutoOpenHeld(false));
  };
  // The app view held when a change finished applying can still name the
  // failure that change resolved. Only a newer view may report it again.
  const [viewBeforeDone, setViewBeforeDone] = createSignal<CapsuleAppView>();
  const runFailuresResolved = (view: CapsuleAppView) => viewBeforeDone() === view;
  // Until then it also offers the version that the change has just installed.
  const rereadingAfterDone = (view: CapsuleAppView) => appView.loading && viewBeforeDone() === view;
  const attentionResolved = (view: CapsuleAppView) =>
    runFailuresResolved(view) && view.problems.some((problem) => problem.code === "run_failed") &&
    view.problems.every((problem) => problem.code === "run_failed" || problem.severity === "info");
  const finishReview = (active: ActiveReview) => {
    const shouldRestore = reviewHasOrLostFocus();
    setViewBeforeDone(app());
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
    setInitialRetryInProgress(undefined);
    setReview(undefined);
    if (active.purpose === "uninstall") {
      leaveRemovedApp();
      return;
    }
    setNotice({ section: active.section, key: DONE_MESSAGE[active.purpose] });
    refreshAfterReview();
    restoreFocusAfterReview(active.section, shouldRestore);
  };

  const resumeConfigurationReview = () => {
    const saved = contextLatest();
    if (!saved?.configurationPlanResumable || context.loading || context.error) return;
    const id = saved.capsule.id;
    void startReview("settings", "apply", async (isCurrent) => {
      const { executeResumeConfigurationPlan } = await loadSecondaryActions();
      return await reviewExecution("configuration", id, isCurrent, async (approvalHeader) =>
        executeResumeConfigurationPlan({
          capsuleId: id,
          installConfigId: saved.capsule.installConfigId,
          authorityGuard: saved.authorityGuard,
          isCurrent,
          approvalHeader,
        }));
    }, { restartable: false });
  };

  const switchableUninstallReview = (view: CapsuleAppView | undefined) => {
    const active = review();
    const pending = view?.progress.review;
    const latest = view?.latestRun;
    // A lost answer can leave the old removal review open after the server
    // saved another Plan. Only let the owner explicitly open the current one.
    return active?.section === "attention" && active.purpose === "uninstall" &&
      checkingUninstallReview()?.review !== active && !starting() && !uninstallActionBusy() && isOwner() && view?.applied &&
      view.capsuleId === capsuleId() && view.workspaceId === workspaceId() &&
      !view.progress.run && !view.progress.revisionPreparing &&
      pending?.runType === "destroy_plan" && latest?.type === "destroy_plan" &&
      latest.id === pending.runId && (latest.status === "succeeded" || latest.status === "waiting_approval") &&
      pending.runId !== active.planRunId && pending.runId !== active.initialRunId
      ? pending
      : undefined;
  };

  /** Opens the review of a run the server named (a plan waiting, a blocked plan). */
  const openRunReview = (runId: string, runType: RunType) => {
    const replacement = switchableUninstallReview(app());
    if ((isAppRemovalRun(runType) && !isOwner()) ||
      (reviewBusy() && !(replacement?.runId === runId && replacement.runType === runType))) return;
    setSectionError(undefined);
    setNotice(undefined);
    setReview({
      section: "attention",
      purpose: reviewPurposeForRun(runType, applied()),
      planRunId: runId,
    });
    queueMicrotask(() => scrollToSection("review"));
  };

  // Work the server reports in progress on an app that is not usable yet
  // (an install waiting for review or running), or a change being applied,
  // is followed in place. Only the explicit Allow click applies anything.
  createEffect(() => {
    const view = app();
    if (!view || review() || starting() || autoOpenHeld()) return;
    if (view.state !== "installing" && view.state !== "updating" &&
      !(pendingRecoveryReview(view) && appPrimaryAllowed(appRole(), view))) return;
    const target = view.progress.review
      ? { runId: view.progress.review.runId, runType: view.progress.review.runType }
      : view.progress.run
        ? { runId: view.progress.run.id, runType: view.progress.run.type }
        : undefined;
    if (!target || dismissedRuns.has(target.runId) || (isAppRemovalRun(target.runType) && !isOwner())) return;
    // A successful app read has located this exact Plan. Keep errors from
    // other attempts and failed operations, but retire its old wait notice.
    if (target.runType === "plan" && view.capsuleId === capsuleId() && view.workspaceId === workspaceId()) {
      setSectionError(previous => previous?.revisionTimeoutRunId === target.runId ? undefined : previous);
    }
    setReview({
      section: "attention",
      purpose: reviewPurposeForRun(target.runType, view.applied),
      planRunId: target.runId,
      initialRunId: target.runId,
      auto: true,
    });
  });

  const policyReasonsOnCard = (runId: string) =>
    app()?.problems.some((problem) => problem.code === "policy_blocked" && problem.runId === runId) === true;
  const sameReceipt = (expected: RemovalReceipt, current: RemovalReceipt | undefined) =>
    expected.token === current?.token && expected.planRunId === current.planRunId;
  const reservedReviewState = (receipt: RemovalReceipt) => {
    const check = reservedReviewCheck();
    return check && sameReceipt(receipt, check.receipt) ? check.state : undefined;
  };
  const reservedReviewError = (receipt: RemovalReceipt) => {
    const check = reservedReviewCheck();
    return check && sameReceipt(receipt, check.receipt) && check.state === "error" ? check.message : undefined;
  };
  const checkReservedRemovalReview = async (receipt: RemovalReceipt, readReceipt: () => RemovalReceipt | undefined) => {
    if (reservedReviewState(receipt) === "checking") return;
    const scope = uninstallReviewAppScope();
    const activeReview = review();
    const epoch = uninstallEpoch;
    const ownsRead = () => ownsPage() && isOwner() && review() === activeReview &&
      !starting() && !uninstallActionBusy() &&
      uninstallEpoch === epoch && uninstallReviewAppScope().every((part, index) => part === scope[index]) &&
      sameReceipt(receipt, readReceipt());
    if (!ownsRead()) return;
    const check: ReservedReviewCheckState = { receipt, state: "checking" };
    setReservedReviewCheck(check);
    const isCurrent = () => reservedReviewCheck() === check && ownsRead();
    try {
      const { executeCheckReservedRemovalReview } = await loadDangerBundle();
      if (!isCurrent()) return;
      await executeCheckReservedRemovalReview({
        receipt,
        readReceipt,
        scope,
        getScope: uninstallReviewAppScope,
        activeReview,
        getReview: review,
        epoch,
        getEpoch: () => uninstallEpoch,
        ownsPage,
        isOwner,
        isStarting: () => starting() !== undefined,
        uninstallBusy: uninstallActionBusy,
        sameReceipt,
        check,
        getReservedReviewCheck: reservedReviewCheck,
        setReservedReviewCheck,
        navigate,
      });
    } catch (cause) {
      if (!isCurrent()) return;
      if (isChunkLoadError(cause)) {
        setReservedReviewCheck({
          receipt,
          state: "error",
          message: chunkLoadErrorMessage(cause, t) ?? t("common.fetchFailedGeneric"),
        });
      } else {
        setReservedReviewCheck({ receipt, state: "unconfirmed" });
      }
    } finally {
      if (reservedReviewCheck() === check) setReservedReviewCheck(undefined);
    }
  };
  const submittedRemovalReceipt = () => {
    const view = app();
    return !review() && !starting() && !uninstallActionBusy() && isOwner() && view?.applied && !destroyed() &&
      view.capsuleId === capsuleId() && view.workspaceId === workspaceId()
      ? submittedUninstallReview(uninstallReviewAppScope()) : undefined;
  };
  const reservedRemovalControl = (readReceipt: () => RemovalReceipt | undefined) => (
    <Show when={readReceipt()}>
      {(receipt) => (
        <>
          <Button type="button" variant="secondary" busy={reservedReviewState(receipt()) === "checking"}
            onClick={() => void checkReservedRemovalReview(receipt(), readReceipt)}>
            {t("app.uninstall.checkSubmittedReview")}
          </Button>
          <Show when={reservedReviewState(receipt()) === "unconfirmed"}>
            <p role="status">{t("app.uninstall.submittedReviewUnconfirmed")}</p>
          </Show>
          <Show when={reservedReviewError(receipt())}>
            {(message) => <p class="wa-error" role="alert">{message()}</p>}
          </Show>
        </>
      )}
    </Show>
  );
  const refreshUnconfirmedUninstallReview = (held?: ActiveReview) => {
    const error = sectionError();
    const scope = uninstallScope();
    const epoch = uninstallEpoch;
    const isCurrent = () => ownsPage() && isOwner() && review() === held &&
      (held !== undefined || (error?.uninstallPlanUnconfirmed === true && sectionError() === error)) &&
      uninstallScope() === scope && uninstallEpoch === epoch;
    void readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent }).catch(() => {});
  };
  const lazyPanelFallback = (
    error: unknown,
    retry: () => void,
    options?: { readonly onClose?: () => void },
  ) => (
    <LazySectionError
      error={error}
      retry={retry}
      testId="app-lazy-panel-error"
      logLabel="[dashboard] App section render error"
      hasDraft={hasSettingsDraft}
      current={ownsPage}
      {...(options?.onClose ? { onClose: options.onClose, closeLabel: t("app.review.close") } : {})}
    />
  );
  const reviewPanelController: AppReviewPanelController = {
    capsuleId,
    workspaceId,
    sourceId: () => capsule()?.sourceId,
    app,
    appViewLoading: () => appView.loading,
    ownsPage,
    hasSettingsDraft,
    isOwner,
    starting,
    uninstallBusy: () => uninstallActionBusy(),
    uninstallScope: () => uninstallScope(),
    getUninstallEpoch: () => uninstallEpoch,
    review,
    setReview,
    checkingUninstallReview,
    setCheckingUninstallReview,
    policyReasonsOnCard,
    versionLabels,
    stateVersionList,
    readScope: () => props.reads.readOptions(capsuleId()),
    refetchApp,
    startReview,
    matchesUninstallReplacementRows: (view, replacements) => matchesUninstallReplacementRows(view, replacements),
    uninstallReviewScope,
    switchableUninstallReview,
    reservedRemovalControl,
    refreshUnconfirmedUninstallReview,
    openRunReview,
    onForceRemove: () => void forceRemove(),
    navigate,
    sectionLoading: () => sectionLoading(),
  };
  const reviewPanel = (section: ReviewSection) => (
    <Show when={review()?.section === section && (review()?.purpose !== "uninstall" || isOwner()) ? review() : undefined}>
      {(active) => (
        <div
          class="ap-review"
          id="app-review"
          tabindex="-1"
          data-testid="app-review"
          data-review-purpose={active().purpose}
        >
          <ErrorBoundary
            fallback={(error, retry) =>
              lazyPanelFallback(error, retry, {
                onClose: () => {
                  closeReview(active());
                  refreshAfterReview();
                },
              })
            }
          >
            <Suspense fallback={<p class="ap-muted" role="status">{t("app.review.loading")}</p>}>
              <AppReviewPanel
                active={active()}
                controller={reviewPanelController}
                onDone={() => finishReview(active())}
                // An install review has nothing to cancel on this page: the app
                // stays installable, and Uninstall removes it. Day-2 reviews
                // may have rebound configuration authority or created a Plan,
                // so cancelling refreshes app/context/bindings just like onClose.
                {...(active().purpose === "install"
                  ? {}
                  : {
                      onDiscard: async () => {
                        closeReview(active());
                        refreshAfterReview();
                      },
                    })}
                // Closing after an unknown or failed outcome re-reads the app so
                // its state, problems and history show what actually happened.
                onClose={() => {
                  closeReview(active());
                  refreshAfterReview();
                }}
              />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
    </Show>
  );

  // --- version actions -----------------------------------------------------------
  // Use the same request/key handling as a retry from Run details.
  const revisionAttemptScope = (id: string): RevisionPlanAttemptScope | undefined => {
    const { principalId, accountId } = props;
    const current = capsule();
    if (principalId && accountId && current?.id === id &&
      current.workspaceId && current.sourceId && current.currentStateVersionId) {
      return [
        principalId, accountId, current.workspaceId, current.sourceId,
        current.currentStateVersionId, current.currentStateGeneration, current.installConfigId,
      ];
    }
  };
  const [pendingRevision, setPendingRevision] = createSignal<GitRevisionPlan>();
  createEffect(() => {
    const pending = revisionReadback();
    const current = app();
    if (!pending || !current || current.capsuleId !== pending.capsuleId) return;
    if (current.progress.review || current.progress.run ||
      (current.progress.revisionPlanId === pending.id && !current.progress.revisionPreparing)) {
      setRevisionReadback(undefined);
    }
  });
  const observeRevision = (isCurrent?: () => boolean): ((plan: GitRevisionPlan | undefined) => void) => {
    const action = starting();
    return (plan) => {
      if (!action || starting() !== action || !isCurrent?.()) return;
      const pending = plan && plan.workspaceId === workspaceId() && plan.capsuleId === capsuleId() &&
        plan.sourceId === capsule()?.sourceId ? plan : undefined;
      setPendingRevision(previous => previous?.id === pending?.id && previous?.planRunId === pending?.planRunId
        ? previous : pending);
    };
  };
  const loadVersionPlanApi = async (isCurrent?: () => boolean): Promise<RetryPlanApi> => {
    const { defaultRetryPlanApi } = await loadSecondaryActions();
    return defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, undefined, revisionAttemptScope, observeRevision(isCurrent));
  };
  const loadPlanRollbackFromHistory = async () => {
    const { defaultRetryPlanApi } = await loadSecondaryActions();
    return defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, () => {
      const { principalId, accountId } = props;
      if (principalId && accountId) return [principalId, accountId, `app-history:${capsuleId()}`];
    }).planRollback;
  };
  // The installed ref, from the server's view or the Capsule's adopted
  // revision. An installed app never falls back to the Source's default ref:
  // without a known ref there is nothing to update.
  const currentRef = () => appInstalledRef(app(), capsule());
  // Compare tags only for the app whose Version pane is open. The server
  // advertises this path for public immutable sources with a no-Run resolver.
  // A background app refresh should not start another Git request.
  const releaseLookup = createMemo(() => {
    if (!ownsPage() || activeSection() !== "version" || !managed()) return undefined;
    const view = app();
    if (!view || !view.applied || appViewIncomplete(view, "version")) return undefined;
    const { current, repository, savedReAdoption, stale, updateAvailable } = view.version;
    if (!repository?.publicStableLookup || !current || savedReAdoption || stale || updateAvailable) return undefined;
    const ref = installedReleaseRef(current.ref, current.commit);
    if (!ref) return undefined;
    return {
      key: JSON.stringify([props.accountId, props.principalId, workspaceId(), capsuleId(), capsule()?.sourceId,
        capsule()?.currentStateVersionId, current.sourceSnapshotId, repository.url, current.commit, ref]),
      url: repository.url, commit: current.commit, ref,
    };
  }, undefined, { equals: (a, b) => a?.key === b?.key });
  const [release, { refetch: refreshRelease, mutate: showRelease }] = createResource(
    releaseLookup,
    (source) => checkPinnedStableRelease(source.url, source.commit, source.ref),
  );
  const seenRelease = (): StableReleaseCheck | undefined => releaseLookup()
    ? readyOrUndefined(release) ?? { status: "checking" } : undefined;
  const [changedRelease, setChangedRelease] = createSignal<string>();
  const recheckRelease = () => {
    if (!releaseLookup() || reviewBusy() || release.loading) return;
    setChangedRelease(undefined);
    void refreshRelease();
  };
  const revisionReady = () => {
    const ref = currentRef();
    const admission = capsule()?.customerApprovalRequired;
    const operatorAdmission = capsule()?.operatorApprovalRequired;
    const review = revisionRunnerApproval();
    return managed() && typeof ref === "string" && ref.trim().length > 0 &&
      admission !== "unavailable" && operatorAdmission !== "unavailable" &&
      (!(admission || operatorAdmission) || !isTakosEmbeddedRuntime()) &&
      (admission !== true || (revisionRunnerApproval.state === "ready" &&
        Boolean(review?.customerExecutionDestination) && !billingReadOnly())) &&
      (operatorAdmission !== true || (revisionRunnerApproval.state === "ready" &&
        review?.operatorExecutionReview?.status === "ready" && !billingReadOnly()));
  };
  const requireRevisionApprovalSurface = (customer: boolean, operator: boolean) => {
    if ((customer || operator) && (billingReadOnly() || isTakosEmbeddedRuntime())) {
      throw new ControlApiError(409, "execution_read_only", t("app.version.readOnly"));
    }
  };
  const currentRevisionExecutionConsent = async (
    isCurrent?: () => boolean,
    inlineOffer?: RevisionRunnerDestination,
  ) => {
    const registered = capsule()?.customerApprovalRequired === true;
    const operator = capsule()?.operatorApprovalRequired === true;
    const forCapsule = capsuleId();
    const reviewCurrent = () => (!isCurrent || isCurrent()) && forCapsule === capsuleId() &&
      registered === (capsule()?.customerApprovalRequired === true) &&
      operator === (capsule()?.operatorApprovalRequired === true);
    requireRevisionApprovalSurface(registered, operator);
    const displayed = registered || operator
      ? inlineOffer ?? await readRevisionRunnerDestination(forCapsule, { isCurrent: reviewCurrent })
      : undefined;
    if (!reviewCurrent()) throw new AppExecutionReviewCancelled();
    if (capsule()?.customerApprovalRequired === "unavailable" ||
      capsule()?.operatorApprovalRequired === "unavailable" ||
      (registered && operator) || ((registered || operator) && !displayed) ||
      (registered && !displayed?.customerApprovalRequired)) {
      throw new ControlApiError(409, "runner_registration_unavailable", t("app.version.runnerUnavailable"));
    }
    // An operator update runs on the app's connected Takoserver, whose prices
    // were accepted in its contract. A customer cloud not already shown beside
    // the action is named here before any work starts on it.
    if (!inlineOffer && displayed) {
      requireRevisionApprovalSurface(registered, operator);
      if (operator && displayed.operatorExecutionReview?.status !== "ready") {
        throw new ControlApiError(409, "operator_revision_review_required",
          revisionDestinationIssue(displayed.operatorExecutionReview?.status) ?? t("app.version.operatorUnavailable"));
      }
      const accepted = operator || await confirm({
        title: t("app.version.approvePreparation"),
        message: `${t("app.version.runnerDestination")}: ${displayed.customerExecutionDestination!.destinationLabel}`,
        confirmText: t("app.version.approvePreparation"),
        cancelText: t("common.cancel"),
      });
      if (!accepted || !reviewCurrent()) throw new AppExecutionReviewCancelled();
    }
    let customerExecutionConsent;
    let operatorRevisionReview;
    if (registered && displayed?.customerApprovalRequired) {
      const fresh = await readRevisionRunnerDestination(forCapsule, { isCurrent: reviewCurrent });
      if (!reviewCurrent() || !displayed.customerExecutionDestination ||
        !fresh.customerApprovalRequired || !fresh.customerExecutionDestination ||
        fresh.runnerProfileId !== displayed.runnerProfileId ||
        JSON.stringify(fresh.customerExecutionDestination) !==
          JSON.stringify(displayed.customerExecutionDestination)) {
        throw new ControlApiError(409, "runner_registration_changed", t("app.version.runnerChanged"));
      }
      customerExecutionConsent = {
        runnerProfileId: fresh.runnerProfileId,
        registrationId: fresh.customerExecutionDestination.registrationId,
        registrationRevision: fresh.customerExecutionDestination.registrationRevision,
        connectionId: fresh.customerExecutionDestination.connectionId,
        connectionRevision: fresh.customerExecutionDestination.connectionRevision,
        acceptedCustomerComputeCost: true as const,
      };
    }
    if (operator) {
      const shown = displayed?.operatorExecutionReview;
      if (!shown || shown.status !== "ready" || billingReadOnly()) {
        throw new ControlApiError(409, "operator_revision_review_required", t("app.version.operatorUnavailable"));
      }
      const fresh = await readRevisionRunnerDestination(forCapsule, { isCurrent: reviewCurrent });
      const reviewed = fresh.operatorExecutionReview;
      if (!reviewCurrent() || !reviewed || reviewed.status !== "ready" ||
        reviewed.runnerProfileId !== shown.runnerProfileId ||
        reviewed.capsuleId !== shown.capsuleId || reviewed.priceReviewId !== shown.priceReviewId ||
        fresh.runnerProfileId !== displayed?.runnerProfileId) {
        throw new ControlApiError(409, "operator_revision_review_changed", t("app.version.runnerChanged"));
      }
      operatorRevisionReview = { runnerProfileId: reviewed.runnerProfileId,
        priceReviewId: reviewed.priceReviewId, capsuleId: reviewed.capsuleId,
        payer: "operator" as const, acknowledged: true as const };
    }
    return { customerExecutionConsent, operatorRevisionReview };
  };
  const createRevisionRun = async (
    requested?: string, isCurrent?: () => boolean, inlineOffer?: RevisionRunnerDestination,
  ): Promise<string> => {
    const version = app()?.version;
    let ref = (requested ?? version?.savedReAdoption?.ref ?? currentRef())?.trim();
    // Store's Latest installs are pinned to a commit. Resolving that same
    // commit again can never discover another release. Compare both commits
    // against one Git tag advertisement, and keep the exact new commit as the
    // review target. Explicit version choices and saved settings take priority.
    if (!requested && !version?.savedReAdoption && !version?.stale && app()?.state === "installed" &&
      ref && /^[0-9a-f]{40}$/iu.test(ref) &&
      version?.current?.commit.toLowerCase() === ref.toLowerCase() && version.repository?.url) {
      if (isCurrent && !isCurrent()) return "";
      const target = await resolvePinnedStableRevisionTarget(version.repository.url, version.current.commit);
      if (isCurrent && !isCurrent()) return "";
      ref = target;
    }
    if (!managed() || !ref) {
      throw new ControlApiError(409, "revision_unavailable", t("app.incomplete.version"));
    }
    const { customerExecutionConsent, operatorRevisionReview } =
      await currentRevisionExecutionConsent(isCurrent, inlineOffer);
    const versionPlanApi = await loadVersionPlanApi(isCurrent);
    // A review refresh or lazy import can outlive the surface that accepted it.
    // Only requests carrying an execution review need the surface check.
    requireRevisionApprovalSurface(Boolean(customerExecutionConsent), Boolean(operatorRevisionReview));
    return (await versionPlanApi.planRevision(capsuleId(), ref, isCurrent,
      customerExecutionConsent, operatorRevisionReview))!;
  };
  const startUpdate = (ref?: string, choice?: PublishedTag) => {
    const source = ref === undefined ? releaseLookup() : undefined;
    const shown = source ? seenRelease() : undefined;
    // Generic update shortcuts cannot opt into an unordered, possibly older tag.
    if (choice) {
      if (!source || shown?.status !== "manual" || shown.published !== choice) return;
    } else if (source && shown?.status !== "available") return;
    let offer = revisionRunnerApproval();
    void startReview("version", "update", async (isCurrent) => {
      const reviewed = offer;
      offer = undefined;
      if (!source) return createRevisionRun(ref, isCurrent, reviewed);
      // Never advance to another release under an old click, even if its
      // version label is unchanged. The Plan only receives the verified SHA.
      const sameSource = () => isCurrent() && releaseLookup()?.key === source.key;
      if (!sameSource()) return null;
      const fresh = await checkPinnedStableRelease(source.url, source.commit, source.ref);
      if (!sameSource()) return null;
      let verified: PublishedTag | undefined;
      if (choice) {
        if (fresh.status === "manual" && fresh.published?.commit === choice.commit &&
          fresh.published.tag === choice.tag) verified = fresh.published;
      } else if (fresh.status === "available" && shown?.status === "available" &&
        fresh.commit === shown.commit && fresh.tag === shown.tag &&
        fresh.currentTag === shown.currentTag) {
        verified = fresh;
      }
      if (!verified) {
        showRelease(fresh);
        setChangedRelease(fresh.status === "available" ||
          (fresh.status === "manual" && fresh.published) ? source.key : undefined);
        return null;
      }
      setChangedRelease(undefined);
      return createRevisionRun(verified.commit, sameSource, reviewed);
    }, { target: "update" });
  };
  const startRollback = (stateVersionId: string) =>
    void startReview("version", "apply", async (isCurrent) => {
      const planRollbackFromHistory = await loadPlanRollbackFromHistory();
      const currentStateId = capsule()?.currentStateVersionId;
      return await reviewExecution("rollback", capsuleId(), isCurrent, async (approvalHeader) =>
        extractRunId(await planRollbackFromHistory(stateVersionId, isCurrent, currentStateId, undefined, approvalHeader)));
    }, { target: `rollback:${stateVersionId}` });
  const saveOrCheckAutoUpdate = async (enabled: boolean, readOnly = false) => {
    const target = app();
    if (!target || autoUpdateBusy() || !ownsPage()) return;
    const pending = autoUpdateReadPending();
    if (readOnly ? pending !== enabled : pending !== undefined) return;
    const forCapsule = target.capsuleId;
    const forAccount = props.accountId;
    const forPrincipal = props.principalId;
    const scopeEpoch = reviewScopeEpoch;
    const sessionIsCurrent = currentSessionCheck();
    const ownsToggle = () =>
      ownsPage() &&
      scopeEpoch === reviewScopeEpoch &&
      capsuleId() === forCapsule &&
      props.accountId === forAccount &&
      props.principalId === forPrincipal;
    const isCurrent = () => ownsToggle() && sessionIsCurrent();

    setAutoUpdateBusy(true);
    setAutoUpdateError(undefined);
    let delegated = false;
    try {
      const { executeSaveOrCheckAutoUpdate } = await loadSecondaryActions();
      if (!isCurrent()) return;
      delegated = true;
      await executeSaveOrCheckAutoUpdate({
        enabled,
        readOnly,
        target,
        app,
        ownsToggle,
        isCurrent,
        setAutoUpdateBusy,
        setAutoUpdateError,
        autoUpdateReadPending,
        setAutoUpdateReadPending,
        refetchApp,
        refetchContext,
      });
    } catch (cause) {
      if (ownsPage() && scopeEpoch === reviewScopeEpoch && capsuleId() === forCapsule && isCurrent()) {
        setAutoUpdateError(chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message);
      }
    } finally {
      if (!delegated && ownsToggle()) setAutoUpdateBusy(false);
    }
  };

  // --- the actions the server names ------------------------------------------------
  // "Review again" plans the failed run as the same change, the way the run
  // page does (lib/run-retry.ts): a removal as a removal, a first install with
  // its reviewed report, a version change to the same ref (with this page's
  // idempotency key), a rollback to the same version. Without a run, or for a
  // configuration change, the installed version is planned again with the
  // current configuration — never the Source's default ref. The app is re-read
  // first.
  const retry = (problem: CapsuleAppProblem | undefined, shownOffer?: RetryRevisionOffer, initial?: InitialRetryOffer) => {
    const runId = problem?.runId;
    const removal = problem?.runType === "destroy_plan" || problem?.runType === "destroy_apply";
    const purpose: ReviewPurpose = removal ? "uninstall" : applied() ? "apply" : "install";
    const priorReview = review();
    const partialRetry = initial?.partialStateVersionId ? initial : undefined;
    if (partialRetry) setInitialRetryInProgress(partialRetry);
    const startedReview = startReview("attention", purpose, async (isCurrent) => {
      if (initial && (!runId || runId !== initial.runId || !isOwner() || initialRetry()?.runId !== runId)) {
        throw new ControlApiError(409, "app_execution_review_changed", t("controlError.sourceRevisionMismatch"));
      }
      if (!runId) {
        if (!applied()) {
          const { planCapsule } = await loadRunsManageApi();
          if (!isCurrent()) return;
          return await reviewExecution("plan", capsuleId(), isCurrent, async (approvalHeader) =>
            extractRunId(await planCapsule(capsuleId(), { isCurrent, approvalHeader })));
        }
        const [installedCapsule, versionPlanApi] = await Promise.all([
          getCapsule(capsuleId(), { isCurrent }),
          loadVersionPlanApi(),
        ]);
        const installed = installedCapsule.currentStateVersionId;
        if (!isCurrent()) return;
        if (!installed) throw new Error(t("app.review.notStarted"));
        return await reviewExecution("rollback", capsuleId(), isCurrent, async (approvalHeader) =>
          extractRunId(await versionPlanApi.planRollback(installed, isCurrent, undefined, undefined, approvalHeader)));
      }
      const retryModPromise = loadSecondaryActions();
      const run = await getRun(runId, { isCurrent });
      if (!isCurrent() || run.capsuleId !== capsuleId() || (isAppRemovalRun(run.type) && !isOwner())) return;
      const fresh = await getCapsule(run.capsuleId, { isCurrent });
      if (!isCurrent()) return;
      const { defaultRetryPlanApi, retryPlanForRun } = await retryModPromise;
      const versionPlanApi = defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, undefined, revisionAttemptScope);
      const retryApi: RetryPlanApi = {
        ...versionPlanApi,
        planRevision: async (_capsuleId, ref, current) => {
          if (shownOffer && (shownOffer.runId !== runId || run.id !== runId || shownOffer.ref !== ref ||
            !matchesRetry(shownOffer, fresh))) {
            throw new ControlApiError(409, "retry_plan_review_mismatch", t("controlError.sourceRevisionMismatch"));
          }
          try {
            return await createRevisionRun(ref, current, shownOffer?.destination);
          } catch (error) {
            if (shownOffer && isCurrent() && error instanceof ControlApiError &&
              (error.code === "operator_revision_review_changed" || error.code === "runner_registration_changed"))
              recheck();
            throw error;
          }
        },
      };
      return await retryPlanForRun(run, fresh, retryApi, isCurrent, { confirm },
        initial ?? (shownOffer ? { kind: "revision", ref: shownOffer.ref } : undefined));
    }, { action: "retry", ...(initial ? { restartable: false } : {}) });
    if (!partialRetry) return startedReview;
    return startedReview.finally(() => {
      if (review() === priorReview) {
        setInitialRetryInProgress(current => current?.runId === partialRetry.runId ? undefined : current);
      }
    });
  };
  // Continuing an install advances the install attempt that owns this app
  // (its own reconciliation), never a plan beside it; only an app with no
  // attempt left is planned from its saved settings.
  // What "Review again" would plan for the server's primary problem, so a
  // re-plan of the installed version is labelled as such, not as a retry of
  // a change the failed plan never recorded.
  const [retryPreview, { refetch: refetchRetryPreview }] = createResource(
    () => {
      const view = app();
      const problem = view && primaryProblem(view);
      const inst = capsule();
      const initial = inst?.currentStateGeneration === 0 &&
        (inst.customerApprovalRequired === true || inst.operatorApprovalRequired === true);
      const latestRetryHint = view?.viewerRole === "owner" && view.latestRun
        ? {
            id: view.latestRun.id, type: view.latestRun.type, status: view.latestRun.status,
            errorCode: view.latestRun.errorCode, finishedAt: view.latestRun.finishedAt,
          }
        : undefined;
      return view?.primaryAction === "retry" && (view.applied || initial) && problem?.runId && inst
        ? JSON.stringify({
            runId: problem.runId,
            capsuleId: inst.id,
            workspaceId: inst.workspaceId,
            environment: inst.environment,
            currentStateVersionId: inst.currentStateVersionId ?? null,
            currentStateGeneration: inst.currentStateGeneration,
            status: inst.status,
            compatibilityReportId: inst.compatibilityReportId ?? null,
            customerApprovalRequired: inst.customerApprovalRequired,
            operatorApprovalRequired: inst.operatorApprovalRequired,
            installConfigId: inst.installConfigId,
            accountId: props.accountId,
            principalId: props.principalId,
            latestRetryHint: latestRetryHint ?? null,
          })
        : null;
    },
    async (key) => {
      const { runId, latestRetryHint } = JSON.parse(key) as {
        readonly runId: string;
        readonly latestRetryHint: Pick<NonNullable<CapsuleAppView["latestRun"]>,
          "id" | "type" | "status" | "errorCode" | "finishedAt"> | null;
      };
      const inst = capsule();
      if (!inst) return undefined;
      const [{ previewRetryChange, initialRetryScope, needsRecoveryQuote }, run] = await Promise.all([
        loadSecondaryActions(), getRun(runId, { cache: "no-store" }),
      ]);
      const change = await previewRetryChange(run, inst);
      return { ...change, initial: initialRetryScope(run, inst, latestRetryHint ?? undefined), quoteRequired: needsRecoveryQuote(run, inst) };
    },
  );
  const initialRetry = () => {
    const view = app();
    const initial = retryPreview.state === "ready" ? retryPreview()?.initial : undefined;
    if (initial && isOwner() && view?.primaryAction === "retry" && appPrimaryAllowed(appRole(), view) &&
      primaryProblem(view)?.runId === initial.runId && view.capsuleId === initial.capsuleId &&
      view.workspaceId === initial.workspaceId) return initial;
  };
  const retryTermsUnavailable = () => {
    const view = app();
    const inst = capsule();
    if (view?.primaryAction !== "retry" || !inst || !isOwner() || initialRetry()) return false;
    const problem = primaryProblem(view);
    if (!problem?.runId) return false;
    if (retryPreview.state === "ready") return retryPreview()?.quoteRequired === true;
    return retryPreview.state === "errored" && problem.runType === "apply" &&
      inst.currentStateGeneration <= 1 && Boolean(inst.operatorApprovalRequired || inst.customerApprovalRequired);
  };
  const retryCandidate = () => {
    const view = app();
    const runId = view && primaryProblem(view)?.runId;
    const inst = capsule();
    if (!runId || !inst || !view?.applied || view.primaryAction !== "retry" ||
      !appPrimaryAllowed(appRole(), view) || isTakosEmbeddedRuntime() || billingReadOnly() ||
      (inst.customerApprovalRequired !== true && inst.operatorApprovalRequired !== true)) return;
    return { runId, inst };
  };
  const { revisionRetry, matchesRetry, recheck } = createRevisionRetry(props, retryPreview, retryCandidate);
  // A saved customer registration covers the cost of computing a plan.
  // The user's click still names this exact app, destination and state.
  const customerPlanScope = (inst = capsule()) => {
    const view = app();
    if (!inst || !view?.applied || !managed() || !isOwner() || view.uninstall.scheduled ||
      inst.id !== view.capsuleId || inst.workspaceId !== view.workspaceId ||
      inst.customerApprovalRequired !== true || inst.operatorApprovalRequired !== false ||
      inst.currentStateGeneration < 1 || !inst.currentStateVersionId ||
      billingReadOnly() || isTakosEmbeddedRuntime()) return;
    return JSON.stringify([props.principalId, props.accountId, inst.workspaceId, inst.id,
      inst.installConfigId, inst.sourceId, inst.compatibilityReportId, inst.environment,
      inst.currentStateGeneration, inst.currentStateVersionId]);
  };
  const customerRetryRunId = () => retryPreview.state === "ready" && retryPreview()?.kind === "update" &&
      !initialRetry() && !retryTermsUnavailable() && customerPlanScope()
    ? retryCandidate()?.runId : undefined;

  const reviewCustomerPlan = async (offer: CustomerPlanOffer, retryRunId?: string) => {
    if (reviewBusy() || !customerPlan.consume(offer)) return;
    const terms = offer.review;
    const matches = () => terms.capsuleId === capsuleId() && terms.action === "plan" &&
      terms.computeProvider === "customer" && offer.scope === customerPlan.key() &&
      performance.now() < offer.validUntil && (retryRunId
        ? retryRunId === customerRetryRunId()
        : app()?.problems.some(p => p.code === "drift_detected"));
    const changed = () => new ControlApiError(409, "app_execution_review_changed", t("app.version.runnerChanged"));
    return startReview("attention", "apply", async (isCurrent) => {
      if (!matches()) throw changed();
      if (retryRunId) {
        const [run, fresh, { previewRetryChange }] = await Promise.all([
          getRun(retryRunId, { isCurrent }), getCapsule(capsuleId(), { isCurrent }), loadSecondaryActions(),
        ]);
        if (!isCurrent()) return;
        if (run.id !== retryRunId || customerPlanScope(fresh) !== customerPlanScope() ||
          (await previewRetryChange(run, fresh, undefined, isCurrent)).kind !== "update") throw changed();
      }
      const { planCapsule } = await loadRunsManageApi();
      if (!isCurrent()) return;
      if (!matches()) throw changed();
      return extractRunId(await planCapsule(terms.capsuleId, {
        isCurrent, approvalHeader: `confirm:${terms.reviewId}`,
      }));
    }, { restartable: false, ...(retryRunId ? { action: "retry" } : { target: "review_drift" }) });
  };
  const retryLabel = (view: CapsuleAppView): MessageKey => {
    if (view.primaryAction !== "retry" || !view.applied) return "app.problem.retry";
    if (!primaryProblem(view)?.runId) return "app.problem.retryInstalled";
    const preview = retryPreview.state === "ready" ? retryPreview() : undefined;
    return preview?.kind === "installed" && !preview.recorded
      ? "app.problem.retryInstalled"
      : "app.problem.retry";
  };
  const continueInstall = () =>
    void startReview(
      "attention",
      "install",
      async (isCurrent) => {
        const attempt = app()?.progress.installPlanId;
        if (!attempt) {
          const { planCapsule } = await loadRunsManageApi();
          if (!isCurrent()) return;
          return await reviewExecution("plan", capsuleId(), isCurrent, async (approvalHeader) =>
            extractRunId(await planCapsule(capsuleId(), { isCurrent, approvalHeader })));
        }
        const { advanceGitInstallPlan } = await loadSecondaryActions();
        if (!isCurrent()) return;
        const advanced = await advanceGitInstallPlan(attempt, { isCurrent, expectedCapsuleId: capsuleId() });
        if (!isCurrent()) return;
        if (advanced.installPlan.planRunId) return advanced.installPlan.planRunId;
        // The install waits for a person (connections, settings, a module,
        // or starting over), and only whoever started it answers: its own
        // install page asks them for that.
        if (!props.principalId || advanced.installPlan.createdBy !== props.principalId) {
          throw new Error(t("app.problem.installNeedsInput"));
        }
        navigate(installAttemptHref(attempt));
        return null;
      },
      { action: "continue_install" },
    );
  // Continue the existing version change through its own coordinator, then
  // review it in place like any update.
  const continueRevision = (revisionPlanId: string) =>
    void startReview(
      "attention",
      "update",
      async (isCurrent) => {
        const forCapsule = capsuleId();
        const scope = revisionAttemptScope(forCapsule);
        const {
          advanceGitRevisionPlan,
          requireReviewableRevisionPlan,
          releaseObservedRevisionPlanAttempt,
        } = await loadSecondaryActions();
        const response = await advanceGitRevisionPlan(revisionPlanId, { isCurrent, expectedCapsuleId: forCapsule, onProgress: observeRevision(isCurrent) });
        if (!isCurrent()) return;
        const plan = response.revisionPlan;
        if (plan.id === revisionPlanId && plan.capsuleId === forCapsule &&
          typeof plan.revision?.targetRef === "string" &&
          ((response.nextAction === "review_run" && plan.planRunId) ||
            (response.nextAction === "none" && plan.phase === "failed"))) {
          releaseObservedRevisionPlanAttempt(
            revisionAttempts, forCapsule, JSON.stringify({ ref: plan.revision.targetRef }), plan.id, scope,
          );
        }
        return requireReviewableRevisionPlan(response).revisionPlan.planRunId;
      },
      { action: "continue_revision", restartable: false },
    );
  // Reopening the page during an already started check follows it. The check
  // itself goes on without the page, so this starts no second one.
  const [checkingRevisionId, setCheckingRevisionId] = createSignal<string>();
  let followedCheckId: string | undefined;
  createEffect(() => {
    const view = app();
    const id = view?.progress.revisionPreparing && !view.progress.run && !view.progress.review
      ? view.progress.revisionPlanId : undefined;
    const forCapsule = capsuleId();
    if (!id || !forCapsule || view?.capsuleId !== forCapsule) {
      setCheckingRevisionId(undefined);
      return;
    }
    let live = true;
    onCleanup(() => { live = false; });
    const isCurrent = () => live && ownsPage() && capsuleId() === forCapsule;
    void loadSecondaryActions()
      .then(({ revisionCheckStarted }) => isCurrent() && revisionCheckStarted(id, forCapsule, { isCurrent }))
      .then((started) => {
        if (!isCurrent()) return;
        setCheckingRevisionId(started ? id : undefined);
        if (!started || followedCheckId === id || reviewBusy()) return;
        followedCheckId = id;
        continueRevision(id);
      })
      .catch(() => {});
  });
  const screenRecoveryScope = () => {
    const forApp = capsuleId();
    const forAccount = props.accountId;
    const forPrincipal = props.principalId;
    const forEpoch = reviewScopeEpoch;
    const sessionIsCurrent = currentSessionCheck();
    const ownsScreen = () => ownsPage() && reviewScopeEpoch === forEpoch && capsuleId() === forApp &&
      props.accountId === forAccount && props.principalId === forPrincipal;
    return {
      ownsScreen,
      read: { isCurrent: () => ownsScreen() && sessionIsCurrent(), cache: "no-store" as const },
    };
  };
  const retryScreen = async (problem: CapsuleAppProblem | undefined) => {
    const failure = problem?.screenFailure;
    const forApp = capsuleId();
    if (!failure || appRole() === undefined || screenRetryBusy()) return;
    const { ownsScreen, read } = screenRecoveryScope();
    setScreenRetryBusy(true);
    setScreenRetryMessage(undefined);
    let isRetryStale: ((error: unknown) => boolean) | undefined;
    try {
      const { retryCapsuleInterfaceMaterializationFailure, isInterfaceMaterializationRetryStale } =
        await loadAppsManageApi();
      isRetryStale = isInterfaceMaterializationRetryStale;
      if (!read.isCurrent()) return;
      const receipt = await retryCapsuleInterfaceMaterializationFailure(forApp, failure.id, {
        failureDigest: failure.failureDigest,
        stateVersionId: failure.stateVersionId,
        stateGeneration: failure.stateGeneration,
      }, { isCurrent: read.isCurrent });
      if (read.isCurrent()) {
        setScreenRetryMessage(t(receipt ? "app.problem.screenRetryQueued" : "app.problem.screenRetryUnconfirmed"));
      }
    } catch (cause) {
      if (read.isCurrent()) setScreenRetryMessage(
        isRetryStale?.(cause)
          ? t("app.problem.screenRetryStale")
          : chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message,
      );
    } finally {
      if (read.isCurrent()) await Promise.resolve(refetchApp(read)).catch(() => {});
      if (ownsScreen()) setScreenRetryBusy(false);
    }
  };
  const dismissPlan = async (runId?: string) => {
    const forApp = capsuleId();
    if (!forApp || !isOwner() || dismissBusy()) return;
    if (!ownsPage()) return;
    const { ownsScreen, read } = screenRecoveryScope();
    const isCurrent = () => read.isCurrent() && isOwner();
    setDismissBusy(true);
    setSectionError(undefined);
    try {
      const { dismissCapsulePlan } = await loadAppsManageApi();
      if (!isCurrent()) return;
      await dismissCapsulePlan(forApp, runId, { isCurrent });
      if (!isCurrent()) return;
      clearCaches();
      await Promise.resolve(refetchApp({ isCurrent, cache: "no-store" })).catch(() => {});
      if (!isCurrent()) return;
      refreshNotificationsInBackground(isCurrent);
      queueMicrotask(() => {
        if (!isCurrent() || typeof document === "undefined") return;
        const focused = document.activeElement;
        if (focused === null || focused === document.body) {
          const attentionTitle = document.getElementById("attention-title");
          const target =
            attentionTitle && attentionTitle.isConnected && !attentionTitle.closest("[hidden]")
              ? attentionTitle
              : document.getElementById("ap-app-title");
          target?.focus({ preventScroll: true });
        }
      });
    } catch (cause) {
      if (isCurrent()) {
        setSectionError({
          section: "attention",
          message: chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message,
        });
      }
    } finally {
      if (ownsScreen()) setDismissBusy(false);
    }
  };
  const reviewDrift = () =>
    void startReview(
      "attention",
      "apply",
      async (isCurrent) => await reviewExecution("plan", capsuleId(), isCurrent, async (approvalHeader) =>
        extractRunId(await planCapsule(capsuleId(), { isCurrent, approvalHeader }))),
      { target: "review_drift" },
    );
  const fixConnection = () => {
    if (!isOwner()) return;
    if (managed() && !app()?.uninstall.scheduled) openSection("connections");
    else if (app()?.uninstall.scheduled) navigate(uninstallConnectionsHref(capsuleId()));
    else navigate("/connections");
  };

  // --- uninstall -------------------------------------------------------------------
  const [uninstallBusy, setUninstallBusy] = createSignal(false);
  const [dangerActionPending, setDangerActionPending] = createSignal<AppDangerActionKind>();
  const [activeDangerAction, setActiveDangerAction] = createSignal<AppDangerActionKind>();
  const uninstallActionBusy = () => uninstallBusy() || dangerActionPending() !== undefined;
  const busyDangerAction = (): AppDangerActionKind | undefined =>
    dangerActionPending() ?? (uninstallBusy() ? activeDangerAction() : undefined);
  const [uninstallError, setUninstallError] = createSignal<string>();
  const uninstallConnectionNotice = () => {
    const view = app();
    return view && appUninstallConnectionNotice(view);
  };
  // A removed app has nothing left to manage here. Drop every cached list
  // that still names it, including the account's app list, and go Home with a
  // one-shot confirmation toast.
  const leaveRemovedApp = (detached = false) => {
    const name = displayName();
    const sessionIsCurrent = currentSessionCheck();
    resetAppOwnershipCache();
    clearCaches();
    refreshNotificationsInBackground(sessionIsCurrent);
    navigate("/", {
      replace: true,
      ...(name
        ? { state: { takosumiHomeToast: detached
            ? t("app.uninstall.detached", { name }) : t("app.uninstall.doneToast", { name }) } }
        : {}),
    });
  };
  let uninstallEpoch = 0;
  let dangerBundleRunToken = 0;
  const [uninstallRecovery, setUninstallRecovery] = createSignal<UninstallAttempt>();
  const [uninstallReadPending, setUninstallReadPending] = createSignal(false);
  const uninstallScope = createMemo(() => JSON.stringify([capsuleId(), workspaceId(), props.accountId, props.principalId]));
  createEffect(on(uninstallScope, () => {
    uninstallEpoch += 1;
    dangerBundleRunToken += 1;
    uninstallRefs.readController?.abort();
    uninstallRefs.confirmation?.abort();
    setUninstallBusy(false);
    setDangerActionPending(undefined);
    setActiveDangerAction(undefined);
    setReservedReviewCheck(undefined);
    setUninstallError(undefined);
    setUninstallRecovery(undefined);
  }, { defer: true }));
  const sameUninstallScope = (operation: UninstallAttempt) => ownsPage() && operation.epoch === uninstallEpoch &&
    capsuleId() === operation.before.id && workspaceId() === operation.before.workspaceId &&
    props.accountId === operation.accountId && props.principalId === operation.principalId;
  const ownsUninstall = (operation: UninstallAttempt) => sameUninstallScope(operation) &&
    isOwner() && operation.sessionIsCurrent();
  const uninstallAttempt = (kind: UninstallAttempt["kind"], before: Capsule): UninstallAttempt => ({
    kind, before: structuredClone(before), accountId: props.accountId, principalId: props.principalId,
    epoch: uninstallEpoch, sessionIsCurrent: currentSessionCheck(),
  });
  const uninstallActionContext: UninstallActionContext = {
    refs: uninstallRefs,
    capsule,
    app,
    applied,
    displayName,
    isOwner,
    ownsPage,
    uninstallBusy,
    setUninstallBusy,
    setUninstallError,
    uninstallRecovery,
    setUninstallRecovery,
    uninstallReadPending,
    setUninstallReadPending,
    reviewBusy,
    sectionError,
    setSectionError,
    setNotice,
    setReview,
    uninstallScope,
    nextUninstallEpoch: () => ++uninstallEpoch,
    uninstallAttempt,
    sameUninstallScope,
    ownsUninstall,
    clearCaches,
    leaveRemovedApp,
    leaveDetachedApp: () => leaveRemovedApp(true),
    openSection,
    scrollToReview: () => scrollToSection("review"),
    confirm,
    refetchContext,
    refetchApp,
    refetchHistory,
    startReview,
  };
  const withDangerBundle = async (
    kind: AppDangerActionKind,
    run: (mod: typeof import("./AppDangerSection.tsx")) => Promise<void>,
  ) => {
    if (dangerActionPending() !== undefined || uninstallBusy() || !ownsPage()) return;
    const scope = uninstallScope();
    const epoch = uninstallEpoch;
    const runToken = ++dangerBundleRunToken;
    const isSameScope = () => ownsPage() && uninstallScope() === scope;
    const isStillCurrent = () => isSameScope() && uninstallEpoch === epoch;
    const isCurrentRun = () => isSameScope() && dangerBundleRunToken === runToken;
    const triggerEl =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined;
    setDangerActionPending(kind);
    setActiveDangerAction(kind);
    setUninstallError(undefined);
    let mod: typeof import("./AppDangerSection.tsx");
    try {
      mod = await loadDangerBundle();
    } catch (cause) {
      if (isStillCurrent()) {
        setUninstallError(chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message);
      }
      if (isCurrentRun() && activeDangerAction() === kind) setActiveDangerAction(undefined);
      return;
    } finally {
      if (isCurrentRun()) setDangerActionPending(undefined);
    }
    if (!isStillCurrent()) {
      if (isCurrentRun() && activeDangerAction() === kind) setActiveDangerAction(undefined);
      return;
    }
    if (
      typeof document !== "undefined" &&
      triggerEl?.isConnected &&
      !triggerEl.hasAttribute("disabled") &&
      (document.activeElement === null || document.activeElement === document.body)
    ) {
      triggerEl.focus({ preventScroll: true });
    }
    try {
      await run(mod);
    } catch (cause) {
      if (isCurrentRun()) {
        setUninstallError(chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message);
      }
    } finally {
      if (isCurrentRun() && activeDangerAction() === kind) setActiveDangerAction(undefined);
    }
  };
  const retryUninstallRead = () => withDangerBundle("retry_read", ({ executeRetryUninstallRead }) => executeRetryUninstallRead(uninstallActionContext));
  const uninstall = () => withDangerBundle("schedule_uninstall", ({ executeScheduleUninstall }) => executeScheduleUninstall(uninstallActionContext));
  const cancelUninstall = () => withDangerBundle("cancel_uninstall", ({ executeCancelUninstall }) => executeCancelUninstall(uninstallActionContext));
  const pendingUninstallReview = () => {
    const pending = app()?.progress.review;
    return pending?.runType === "destroy_plan" ? pending : undefined;
  };
  const confirmAndUninstall = () => withDangerBundle("confirm_uninstall", ({ executeConfirmAndUninstall }) => executeConfirmAndUninstall(uninstallActionContext));
  const forceRemove = () => withDangerBundle("force_remove", ({ executeForceRemoveCapsule }) => executeForceRemoveCapsule(uninstallActionContext));
  const uninstallNow = () => {
    void confirmAndUninstall();
  };
  let initialUninstallHandled = false;
  createEffect(() => {
    if (initialUninstallHandled || props.initialAction !== "uninstall" || isRouting()) return;
    const view = app();
    if (!capsule() || !view || appRole() === undefined || !ownsPage()) return;
    initialUninstallHandled = true;
    navigate(appPageHref(capsuleId(), isOwner() ? "danger" : undefined), { replace: true, scroll: false });
    if (
      isOwner() &&
      !destroyed() &&
      !view.uninstall.scheduled &&
      view.state !== "uninstalling" &&
      view.state !== "uninstall_scheduled" &&
      !uninstallConnectionNotice() &&
      appUninstallRecoveryMode(view) !== "unavailable"
    ) {
      queueMicrotask(() => {
        if (ownsPage()) void confirmAndUninstall();
      });
    }
  });
  const matchesUninstallReplacementRows = (
    view: CapsuleAppView,
    replacements: readonly DestroyProviderConnectionReplacement[],
  ) => {
    const allowed = view.uninstall.recoveryConnectionIds;
    const required = appUninstallRecoveryMode(view) === "unavailable"
      ? appUninstallRecoveryConnections(view).map(({ connectionId }) => connectionId)
      : view.uninstall.unavailableRecoveryConnectionIds ?? [];
    const chosen = new Set(replacements.map(({ connectionId }) => connectionId));
    return (allowed === undefined || replacements.every(({ connectionId }) => allowed.includes(connectionId))) &&
      required.every((connectionId) => chosen.has(connectionId));
  };

  const reviewUninstallWithConnection = (replacements: readonly DestroyProviderConnectionReplacement[]) => {
    const view = app();
    const mode = view && appUninstallRecoveryMode(view);
    if (!view || !isOwner() || !mode || review()) return;
    const receiptScope = uninstallReviewAppScope();
    const heldScope = uninstallScope();
    const heldEpoch = uninstallEpoch;
    const isCurrent = () => ownsPage() && isOwner() && uninstallEpoch === heldEpoch && uninstallScope() === heldScope;
    let submitted: ReturnType<typeof trackSubmittedUninstallReview> | undefined;
    void startReview(
      "attention",
      "uninstall",
      async (isCurrent) => {
        const fresh = await readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent });
        if (!isCurrent() || !fresh || fresh.capsuleId !== view.capsuleId || fresh.workspaceId !== view.workspaceId ||
          fresh.workspaceId !== receiptScope[2] || fresh.capsuleId !== receiptScope[3] ||
          !fresh.applied || appUninstallRecoveryMode(fresh) !== mode ||
          fresh.latestRun?.id !== view.latestRun?.id || fresh.latestRun?.status !== view.latestRun?.status ||
          !matchesUninstallReplacementRows(fresh, replacements)) {
          throw new Error(t("app.uninstall.replacementAppliedEvidenceUnavailable"));
        }
        if (!view.uninstall.scheduled && (fresh.uninstall.scheduled ||
          fresh.state === "uninstalling" || fresh.state === "uninstall_scheduled")) {
          throw new Error(t("app.state.sentence.uninstalling"));
        }
        return await reviewExecution("destroy-plan", fresh.capsuleId, isCurrent, async (approvalHeader) =>
          extractRunId(await createCapsuleDestroyRecoveryPlan(fresh.capsuleId, replacements, {
            isCurrent,
            beforeDispatch: () => { submitted = trackSubmittedUninstallReview(receiptScope); },
            ...(approvalHeader ? { headers: { "X-Takosumi-Execution-Approval": approvalHeader } } : {}),
          })));
      },
      { restartable: false, action: "uninstall_now", isCurrent, submittedRemoval: () => submitted },
    );
  };

  // --- the one primary action ---------------------------------------------------------
  const runPrimary = (view: CapsuleAppView) => {
    if (!appPrimaryAllowed(appRole(), view)) return;
    const step = appPrimaryStep(view);
    switch (step.kind) {
      case "show_created":
        openSection("created");
        return;
      case "review":
        if (review()?.section === "attention" && switchableUninstallReview(view)?.runId !== step.runId) {
          scrollToSection("review");
        } else {
          openRunReview(step.runId, step.runType);
        }
        return;
      case "retry":
        if (revisionRetry() || initialRetry() || customerRetryRunId() || retryPreview.loading || retryTermsUnavailable()) openSection("attention");
        else void retry(step.problem);
        return;
      case "retry_screen":
        void retryScreen(step.problem);
        return;
      case "fix_connection":
        fixConnection();
        return;
      case "fix_interface_link":
        openSection("links");
        return;
      case "continue_install":
        continueInstall();
        return;
      case "cancel_uninstall":
        void cancelUninstall();
        return;
      case "uninstall_now":
        uninstallNow();
        return;
      default:
        // `open` and `reinstall` are links; `none` has nothing to do.
        return;
    }
  };
  const canDetachFromAttention = (view: CapsuleAppView) =>
    isOwner() && view.applied && view.state === "needs_attention" &&
    (view.primaryAction === "fix_connection" || undispatchedRemoval(view) ||
      (view.primaryAction === "retry" && appUninstallFailure(view) && appUninstallConnectionNotice(view))) &&
    !view.uninstall.scheduled && activeSection() !== "danger" && !review() && !view.progress.run &&
    !view.progress.review && !view.progress.revisionPreparing &&
    (!appRemovalStateIssue(view) || Boolean(undispatchedRemoval(view))) &&
    !uninstallRecovery() && !sectionError()?.uninstallPlanUnconfirmed;
  // A failed cloud removal has two distinct choices. The original recovery
  // action remains available in Details, using the same permissions and handler.
  const removalAlternative = (view: CapsuleAppView) => {
    if (!sectionVisible("attention") || !canDetachFromAttention(view) ||
      !appUninstallFailure(view)?.runId || !appUninstallConnectionNotice(view) ||
      !appPrimaryAllowed(appRole(), view)) return;
    const label = primaryLabel(view);
    if (label) return { label, run: () => runPrimary(view), busy: primaryBusy(view) };
  };
  /** A visible review, Resources row, or calm attention banner already provides this action. */
  const primaryOpenInPlace = (view: CapsuleAppView) =>
    Boolean(removalAlternative(view)) ||
    (activeSection() === "danger" && view.primaryAction === "fix_connection" &&
      isOwner() && view.applied && !view.uninstall.scheduled && Boolean(uninstallConnectionNotice())) ||
    (view.primaryAction === "review" && review()?.section === "attention" && !switchableUninstallReview(view)) ||
    (view.primaryAction === "retry" && review()?.section === "attention" &&
      !!initialRetryInProgress()?.partialStateVersionId) ||
    (view.primaryAction === "view_resources" && managed()) ||
    (sectionVisible("attention") &&
      !review() &&
      attentionBannerRendersPrimaryAction(view, {
        canUninstall: isOwner(),
        canFixConnection: isOwner(),
      }));
  const primaryBusy = (view: CapsuleAppView) =>
    starting()?.action === view.primaryAction ||
    (view.primaryAction === "cancel_uninstall" && busyDangerAction() === "cancel_uninstall") ||
    (view.primaryAction === "uninstall_now" && busyDangerAction() === "confirm_uninstall") ||
    (view.primaryAction === "retry_screen" && screenRetryBusy());
  const primaryLabel = (view: CapsuleAppView): MessageKey | undefined => {
    const action = view.primaryAction;
    if (action === "fix_connection" && view.uninstall.scheduled &&
      uninstallConnectionNotice() === "app.uninstall.connectionRemoved") return undefined;
    return action === "retry" ? retryLabel(view) : appPrimaryActionLabel(action);
  };
  const overviewUninstallBusy = () =>
    busyDangerAction() === "confirm_uninstall" || starting()?.action === "uninstall_now";
  const overviewUninstallBlocked = (view: CapsuleAppView) =>
    (uninstallActionBusy() && busyDangerAction() !== "confirm_uninstall") ||
    (reviewBusy() && starting()?.action !== "uninstall_now") ||
    Boolean(uninstallRecovery()) ||
    Boolean(sectionError()?.uninstallPlanUnconfirmed) ||
    Boolean(appRemovalStateIssue(view));

  const versionChangeBusy = appVersionChangeBusy;

  const sectionVisible = (id: string): boolean => {
    const selected = activeSection();
    if (id === "app-gone") return true;
    if (id === "attention") {
      const view = app();
      // The uninstall panel already explains this same missing connection.
      // Keep other warnings, pending reviews and recovery actions in view.
      if (selected === "danger" && isOwner() && view?.applied && view.primaryAction === "fix_connection" &&
        view.state === "needs_attention" && !view.uninstall.scheduled && !view.progress.run &&
        !view.progress.review && !view.progress.revisionPreparing && !review() && !starting() &&
        !errorFor("attention") && !noticeFor("attention") && !appRemovalStateIssue(view) &&
        uninstallConnectionNotice() && view.problems.every(problem => problem.code === "connection_unavailable")) return false;
      const pendingChangeReview = (selected === "version" || selected === "settings" || selected === "connections") && !review() &&
        view?.state === "installed" && view.progress.review?.runType === "plan";
      return !selected || selected === id || review()?.section === "attention" ||
        starting()?.section === "attention" || Boolean(errorFor("attention")) || selected === "danger" || pendingChangeReview;
    }
    return selected === id;
  };

  const customerPlan = createCustomerPlanPreview(() => {
    const scope = customerPlanScope();
    if (!scope || !sectionVisible("attention")) return;
    const retryRunId = customerRetryRunId();
    const drift = app()?.problems.some(p => p.code === "drift_detected");
    if (retryRunId || drift) return JSON.stringify([scope, retryRunId, drift]);
  }, capsuleId);

  const attentionReviewRunId = () =>
    review()?.section === "attention" ? (review()!.initialRunId ?? review()!.planRunId) : undefined;
  const attentionError = () =>
    errorFor("attention") && !sectionError()?.uninstallPlanUnconfirmed ? errorFor("attention")! : undefined;
  const attentionNotice = () => noticeFor("attention");
  const showAttention = createMemo(() => {
    const view = app();
    return view !== undefined && hasAttentionContent({
      app: view,
      canUninstall: isOwner(),
      reviewRunId: attentionReviewRunId(),
      error: attentionError(),
      notice: attentionNotice(),
    });
  });
  createEffect(() => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (showAttention()) void AppAttentionSection.preload().catch(() => {});
    if (review()) void AppReviewPanel.preload().catch(() => {});
    const view = app();
    if (view && isOwner() && (view.uninstall.scheduled || props.initialAction === "uninstall")) {
      void AppDangerSection.preload().catch(() => {});
    }
    if (view && isOwner() && appUninstallRecoveryMode(view)) {
      void AppUninstallConnectionRecovery.preload().catch(() => {});
      void AppDangerSection.preload().catch(() => {});
    }
  });

  const [settingsInitialReady, setSettingsInitialReady] = createSignal(false);
  const [sharingInitialReady, setSharingInitialReady] = createSignal(false);
  let initialSectionNotified = false;
  const settleInitialSection = () => {
    if (initialSectionNotified) return;
    initialSectionNotified = true;
    props.onInitialSectionSettled?.();
  };
  const resourceSettled = (resource: { readonly loading: boolean; readonly state: string }) =>
    !resource.loading && (resource.state === "ready" || resource.state === "errored");
  createEffect(() => {
    const initial = props.initialHashSection;
    if (initialSectionNotified || !initial || !props.onInitialSectionSettled) return;
    if (activeSection() !== initial) {
      settleInitialSection();
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false && !paneLoaded(initial)) {
      settleInitialSection();
      return;
    }
    const view = app();
    if (!view || !capsule()) return;
    const canShowUninstall =
      !destroyed() && isOwner() && !view.uninstall.scheduled &&
      view.state !== "uninstalling" && view.state !== "uninstall_scheduled";
    const sectionAvailable = (): boolean => {
      switch (initial) {
        case "attention":
          return showAttention();
        case "version":
        case "settings":
        case "connections":
        case "links":
        case "created":
          return managed();
        case "phone":
          return (view.primaryAction === "open" || secondaryScreens(view)) && Boolean(chooserScreen());
        case "history":
          return true;
        case "sharing":
          return !destroyed();
        case "danger":
          return canShowUninstall || showAttention();
      }
    };
    if (!(initial === "danger" && appRole() === undefined && props.roleLoading()) && !sectionAvailable()) {
      settleInitialSection();
      return;
    }
    if (!paneLoaded(initial)) {
      if (paneFailure()) {
        settleInitialSection();
      }
      return;
    }
    if (initial === "settings" || initial === "connections") {
      if (
        !props.roleLoading() &&
        settingsInitialReady() &&
        (!isOwner() || resourceSettled(connections)) &&
        (appRole() !== "member" || resourceSettled(memberChoices))
      ) {
        settleInitialSection();
      }
      return;
    }
    if (initial === "sharing") {
      if (
        !props.roleLoading() &&
        sharingInitialReady() &&
        (!isOwner() || resourceSettled(connections))
      ) {
        settleInitialSection();
      }
      return;
    }
    if (initial === "history") {
      if (Boolean(historyFirstValue()) || historyFailed() || resourceSettled(historyFirst)) {
        settleInitialSection();
      }
      return;
    }
    if (initial === "created") {
      if (
        !managed() ||
        (resourceSettled(inventory) &&
          resourceSettled(usage) &&
          (!capsule()?.workspaceId || resourceSettled(hosted)) &&
          resourceSettled(bindingSet) &&
          (!isOwner() || resourceSettled(connections)))
      ) {
        settleInitialSection();
      }
      return;
    }
    if (initial === "version") {
      if (!capsule()?.currentStateVersionId || resourceSettled(currentVersionFact)) {
        settleInitialSection();
      }
      return;
    }
    settleInitialSection();
  });

  const dangerController: AppDangerController = {
    capsuleId,
    displayName,
    ownsPage,
    hasSettingsDraft,
    uninstallScope,
    uninstallBusy: uninstallActionBusy,
    busyDangerAction,
    reviewBusy,
    hasActiveReview: () => Boolean(review()),
    startingUninstallNow: () => starting()?.action === "uninstall_now",
    hasUninstallRecovery: () => Boolean(uninstallRecovery()),
    uninstallPlanUnconfirmed: () => Boolean(sectionError()?.uninstallPlanUnconfirmed),
    hasPendingUninstallReview: () => Boolean(pendingUninstallReview()),
    onConfirmAndUninstall: () => void confirmAndUninstall(),
    onForceRemove: () => void forceRemove(),
    onScheduleUninstall: () => void uninstall(),
    onReviewUninstallWithConnection: reviewUninstallWithConnection,
    loadingFallback: () => sectionLoading("danger"),
  };

  const renderTop = (): JSX.Element => (
    <Show when={capsule() && app() ? { inst: capsule()!, view: app()! } : undefined}>
      {(loaded) => {
        const view = () => loaded().view;
        return (
          <>
            <Show when={!destroyed() && view().primaryAction !== "open" && screenRetryMessage()}>
              {(message) => (
                <div data-testid="screen-retry-result">
                  <Toast tone="neutral" onDismiss={() => setScreenRetryMessage(undefined)}>
                    {message()}
                    <Button variant="secondary" type="button" busy={appView.loading || screenRetryBusy()}
                      onClick={() => void refetchApp(screenRecoveryScope().read)}>
                      {t("common.refresh")}
                    </Button>
                  </Toast>
                </div>
              )}
            </Show>

            <Show keyed when={starting() && ownsPage() && appRole() && pendingRevision()?.workspaceId === workspaceId() &&
              pendingRevision()?.capsuleId === capsuleId() && pendingRevision()}>
              {plan => <Suspense><RevisionRunnerReview plan={plan} /></Suspense>}
            </Show>
            <Show when={hiddenReview()}>
              {(pending) => {
                const sectionTitle = () => t(pending().section === "version" ? "app.version.title" : "app.settings.title");
                return (
                  <div class="ap-callout ap-callout-info" role="status" data-testid="app-hidden-review">
                    <div>
                      <strong>{t("app.review.openInSectionTitle", { section: sectionTitle() })}</strong>
                      <p>{t("app.review.openInSectionBody")}</p>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => openSection(pending().section)}
                    >
                      {t("app.review.openInSectionCta")}
                    </Button>
                  </div>
                );
              }}
            </Show>

            <Show when={showAttention()}>
              <ErrorBoundary
                fallback={(error, retry) => (
                  <div hidden={!sectionVisible("attention")}>
                    <LazySectionError
                      error={error}
                      retry={retry}
                      testId="app-lazy-panel-error"
                      logLabel="[dashboard] App attention section render error"
                      hasDraft={hasSettingsDraft}
                      current={ownsPage}
                      onClose={review()?.section === "attention" ? () => {
                        const active = review();
                        if (active?.section === "attention") {
                          closeReview(active);
                          refreshAfterReview();
                        }
                      } : undefined}
                      closeLabel={t("app.review.close")}
                    />
                  </div>
                )}
              >
                <Suspense fallback={sectionVisible("attention") ? sectionLoading() : undefined}>
                  <AppAttentionSection
                    canUninstall={isOwner()}
                    canFixConnection={isOwner()}
                    dismissBusy={dismissBusy()}
                    app={view()}
                    uninstallScope={uninstallScope()}
                    displayName={displayName()}
                    busy={reviewBusy() || uninstallActionBusy()}
                    startingAction={starting()?.section === "attention"
                      ? starting()?.target === "review_drift" ? "review_drift" : starting()?.action
                      : undefined}
                    uninstallBusy={uninstallActionBusy()}
                    busyDangerAction={busyDangerAction()}
                    screenRetryBusy={screenRetryBusy()}
                    error={attentionError()}
                    notice={attentionNotice()}
                    reviewRunId={attentionReviewRunId()}
                    switchableReviewId={switchableUninstallReview(view())?.runId}
                    review={reviewPanel("attention")}
                    revisionRetry={revisionRetry()}
                    customerPlanPreview={customerPlan.key() ? customerPlan : undefined}
                    customerRetryRunId={customerRetryRunId()}
                    initialRetry={initialRetry()}
                    initialRetryInProgress={initialRetryInProgress()}
                    runFailuresResolved={runFailuresResolved(view())}
                    checkingRetry={retryPreview.loading}
                    retryTermsUnavailable={retryTermsUnavailable()}
                    checkingCompatibility={checkingRevisionId() !== undefined}
                    actions={{
                      retry,
                      recheckRetry: () => {
                        if (!ownsPage() || reviewBusy()) return;
                        if (retryTermsUnavailable()) {
                          void Promise.allSettled([refetchContext(), refetchApp()]).then(() => {
                            if (ownsPage() && !reviewBusy() && retryTermsUnavailable()) void refetchRetryPreview();
                          });
                        } else recheck();
                      },
                      retryScreen: (problem) => void retryScreen(problem),
                      fixConnection,
                      ...(canDetachFromAttention(view()) ? { detach: () => void forceRemove() } : {}),
                      removalAlternative: removalAlternative(view()),
                      fixInterfaceLink: () => openSection("links"),
                      ...(managed() ? { chooseVersion: () => openSection("version") } : {}),
                      continueInstall,
                      cancelUninstall: () => void cancelUninstall(),
                      uninstallNow,
                      reviewUninstallWithConnection,
                      openReview: openRunReview,
                      continueRevision,
                      ...(isOwner() ? { dismissPlan: (runId: string | undefined) => void dismissPlan(runId) } : {}),
                      discardDraft: () => void confirmAndUninstall(),
                      reviewDrift,
                      reviewCustomerPlan,
                    }}
                  />
                </Suspense>
              </ErrorBoundary>
            </Show>
          </>
        );
      }}
    </Show>
  );

  props.onReady({
    renderTop,
    sectionVisible,
    installConfigValue,
    review,
    starting,
    startingIn,
    reviewBusy,
    uninstallActionBusy,
    busyDangerAction,
    switchableUninstallReview,
    primaryLabel,
    primaryOpenInPlace,
    primaryBusy,
    attentionResolved,
    overviewUninstallBusy,
    overviewUninstallBlocked,
    runPrimary,
    // The Overview does not name a customer cloud. Opening Version must not
    // turn a cached review into approval of one, even on a second visit.
    startUpdate: () => {
      const current = capsule();
      const operator = current?.operatorApprovalRequired;
      if (current?.customerApprovalRequired === false && (operator === false ||
        (operator === true && !billingReadOnly() && !isTakosEmbeddedRuntime()))) startUpdate();
    },
    confirmAndUninstall,
  });

  return (
    <Show when={capsule() && app() ? { inst: capsule()!, view: app()! } : undefined}>
      {(loaded) => {
        const inst = () => loaded().inst;
        const view = () => loaded().view;
        const canShowUninstallAction = () =>
          !destroyed() && isOwner() && !view().uninstall.scheduled &&
          view().state !== "uninstalling" && view().state !== "uninstall_scheduled";
        const paneAvailable = (section: AppPageSection): boolean => {
          switch (section) {
            case "attention":
              return showAttention();
            case "version":
            case "settings":
            case "connections":
            case "links":
            case "created":
              return managed();
            case "phone":
              return (view().primaryAction === "open" || secondaryScreens(view())) && Boolean(chooserScreen());
            case "history":
              return true;
            case "sharing":
              return !destroyed();
            case "danger":
              return canShowUninstallAction() || showAttention();
          }
        };
        const unavailableSection = (): AppPageSection | undefined => {
          const section = activeSection();
          if (!section || destroyed()) return undefined;
          if (section === "danger" && appRole() === undefined && props.roleLoading()) return undefined;
          return paneAvailable(section) ? undefined : section;
        };
        return (
          <>
            <Show when={uninstallRecovery() && isOwner()}>
              <div data-testid="app-uninstall-recovery" role="status">
                <Toast tone="neutral">{t("app.uninstall.unconfirmed")}
                  <Button
                    variant="secondary"
                    type="button"
                    busy={uninstallReadPending() || busyDangerAction() === "retry_read"}
                    disabled={uninstallActionBusy() && busyDangerAction() !== "retry_read"}
                    onClick={() => void retryUninstallRead()}
                  >
                    {t("common.refresh")}
                  </Button>
                </Toast>
              </div>
            </Show>
            <Show when={uninstallError()}>
              {(message) => <p class="wa-error" role="alert" data-testid="app-uninstall-error">{message()}</p>}
            </Show>
            <Show when={sectionError()?.uninstallPlanUnconfirmed && isOwner() && view().applied && !destroyed() &&
              !isAppRemovalRun(view().progress.run?.type) && !isAppRemovalRun(view().progress.review?.runType)}>
              <div data-testid="app-uninstall-plan-unconfirmed" role="status">
                <Toast tone="neutral">{t("app.uninstall.unconfirmed")}
                  <Button type="button" variant="secondary" busy={appView.loading}
                    onClick={() => refreshUnconfirmedUninstallReview()}>{t("common.refresh")}</Button>
                </Toast>
              </div>
            </Show>
            {reservedRemovalControl(submittedRemovalReceipt)}
            <Show
              when={
                waitingForCode() &&
                !unavailableSection() &&
                (!destroyed() || waitingForCode() === "history") &&
                (waitingForCode() !== "danger" || canShowUninstallAction())
                  ? waitingForCode()
                  : undefined
              }
              keyed
            >
              {(section) => (
                <Show when={paneTitles[section]}>
                  {(title) => (
                    <AppSection id={section} title={t(title())}>
                      {paneStatus(section, sectionLoading(section))}
                    </AppSection>
                  )}
                </Show>
              )}
            </Show>
            <Show when={managed() && paneLoaded("version") && sectionVisited("version")}>
              <Suspense fallback={sectionLoading("version")}>
                <AppVersionSection
                  exportState={isOwner() && !isTakosEmbeddedRuntime() && hasPlatformExtensionCapability("takosumi.state-export.v1")}
                  version={view().version}
                  versionIncomplete={appViewIncomplete(view(), "version")}
                  currentStateVersion={currentStateVersion()}
                  currentStateVersionId={capsule()?.currentStateVersionId}
                  currentVersionFailed={!versionHistoryNeeded() && !!capsule()?.currentStateVersionId &&
                    resourceSettled(currentVersionFact) && !currentStateVersion()}
                  onRetryCurrentVersion={retryCurrentVersion}
                  stateVersions={stateVersionList()}
                  stateVersionsLoading={stateVersions.state === "unresolved" || stateVersions.loading}
                  stateVersionsFailed={stateVersionsFailed()}
                  onPreviousOpen={onPreviousVersionsOpen}
                  onShownVersions={setShownVersionIds}
                  onRetryStateVersions={() => {
                    if (ownsPage() && activeSection() === "version" && !stateVersions.loading) void refetchStateVersions();
                  }}
                  versionLabels={versionLabels()}
                  revisionReady={revisionReady()}
                  release={seenRelease()}
                  signInHelpHref={view().problems.some((problem) => problem.code === "oidc_issuer_mismatch")
                    ? appPaneHref("attention") : undefined}
                  releaseChanged={Boolean(changedRelease() && changedRelease() === releaseLookup()?.key)}
                  onRecheckRelease={recheckRelease}
                  customerRunnerDestination={revisionRunnerApproval()?.customerApprovalRequired
                    ? revisionRunnerApproval()?.customerExecutionDestination?.destinationLabel : undefined}
                  customerApprovalRequired={capsule()?.customerApprovalRequired === true}
                  operatorApprovalRequired={capsule()?.operatorApprovalRequired === true}
                  operatorReviewStatus={revisionRunnerApproval()?.operatorExecutionReview?.status}
                  checkingRunner={revisionRunnerApproval.loading}
                  onRefreshRunner={() => {
                    if (!ownsPage() || activeSection() !== "version" || revisionRunnerApproval.loading || reviewBusy()) return;
                    if (sectionError()?.section === "version" && !reAdoptionTargetId()) setSectionError(undefined);
                    void refetchRevisionRunnerApproval();
                  }}
                  runnerApprovalUnavailable={managed() &&
                    (capsule()?.customerApprovalRequired === "unavailable" ||
                    capsule()?.operatorApprovalRequired === "unavailable" ||
                    (revisionRunnerApproval.state === "errored" ||
                      (capsule()?.customerApprovalRequired === true &&
                        revisionRunnerApproval.state === "ready" && !revisionRunnerApproval())))}
                  reviewBusy={reviewBusy() || versionChangeBusy(view()) || Boolean(view().progress.revisionPlanId) ||
                    revisionReadback()?.capsuleId === capsuleId()}
                  existingChange={Boolean(view().progress.run || view().progress.review || view().progress.revisionPreparing ||
                    view().progress.revisionPlanId || review() || revisionReadback()?.capsuleId === capsuleId() ||
                    rereadingAfterDone(view()))}
                  starting={startingIn("version")}
                  startingTarget={startingIn("version") ? starting()?.target : undefined}
                  revisionStatus={(() => {
                    const progress = view().progress;
                    const pending = revisionReadback();
                    if (progress.run || progress.review) return undefined;
                    if (pending && pending.capsuleId === capsuleId() &&
                      progress.revisionPlanId !== pending.id) return "checking";
                    if (progress.revisionPreparing) return undefined;
                    if (progress.revisionPlanId && !progress.review && !progress.run) return "stalled";
                    return undefined;
                  })()}
                  refreshingProgress={appView.loading}
                  onRefreshProgress={() => {
                    if (ownsPage() && activeSection() === "version" && !appView.loading) {
                      void refetchApp({ cache: "no-store" });
                    }
                  }}
                  attentionHref={appPaneHref("attention")}
                  error={errorFor("version")}
                  notice={noticeFor("version")}
                  onUpdate={(ref) => startUpdate(ref)}
                  onReviewPublishedTag={(choice) => startUpdate(undefined, choice)}
                  onRollback={startRollback}
                  autoUpdateBusy={autoUpdateBusy()}
                  autoUpdateError={autoUpdateError()}
                  onAutoUpdate={(enabled) => void saveOrCheckAutoUpdate(enabled)}
                  autoUpdateReadUnconfirmed={autoUpdateReadPending() !== undefined}
                  onCheckAutoUpdate={() => {
                    const pending = autoUpdateReadPending();
                    if (pending !== undefined) void saveOrCheckAutoUpdate(pending, true);
                  }}
                  targetInputs={
                    <Show when={reAdoptionTargetId()}>
                      {target => <Suspense fallback={sectionLoading("version")}><AppReAdoptionInputs
                        capsuleId={capsuleId()}
                        revisionPlanId={target()}
                        autoReadProtectedInput={reAdoptionProtectedInputRevisionId() === target()}
                        principalId={props.principalId}
                        busy={reviewBusy() || versionChangeBusy(view())}
                        currentExecutionConsent={currentRevisionExecutionConsent}
                        onReview={(create, privateInput) => startReview("version", "update", create, {
                          restartable: false, target: "re_adoption", ...(privateInput ? { privateInput: true } : {}),
                        })}
                        onChanged={() => void Promise.allSettled([refetchContext(), refetchApp()])}
                      /></Suspense>}
                    </Show>
                  }
                  review={reviewPanel("version")}
                />
              </Suspense>
            </Show>
            <Show when={managed() && (settingsVisited() || waitingForCode() === "settings" || waitingForCode() === "connections")}>
              <AppSection
                id={settingsPane()}
                title={t(settingsPane() === "connections" ? "app.manage.connections" : "app.settings.title")}
                testId="app-settings"
              >
                <Show when={paneLoaded("settings")} fallback={
                  <Show when={waitingForCode()} keyed>{(section) => paneStatus(section, sectionLoading(section))}</Show>
                }>
                  <Suspense fallback={sectionLoading(settingsPane())}>
                    <AppSettingsSection
                      onReloadRiskChange={setHasSettingsDraft}
                      onInitialSettled={() => setSettingsInitialReady(true)}
                      capsuleId={capsuleId()}
                      pane={settingsPane()}
                      workspaceId={inst().workspaceId}
                      member={appRole() === "member"}
                      accessKnown={appRole() !== undefined}
                      memberConnectionChoices={!memberChoices.error && isSettled(memberChoices) ? settledValue(memberChoices) : undefined}
                      memberChoicesLoading={appRole() === "member" && (memberChoices.loading || (!memberChoices.error && !isSettled(memberChoices)))}
                      memberChoicesFailed={appRole() === "member" && Boolean(memberChoices.error)}
                      canCreateConnection={isOwner()}
                      installConfig={installConfigValue()}
                      installConfigLoading={installConfig.loading}
                      authorityGuard={authorityGuard()}
                      authorityLoading={context.loading}
                      authorityFailed={Boolean(context.error)}
                      // A loaded app without a binding set uses no connections.
                      bindings={isSettled(bindingSet) ? (settledValue(bindingSet)?.bindings ?? []) : undefined}
                      capsuleInstallConfigId={inst().installConfigId}
                      seed={settingsSeed()}
                      bindingsLoading={bindingSet.loading}
                      bindingsFailed={Boolean(bindingSet.error)}
                      onRetryReads={() => {
                        if (context.error) void refetchContext();
                        if (!installConfigValue()) void refetchInstallConfig();
                        if (bindingSet.error) void refetchBindings();
                        if (isOwner() && connections.error && !connections.loading) void refetchConnections();
                        if (appRole() === "member" && memberChoices.error && !memberChoices.loading) void refetchMemberChoices();
                      }}
                      connections={!connections.error && isSettled(connections) ? (settledValue(connections) ?? []) : []}
                      connectionsLoading={isOwner() && (connections.loading || (!connections.error && !isSettled(connections)))}
                      connectionsFailed={isOwner() && Boolean(connections.error)}
                      onConnectionsChanged={() => void refetchConnections()}
                      onReloadDraft={() => {
                        if (sectionError()?.section === "settings") setSectionError(undefined);
                      }}
                      // A settings change beside a running or pending version
                      // change would make that change fail when it is applied.
                      reviewBusy={reviewBusy() || versionChangeBusy(view())}
                      changeWaits={!reviewBusy() && versionChangeBusy(view())}
                      retryUnconfirmed={!reviewBusy() &&
                        (versionChangeBusy(view()) || contextLatest()?.configurationPlanResumable === true) &&
                        sectionError()?.section === "settings" && sectionError()?.configurationUnconfirmed === true}
                      onResumeReview={contextLatest()?.configurationPlanResumable ? resumeConfigurationReview : undefined}
                      starting={startingIn("settings")}
                      error={errorFor("settings")}
                      notice={noticeFor("settings")}
                      onReview={(create) => void startReview("settings", "apply", create, { restartable: false })}
                      review={reviewPanel("settings")}
                    />
                  </Suspense>
                </Show>
                <Show when={isOwner() && view().hasModuleSecrets === true}>
                  <AppReAdoptionInputs
                    capsuleId={capsuleId()}
                    target="current"
                    principalId={props.principalId}
                    busy={reviewBusy() || versionChangeBusy(view())}
                    currentExecutionConsent={currentRevisionExecutionConsent}
                    onReview={(create, privateInput) => startReview("version", "update", create, {
                      restartable: false,
                      target: "module-secret-rotation",
                      ...(privateInput ? { privateInput: true } : {}),
                    })}
                    onChanged={() => void Promise.allSettled([refetchContext(), refetchApp()])}
                  />
                </Show>
              </AppSection>
            </Show>
            <Show when={managed() && paneLoaded("links") && sectionVisited("links") &&
              JSON.stringify([capsuleId(), props.accountId, props.principalId])} keyed>
              <Suspense fallback={sectionLoading("links")}>
                <AppLinkedSection app={view()} active={activeSection() === "links"} isAppCurrent={ownsPage}
                  onChanged={async (scope) => { await refetchApp({ ...scope, cache: "no-store" }); }} />
              </Suspense>
            </Show>
            <Show when={managed() && paneLoaded("created") && resourcesVisited()}>
              <Suspense fallback={sectionLoading("created")}>
                <AppCreatedSection
                  inventory={inventoryValue()}
                  inventoryLoading={inventory.loading}
                  inventoryFailed={Boolean(inventory.error)}
                  onRetryInventory={retryInventory}
                  bindings={isSettled(bindingSet) ? (settledValue(bindingSet)?.bindings ?? []) : []}
                  connections={settledValue(connections) ?? []}
                  usage={settledValue(usage)}
                  usageLoading={usage.loading}
                  usageFailed={Boolean(usage.error)}
                  onRetryUsage={retryUsage}
                  hosted={settledValue(hosted) ?? []}
                  hostedLoading={hosted.loading}
                  hostedFailed={Boolean(hosted.error)}
                  onRetryHosted={retryHosted}
                />
              </Suspense>
            </Show>

            {/* Wherever Open is offered, the same screen can go to a phone,
                and on a phone this is where it chooses how the screen opens. */}
            <Show when={paneLoaded("phone") && sectionVisited("phone") && (view().primaryAction === "open" || secondaryScreens(view()))
              ? chooserScreen() : undefined}>
              {(screen) => (
                <Suspense fallback={sectionLoading("phone")}>
                  <AppPhoneSection
                    url={screen().url}
                    appName={displayName()}
                    capsuleId={capsuleId()}
                    interfaceId={screen().interfaceId}
                    clients={screen().clients}
                    missing={props.missingScreenId !== undefined && props.missingScreenId === screen().interfaceId}
                  />
                </Suspense>
              )}
            </Show>

            <Show when={paneLoaded("history") && sectionVisited("history")}>
              <Suspense fallback={sectionLoading("history")}>
                <AppHistorySection
                  runs={historyRuns()}
                  stateVersions={stateVersionList()}
                  snapshots={snapshotList()}
                  currentVersion={currentHistoryVersion()}
                  loading={historyFirst.loading && !historyFirstValue()}
                  failed={historyFailed()}
                  refreshFailed={historyRefreshFailed()}
                  onReload={retryHistory}
                  hasMore={historyCursor() !== undefined}
                  moreBusy={moreBusy()}
                  moreError={moreError()}
                  onMore={() => void loadMoreHistory()}
                  onOpenRun={openHistoryRun}
                />
              </Suspense>
            </Show>

            <Show when={paneLoaded("sharing") && sectionVisited("sharing") && !destroyed()}>
              <Suspense fallback={sectionLoading("sharing")}>
                <AppSharingSection
                  capsuleId={capsuleId()}
                  routeIsCurrent={props.routeIsCurrent}
                  role={appRole()}
                  roleLoading={props.roleLoading()}
                  onInitialSettled={() => setSharingInitialReady(true)}
                  accountId={props.accountId ?? props.principalId}
                  connectionNames={!connections.error && isSettled(connections)
                    ? (settledValue(connections) ?? []).filter((connection) => connection.scope !== "operator").map((connection) => connection.displayName || connection.id)
                    : undefined}
                  connectionsLoading={connections.loading}
                  connectionsFailed={Boolean(connections.error)}
                  onRetryConnections={() => {
                    if (!connections.loading) void Promise.resolve(refetchConnections()).catch(() => undefined);
                  }}
                  onChanged={refreshAll}
                  onAvailability={setSharingAvailable}
                />
              </Suspense>
            </Show>
            <Show
              when={
                paneLoaded("danger") && sectionVisited("danger") && isOwner() && !destroyed() && !view().uninstall.scheduled &&
                view().state !== "uninstalling" && view().state !== "uninstall_scheduled"
              }
            >
              <ErrorBoundary
                fallback={(error, retry) => (
                  <div hidden={!sectionVisible("danger")}>
                    {lazyPanelFallback(error, retry)}
                  </div>
                )}
              >
                <Suspense fallback={sectionLoading("danger")}>
                  <AppDangerSection
                    id="danger"
                    app={view()}
                    controller={dangerController}
                  />
                </Suspense>
              </ErrorBoundary>
            </Show>
            <Show when={unavailableSection()} keyed>
              {(section) => (
                <AppSection
                  id={section}
                  title={t(sectionTitles[section])}
                  testId="app-section-unavailable"
                >
                  <p class="ap-muted">{t("app.manage.sectionUnavailable")}</p>
                  <div class="ap-row-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      href={appPaneHref()}
                      onClick={backToOverview}
                    >
                      {t("app.backToOverview")}
                    </Button>
                  </div>
                </AppSection>
              )}
            </Show>
          </>
        );
      }}
    </Show>
  );
}
