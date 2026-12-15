/**
 * The installed-app page (TASK-0115): one page for keeping an installed app.
 *
 * The control plane computes the app's state, its one primary action, its
 * ordered problems, every screen it can open, its version facts, what is in
 * progress and the uninstall terms (`GET /capsules/:id/app`); this page shows
 * that view and turns each action into the matching in-page flow. Its
 * sections follow what a person does with the app: open it and see its
 * state, deal with its problems, update or change its version, change its
 * settings and connections, see what it created and what that costs, read
 * its history (`GET /capsules/:id/runs`, page by
 * page), and uninstall it. Every change is reviewed in place — the exact
 * resource list and cost — and applies only from the explicit "Allow and …"
 * click; nothing is applied automatically and no consent travels in a URL or
 * storage.
 *
 * Rendered by the canonical `/apps/:id` route and, once an install completes,
 * by the install page, so an installed app reads the same wherever it is
 * opened.
 */
import "./app-page.css";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  lazy,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  type JSX,
} from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { A, useIsRouting, useLocation, useNavigate } from "@solidjs/router";
import type { DestroyProviderConnectionReplacement } from "takosumi-contract";
import {
  ChevronLeft, Clock3, FolderOpen, Link2, Plug, RefreshCw, Settings2, Smartphone, Trash2, Users,
} from "lucide-solid";
import AppFace from "../../components/AppFace.tsx";
import { Badge, Button, EmptyState, Skeleton, Toast, type Tone } from "../../components/ui/index.ts";
import {
  cancelCapsuleUninstall,
  type CapsuleAppAction,
  type CapsuleAppProblem,
  type CapsuleAppView,
  type CapsuleCurrentResourceInventory,
  type CapsuleRunPage,
  type Capsule,
  ControlApiError,
  createCapsuleDestroyRecoveryPlan,
  advanceGitInstallPlan,
  advanceGitRevisionPlan,
  deleteCapsule,
  dismissCapsulePlan,
  extractRunId,
  findSourceSnapshotsByIds,
  getCapsule,
  getAppConnectionChoices,
  resetAppOwnershipCache,
  getCapsuleProviderBindingSet,
  getCapsuleUsageSummary,
  getCurrentResourceInventory,
  getInstallConfig,
  getRun,
  getStateVersion,
  isInterfaceMaterializationRetryStale,
  isRevisionAlreadyCurrent,
  listCapsuleRuns,
  listProviderConnections,
  listStateVersions,
  type PublicStateVersion,
  planCapsule,
  requireReviewableRevisionPlan,
  resumeCapsuleConfigurationPlan,
  retryCapsuleInterfaceMaterializationFailure,
  type Run,
  type RunType,
  setCapsuleAutoUpdate,
} from "../../lib/control-api.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import { refreshNotificationFeed } from "../../lib/notifications.ts";
import { createLastGoodValue, readyOrUndefined } from "../../lib/resource-read.ts";
import { createAppPaneLoading, type PaneLoaders } from "./app-pane-loading.tsx";
import { routeModule } from "../../lib/route-module.ts";
import { type AppManagementReads, type AppReadTrigger, isAppReadRefusal } from "./app-management-reads.ts";
import {
  releaseObservedRevisionPlanAttempt,
  type RevisionPlanAttemptScope,
  type RevisionPlanAttemptStore,
} from "../../lib/revision-plan-attempt.ts";
import { appUninstallConnectionNotice, appUninstallFailure, appUninstallImpactMessage, appUninstallRecoveryConnections, appUninstallRecoveryMode, observeUninstallReadback, readUninstallPreflight } from "../../lib/capsule-uninstall.ts";
import {
  holdUninstallReview,
  isUninstallReviewHeld,
  reservedUninstallReview,
  submittedUninstallReview,
  trackSubmittedUninstallReview,
} from "../../lib/uninstall-review-hold.ts";
import { capsuleDisplayName } from "../../lib/capsules-ui.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { onListInteraction, restoreListFocus } from "../../lib/list-return.ts";
import {
  APP_HISTORY_RUN_TYPES,
  appPrimaryActionLabel,
  appPrimaryStep,
  appInstalledRef,
  appVersionChangeBusy,
  appRunHistory,
  type AppHistoryEvent,
  appStateSentence,
  appViewIncomplete,
  isSettled,
  mergeAppHistoryPages,
  openableScreens,
  primaryProblem,
  reviewPurposeForRun,
  settledValue,
  stateVersionLabels,
  versionLabel,
} from "../../lib/app-page.ts";
import { APP_PAGE_SECTIONS, appPageHref, installAttemptHref, reinstallHref, uninstallConnectionsHref, type AppPageSection } from "../../lib/app-links.ts";
import { listAppHostedResources } from "../../lib/app-hosted-resources.ts";
import {
  defaultRetryPlanApi,
  previewRetryChange,
  retryPlanForRun,
  type RetryPlanApi,
} from "../../lib/run-retry.ts";
import { runMutationOutcomeUnknown } from "../../lib/run-errors.ts";
import { locale, setDocumentTitle, t, type MessageKey } from "../../i18n/index.ts";
import type { ReviewPurpose, UninstallConnectionReviewStage } from "../new/InstallExecution.tsx";
import { AppManagementRow, AppSection, AppSectionVisibility, OpenAppButton, RelativeTime } from "./app-ui.tsx";
import { currentOpenPlatform, rememberedOpenChoice } from "../../lib/open-choice-state.ts";
import { phoneClient } from "../../lib/open-routing.ts";
import { attentionBannerRendersPrimaryAction, consolidateAttentionProblems } from "./app-attention-problems.ts";
import { reAdoptionRevisionFromApp, reAdoptionRevisionFromError } from "../../lib/re-adoption-inputs.ts";
import {
  appendAppHistory, type BrowsedHistory, forgetAppHistory, historyReturnKey,
  historyReturnOlder, readAppHistoryReturn, rememberAppHistory,
} from "./app-history-return.ts";
import { appPrimaryAllowed, isAppRemovalRun, resolveAppRole } from "../../lib/app-access.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { HOME_RETURN_FOCUS, matchingHomeApp, useTabBrowse } from "../../lib/tab-browse.ts";
import { nativeHomeShortcutHref } from "../../lib/app-launch.ts";

const AppAttentionSection = lazy(routeModule(() => import("./AppAttentionSection.tsx")));
const AppUninstallConnectionRecovery = lazy(routeModule(() => import("./AppUninstallConnectionRecovery.tsx")));
const AppSettingsSection = lazy(routeModule(() => import("./AppSettingsSection.tsx")));
const InstallExecution = lazy(() => import("../new/InstallExecution.tsx"));
const AppVersionSection = lazy(routeModule(() => import("./AppVersionSection.tsx")));
const AppReAdoptionInputs = lazy(() => import("./AppReAdoptionInputs.tsx"));
const AppCreatedSection = lazy(routeModule(() => import("./AppCreatedSection.tsx")));
const AppHistorySection = lazy(routeModule(() => import("./AppHistorySection.tsx")));
const AppLinkedSection = lazy(routeModule(() => import("./AppLinkedSection.tsx")));
const AppPhoneSection = lazy(routeModule(() => import("./AppPhoneSection.tsx")));
const AppSharingSection = lazy(routeModule(() => import("./AppSharingSection.tsx")));
const AppUninstallFlow = lazy(() => import("./AppUninstallFlow.tsx"));

// The overview needs none of these modules. Preload only the selected pane so
// direct fragment navigation can focus its real heading after the chunk mounts.
const appPanePreloads: PaneLoaders = {
  version: AppVersionSection.preload,
  settings: AppSettingsSection.preload,
  connections: AppSettingsSection.preload,
  created: AppCreatedSection.preload,
  history: AppHistorySection.preload,
  links: AppLinkedSection.preload,
  phone: AppPhoneSection.preload,
  sharing: AppSharingSection.preload,
};

const paneTitles: Partial<Record<AppPageSection, MessageKey>> = {
  version: "app.version.title",
  history: "app.history.title",
  sharing: "app.sharing.title",
  links: "app.links.title",
  phone: "app.phone.title",
  created: "app.created.title",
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

export type ReviewSection = "attention" | "version" | "settings";

interface ActiveReview {
  readonly section: ReviewSection;
  readonly purpose: ReviewPurpose;
  readonly planRunId: string;
  /** A run to follow first (an Apply already under way). */
  readonly initialRunId?: string;
  /** Recreates the same request when its review fails. */
  readonly restart?: () => Promise<string | null | undefined>;
  /** Opened because the server reported work in progress, not by a click. */
  readonly auto?: boolean;
  /** True only when the owner just confirmed the 1-confirm seamless uninstall dialog. */
  readonly seamless?: true;
}

type RemovalReceipt = NonNullable<ReturnType<typeof reservedUninstallReview>>;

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
const UNINSTALL_READ_TIMEOUT_MS = 5_000;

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
    (app.state === "installed" || awaitingRemovalReview)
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

/** True only for a genuine "this app does not exist" answer. */
function isCapsuleNotFound(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 404 || error.code === "not_found")
  );
}

function scrollToSection(section: AppPageSection | "review") {
  const id = section === "review" ? "app-review" : APP_PAGE_SECTIONS[section];
  document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "instant" });
}

type AppManageProps = {
  readonly capsuleId: string;
  /** The canonical route can retire before the router unmounts this view. */
  readonly routeIsCurrent?: () => boolean;
  /** Signed-in principal (kept for embedding pages; screens come from the server). */
  readonly principalId?: string;
  readonly accountId?: string;
  /** The app pane selected by a canonical URL fragment. */
  readonly section?: AppPageSection | undefined;
  /** Optional one-shot UI intent (e.g. Home menu opening the uninstall confirmation). */
  readonly initialAction?: "uninstall" | undefined;
  /**
   * The screen whose chooser the URL opens (`?open=<interface>`), and whether
   * Android's fallback brought the person back because the app did not open.
   */
  readonly openChooser?: { readonly interfaceId?: string; readonly missing: boolean };
  /** Shown once right after the install page applied the first install. */
  readonly justInstalled?: boolean;
  /** Every fresh read of the app, so an embedding page can follow it. */
  readonly onCapsule?: (capsule: Capsule) => void;
};

function RollbackReviewVersions(props: {
  readonly current?: string;
  readonly targetId: string;
  readonly snapshotId?: string;
  readonly sourceId?: string | null;
  readonly capsuleId: string;
  readonly workspaceId?: string;
  readonly label?: string;
  readonly knownTarget?: PublicStateVersion;
  readonly readScope: () => ReturnType<AppManagementReads["readOptions"]>;
}): JSX.Element {
  const request = new AbortController();
  onCleanup(() => request.abort());
  const ownsRun = (run: Run) => run.capsuleId === props.capsuleId && run.workspaceId === props.workspaceId;
  const [target] = createResource(() => props.targetId, async (id) => {
    const scope = { ...props.readScope(), cache: "no-store" as const, signal: request.signal };
    const source = props.sourceId;
    const snapshotLabel = async (snapshotId: string | undefined) => {
      if (!source || !snapshotId) return undefined;
      const [snapshot] = await findSourceSnapshotsByIds(source, [snapshotId], scope).catch(() => []);
      return versionLabel(snapshot?.ref, snapshot?.resolvedCommit);
    };
    const pinnedLabel = props.label ?? await snapshotLabel(props.snapshotId);
    if (pinnedLabel) return { label: pinnedLabel };
    const target = props.knownTarget ?? await getStateVersion(id, scope).catch(() => undefined);
    const version = target?.id === id && target?.capsuleId === props.capsuleId &&
      target?.workspaceId === props.workspaceId ? target : undefined;
    if (props.snapshotId || !version) return { version };
    const run = await getRun(version.createdByRunId, scope).catch(() => undefined);
    if (!run || !ownsRun(run)) return { version };
    if (run.sourceSnapshotId || !run.planRunId) return { version, label: await snapshotLabel(run.sourceSnapshotId) };
    const plan = await getRun(run.planRunId, scope).catch(() => undefined);
    return { version, label: plan && ownsRun(plan) ? await snapshotLabel(plan.sourceSnapshotId) : undefined };
  });
  const label = () => props.label ?? readyOrUndefined(target)?.label;
  const version = () => props.knownTarget ?? readyOrUndefined(target)?.version;
  return (
    <dl class="ap-facts" data-testid="app-rollback-versions">
      <div>
        <dt>{t("app.version.current")}</dt>
        <dd><Show when={props.current} fallback={t("app.version.unknown")}>{(value) => <code>{value()}</code>}</Show></dd>
      </div>
      <div>
        <dt>{t("app.version.rollbackTarget")}</dt>
        <dd>
          <Show when={label()} fallback={
            <Show when={version()} fallback={t("app.version.previousUnnamed")}>
              {(value) => <RelativeTime iso={value().createdAt} />}
            </Show>
          }>{(value) => <code>{value()}</code>}</Show>
        </dd>
      </div>
    </dl>
  );
}

export default function AppManagePage(props: AppManageProps & { reads: AppManagementReads }): JSX.Element {
  // On a deep link load just the selected pane's code alongside the app
  // reads. The pane and its data still wait for both access checks.
  if (props.section) void appPanePreloads[props.section]?.().catch(() => {});
  const entry = useLocation().state;
  const browse = useTabBrowse(entry);
  const homeState = () => {
    const visit = matchingHomeApp(browse?.memory.homeApp, entry, props.capsuleId);
    return visit ? { [HOME_RETURN_FOCUS]: visit.key } : undefined;
  };
  const homeLink = () => (
    <A class="ap-overview-back" data-testid="app-home-back" href="/" state={homeState()}>
      <ChevronLeft size={19} aria-hidden="true" />
      {t("nav.home")}
    </A>
  );
  const reads = props.reads;
  const { context, contextLatest, app, loadError, retrying, retryAppReads } = reads;
  // Only the Capsule record can establish that the app is missing. A missing
  // App projection can also indicate an unavailable endpoint.
  const notFound = () => !contextLatest() && isCapsuleNotFound(context.error);
  createEffect(() => {
    if (loadError()) setDocumentTitle(notFound() ? t("app.notFound") : t("app.loadFailedTitle"));
  });
  createEffect(() => {
    const view = app();
    if (!view || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
    const canUninstall = view.viewerRole === undefined ? undefined : view.viewerRole === "owner";
    if (hasAttentionContent({ app: view, canUninstall })) {
      void AppAttentionSection.preload().catch(() => {});
    }
    if (canUninstall !== false && appUninstallRecoveryMode(view)) {
      void AppUninstallConnectionRecovery.preload().catch(() => {});
    }
  });

  return (
    <Switch>
      <Match when={loadError()}>
        {(error) => (
          <Show
            when={notFound()}
            fallback={
              <>
                {homeLink()}
                <EmptyState
                  headingLevel={1}
                  title={t("app.loadFailedTitle")}
                  message={friendlyError(error(), t).message}
                  action={
                    <Button
                      variant="secondary"
                      type="button"
                      busy={retrying()}
                      onClick={() => void retryAppReads()}
                    >
                      {t("common.retry")}
                    </Button>
                  }
                />
              </>
            }
          >
            <EmptyState
              headingLevel={1}
              title={t("app.notFound")}
              message={t("app.notFoundMessage")}
              action={
                <A class="tg-btn tg-btn-secondary" data-testid="app-home-back" href="/" state={homeState()}>
                  {t("app.backHome")}
                </A>
              }
            />
          </Show>
        )}
      </Match>
      <Match when={!contextLatest() || !app()}>
        <div class="ap-page" data-app-initial-load>
          <Skeleton variant="block" />
        </div>
      </Match>
      <Match when={contextLatest() && app()}>
        {/* A refusal disposes the whole management scope, including its drafts and dialogs. */}
        <AppManageContent page={props} reads={reads} homeLink={homeLink} />
      </Match>
    </Switch>
  );
}

function AppManageContent({ page: props, reads, homeLink }: {
  page: AppManageProps;
  reads: AppManagementReads;
  homeLink: () => JSX.Element;
}): JSX.Element {
  const { context, contextLatest, refetchContext, appView, app, refetchApp } = reads;
  const navigate = useNavigate();
  const location = useLocation();
  const isRouting = useIsRouting();
  const { confirm } = useConfirmDialog();
  let disposed = false;
  let uninstallReadController: AbortController | undefined;
  let uninstallConfirmation: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    uninstallReadController?.abort();
    uninstallConfirmation?.abort();
  });
  const ownsPage = () => !disposed && (props.routeIsCurrent?.() ?? true);
  const capsuleId = () => props.capsuleId;
  const activeSection = () => props.section;
  const [hasSettingsDraft, setHasSettingsDraft] = createSignal(false);
  const { paneLoaded, requestedSection, waitingForCode, focusPaneReady, paneStatus } = createAppPaneLoading(
    appPanePreloads, activeSection, ownsPage, hasSettingsDraft,
  );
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
  const sectionLoading = (section?: AppPageSection) => (
    <p
      class="ap-muted"
      role="status"
      data-app-loading={section}
      hidden={section ? activeSection() !== section : undefined}
    >
      {t("common.loading")}
    </p>
  );
  const [previousVersionsVisited, setPreviousVersionsVisited] = createSignal(false);
  const [shownVersionIds, setShownVersionIds] = createSignal<readonly string[]>([]);
  const versionHistoryNeeded = createMemo(() => sectionVisited("history") || previousVersionsVisited());
  const onPreviousVersionsOpen = (open: boolean) => {
    if (open) setPreviousVersionsVisited(true);
  };
  const appPaneHref = (section?: AppPageSection) =>
    `${appPageHref(capsuleId())}${location.search}${section ? `#${APP_PAGE_SECTIONS[section]}` : ""}`;
  const openSection = (section: AppPageSection) => {
    if (activeSection() !== section) navigate(appPaneHref(section), { scroll: false });
  };
  const isPlainClick = (event: MouseEvent) =>
    event.button === 0 && !event.defaultPrevented &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  const openSectionLink = (event: MouseEvent, section: AppPageSection) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    openSection(section);
  };
  const backToOverview = (event: MouseEvent) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    // Always open this app's overview, even from a direct link. Keep the
    // pane in browser history so Back/Forward can restore its draft.
    navigate(appPaneHref(), { scroll: false });
  };

  const capsule = () => contextLatest()?.capsule;
  const authorityGuard = () => contextLatest()?.authorityGuard;
  // The context and app arrive independently during a readback. A fresh
  // Capsule object in the same Workspace is not an ownership change. Retiring
  // the legacy role here would cancel the paired app read just as it arrives.
  const workspaceId = createMemo(() => capsule()?.workspaceId);
  const roleView = createMemo(() => {
    const view = app();
    const workspace = workspaceId();
    return workspace === undefined || view?.workspaceId === workspace ? view : undefined;
  });
  const projectedRole = createMemo(() => roleView()?.viewerRole);
  const needsLegacyRole = createMemo(() => roleView() !== undefined && projectedRole() === undefined);
  const legacyRoleInput = createMemo(() => needsLegacyRole()
    ? { capsuleId: capsuleId(), workspaceId: workspaceId(), accountId: props.accountId, principalId: props.principalId }
    : undefined);
  type LegacyRoleInput = NonNullable<ReturnType<typeof legacyRoleInput>>;
  type LegacyRoleResult = {
    readonly value: Awaited<ReturnType<typeof resolveAppRole>>;
    readonly input: LegacyRoleInput;
    readonly isCurrent: () => boolean;
  };
  const [role, { refetch: refetchRole }] = createResource<LegacyRoleResult, LegacyRoleInput>(legacyRoleInput,
    async (input, { refetching }) => {
      const options = reads.readOptions(input.capsuleId, refetching === false ? false : { cache: "no-store" });
      return { value: await resolveAppRole(input, options), input, isCurrent: options.isCurrent };
    },
  );
  const legacyRole = createLastGoodValue(role,
    (result) => result.input === legacyRoleInput() && result.isCurrent(), () => false);
  const appRole = () => projectedRole() === undefined ? legacyRole()?.value : projectedRole() ?? undefined;
  const isOwner = () => appRole() === "owner";
  const [sharingAvailable, setSharingAvailable] = createSignal<boolean>();
  const [memberChoices, { refetch: refetchMemberChoices }] = createResource(
    () => appRole() === "member" && settingsVisited() ? capsuleId() : null,
    (id) => getAppConnectionChoices(id),
  );



  const destroyed = () => app()?.state === "uninstalled";
  const applied = () => app()?.applied === true;
  const managed = () => applied() && !destroyed();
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
  const displayName = () =>
    app()?.displayName?.[locale()] ??
    capsuleDisplayName(installConfigValue(), locale()) ??
    capsule()?.name ?? "";

  const [stateVersions, { refetch: refetchStateVersions }] = createResource<readonly PublicStateVersion[], string>(
    () => (applied() && versionHistoryNeeded() ? capsuleId() : null),
    (id, { refetching }) => {
      const scope = reads.readOptions(id, refetching !== false);
      return listStateVersions(id, {
        ...scope, cache: "no-store", withDeadline: true,
        isCurrent: () => !disposed && scope.isCurrent(),
      });
    },
  );
  const stateVersionList = () => stateVersions.error ? [] : settledValue(stateVersions) ?? [];
  const [currentVersionFact] = createResource(
    () => requestedSection() === "version" && !versionHistoryNeeded() ? capsule()?.currentStateVersionId : undefined,
    (id) => getStateVersion(id, { ...reads.readOptions(capsuleId(), false), cache: "no-store" }),
  );
  const currentStateVersion = createMemo(() => {
    const inst = capsule();
    const fact = readyOrUndefined(currentVersionFact);
    return stateVersionList().find((version) => version.id === inst?.currentStateVersionId) ??
      (fact?.id === inst?.currentStateVersionId && fact?.capsuleId === inst?.id ? fact : undefined);
  });

  const [bindingSet, { refetch: refetchBindings }] = createResource(
    () => (managed() && (settingsVisited() || resourcesVisited()) ? capsuleId() : null),
    (id) => getCapsuleProviderBindingSet(id, { reuseRecentSharedAuthProbe: true }),
  );
  const [connections, { refetch: refetchConnections }] = createResource(
    () => (isOwner() && ((!destroyed() && sectionVisited("sharing")) || (managed() && (settingsVisited() || resourcesVisited())))
      ? (workspaceId() ?? "")
      : null),
    (key) => listProviderConnections(key || undefined, { reuseRecentSharedAuthProbe: true }),
  );
  let inventoryRequest: symbol | undefined;
  const [inventory, { refetch: refetchInventory }] = createResource<
    { readonly value: CapsuleCurrentResourceInventory; readonly isCurrent: () => boolean },
    string
  >(
    () => (managed() && resourcesVisited() ? capsuleId() : null),
    async (id, { refetching }) => {
      const scope = reads.readOptions(id, refetching !== false);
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
    (key) => {
      const [workspace, id] = JSON.parse(key) as [string, string];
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
  type OwnedOlderHistory = BrowsedHistory & { readonly ownerIsCurrent: () => boolean };
  const [historyReadEpoch, setHistoryReadEpoch] = createSignal(0);
  const [olderRuns, setOlderRuns] = createSignal<OwnedOlderHistory>();
  const [moreBusy, setMoreBusy] = createSignal(false);
  const [moreError, setMoreError] = createSignal<string>();
  let firstHistoryRequest: AbortController | undefined;
  let olderHistoryRequest: AbortController | undefined;
  onCleanup(() => {
    firstHistoryRequest?.abort();
    olderHistoryRequest?.abort();
  });

  // A refusal also invalidates a first-page refresh already in flight.
  const retireHistory = () => {
    forgetAppHistory(capsuleId());
    firstHistoryRequest?.abort();
    olderHistoryRequest?.abort();
    batch(() => {
      setHistoryReadEpoch((epoch) => epoch + 1);
      setOlderRuns(undefined);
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
      const owner = reads.readOptions(id, refetching !== false);
      const scope = typeof refetching === "object" ? reads.readOptions(id, refetching) : owner;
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
  // A touch on History can leave the pointer above a new Run link.
  // WebKit sends mousemove there as the rows appear, which the router
  // interprets as hover. Keep real mouse motion, keyboard and taps intact.
  let historyTap: { x: number; y: number; time: number } | undefined;
  const markHistoryTap = (event: PointerEvent) => {
    historyTap = event.pointerType === "touch" && event.target instanceof Element &&
      event.target.closest('[data-app-section-link="history"]')
      ? { x: event.clientX, y: event.clientY, time: event.timeStamp } : undefined;
  };
  const skipRetargetedHover = (event: MouseEvent) => {
    const tap = historyTap;
    if (!tap) return;
    if (event.buttons || event.timeStamp - tap.time > 700 ||
      Math.abs(event.clientX - tap.x) > 1 || Math.abs(event.clientY - tap.y) > 1) {
      historyTap = undefined;
      return;
    }
    if (event.target instanceof Element && event.target.closest("[data-app-history-run]")) {
      event.preventDefault();
    }
  };

  const openHistoryRun = (runId: string, event: MouseEvent & { currentTarget: HTMLAnchorElement }) => {
    if (!isPlainClick(event)) return;
    const first = historyFirstValue();
    const owner = historyOwner();
    const state: unknown = window.history.state;
    if (!ownsPage() || !first || !owner || activeSection() !== "history" ||
      (state !== null && (typeof state !== "object" || Array.isArray(state)))) return;
    const older = currentOlderRuns();
    const key = rememberAppHistory(state, {
      appId: capsuleId(), owner, runId, first, viewTop: event.currentTarget.getBoundingClientRect().top,
      ...(older ? {
        older: older.retained,
        olderReplayPageCount: older.overflowPages,
      } : {}),
    });
    try {
      window.history.replaceState({ ...state, takosumiAppHistory: key }, "");
    } catch {
      return;
    }
    const href = event.currentTarget.getAttribute("href");
    if (!href) return;
    event.preventDefault();
    navigate(href, { state: { takosumiAppHistory: key } });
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
    if (!first || !cursor || moreBusy()) return;
    const forCapsule = capsuleId();
    const scope = reads.readOptions(forCapsule);
    const ownerIsCurrent = () => !disposed && scope.isCurrent();
    const controller = new AbortController();
    olderHistoryRequest = controller;
    const isCurrent = () =>
      ownerIsCurrent() && first === historyFirstValue() && historyCursor() === cursor;
    setMoreBusy(true);
    setMoreError(undefined);
    try {
      const page = await readOlderPage(cursor, controller.signal, isCurrent);
      if (isCurrent()) setOlderRuns({ ...appendAppHistory(currentOlderRuns(), cursor, page), ownerIsCurrent });
    } catch (cause) {
      if (!isCurrent()) return;
      if (isAppReadRefusal(cause)) retireHistory();
      else setMoreError(friendlyError(cause, t).message);
    } finally {
      if (olderHistoryRequest === controller) {
        olderHistoryRequest = undefined;
        if (!disposed) setMoreBusy(false);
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
    const saved = readAppHistoryReturn(state);
    if (!saved || saved.appId !== capsuleId() || saved.owner !== owner) return;
    restoredEntry = key;
    const older = historyReturnOlder(first.page, saved);
    const restored = mergeAppHistoryPages(first.page, older);
    const found = restored.runs.some(run => run.id === saved.runId);
    // A changed boundary means a gap. Leave the fresh first page in place,
    // without appending stale rows or following any saved cursor.
    const remaining = saved.olderReplayPageCount ?? 0;
    if (!found && (!older?.nextCursor || !remaining)) return;

    const stillAuthorized = () => first.ownerIsCurrent() && first.epoch === historyReadEpoch() && historyOwner() === owner;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && ownsPage() && stillAuthorized() &&
      activeSection() === "history" && historyReturnKey(location.state) === key && readyOrUndefined(historyFirst) === first;
    let frame = 0;
    const stop = onListInteraction(() => {
      controller.abort();
      cancelAnimationFrame(frame);
      stop();
    });
    onCleanup(() => {
      controller.abort();
      cancelAnimationFrame(frame);
      stop();
    });
    const restoreFocus = () => {
      restoredFocus = key;
      frame = requestAnimationFrame(() => {
        stop();
        if (!current()) return;
        const links = document.querySelectorAll<HTMLAnchorElement>("#history [data-app-history-run]");
        const link = [...links].find((candidate) => candidate.dataset.appHistoryRun === saved.runId);
        if (link) restoreListFocus(link, saved.viewTop);
      });
    };
    const previous = older && { ...older, retained: older, overflowPages: 0, ownerIsCurrent: stillAuthorized };
    if (previous) setOlderRuns(previous);
    if (found) return restoreFocus();
    if (!previous?.nextCursor) return;

    // A deep selection may exceed the bounded return record. Only follow
    // the already opened continuation, stopping at the selected Run.
    olderHistoryRequest?.abort();
    olderHistoryRequest = controller;
    setMoreBusy(true);
    setMoreError(undefined);
    void (async () => {
      let rows: OwnedOlderHistory = previous;
      try {
        for (let i = 0; i < remaining && rows.nextCursor && current(); i++) {
          const cursor = rows.nextCursor;
          const page = await readOlderPage(cursor, controller.signal, current);
          if (!current()) return;
          rows = { ...appendAppHistory(rows, cursor, page), ownerIsCurrent: stillAuthorized };
          setOlderRuns(rows);
          if (page.runs.some(run => run.id === saved.runId)) return restoreFocus();
          if (cursor === page.nextCursor) break;
        }
      } catch (cause) {
        if (!current()) return;
        if (isAppReadRefusal(cause)) retireHistory();
        else setMoreError(friendlyError(cause, t).message);
      } finally {
        if (!frame) stop();
        if (olderHistoryRequest === controller) {
          olderHistoryRequest = undefined;
          if (!disposed) setMoreBusy(false);
        }
      }
    })();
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
      const runIds = new Set(stateVersionList().filter((version) => shown.has(version.id)).map((version) => version.createdByRunId));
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
    const scope = reads.readOptions(capsuleId(), false);
    const value = await findSourceSnapshotsByIds(source, ids, {
      signal: request.signal,
      isCurrent: () => scope.isCurrent() && snapshotQuery() === key && snapshotRequest === request,
    });
    return { source, value };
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
  const history = createMemo(() => {
    const current = app()?.version.current;
    return appRunHistory({
      runs: historyRuns(),
      stateVersions: stateVersionList(),
      snapshots: snapshotList(),
      ...(current
        ? {
            current: {
              ...(capsule()?.currentStateVersionId
                ? { stateVersionId: capsule()!.currentStateVersionId! }
                : {}),
              ref: current.ref,
              commit: current.commit,
            },
          }
        : {}),
    });
  });
  // Supporting version reads can rename a row after it was focused. Keep
  // its DOM node for the same Run while updating the text and status.
  const [historyRows, setHistoryRows] = createStore<{ events: readonly AppHistoryEvent[] }>({ events: [] });
  createEffect(() => setHistoryRows("events", reconcile(history(), { key: "key" })));

  createEffect(() => {
    const inst = capsule();
    if (inst) setDocumentTitle(displayName() || inst.name);
  });

  createEffect(() => {
    const inst = capsule();
    if (inst) props.onCapsule?.(inst);
  });

  // For an opened pane, focus its heading. Returning restores the menu row
  // that opened it; a deep link with no visible row falls back to the title.
  createEffect(on([
    activeSection,
    () => Boolean(capsule() && app()),
    focusPaneReady,
  ], ([section, ready, codeReady], previous) => {
    if (!ready || !codeReady || (!section && !previous?.[0])) return;
    let restoreFrame = 0;
    const frame = requestAnimationFrame(() => {
      if (section) {
        if (section === "history" && restoredFocus && restoredFocus === historyReturnKey(location.state)) return;
        const heading = document.getElementById(`${APP_PAGE_SECTIONS[section]}-title`) ??
          document.querySelector<HTMLElement>("[data-testid=app-section-back]");
        heading?.focus({ preventScroll: true });
        window.scrollTo({ top: 0, behavior: "instant" });
      } else {
        const row = document.querySelector<HTMLElement>(`[data-app-section-link="${previous?.[0]}"]`) ??
          document.getElementById("ap-app-title");
        // Restore the focused row into view, including at short mobile heights.
        const disclosure = row?.closest<HTMLDetailsElement>("details");
        if (disclosure && !disclosure.open) {
          disclosure.open = true;
          restoreFrame = requestAnimationFrame(() => row?.focus());
        } else {
          row?.focus();
        }
      }
    });
    onCleanup(() => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(restoreFrame);
    });
  }));

  const clearCaches = () => {
    const workspace = workspaceId();
    if (!workspace) return;
    clearCapsuleListCache(workspace);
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
      refetchRole(),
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
    if (!view) return;
    const working = IN_PROGRESS_STATES.has(view.state) || view.progress.revisionPreparing ||
      view.uninstall.scheduled?.phase === "destroying";
    if (!working) return;
    const fast = view.progress.run !== undefined || view.uninstall.scheduled?.phase === "destroying";
    const timer = setInterval(() => {
      if (!document.hidden && !appView.loading) void refetchApp();
    }, fast ? 5_000 : 15_000);
    onCleanup(() => clearInterval(timer));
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
  const [checkingUninstallReview, setCheckingUninstallReview] = createSignal<{ readonly review: ActiveReview }>();
  const [reservedReviewCheck, setReservedReviewCheck] = createSignal<{
    readonly receipt: RemovalReceipt;
    readonly state: "checking" | "unconfirmed";
  }>();
  const revisionAttempts: RevisionPlanAttemptStore = new Map();
  const rollbackAttemptKeys = new Map<string, string>();
  let reviewScopeEpoch = 0;
  const [reAdoptionRevisionId, setReAdoptionRevisionId] = createSignal<string>();
  const [autoUpdateBusy, setAutoUpdateBusy] = createSignal(false);
  const [autoUpdateError, setAutoUpdateError] = createSignal<string>();
  const [autoUpdateReadPending, setAutoUpdateReadPending] = createSignal<boolean>();
  const [screenRetryBusy, setScreenRetryBusy] = createSignal(false);
  const [screenRetryMessage, setScreenRetryMessage] = createSignal<string>();
  const reAdoptionTargetId = () => reAdoptionRevisionId() ?? reAdoptionRevisionFromApp(app());
  const uninstallReviewAppScope = () => [props.principalId, props.accountId, workspaceId(), capsuleId()] as const;
  const uninstallReviewScope = (planRunId: string) => [...uninstallReviewAppScope(), planRunId] as const;
  const [starting, setStarting] = createSignal<
    { readonly section: ReviewSection; readonly action?: CapsuleAppAction | "continue_revision" }
  >();
  const [sectionError, setSectionError] = createSignal<
    {
      readonly section: ReviewSection;
      readonly message: string;
      readonly configurationUnconfirmed?: true;
      readonly uninstallPlanUnconfirmed?: true;
    }
  >();
  const [notice, setNotice] = createSignal<
    { readonly section: ReviewSection; readonly message: string }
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
  const closeReview = (active: ActiveReview) => {
    setReview(undefined);
    setReservedReviewCheck(undefined);
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
    if (active.section === "settings") setSettingsSeed((value) => value + 1);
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
        setReservedReviewCheck(undefined);
        setReAdoptionRevisionId(undefined);
        setStarting(undefined);
        setSectionError(undefined);
        setNotice(undefined);
        setUninstallError(undefined);
        setAutoUpdateBusy(false);
        setAutoUpdateError(undefined);
        setAutoUpdateReadPending(undefined);
        setScreenRetryBusy(false);
        setScreenRetryMessage(undefined);
        setOlderRuns(undefined);
        setMoreError(undefined);
        dismissedRuns.clear();
      },
      { defer: true },
    ),
  );
  const errorFor = (section: ReviewSection) =>
    sectionError()?.section === section ? sectionError()!.message : undefined;
  const noticeFor = (section: ReviewSection) =>
    notice()?.section === section ? notice()!.message : undefined;
  const startingIn = (section: ReviewSection) => starting()?.section === section;

  const startReview = async (
    section: ReviewSection,
    purpose: ReviewPurpose,
    /** The Plan Run to review; `null` when the work continues elsewhere. */
    create: (isCurrent: () => boolean) => Promise<string | null | undefined>,
    options: {
      readonly restartable?: boolean;
      readonly action?: CapsuleAppAction | "continue_revision";
      readonly isCurrent?: () => boolean;
      readonly seamless?: true;
      readonly replaceReview?: { readonly previous: ActiveReview; readonly hold: () => ReturnType<typeof holdUninstallReview> | undefined };
      readonly submittedRemoval?: () => ReturnType<typeof trackSubmittedUninstallReview> | undefined;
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
    const heldStarting = { section, ...(options.action ? { action: options.action } : {}) };
    setReservedReviewCheck(undefined);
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
      queueMicrotask(() =>
        document.getElementById("app-review")?.scrollIntoView({ block: "nearest", behavior: "instant" }),
      );
    } catch (cause) {
      if (isCurrent()) {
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
        const responseUncertain = (purpose === "update" || purpose === "uninstall" || isRollback || isConfigurationChange) &&
          (reviewTimedOut || (cause instanceof ControlApiError
            ? cause.isIndeterminate || cause.status === 0 || cause.status >= 500
            : cause instanceof TypeError));
        // Finding no newer version is an answer, not a failure.
        if (isRevisionAlreadyCurrent(cause)) {
          setNotice({ section, message: t("controlError.revisionAlreadyCurrent") });
        } else {
          const message = uninstallConnectionRefused ? t("app.uninstall.connectionUnavailable")
            : reviewTimedOut ? t("app.review.notStarted") : friendlyError(cause, t).message;
          setSectionError({
            section,
            message,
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
      if (starting() === heldStarting) setStarting(undefined);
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
  const finishReview = (active: ActiveReview) => {
    setReview(undefined);
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
    if (active.purpose === "uninstall") {
      leaveRemovedApp();
      return;
    }
    setNotice({ section: active.section, message: t(DONE_MESSAGE[active.purpose]) });
    refreshAfterReview();
  };

  const resumeConfigurationReview = () => {
    const saved = contextLatest();
    if (!saved?.configurationPlanResumable || context.loading || context.error) return;
    const id = saved.capsule.id;
    void startReview("settings", "apply", async (isCurrent) => {
      const result = await resumeCapsuleConfigurationPlan(id, {
        installConfigId: saved.capsule.installConfigId,
        authorityGuard: saved.authorityGuard,
      }, { isCurrent });
      return result.configurationPlan.planRunId;
    }, { restartable: false });
  };

  const switchableUninstallReview = (view: CapsuleAppView | undefined) => {
    const active = review();
    const pending = view?.progress.review;
    const latest = view?.latestRun;
    // A lost answer can leave the old removal review open after the server
    // saved another Plan. Only let the owner explicitly open the current one.
    return active?.section === "attention" && active.purpose === "uninstall" &&
      checkingUninstallReview()?.review !== active && !starting() && !uninstallBusy() && isOwner() && view?.applied &&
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
    if (view.state !== "installing" && view.state !== "updating") return;
    const target = view.progress.review
      ? { runId: view.progress.review.runId, runType: view.progress.review.runType }
      : view.progress.run
        ? { runId: view.progress.run.id, runType: view.progress.run.type }
        : undefined;
    if (!target || dismissedRuns.has(target.runId) || (isAppRemovalRun(target.runType) && !isOwner())) return;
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
  const uninstallReviewBlockedReason = () => {
    const active = review();
    if (active?.purpose !== "uninstall") return;
    if (checkingUninstallReview()?.review === active || starting()?.action === "uninstall_now") return t("app.review.loading");
    if (switchableUninstallReview(app())) return t("app.uninstall.reviewReplaced");
    if (isUninstallReviewHeld(uninstallReviewScope(active.planRunId))) return t("app.uninstall.replacementReviewUnconfirmed");
  };
  const heldRemovalDetails = (held: ActiveReview) => {
    const canOpen = () => review() === held && checkingUninstallReview()?.review !== held &&
      isOwner() && !starting() && !uninstallBusy() &&
      !switchableUninstallReview(app()) && isUninstallReviewHeld(uninstallReviewScope(held.planRunId));
    return canOpen() ? () => {
      if (canOpen()) navigate(`/runs/${encodeURIComponent(held.planRunId)}`);
    } : undefined;
  };
  const sameReceipt = (expected: RemovalReceipt, current: RemovalReceipt | undefined) =>
    expected.token === current?.token && expected.planRunId === current.planRunId;
  const reservedReviewState = (receipt: RemovalReceipt) => {
    const check = reservedReviewCheck();
    return check && sameReceipt(receipt, check.receipt) ? check.state : undefined;
  };
  const checkReservedRemovalReview = async (receipt: RemovalReceipt, readReceipt: () => RemovalReceipt | undefined) => {
    const scope = uninstallReviewAppScope();
    const activeReview = review();
    if (reservedReviewState(receipt) === "checking") return;
    const epoch = uninstallEpoch;
    const ownsRead = () => ownsPage() && isOwner() && review() === activeReview && !starting() && !uninstallBusy() &&
      uninstallEpoch === epoch && uninstallReviewAppScope().every((part, index) => part === scope[index]) &&
      sameReceipt(receipt, readReceipt());
    if (!ownsRead()) return;
    const check = { receipt, state: "checking" as const };
    setReservedReviewCheck(check);
    const isCurrent = () => reservedReviewCheck() === check && ownsRead();
    try {
      const run = await getRun(receipt.planRunId, { cache: "no-store", isCurrent });
      if (!isCurrent()) return;
      if (run?.id === receipt.planRunId && run.type === "destroy_plan" &&
        run.workspaceId === scope[2] && run.capsuleId === scope[3]) {
        navigate(`/runs/${encodeURIComponent(run.id)}`);
      } else {
        setReservedReviewCheck({ ...check, state: "unconfirmed" });
      }
    } catch {
      // A reservation does not mean the Plan has committed.
      if (isCurrent()) setReservedReviewCheck({ ...check, state: "unconfirmed" });
    } finally {
      if (reservedReviewCheck() === check) setReservedReviewCheck(undefined);
    }
  };
  const submittedRemovalReceipt = () => {
    const view = app();
    return !review() && !starting() && !uninstallBusy() && isOwner() && view?.applied && !destroyed() &&
      view.capsuleId === capsuleId() && view.workspaceId === workspaceId()
      ? submittedUninstallReview(uninstallReviewAppScope()) : undefined;
  };
  const heldRemovalReceipt = (held: ActiveReview) =>
    review() === held ? reservedUninstallReview(uninstallReviewScope(held.planRunId)) : undefined;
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
  const reviewPanel = (section: ReviewSection) => (
    <Show when={review()?.section === section && (review()?.purpose !== "uninstall" || isOwner()) ? review() : undefined}>
      {(active) => (
        <div class="ap-review" id="app-review" data-testid="app-review" data-review-purpose={active().purpose}>
          <Show when={!starting() && active().purpose === "uninstall" && isUninstallReviewHeld(uninstallReviewScope(active().planRunId))}>
            {reservedRemovalControl(() => heldRemovalReceipt(active()))}
            <Show when={switchableUninstallReview(app())} fallback={
              <Button type="button" variant="secondary" busy={appView.loading}
                onClick={() => refreshUnconfirmedUninstallReview(active())}>
                {t("common.refresh")}
              </Button>
            }>
              {(latest) => (
                <Button type="button" variant="secondary" onClick={() => openRunReview(latest().runId, latest().runType)}>
                  {t("app.uninstall.openLatestReview")}
                </Button>
              )}
            </Show>
          </Show>
          <Show
            when={active().purpose === "uninstall" && active().seamless}
            fallback={
              <Suspense fallback={<p class="ap-muted" role="status">{t("app.review.loading")}</p>}>
                <InstallExecution
                  purpose={active().purpose}
                  planRunId={active().planRunId}
                  {...(active().initialRunId ? { initialRunId: active().initialRunId! } : {})}
                  capsuleId={capsuleId()}
                  isAppCurrent={ownsPage}
                  showPolicyReasons={!policyReasonsOnCard(active().planRunId)}
                  reviewContext={(run) => (
                    <Show when={run.origin?.kind === "rollback" && run.capsuleId === capsuleId() &&
                      run.workspaceId === workspaceId() ? run.origin.stateVersionId : undefined} keyed>
                      {(targetId) => <RollbackReviewVersions
                        current={versionLabel(app()?.version.current?.ref, app()?.version.current?.commit)}
                        targetId={targetId}
                        snapshotId={run.sourceSnapshotId}
                        sourceId={capsule()?.sourceId}
                        capsuleId={capsuleId()}
                        workspaceId={workspaceId()}
                        label={versionLabels().get(targetId)}
                        knownTarget={stateVersionList().find((version) => version.id === targetId)}
                        readScope={() => reads.readOptions(capsuleId())}
                      />}
                    </Show>
                  )}
                  onDone={() => finishReview(active())}
                  blockedReason={uninstallReviewBlockedReason()}
                  // Details can change during submission without remounting the connection recovery.
                  onOpenHeldRemovalDetails={active().purpose === "uninstall" ? heldRemovalDetails(active()) : undefined}
                  {...(active().purpose === "uninstall" ? {
                    uninstallConnectionScope: uninstallScope(),
                    uninstallConnectionRecovery: (runId: string, stage: UninstallConnectionReviewStage, disabled?: () => boolean) =>
                      uninstallReviewRecovery(active(), runId, stage, disabled),
                  } : {})}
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
                  {...(active().restart
                    ? {
                        onRestart: async () => {
                          const forCapsule = capsuleId();
                          const current = active();
                          const restarted = await current.restart!();
                          if (restarted && capsuleId() === forCapsule && review() === current) {
                            // A restarted review follows its new Plan from the start.
                            setReview({
                              section: current.section,
                              purpose: current.purpose,
                              planRunId: restarted,
                              ...(current.restart ? { restart: current.restart } : {}),
                            });
                          }
                        },
                        restartLabel: t("app.review.retry"),
                      }
                    : {})}
                />
              </Suspense>
            }
          >
            <Suspense fallback={sectionLoading()}>
            <AppUninstallFlow
              planRunId={active().planRunId}
              {...(active().initialRunId ? { initialRunId: active().initialRunId! } : {})}
              capsuleId={capsuleId()}
              isAppCurrent={ownsPage}
              blockedReason={uninstallReviewBlockedReason()}
              uninstallConnectionScope={uninstallScope()}
              uninstallConnectionRecovery={(runId, stage, disabled) =>
                uninstallReviewRecovery(active(), runId, stage, disabled)}
              onDone={() => finishReview(active())}
              onClose={() => {
                closeReview(active());
                refreshAfterReview();
              }}
            />
            </Suspense>
          </Show>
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
  const versionPlanApi = defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, undefined, revisionAttemptScope);
  const planRollbackFromHistory = defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, () => {
    const { principalId, accountId } = props;
    if (principalId && accountId) return [principalId, accountId, `app-history:${capsuleId()}`];
  }).planRollback;
  // The installed ref, from the server's view or the Capsule's adopted
  // revision. An installed app never falls back to the Source's default ref:
  // without a known ref there is nothing to update.
  const currentRef = () => appInstalledRef(app(), capsule());
  const revisionReady = () => {
    const ref = currentRef();
    return managed() && typeof ref === "string" && ref.trim().length > 0;
  };
  const createRevisionRun = async (requested?: string, isCurrent?: () => boolean): Promise<string> => {
    const ref = (requested ?? app()?.version.savedReAdoption?.ref ?? currentRef())?.trim();
    if (!managed() || !ref) {
      throw new ControlApiError(
        409,
        "revision_unavailable",
        "The installed version is not known yet.",
      );
    }
    return (await versionPlanApi.planRevision(capsuleId(), ref, isCurrent))!;
  };
  const startUpdate = (ref?: string) =>
    void startReview("version", "update", (isCurrent) => createRevisionRun(ref, isCurrent));
  const startRollback = (stateVersionId: string) =>
    void startReview("version", "apply", async (isCurrent) =>
      extractRunId(await planRollbackFromHistory(stateVersionId, isCurrent, capsule()?.currentStateVersionId)));
  const saveOrCheckAutoUpdate = async (enabled: boolean, readOnly = false) => {
    const target = app();
    if (!target || autoUpdateBusy()) return;
    const pending = autoUpdateReadPending();
    if (readOnly ? pending !== enabled : pending !== undefined) return;
    const forAccount = props.accountId;
    const forPrincipal = props.principalId;
    const forEpoch = reviewScopeEpoch;
    const sessionIsCurrent = currentSessionCheck();
    const ownsToggle = () => ownsPage() && reviewScopeEpoch === forEpoch && capsuleId() === target.capsuleId &&
      props.accountId === forAccount && props.principalId === forPrincipal;
    const isCurrent = () => ownsToggle() && sessionIsCurrent();

    setAutoUpdateBusy(true);
    setAutoUpdateError(undefined);
    try {
      if (!readOnly) await setCapsuleAutoUpdate(target.capsuleId, enabled, { isCurrent });
      if (!isCurrent()) return;
      setAutoUpdateReadPending(enabled);
      // Use the same resource as background refreshes so response order cannot
      // replace a more recent app view with an older confirmation snapshot.
      const observed = await refetchApp({ isCurrent, cache: "no-store", workspaceId: target.workspaceId });
      if (!isCurrent()) return;
      // Solid still resolves a superseded refetch. Only the adopted view can confirm the setting.
      if (!observed || observed !== app() || typeof observed.version.autoUpdate !== "boolean") {
        setAutoUpdateError(t("app.version.autoReadUnconfirmed"));
        return;
      }
      setAutoUpdateReadPending(undefined);
      if (observed.version.autoUpdate !== enabled) {
        throw new ControlApiError(502, "auto_update_unconfirmed", "Automatic update setting could not be confirmed.");
      }
      await Promise.allSettled([refetchContext({ isCurrent })]);
    } catch (cause) {
      if (isCurrent()) {
        setAutoUpdateError(autoUpdateReadPending() === undefined
          ? friendlyError(cause, t).message
          : t("app.version.autoReadUnconfirmed"));
      }
    } finally {
      if (ownsToggle()) setAutoUpdateBusy(false);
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
  const retryApi: RetryPlanApi = {
    ...versionPlanApi,
    planRevision: (_capsuleId, ref, isCurrent) => createRevisionRun(ref, isCurrent),
  };
  const retry = (problem: CapsuleAppProblem | undefined) => {
    const runId = problem?.runId;
    const removal = problem?.runType === "destroy_plan" || problem?.runType === "destroy_apply";
    const purpose: ReviewPurpose = removal ? "uninstall" : applied() ? "apply" : "install";
    void startReview("attention", purpose, async (isCurrent) => {
      if (!runId) {
        if (!applied()) return extractRunId(await planCapsule(capsuleId()));
        const installed = (await getCapsule(capsuleId(), { isCurrent })).currentStateVersionId;
        if (!isCurrent()) return;
        if (!installed) throw new Error(t("app.review.notStarted"));
        return extractRunId(await versionPlanApi.planRollback(installed, isCurrent));
      }
      const run = await getRun(runId, { isCurrent });
      if (!isCurrent() || run.capsuleId !== capsuleId() || (isAppRemovalRun(run.type) && !isOwner())) return;
      const fresh = await getCapsule(run.capsuleId, { isCurrent });
      if (!isCurrent()) return;
      return await retryPlanForRun(run, fresh, retryApi, isCurrent);
    }, { action: "retry" });
  };
  // Continuing an install advances the install attempt that owns this app
  // (its own reconciliation), never a plan beside it; only an app with no
  // attempt left is planned from its saved settings.
  // What "Review again" would plan for the server's primary problem, so a
  // re-plan of the installed version is labelled as such, not as a retry of
  // a change the failed plan never recorded.
  const [retryPreview] = createResource(
    () => {
      const view = app();
      const problem = view && primaryProblem(view);
      const inst = capsule();
      return view?.applied && view.primaryAction === "retry" && problem?.runId && inst
        ? JSON.stringify([
            problem.runId,
            inst.id,
            inst.workspaceId,
            inst.environment,
            inst.currentStateVersionId ?? null,
            inst.currentStateGeneration,
            inst.status,
            inst.compatibilityReportId ?? null,
          ])
        : null;
    },
    async (key) => {
      const [runId] = JSON.parse(key) as [string];
      const inst = capsule();
      if (!inst) return undefined;
      return previewRetryChange(await getRun(runId), inst);
    },
  );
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
        if (!attempt) return extractRunId(await planCapsule(capsuleId()));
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
        const response = await advanceGitRevisionPlan(revisionPlanId, { isCurrent, expectedCapsuleId: forCapsule });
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
    try {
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
        isInterfaceMaterializationRetryStale(cause)
          ? t("app.problem.screenRetryStale")
          : friendlyError(cause, t).message,
      );
    } finally {
      if (read.isCurrent()) await Promise.resolve(refetchApp(read)).catch(() => {});
      if (ownsScreen()) setScreenRetryBusy(false);
    }
  };
  const [dismissBusy, setDismissBusy] = createSignal(false);
  const dismissPlan = async (runId?: string) => {
    const forApp = capsuleId();
    if (!forApp || !isOwner() || dismissBusy()) return;
    setDismissBusy(true);
    setSectionError(undefined);
    try {
      await dismissCapsulePlan(forApp, runId);
      clearCaches();
      await Promise.resolve(refetchApp()).catch(() => {});
      void refreshNotificationFeed({ force: true }).catch(() => {});
    } catch (cause) {
      setSectionError({ section: "attention", message: friendlyError(cause, t).message });
    } finally {
      setDismissBusy(false);
    }
  };
  const reviewDrift = () =>
    void startReview(
      "attention",
      "apply",
      async () => extractRunId(await planCapsule(capsuleId())),
      { action: "retry" },
    );
  const fixConnection = () => {
    if (managed() && !app()?.uninstall.scheduled) openSection("connections");
    else if (app()?.uninstall.scheduled) navigate(uninstallConnectionsHref(capsuleId()));
    else navigate("/connections");
  };

  // --- uninstall -------------------------------------------------------------------
  const [uninstallBusy, setUninstallBusy] = createSignal(false);
  const [uninstallError, setUninstallError] = createSignal<string>();
  const uninstallConnectionNotice = () => {
    const view = app();
    return view && appUninstallConnectionNotice(view);
  };
  const graceDays = () => {
    const terms = app()?.uninstall;
    return terms?.mode === "scheduled" ? terms.graceDays : undefined;
  };
  const uninstallScheduleLabel = () => {
    const days = graceDays();
    if (days === 0) return t("app.uninstall.scheduleWithoutGrace");
    return days === undefined ? t("app.uninstall.schedule") : t("app.uninstall.scheduleAfter", { days });
  };
  const uninstallImpact = () =>
    appUninstallImpactMessage(app()?.uninstall.impact?.usedBy, displayName(), locale());
  // A removed app has nothing left to manage here. Drop every cached list
  // that still names it, including the account's app list, and go Home with a
  // one-shot confirmation toast.
  const leaveRemovedApp = () => {
    const name = displayName();
    resetAppOwnershipCache();
    clearCaches();
    void refreshNotificationFeed({ force: true }).catch(() => {});
    navigate("/", {
      replace: true,
      ...(name
        ? { state: { takosumiHomeToast: t("app.uninstall.doneToast", { name }) } }
        : {}),
    });
  };
  type UninstallAttempt = {
    readonly kind: "schedule" | "cancel";
    readonly before: Capsule;
    readonly accountId: string | undefined;
    readonly principalId: string | undefined;
    readonly sessionIsCurrent: () => boolean;
    readonly epoch: number;
    readonly message?: string;
  };
  let uninstallEpoch = 0;
  const [uninstallRecovery, setUninstallRecovery] = createSignal<UninstallAttempt>();
  const [uninstallReadPending, setUninstallReadPending] = createSignal(false);
  let uninstallReadFlight: Promise<unknown> | undefined;
  const uninstallScope = createMemo(() => JSON.stringify([capsuleId(), workspaceId(), props.accountId, props.principalId]));
  createEffect(on(uninstallScope, () => {
    uninstallEpoch += 1;
    uninstallReadController?.abort();
    uninstallConfirmation?.abort();
    setUninstallBusy(false);
    setUninstallError(undefined);
    setUninstallRecovery(undefined);
  }));
  const sameUninstallScope = (operation: UninstallAttempt) => ownsPage() && operation.epoch === uninstallEpoch &&
    capsuleId() === operation.before.id && workspaceId() === operation.before.workspaceId &&
    props.accountId === operation.accountId && props.principalId === operation.principalId;
  const ownsUninstall = (operation: UninstallAttempt) => sameUninstallScope(operation) &&
    isOwner() && operation.sessionIsCurrent();
  const uninstallAttempt = (kind: UninstallAttempt["kind"], before: Capsule): UninstallAttempt => ({
    kind, before: structuredClone(before), accountId: props.accountId, principalId: props.principalId,
    epoch: uninstallEpoch, sessionIsCurrent: currentSessionCheck(),
  });
  /** One read-only pair; it never retries a mutation or waits indefinitely. */
  const rereadUninstall = async (operation: UninstallAttempt) => {
    if (!ownsUninstall(operation) || uninstallReadFlight) return "unverified" as const;
    clearCaches();
    const controller = new AbortController();
    uninstallReadController = controller;
    const scope = { signal: controller.signal, isCurrent: () => ownsUninstall(operation) };
    const reads = Promise.allSettled([
      Promise.resolve().then(() => scope.isCurrent() ? refetchContext(scope) : undefined),
      Promise.resolve().then(() => scope.isCurrent() ? refetchApp(scope) : undefined),
    ]);
    uninstallReadFlight = reads;
    setUninstallReadPending(true);
    // Keep a non-cooperative transport single-flight even after our deadline.
    void reads.finally(() => {
      if (uninstallReadFlight !== reads) return;
      uninstallReadFlight = undefined;
      setUninstallReadPending(false);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        reads,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve(undefined); }, UNINSTALL_READ_TIMEOUT_MS);
        }),
      ]);
      if (!ownsUninstall(operation) || !result) return "unverified" as const;
      const [context, view] = result;
      return context.status === "fulfilled" && context.value && view.status === "fulfilled" && view.value
        ? observeUninstallReadback(operation.kind, operation.before, context.value.capsule, view.value)
        : "unverified" as const;
    } finally { clearTimeout(timer); if (uninstallReadController === controller && !uninstallReadFlight) uninstallReadController = undefined; }
  };
  const recoverUninstall = async (operation: UninstallAttempt) => {
    if (!ownsUninstall(operation)) return;
    setUninstallRecovery(operation);
    const observed = await rereadUninstall(operation);
    if (!ownsUninstall(operation)) return;
    if (observed === "removed") {
      setUninstallRecovery(undefined);
      leaveRemovedApp();
    } else if (observed === "cancelled" || observed === "reservation") {
      // Show the current reservation as fact without attributing it to this request.
      setUninstallRecovery(undefined);
      setUninstallError(undefined);
    } else {
      setUninstallError(operation.message);
    }
  };
  const retryUninstallRead = async () => {
    const operation = uninstallRecovery();
    if (!operation || !ownsUninstall(operation) || uninstallBusy() || uninstallReadPending()) return;
    setUninstallBusy(true);
    try { await recoverUninstall(operation); }
    finally { if (sameUninstallScope(operation)) setUninstallBusy(false); }
  };
  const uninstall = async () => {
    const inst = capsule();
    if (!inst || !isOwner() || uninstallBusy() || sectionError()?.uninstallPlanUnconfirmed) return;
    const selection = uninstallAttempt("schedule", inst);
    const days = graceDays();
    const connectionNotice = uninstallConnectionNotice();
    uninstallConfirmation?.abort();
    const confirmation = new AbortController();
    uninstallConfirmation = confirmation;
    const messageKey = days === 0 ? "app.uninstall.confirmWithoutGrace" : "app.uninstall.confirmGrace";
    const ok = await confirm({
      signal: confirmation.signal,
      title: t("app.uninstall.confirmTitle"),
      message: [
        !applied()
          ? t("app.uninstall.confirmUnapplied", { name: displayName() })
          : days !== undefined
            ? t(messageKey, { name: displayName(), days })
            : t("app.uninstall.confirmMessage", { name: displayName() }),
        connectionNotice ? t(connectionNotice) : undefined,
        uninstallImpact(),
        app()?.incomplete?.includes("links") ? t("app.links.unreadable") : undefined,
      ].filter(Boolean).join("\n\n"),
      confirmText: t(applied() ? "app.uninstall.schedule" : "app.uninstall.cta"),
      cancelText: t("common.cancel"),
      danger: true,
    });
    if (uninstallConfirmation === confirmation) uninstallConfirmation = undefined;
    if (!ok || !ownsUninstall(selection) || uninstallBusy() || sectionError()?.uninstallPlanUnconfirmed) return;
    const operation = { ...selection, epoch: ++uninstallEpoch };
    setUninstallBusy(true);
    setUninstallError(undefined);
    setUninstallRecovery(undefined);
    try {
      const result = await deleteCapsule(inst.id, { isCurrent: () => ownsUninstall(operation) });
      if (!ownsUninstall(operation)) return;
      if (result.capsule?.status === "destroyed" || result.abandoned) {
        leaveRemovedApp();
        return;
      }
      await recoverUninstall(operation);
    } catch (cause) {
      if (!ownsUninstall(operation)) return;
      if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
        setUninstallError(friendlyError(cause, t).message);
        await rereadUninstall(operation);
        return;
      }
      await recoverUninstall({ ...operation, message: friendlyError(cause, t).message });
    } finally {
      if (sameUninstallScope(operation)) setUninstallBusy(false);
    }
  };
  const cancelUninstall = async () => {
    const inst = capsule();
    if (!inst || !isOwner() || uninstallBusy()) return;
    const uninstallId = app()?.uninstall.scheduled?.id;
    const operation = { ...uninstallAttempt("cancel", inst), epoch: ++uninstallEpoch };
    const scope = { isCurrent: () => ownsUninstall(operation) };
    setUninstallBusy(true);
    setUninstallError(undefined);
    setUninstallRecovery(undefined);
    try {
      if (!uninstallId || inst.uninstall?.id !== uninstallId) {
        setUninstallError(t("app.uninstall.reservationChanged"));
        await rereadUninstall(operation);
        return;
      }
      await cancelCapsuleUninstall(inst.id, uninstallId, scope);
      if (!scope.isCurrent()) return;
      await recoverUninstall(operation);
      if (scope.isCurrent()) {
        // The current app and reservation determine the outcome. History can refresh separately.
        void Promise.resolve(refetchHistory({ ...scope, signal: AbortSignal.timeout(UNINSTALL_READ_TIMEOUT_MS) }))
          .catch(() => undefined);
      }
    } catch (cause) {
      if (!scope.isCurrent()) return;
      if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
        setUninstallError(cause.reason === "capsule_uninstall_reservation_changed"
          ? t("app.uninstall.reservationChanged")
          : friendlyError(cause, t).message);
        await rereadUninstall(operation);
        return;
      }
      await recoverUninstall({ ...operation, message: friendlyError(cause, t).message });
    } finally {
      if (sameUninstallScope(operation)) setUninstallBusy(false);
    }
  };
  let immediateUninstallAttempt: { readonly scope: string; readonly key: string } | undefined;
  const immediateUninstallKey = (stateVersionId: string | undefined, latestRemovalId: string | undefined) => {
    const scope = JSON.stringify([uninstallScope(), stateVersionId, latestRemovalId]);
    const storageKey = `takosumi.immediate-uninstall:${uninstallScope()}`;
    if (immediateUninstallAttempt?.scope === scope) return immediateUninstallAttempt.key;
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "null");
      if (saved?.scope === scope && typeof saved.key === "string" &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(saved.key)) {
        immediateUninstallAttempt = { scope, key: saved.key };
        return saved.key as string;
      }
    } catch {
      // Continue with the live page's key if session storage is unavailable.
    }
    const key = randomUuid();
    immediateUninstallAttempt = { scope, key };
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(immediateUninstallAttempt));
    } catch {
      // Keep the in-memory attempt when persistence is unavailable.
    }
    return key;
  };
  const pendingUninstallReview = () => {
    const pending = app()?.progress.review;
    return pending?.runType === "destroy_plan" ? pending : undefined;
  };
  /**
   * 1-confirm seamless immediate uninstall: opens one clean confirmation dialog,
   * then either discards an unapplied draft or drives AppUninstallFlow through
   * the backend §10.6 destroy pipeline and returns cleanly to Home with a toast.
   */
  const confirmAndUninstall = async () => {
    const inst = capsule();
    const view = app();
    if (!inst || !view || !isOwner() || uninstallBusy() || reviewBusy() || uninstallRecovery() || sectionError()?.uninstallPlanUnconfirmed) return;
    const isDiscard = view.uninstall.mode === "discard" || !applied();
    if (!isDiscard && (uninstallConnectionNotice() || appUninstallRecoveryMode(view) === "unavailable")) {
      openSection("danger");
      return;
    }
    const latestRun = view.latestRun;
    if (!isDiscard && runMutationOutcomeUnknown(latestRun)) return;
    const selection = uninstallAttempt("schedule", inst);
    uninstallConfirmation?.abort();
    const confirmation = new AbortController();
    uninstallConfirmation = confirmation;
    const ok = await confirm({
      signal: confirmation.signal,
      title: t("app.uninstall.confirmTitleNamed", { name: displayName() }),
      message: isDiscard
        ? t("app.uninstall.confirmUnapplied", { name: displayName() })
        : [
            t("app.uninstall.confirmBody"),
            uninstallImpact(),
            view.incomplete?.includes("links") ? t("app.links.unreadable") : undefined,
          ].filter(Boolean).join("\n\n"),
      confirmText: t("app.uninstall.cta"),
      cancelText: t("common.cancel"),
      danger: true,
    });
    if (uninstallConfirmation === confirmation) uninstallConfirmation = undefined;
    const currentInst = capsule();
    const currentView = app();
    if (
      !ok ||
      !currentInst ||
      !currentView ||
      !isOwner() ||
      !ownsUninstall(selection) ||
      uninstallBusy() ||
      reviewBusy() ||
      Boolean(uninstallRecovery()) ||
      Boolean(sectionError()?.uninstallPlanUnconfirmed)
    ) {
      return;
    }
    const currentIsDiscard = currentView.uninstall.mode === "discard" || !applied();
    if (!currentIsDiscard) {
      if (uninstallConnectionNotice() || appUninstallRecoveryMode(currentView) === "unavailable") {
        openSection("danger");
        return;
      }
      if (runMutationOutcomeUnknown(currentView.latestRun)) return;
    }
    if (currentIsDiscard) {
      const operation = { ...selection, epoch: ++uninstallEpoch };
      setUninstallBusy(true);
      setUninstallError(undefined);
      setUninstallRecovery(undefined);
      try {
        const result = await deleteCapsule(currentInst.id, { isCurrent: () => ownsUninstall(operation) });
        if (!ownsUninstall(operation)) return;
        if (result.capsule?.status === "destroyed" || result.abandoned) {
          leaveRemovedApp();
          return;
        }
        await recoverUninstall(operation);
      } catch (cause) {
        if (!ownsUninstall(operation)) return;
        if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
          setUninstallError(friendlyError(cause, t).message);
          await rereadUninstall(operation);
          return;
        }
        await recoverUninstall({ ...operation, message: friendlyError(cause, t).message });
      } finally {
        if (sameUninstallScope(operation)) setUninstallBusy(false);
      }
      return;
    }
    const pending = pendingUninstallReview();
    if (pending) {
      setSectionError(undefined);
      setNotice(undefined);
      setReview({
        section: "attention",
        purpose: "uninstall",
        planRunId: pending.runId,
        seamless: true,
      });
      queueMicrotask(() => scrollToSection("review"));
      return;
    }
    const currentLatestRun = currentView.latestRun;
    void startReview(
      "attention",
      "uninstall",
      async (isCurrent) => extractRunId(await deleteCapsule(currentInst.id, {
        immediate: true,
        idempotencyKey: immediateUninstallKey(currentInst.currentStateVersionId, isAppRemovalRun(currentLatestRun?.type) ? currentLatestRun?.id : undefined),
        isCurrent,
      })),
      { restartable: false, action: "uninstall_now", seamless: true },
    );
  };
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
  const uninstallReviewRecovery = (
    heldReview: ActiveReview,
    runId: string,
    mode: UninstallConnectionReviewStage,
    disabled?: () => boolean,
  ) => {
    const scope = uninstallScope();
    const epoch = uninstallEpoch;
    const preflight = { review: heldReview };
    let active = true;
    onCleanup(() => { active = false; });
    const isCurrent = () => active && ownsPage() && isOwner() && uninstallScope() === scope &&
      uninstallEpoch === epoch && review() === heldReview && (mode === "failed" || heldReview.planRunId === runId);
    const reviewedApp = (view: CapsuleAppView | null | undefined) => {
      if (!view?.applied || view.capsuleId !== capsuleId() || view.workspaceId !== workspaceId() ||
        view.progress.run || view.progress.revisionPreparing || view.latestRun?.id !== runId) return;
      if (mode === "failed") return appUninstallRecoveryMode(view) === "failed" ? view : undefined;
      if (mode === "before_approval" && !view.uninstall.recoveryConnectionIds?.length) return;
      return view.progress.review?.runType === "destroy_plan" && view.progress.review.runId === runId &&
        view.latestRun.type === "destroy_plan" &&
        view.latestRun.status === (mode === "before_approval" ? "waiting_approval" : "succeeded")
        ? view
        : undefined;
    };
    onMount(() => {
      // The approval or just-failed Run can arrive before the app view catches up.
      if (isCurrent() && (mode === "failed" || !reviewedApp(app()))) {
        void Promise.resolve(refetchApp({ isCurrent })).catch(() => {});
      }
    });
    return (
      <Show when={isCurrent() && reviewedApp(app())}>
        {(view) => (
          <Suspense fallback={sectionLoading()}>
            <AppUninstallConnectionRecovery
              app={view()}
              mode={mode}
              disabled={starting() !== undefined || uninstallBusy() || disabled?.() === true}
              onCheckingChange={(checking) => {
                if (checking && isCurrent()) setCheckingUninstallReview(preflight);
                else if (checkingUninstallReview() === preflight) setCheckingUninstallReview(undefined);
              }}
              onReview={(replacements) => {
                if (disabled?.() || !isCurrent() || !reviewedApp(app())) return;
                let reviewHold: ReturnType<typeof holdUninstallReview> | undefined;
                void startReview("attention", "uninstall", async () => {
                  const fresh = reviewedApp(await readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent }));
                  if (!isCurrent() || !fresh || !matchesUninstallReplacementRows(fresh, replacements)) {
                    throw new Error(t("app.uninstall.replacementAppliedEvidenceUnavailable"));
                  }
                  return extractRunId(await createCapsuleDestroyRecoveryPlan(fresh.capsuleId, replacements, {
                    isCurrent,
                    beforeDispatch: () => { reviewHold = holdUninstallReview(uninstallReviewScope(heldReview.planRunId)); },
                  }));
                }, {
                  restartable: false,
                  action: "uninstall_now",
                  replaceReview: { previous: heldReview, hold: () => reviewHold },
                  isCurrent,
                });
              }}
            />
          </Suspense>
        )}
      </Show>
    );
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
        return extractRunId(await createCapsuleDestroyRecoveryPlan(fresh.capsuleId, replacements, {
          isCurrent,
          beforeDispatch: () => { submitted = trackSubmittedUninstallReview(receiptScope); },
        }));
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
        retry(step.problem);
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
  /** A visible review, Resources row, or calm attention banner already provides this action. */
  const primaryOpenInPlace = (view: CapsuleAppView) =>
    (view.primaryAction === "review" && review()?.section === "attention" && !switchableUninstallReview(view)) ||
    (view.primaryAction === "view_resources" && managed()) ||
    (sectionVisible("attention") &&
      !review() &&
      attentionBannerRendersPrimaryAction(view, {
        canUninstall: isOwner(),
        canFixConnection: isOwner(),
      }));
  const primaryBusy = (view: CapsuleAppView) =>
    starting()?.action === view.primaryAction ||
    (view.primaryAction === "cancel_uninstall" && uninstallBusy()) ||
    (view.primaryAction === "retry_screen" && screenRetryBusy());

  // --- header ------------------------------------------------------------------------
  const screens = () => openableScreens(app()?.screens ?? []);
  const homeShortcutChoices = () => {
    const current = app();
    if (!current?.applied || !managed() || !ownsPage() || typeof navigator === "undefined" ||
      location.pathname !== `/apps/${encodeURIComponent(capsuleId())}` || location.search !== "" || location.hash !== "") {
      return [];
    }
    const available = screens();
    return available.flatMap((screen, index) => {
      const name = available.length > 1
        ? screen.name || t("app.open.screenN", { n: index + 1 })
        : displayName();
      const href = nativeHomeShortcutHref({
        app: current,
        capsuleId: capsuleId(),
        interfaceId: screen.interfaceId,
        name,
        userAgent: navigator.userAgent,
      });
      return href ? [{
        href,
        interfaceId: screen.interfaceId,
        label: available.length > 1
          ? t("app.homeShortcut.addFor", { name })
          : t("app.homeShortcut.add"),
      }] : [];
    });
  };
  const addReadableShortcutIcon = (event: MouseEvent & { currentTarget: HTMLAnchorElement }) => {
    const image = event.currentTarget.closest(".ap-header")?.querySelector<HTMLImageElement>(".ap-icon img");
    if (!image?.complete || !image.naturalWidth || !image.naturalHeight) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 48;
      canvas.height = 48;
      const scale = Math.min(48 / image.naturalWidth, 48 / image.naturalHeight);
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image, Math.floor((48 - width) / 2), Math.floor((48 - height) / 2), width, height);
      const payload = canvas.toDataURL("image/png").split(",", 2)[1];
      if (!payload) return;
      const icon = payload.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
      if (!icon || icon.length > 16 * 1024) return;
      const href = new URL(event.currentTarget.href);
      href.searchParams.set("icon", icon);
      event.currentTarget.href = href.toString().replaceAll("+", "%20");
    } catch {
      // Cross-origin image pixels are not readable without CORS; the native
      // app's deterministic monogram remains the fallback.
    }
  };
  // --- how a screen opens on this phone (TASK-0119) -------------------------------
  /** The screen the chooser is for: the one the URL or Open named, else the primary. */
  const [chooserScreenId, setChooserScreenId] = createSignal(props.openChooser?.interfaceId);
  /**
   * The screen Android's fallback came back for (`&missing=1`), read once:
   * the URL drops `open` and `missing` as soon as the notice is on screen, so
   * a reload or a shared link does not claim the app failed to open again.
   */
  const missingScreenId = props.openChooser?.missing ? props.openChooser.interfaceId : undefined;
  let chooserQueryCleared = false;
  createEffect(() => {
    if (chooserQueryCleared || !app()) return;
    if (props.openChooser?.interfaceId === undefined && !props.openChooser?.missing) return;
    chooserQueryCleared = true;
    queueMicrotask(() => navigate(appPageHref(capsuleId(), "phone"), { replace: true, scroll: false }));
  });
  const chooserScreen = () => {
    const list = screens();
    const wanted = chooserScreenId();
    return list.find((screen) => screen.interfaceId === wanted) ?? list[0];
  };
  /** Open landed on the chooser (an iPhone custom scheme not chosen yet). */
  const showChooser = (interfaceId: string) => {
    setChooserScreenId(interfaceId);
    if (activeSection() !== "phone") {
      openSection("phone");
    } else {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>("#phone a[href], #phone button:not([disabled])")?.focus({ preventScroll: true });
      });
    }
  };
  /**
   * 「開き方を変える」: on a phone, every screen that has a native app for this
   * phone or a choice this device remembered, with its name when there are
   * several screens.
   */
  const openChoiceChangeable = () => {
    const platform = currentOpenPlatform();
    if (platform === "desktop") return [];
    const list = screens();
    return list
      .map((screen, index) => ({ screen, index }))
      .filter(({ screen }) =>
        phoneClient(screen.clients, platform) !== undefined ||
        rememberedOpenChoice(capsuleId(), screen.interfaceId) !== undefined
      )
      .map(({ screen, index }) => ({
        interfaceId: screen.interfaceId,
        label: list.length > 1
          ? t("app.open.changeFor", { name: screen.name || t("app.open.screenN", { n: index + 1 }) })
          : t("app.open.change"),
      }));
  };
  const reinstallLink = (view: CapsuleAppView) => {
    const source = view.version.reinstall;
    if (!source) return "/new";
    const name = view.displayName?.[locale()];
    return reinstallHref({
      repositoryUrl: source.url,
      ref: source.commit,
      sourcePath: source.sourcePath,
      path: source.modulePath,
      ...(name ? { name } : {}),
    });
  };
  const iconUrl = () => {
    const icon = app()?.screens[0]?.icon;
    return icon?.kind === "image" ? icon.url : app()?.iconUrl ?? installConfigValue()?.store?.iconUrl;
  };
  const iconEmoji = () => {
    const icon = app()?.screens[0]?.icon;
    return icon?.kind === "glyph" ? icon.glyph : undefined;
  };
  /** Open as a secondary action: screens listed, primary is something else. */
  const secondaryScreens = (view: CapsuleAppView) =>
    view.primaryAction !== "open" && screens().length > 0 &&
    view.state !== "uninstalling" && view.state !== "uninstalled";
  const versionChangeBusy = appVersionChangeBusy;
  const updateAvailable = (view: CapsuleAppView) =>
    managed() && revisionReady() && (view.version.updateAvailable || view.version.stale) &&
    view.state === "installed" && !versionChangeBusy(view);

  const sectionVisible = (id: string): boolean => {
    const selected = activeSection();
    if (id === "app-gone") return true;
    if (id === "attention") {
      const view = app();
      const pendingChangeReview = (selected === "version" || selected === "settings" || selected === "connections") && !review() &&
        view?.state === "installed" && view.progress.review?.runType === "plan";
      return !selected || selected === id || review()?.section === "attention" ||
        starting()?.section === "attention" || Boolean(errorFor("attention")) || selected === "danger" || pendingChangeReview;
    }
    return selected === id;
  };

  const preloadAppPane = (section: AppPageSection) => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void appPanePreloads[section]?.().catch(() => {});
  };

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
    const view = app();
    if (view && isOwner() && appUninstallRecoveryMode(view)) {
      void AppUninstallConnectionRecovery.preload().catch(() => {});
    }
  });

  const managementRow = (
    section: AppPageSection,
    label: MessageKey,
    icon: JSX.Element,
    options: { detail?: string; danger?: boolean } = {},
  ) => (
    <AppManagementRow
      section={section}
      href={appPaneHref(section)}
      onNavigate={openSectionLink}
      onPreload={() => preloadAppPane(section)}
      icon={icon}
      label={t(label)}
      detail={options.detail}
      danger={options.danger}
    />
  );

  const appStatusPill = (view: CapsuleAppView): { readonly label: MessageKey; readonly tone: Tone } | undefined => {
    switch (view.state) {
      case "installed":
        return updateAvailable(view)
          ? { label: "apps.state.updateAvailable", tone: "info" }
          : { label: "app.status.ready", tone: "ok" };
      case "needs_attention":
        return { label: "apps.state.needsAttention", tone: "danger" };
      case "installing":
        return { label: "apps.state.installing", tone: "info" };
      case "updating":
        return { label: "app.status.updating", tone: "info" };
      case "uninstalling":
        return { label: "apps.state.uninstalling", tone: "warn" };
      case "uninstall_scheduled":
        return { label: "apps.state.uninstallScheduled", tone: "warn" };
      case "stopped":
        return { label: "apps.state.stopped", tone: "muted" };
      case "uninstalled":
        return { label: "app.version.uninstalled", tone: "muted" };
      default:
        return undefined;
    }
  };
  const currentVersionSummary = (view: CapsuleAppView) =>
    updateAvailable(view)
      ? t("app.version.update")
      : versionLabel(view.version.current?.ref, view.version.current?.commit);

  return (
    <Show when={capsule() && app() ? { inst: capsule()!, view: app()! } : undefined}>
        {(loaded) => {
          const inst = () => loaded().inst;
          const view = () => loaded().view;
          const statusPill = () => appStatusPill(view());
          const canShowUninstallAction = () =>
            !destroyed() && isOwner() && !view().uninstall.scheduled &&
            view().state !== "uninstalling" && view().state !== "uninstall_scheduled";
          const showAppSettingsGroup = () =>
            managed() ||
            (!destroyed() && appRole() !== undefined && sharingAvailable() !== false) ||
            (!destroyed() && (view().primaryAction === "open" || secondaryScreens(view())) && Boolean(chooserScreen()));
          const primaryLabel = () => {
            const action = view().primaryAction;
            if (action === "fix_connection" && view().uninstall.scheduled &&
              uninstallConnectionNotice() === "app.uninstall.connectionRemoved") return undefined;
            return action === "retry" ? retryLabel(view()) : appPrimaryActionLabel(action);
          };
          const runningUninstallRunId = () => {
            const current = view();
            const run = current.progress.run;
            return isOwner() && !review() && current.state === "uninstalling" &&
              current.primaryAction === "none" &&
              (run?.type === "destroy_apply" || (run?.type === "destroy_plan" && !current.uninstall.scheduled))
              ? run.id : undefined;
          };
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
            if (section === "danger" && appRole() === undefined && role.loading) return undefined;
            return paneAvailable(section) ? undefined : section;
          };
          return (
            <AppSectionVisibility.Provider value={sectionVisible}>
            <div
              class="ap-page"
              data-testid="app-page"
              on:pointerup={markHistoryTap}
              on:mousemove={skipRetargetedHover}
              data-app-state={view().state}
              data-primary-action={view().primaryAction}
              data-app-section={activeSection() ?? "overview"}
            >
              <Show
                when={activeSection() && !destroyed()}
                fallback={homeLink()}
              >
                <div class="ap-section-back" data-list-toolbar>
                  <a
                    class="ap-overview-back"
                    data-testid="app-section-back"
                    href={appPaneHref()}
                    onClick={backToOverview}
                  >
                    <ChevronLeft size={19} aria-hidden="true" />
                    {t("app.backToOverview")}
                  </a>
                </div>
              </Show>
              <Show when={context.error || appView.error}>
                <Toast tone="error">{t("app.refreshFailed")}</Toast>
              </Show>
              <header class="ap-header" data-testid="app-header">
                <AppFace
                  name={displayName()}
                  iconUrl={iconUrl()}
                  emoji={iconEmoji()}
                  class="ap-icon"
                />
                <div class="ap-title">
                  <h1 id="ap-app-title" tabindex="-1">
                    {displayName()}
                  </h1>
                  <Show when={statusPill() || appRole() === "member"}>
                    <div class="ap-header-badges">
                      <Show when={statusPill()}>
                        {(pill) => (
                          <span data-testid="app-status-pill">
                            <Badge tone={pill().tone}>
                              {t(pill().label)}
                            </Badge>
                          </span>
                        )}
                      </Show>
                      <Show when={appRole() === "member"}>
                        <span data-testid="app-shared-badge">
                          <Badge tone="muted">
                            {t("app.sharing.sharedBadge")}
                          </Badge>
                        </span>
                      </Show>
                    </div>
                  </Show>
                  <Show when={(view().state !== "installed" || view().primaryAction !== "open") &&
                    appStateSentence(view()) !== "app.state.sentence.ready"}>
                    <p class="ap-state" data-testid="app-state-sentence">{t(appStateSentence(view()))}</p>
                  </Show>
                  <Show when={appViewIncomplete(view(), "screens")}>
                    <p class="ap-muted" role="alert" data-incomplete="screens">{t("app.incomplete.screens")}</p>
                  </Show>
                  <Show when={appViewIncomplete(view(), "display") && !installConfigValue()}>
                    <p class="ap-muted" role="status" data-incomplete="display">{t("app.incomplete.display")}</p>
                  </Show>
                </div>
                <div class="ap-actions" data-testid="app-primary">
                  <Switch>
                    <Match when={view().primaryAction === "open" && screens().length > 0}>
                      <OpenAppButton
                        surfaces={screens()}
                        appName={displayName()}
                        variant={activeSection() ? "secondary" : undefined}
                        capsuleId={capsuleId()}
                        onChoose={showChooser}
                      />
                    </Match>
                    <Match when={view().primaryAction === "reinstall"}>
                      <Button
                        variant="primary"
                        href={reinstallLink(view())}
                      >
                        {t(view().version.reinstall ? "app.action.reinstall" : "nav.store")}
                      </Button>
                    </Match>
                    <Match when={runningUninstallRunId()}>
                      {(id) => (
                        <Button variant="secondary" href={`/runs/${encodeURIComponent(id())}`}>
                          {t("app.uninstall.viewProgress")}
                        </Button>
                      )}
                    </Match>
                    <Match when={!primaryOpenInPlace(view()) && appPrimaryAllowed(appRole(), view()) && primaryLabel()}>
                      {(label) => (
                        <Button
                          variant={view().primaryAction === "uninstall_now" ? "danger" : "primary"}
                          type="button"
                          busy={primaryBusy(view())}
                          disabled={uninstallBusy() || (reviewBusy() &&
                            !(view().primaryAction === "review" && switchableUninstallReview(view())))}
                          onClick={() => runPrimary(view())}
                        >
                          {t(label())}
                        </Button>
                      )}
                    </Match>
                  </Switch>
                  <Show when={updateAvailable(view()) && (!reviewBusy() || startingIn("version"))}>
                    <Button
                      variant="secondary"
                      type="button"
                      data-testid="app-header-update"
                      icon={<RefreshCw size={16} />}
                      busy={startingIn("version")}
                      disabled={reviewBusy() && !startingIn("version")}
                      onClick={() => {
                        openSection("version");
                        startUpdate();
                      }}
                    >
                      {t("app.version.update")}
                    </Button>
                  </Show>
                  {/* Screens the server still lists stay openable while
                      another action is primary: an app that needs attention
                      may keep serving its last successful version. */}
                  <Show when={secondaryScreens(view())}>
                    <OpenAppButton
                      surfaces={screens()}
                      appName={displayName()}
                      variant="secondary"
                      capsuleId={capsuleId()}
                      onChoose={showChooser}
                    />
                  </Show>
                  <Show when={view().primaryAction === "open" || secondaryScreens(view())}>
                    <For each={openChoiceChangeable()}>
                      {(item) => (
                        <a
                          class="ap-open-change"
                          href="#phone"
                          data-testid="app-open-change"
                          data-interface-id={item.interfaceId}
                          onClick={(event) => {
                            event.preventDefault();
                            showChooser(item.interfaceId);
                          }}
                        >
                          {item.label}
                        </a>
                      )}
                    </For>
                  </Show>
                  <For each={homeShortcutChoices()}>{(choice) => (
                    <a
                      class="ap-open-change"
                      data-testid="app-home-shortcut"
                      data-interface-id={choice.interfaceId}
                      href={choice.href}
                      onClick={addReadableShortcutIcon}
                    >
                      {choice.label}
                    </a>
                  )}</For>
                  <Show when={appViewIncomplete(view(), "screens")}>
                    <Button
                      variant="secondary"
                      type="button"
                      busy={appView.loading}
                      onClick={() => void refetchApp()}
                    >
                      {t("app.open.reload")}
                    </Button>
                  </Show>
                </div>
              </header>
              <Show when={!destroyed() && screenRetryMessage()}>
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

              <Show when={props.justInstalled && managed() && !activeSection() && view().primaryAction !== "open"}>
                <p class="ap-notice" role="status">{t("app.installedNotice")}</p>
              </Show>

              <Show when={showAttention()}>
                <Suspense fallback={sectionVisible("attention") ? sectionLoading() : undefined}>
                  <AppAttentionSection
                    canUninstall={isOwner()}
                    canFixConnection={isOwner()}
                    dismissBusy={dismissBusy()}
                    app={view()}
                    uninstallScope={uninstallScope()}
                    displayName={displayName()}
                    busy={reviewBusy() || uninstallBusy()}
                    {...(starting()?.section === "attention" && starting()?.action
                      ? { startingAction: starting()!.action! }
                      : {})}
                    uninstallBusy={uninstallBusy()}
                    screenRetryBusy={screenRetryBusy()}
                    {...(attentionError() ? { error: attentionError()! } : {})}
                    {...(attentionNotice() ? { notice: attentionNotice()! } : {})}
                    {...(attentionReviewRunId() !== undefined
                      ? { reviewRunId: attentionReviewRunId()! }
                      : {})}
                    switchableReviewId={switchableUninstallReview(view())?.runId}
                    review={reviewPanel("attention")}
                    actions={{
                      retry,
                      retryScreen: (problem) => void retryScreen(problem),
                      fixConnection,
                      fixInterfaceLink: () => openSection("links"),
                      continueInstall,
                      cancelUninstall: () => void cancelUninstall(),
                      uninstallNow,
                      reviewUninstallWithConnection,
                      openReview: openRunReview,
                      continueRevision,
                      ...(isOwner() ? { dismissPlan: (runId: string | undefined) => void dismissPlan(runId) } : {}),
                      discardDraft: () => void confirmAndUninstall(),
                      reviewDrift,
                    }}
                  />
                </Suspense>
              </Show>

              <Show when={!activeSection()}>
                <nav class="ap-management" aria-label={t("app.jump.label")} data-testid="app-management">
                  <Show when={showAppSettingsGroup()}>
                    <div class="ap-menu-section">
                      <h2 class="ap-menu-heading">{t("app.jump.appSettings")}</h2>
                      <ul class="ap-menu-group">
                        <Show when={managed()}>
                          {managementRow("version", "app.version.title", <RefreshCw size={18} />, {
                            detail: review()?.section === "version"
                              ? t("app.review.openBadge")
                              : currentVersionSummary(view()),
                          })}
                          {managementRow("settings", "app.settings.title", <Settings2 size={19} />, {
                            detail: review()?.section === "settings"
                              ? t("app.review.openBadge")
                              : undefined,
                          })}
                        </Show>
                        <Show when={!destroyed() && appRole() !== undefined && sharingAvailable() !== false}>
                          {managementRow("sharing", "app.sharing.title", <Users size={19} />)}
                        </Show>
                        <Show when={!destroyed() && (view().primaryAction === "open" || secondaryScreens(view())) && chooserScreen()}>
                          {managementRow("phone", "app.phone.title", <Smartphone size={18} />)}
                        </Show>
                      </ul>
                    </div>
                  </Show>
                  <div class="ap-menu-section">
                    <h2 class="ap-menu-heading">{t("app.jump.detailsHistory")}</h2>
                    <ul class="ap-menu-group">
                      <Show when={managed()}>
                        {managementRow("connections", "app.manage.connections", <Plug size={19} />)}
                        {managementRow("links", "app.links.title", <Link2 size={19} />)}
                        {managementRow("created", "app.manage.resources", <FolderOpen size={19} />)}
                      </Show>
                      {managementRow("history", "app.history.title", <Clock3 size={19} />)}
                    </ul>
                  </div>
                  <Show when={canShowUninstallAction()}>
                    <div class="ap-danger-zone">
                      <ul class="ap-menu-group">
                        <li>
                          <button
                            type="button"
                            class="ap-menu-row ap-menu-row-danger ap-menu-row-button"
                            data-testid="app-overview-uninstall"
                            disabled={uninstallBusy() || reviewBusy() || Boolean(uninstallRecovery()) || Boolean(sectionError()?.uninstallPlanUnconfirmed) ||
                              (view().uninstall.mode !== "discard" && runMutationOutcomeUnknown(view().latestRun))}
                            onClick={() => void confirmAndUninstall()}
                          >
                            <span class="ap-menu-icon" aria-hidden="true"><Trash2 size={19} /></span>
                            <span class="ap-menu-label">{t("app.uninstall.cta")}</span>
                          </button>
                        </li>
                      </ul>
                      <a
                        class="ap-danger-options-link"
                        href={appPaneHref("danger")}
                        onClick={(event) => openSectionLink(event, "danger")}
                        data-app-section-link="danger"
                      >
                        {t("app.uninstall.moreOptions")}
                      </a>
                    </div>
                  </Show>
                </nav>
              </Show>

              <Show when={destroyed()}>
                <AppSection id="app-gone" title={t("app.gone.title")} subtitle={t("app.gone.body")}>
                  <div class="ap-row-actions">
                    <Button variant="secondary" href="/">{t("app.backHome")}</Button>
                  </div>
                </AppSection>
              </Show>

              <Show when={legacyRoleInput() && role.error}>
                <Toast tone="error">{friendlyError(role.error, t).message}
                  <Button variant="secondary" onClick={() => void refetchRole()}>{t("common.retry")}</Button>
                </Toast>
              </Show>
              <Show when={uninstallRecovery() && isOwner()}>
                <div data-testid="app-uninstall-recovery" role="status">
                  <Toast tone="neutral">{t("app.uninstall.unconfirmed")}
                    <Button variant="secondary" busy={uninstallBusy()} disabled={uninstallReadPending()} onClick={() => void retryUninstallRead()}>{t("common.refresh")}</Button>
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
                  (!destroyed() || waitingForCode() === "history")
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
                  version={view().version}
                  versionIncomplete={appViewIncomplete(view(), "version")}
                  currentStateVersion={currentStateVersion()}
                  currentStateVersionId={capsule()?.currentStateVersionId}
                  stateVersions={stateVersionList()}
                  stateVersionsLoading={stateVersions.state === "unresolved" || stateVersions.loading}
                  stateVersionsFailed={Boolean(stateVersions.error)}
                  onPreviousOpen={onPreviousVersionsOpen}
                  onShownVersions={setShownVersionIds}
                  onRetryStateVersions={() => {
                    if (ownsPage() && activeSection() === "version" && !stateVersions.loading) void refetchStateVersions();
                  }}
                  versionLabels={versionLabels()}
                  revisionReady={revisionReady()}
                  reviewBusy={reviewBusy() || versionChangeBusy(view())}
                  starting={startingIn("version")}
                  error={errorFor("version")}
                  notice={noticeFor("version")}
                  onUpdate={(ref) => startUpdate(ref)}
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
                        principalId={props.principalId}
                        busy={reviewBusy() || versionChangeBusy(view())}
                        onReview={create => startReview("version", "update", create, { restartable: false })}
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
                      capsuleId={capsuleId()}
                      pane={settingsPane()}
                      workspaceId={inst().workspaceId}
                      member={appRole() === "member"}
                      accessKnown={appRole() !== undefined}
                      memberConnectionChoices={settledValue(memberChoices)}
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
                    missing={missingScreenId !== undefined && missingScreenId === screen().interfaceId}
                  />
                  </Suspense>
                )}
              </Show>

              <Show when={paneLoaded("history") && sectionVisited("history")}>
              <Suspense fallback={sectionLoading("history")}>
              <AppHistorySection
                events={historyRows.events}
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
                  sectionVisited("danger") && isOwner() && !destroyed() && !view().uninstall.scheduled &&
                  view().state !== "uninstalling" && view().state !== "uninstall_scheduled"
                }
              >
                <AppSection
                  id="danger"
                  title={t("app.uninstall.title")}
                  subtitle={
                    view().uninstall.mode === "discard"
                      ? t("app.uninstall.bodyUnapplied", { name: displayName() })
                      : t("app.uninstall.bodyImmediate")
                  }
                  testId="app-uninstall"
                >
                  <Show when={uninstallConnectionNotice()}>
                    {(notice) => <p role="status">{t(notice())}</p>}
                  </Show>
                  <Show when={uninstallImpact()}>
                    {(impact) => <p class="ap-muted">{impact()}</p>}
                  </Show>
                  <Show when={view().incomplete?.includes("links")}>
                    <p class="ap-muted">{t("app.links.unreadable")}</p>
                  </Show>
                  <Show when={appUninstallRecoveryMode(view()) === "unavailable" && uninstallScope()} keyed>
                    {(_scope) => (
                      <Suspense fallback={sectionLoading("danger")}>
                        <AppUninstallConnectionRecovery
                          app={view()}
                          mode="unavailable"
                          disabled={reviewBusy() || uninstallBusy() || Boolean(review())}
                          onReview={reviewUninstallWithConnection}
                        />
                      </Suspense>
                    )}
                  </Show>
                  <div class="ap-row-actions">
                    <Show when={uninstallConnectionNotice() === "app.uninstall.connectionUnavailable"}>
                      <Button variant="secondary" href={uninstallConnectionsHref(capsuleId())}>{t("app.uninstall.viewConnections")}</Button>
                    </Show>
                    <Show
                      when={view().uninstall.mode === "discard"}
                      fallback={
                        <Show when={appUninstallRecoveryMode(view()) !== "unavailable"}>
                          <Button
                            variant="danger"
                            type="button"
                            busy={starting()?.action === "uninstall_now"}
                            disabled={reviewBusy() || uninstallBusy() || Boolean(uninstallRecovery()) || Boolean(uninstallConnectionNotice()) ||
                              Boolean(sectionError()?.uninstallPlanUnconfirmed) || runMutationOutcomeUnknown(view().latestRun)}
                            onClick={() => void confirmAndUninstall()}
                          >
                            {t("app.uninstall.cta")}
                          </Button>
                        </Show>
                      }
                    >
                      <Button
                        variant="danger"
                        type="button"
                        busy={uninstallBusy()}
                        disabled={uninstallBusy() || reviewBusy()}
                        onClick={() => void confirmAndUninstall()}
                      >
                        {t("app.uninstall.cta")}
                      </Button>
                    </Show>
                  </div>
                  <Show when={view().uninstall.mode === "scheduled" && !pendingUninstallReview()}>
                    <details class="ap-uninstall-schedule-disclosure" data-testid="app-uninstall-schedule-options">
                      <summary>{t("app.uninstall.scheduleToggle")}</summary>
                      <div class="ap-uninstall-schedule-body">
                        <Button
                          variant="secondary"
                          type="button"
                          busy={uninstallBusy()}
                          disabled={uninstallBusy() || reviewBusy() || Boolean(sectionError()?.uninstallPlanUnconfirmed)}
                          onClick={() => void uninstall()}
                        >
                          {uninstallScheduleLabel()}
                        </Button>
                      </div>
                    </details>
                  </Show>
                </AppSection>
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
            </div>
            </AppSectionVisibility.Provider>
          );
        }}
    </Show>
  );
}
