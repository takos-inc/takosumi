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
  ErrorBoundary,
  For,
  lazy,
  Match,
  on,
  onCleanup,
  Show,
  Suspense,
  Switch,
  type JSX,
} from "solid-js";
import { A, useIsRouting, useLocation, useNavigate } from "@solidjs/router";
import type { DestroyProviderConnectionReplacement } from "takosumi-contract";
import {
  ChevronLeft, Clock3, FolderOpen, Link2, Plug, RefreshCw, Settings2, Smartphone, Trash2, Users,
} from "lucide-solid";
import AppFace from "../../components/AppFace.tsx";
import LazySectionError from "../../components/LazySectionError.tsx";
import { Badge, Button, EmptyState, Skeleton, Toast, type Tone } from "../../components/ui/index.ts";
import {
  type CapsuleAppAction,
  type CapsuleAppProblem,
  type CapsuleAppView,
  type Capsule,
  ControlApiError,
  extractRunId,
  getCapsuleProviderBindingSet,
  type PublicStateVersion,
  resetAppOwnershipCache,
  type Run,
  type RunType,
} from "../../lib/control-api-core.ts";
import {
  getCapsule,
  getStateVersion,
  listStateVersions,
} from "../../lib/control-api-apps-read.ts";
import type { CapsuleCurrentResourceInventory } from "../../lib/control-api-apps-manage.ts";
import type { CapsuleRunPage } from "../../lib/control-api-runs.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { createLastGoodValue, readyOrUndefined } from "../../lib/resource-read.ts";
import { createAppPaneLoading, type PaneLoaders } from "./app-pane-loading.tsx";
import { chunkLoadErrorMessage, isChunkLoadError } from "../../lib/chunk-error.ts";
import { routeModule } from "../../lib/route-module.ts";
import { type AppManagementReads, type AppReadTrigger, isAppReadRefusal } from "./app-management-reads.ts";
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
import { capsuleDisplayName } from "../../lib/capsules-ui.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import {
  APP_HISTORY_RUN_TYPES,
  appPrimaryActionLabel,
  appPrimaryStep,
  appInstalledRef,
  appVersionChangeBusy,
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
import {
  APP_PAGE_SECTIONS,
  appPageHref,
  installAttemptHref,
  uninstallConnectionsHref,
  type AppPageSection,
} from "../../lib/app-url.ts";
import { clearLoadedCapsuleListCache } from "../../lib/capsule-list-reset.ts";
import type { RetryPlanApi } from "../../lib/run-retry.ts";
import { runMutationOutcomeUnknown } from "../../lib/run-errors.ts";
import { ensurePageMessages, locale, setDocumentTitle, t, type MessageKey } from "../../i18n/index.ts";
import type { ReviewPurpose } from "../new/InstallExecution.tsx";
import { AppManagementRow, AppSection, AppSectionVisibility, OpenAppButton } from "./app-ui.tsx";
import { currentOpenPlatform, rememberedOpenChoice } from "../../lib/open-choice-state.ts";
import { phoneClient } from "../../lib/open-routing.ts";
import { attentionBannerRendersPrimaryAction, consolidateAttentionProblems } from "./app-attention-problems.ts";
import { forgetAppHistory, historyReturnKey } from "./app-history-return.ts";
import { appPrimaryAllowed, isAppRemovalRun, resolveAppRole } from "../../lib/app-access.ts";
import { HOME_RETURN_FOCUS, matchingHomeApp, useTabBrowse } from "../../lib/tab-browse.ts";
import { nativeHomeShortcutHref } from "../../lib/app-launch.ts";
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

const loadDangerBundle = routeModule(() => import("./AppDangerSection.tsx"));
const loadSecondaryActions = routeModule(() => import("./app-secondary-actions.ts"));
const loadAppsManageApi = routeModule(() => import("../../lib/control-api-apps-manage.ts"));
const loadRunsApi = routeModule(() => import("../../lib/control-api-runs.ts"));
const loadConnectionsApi = routeModule(() => import("../../lib/control-api-connections.ts"));
const loadCreatedSection = routeModule(() => import("./AppCreatedSection.tsx"));
const loadNotifications = routeModule(() => import("../../lib/notifications.ts"));
const loadConnectionsMessages = () => ensurePageMessages("connections");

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
  ...args: Parameters<typeof import("../../lib/control-api-runs.ts").getRun>
) => (await loadRunsApi()).getRun(...args);
const listCapsuleRuns = async (
  ...args: Parameters<typeof import("../../lib/control-api-runs.ts").listCapsuleRuns>
) => (await loadRunsApi()).listCapsuleRuns(...args);
const planCapsule = async (
  ...args: Parameters<typeof import("../../lib/control-api-runs.ts").planCapsule>
) => {
  const { planCapsule: run } = await loadRunsApi();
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
      compatibilityReportId?: unknown; phase?: unknown; revision?: { targetRef?: unknown };
    };
  };
  const plan = body.revisionPlan;
  if (!plan || plan.operation !== "revision" || plan.capsuleId !== capsuleId || plan.sourceId !== sourceId ||
    typeof plan.id !== "string" || !plan.id || typeof plan.sourceSnapshotId !== "string" || !plan.sourceSnapshotId ||
    typeof plan.revision?.targetRef !== "string" || !plan.revision.targetRef) return undefined;
  if (cause.code === "revision_already_current" &&
    (typeof plan.compatibilityReportId !== "string" || !plan.compatibilityReportId)) return undefined;
  return plan.phase === "failed" || (cause.code === "re_adoption_target_changed" && body.nextAction === "review_run")
    ? plan.id : undefined;
}

function isCanonicalRepoDirPath(value: string): boolean {
  if (
    !value || value.trim() !== value || value.length > 1_024 ||
    value.startsWith("/") || value.startsWith("./") || value.endsWith("/") ||
    value.includes("\\") || value.includes("\0") || /^[A-Za-z]:/u.test(value)
  ) return false;
  if (value === ".") return true;
  return !value.split("/").some((segment) => !segment || segment === "." || segment === "..");
}

function credentialFreeHttpsUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function reinstallHref(input: {
  readonly repositoryUrl?: string;
  readonly ref?: string;
  readonly sourcePath?: string;
  readonly path?: string;
  readonly name?: string;
}): string {
  const url = credentialFreeHttpsUrl(input.repositoryUrl);
  if (!url) return "/new";
  const params = new URLSearchParams({ git: url });
  const ref = input.ref?.trim();
  if (ref && ref.length <= 512) params.set("ref", ref);
  const sourcePath = input.sourcePath?.trim();
  if (sourcePath && isCanonicalRepoDirPath(sourcePath)) params.set("sourcePath", sourcePath);
  const path = input.path?.trim();
  if (path && isCanonicalRepoDirPath(path)) params.set("path", path);
  const name = input.name?.trim();
  if (name && name.length <= 96 && !/[\r\n\0]/u.test(name)) params.set("name", name);
  return `/new?${params.toString()}`;
}

const AppAttentionSection = lazy(routeModule(() => import("./AppAttentionSection.tsx")));
const AppUninstallConnectionRecovery = lazy(routeModule(() => import("./AppUninstallConnectionRecovery.tsx")));
const AppSettingsSection = lazy(routeModule(() => import("./AppSettingsSection.tsx"), loadConnectionsMessages));
const AppVersionSection = lazy(routeModule(() => import("./AppVersionSection.tsx"), loadConnectionsMessages));
const AppReAdoptionInputs = lazy(routeModule(() => import("./AppReAdoptionInputs.tsx"), loadConnectionsMessages));
const AppCreatedSection = lazy(loadCreatedSection);
const AppHistorySection = lazy(routeModule(() => import("./AppHistorySection.tsx")));
const AppLinkedSection = lazy(routeModule(() => import("./AppLinkedSection.tsx")));
const AppPhoneSection = lazy(routeModule(() => import("./AppPhoneSection.tsx")));
const AppSharingSection = lazy(routeModule(() => import("./AppSharingSection.tsx"), loadConnectionsMessages));
const AppReviewPanel = lazy(routeModule(() => import("./AppReviewPanel.tsx")));
const AppDangerSection = lazy(loadDangerBundle);

function preloadOnline(load: () => Promise<unknown>): void {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void load().catch(() => {});
}

function isRevisionAlreadyCurrent(error: unknown): boolean {
  return error instanceof ControlApiError && error.code === "revision_already_current";
}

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
  danger: AppDangerSection.preload,
};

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
  const target = document.getElementById(id);
  target?.scrollIntoView({ block: "start", behavior: "instant" });
  if (section === "review") target?.focus({ preventScroll: true });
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
  const { context, contextLatest, refetchContext, appView, app, refetchApp, retrying, retryAppReads } = reads;
  const navigate = useNavigate();
  const location = useLocation();
  const isRouting = useIsRouting();
  const { confirm } = useConfirmDialog();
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
    <div
      class="ap-section-loading"
      data-app-loading={section}
      hidden={section ? activeSection() !== section : undefined}
    >
      <span class="sr-only" role="status">{t("common.loading")}</span>
      <Skeleton variant="row" count={3} />
    </div>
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
    async (id) => {
      const { getInstallConfig } = await loadSecondaryActions();
      return getInstallConfig(id, { reuseRecentSharedAuthProbe: true });
    },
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
    async (key) => {
      const { listProviderConnections } = await loadConnectionsApi();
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
        reads,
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
    const scope = reads.readOptions(capsuleId(), false);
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
    const current = app()?.version.current;
    if (!current) return undefined;
    const stateVersionId = capsule()?.currentStateVersionId;
    return {
      ...(stateVersionId ? { stateVersionId } : {}),
      ref: current.ref,
      commit: current.commit,
    };
  };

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
          document.querySelector<HTMLElement>("[data-testid=app-section-back]") ??
          document.getElementById("ap-app-title");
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
  const [checkingUninstallReview, setCheckingUninstallReview] = createSignal<{ readonly review: ActiveReview }>();
  const [reservedReviewCheck, setReservedReviewCheck] = createSignal<ReservedReviewCheckState>();
  const revisionAttempts: RevisionPlanAttemptStore = new Map();
  const rollbackAttemptKeys = new Map<string, string>();
  let reviewScopeEpoch = 0;
  const [reAdoptionRevisionId, setReAdoptionRevisionId] = createSignal<string>();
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
    setReview(undefined);
    setReservedReviewCheck(undefined);
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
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
      readonly target?: string;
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
    const heldStarting = {
      section,
      ...(options.action ? { action: options.action } : {}),
      ...(options.target ? { target: options.target } : {}),
    };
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
      queueMicrotask(() => {
        const reviewEl = typeof document !== "undefined" ? document.getElementById("app-review") : null;
        reviewEl?.scrollIntoView({ block: "nearest", behavior: "instant" });
        reviewEl?.focus({ preventScroll: true });
      });
    } catch (cause) {
      if (isCurrent()) {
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
          setNotice({ section, message: t("controlError.revisionAlreadyCurrent") });
        } else {
          const message = uninstallConnectionRefused ? t("app.uninstall.connectionUnavailable")
            : reviewTimedOut ? t("app.review.notStarted")
            : chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message;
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
    const shouldRestore = reviewHasOrLostFocus();
    setReview(undefined);
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
    if (active.purpose === "uninstall") {
      leaveRemovedApp();
      return;
    }
    setNotice({ section: active.section, message: t(DONE_MESSAGE[active.purpose]) });
    refreshAfterReview();
    restoreFocusAfterReview(active.section, shouldRestore);
  };

  const resumeConfigurationReview = () => {
    const saved = contextLatest();
    if (!saved?.configurationPlanResumable || context.loading || context.error) return;
    const id = saved.capsule.id;
    void startReview("settings", "apply", async (isCurrent) => {
      const { executeResumeConfigurationPlan } = await loadSecondaryActions();
      return await executeResumeConfigurationPlan({
        capsuleId: id,
        installConfigId: saved.capsule.installConfigId,
        authorityGuard: saved.authorityGuard,
        isCurrent,
      });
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
    readScope: () => reads.readOptions(capsuleId()),
    refetchApp,
    startReview,
    matchesUninstallReplacementRows: (view, replacements) => matchesUninstallReplacementRows(view, replacements),
    uninstallReviewScope,
    switchableUninstallReview,
    reservedRemovalControl,
    refreshUnconfirmedUninstallReview,
    openRunReview,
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
  const loadVersionPlanApi = async (): Promise<RetryPlanApi> => {
    const { defaultRetryPlanApi } = await loadSecondaryActions();
    return defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, undefined, revisionAttemptScope);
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
        t("app.incomplete.version"),
      );
    }
    const versionPlanApi = await loadVersionPlanApi();
    return (await versionPlanApi.planRevision(capsuleId(), ref, isCurrent))!;
  };
  const startUpdate = (ref?: string) =>
    void startReview("version", "update", (isCurrent) => createRevisionRun(ref, isCurrent), { target: "update" });
  const startRollback = (stateVersionId: string) =>
    void startReview("version", "apply", async (isCurrent) => {
      const planRollbackFromHistory = await loadPlanRollbackFromHistory();
      return extractRunId(await planRollbackFromHistory(stateVersionId, isCurrent, capsule()?.currentStateVersionId));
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
  const retry = (problem: CapsuleAppProblem | undefined) => {
    const runId = problem?.runId;
    const removal = problem?.runType === "destroy_plan" || problem?.runType === "destroy_apply";
    const purpose: ReviewPurpose = removal ? "uninstall" : applied() ? "apply" : "install";
    void startReview("attention", purpose, async (isCurrent) => {
      if (!runId) {
        if (!applied()) {
          const { planCapsule } = await loadRunsApi();
          if (!isCurrent()) return;
          return extractRunId(await planCapsule(capsuleId(), { isCurrent }));
        }
        const [installedCapsule, versionPlanApi] = await Promise.all([
          getCapsule(capsuleId(), { isCurrent }),
          loadVersionPlanApi(),
        ]);
        const installed = installedCapsule.currentStateVersionId;
        if (!isCurrent()) return;
        if (!installed) throw new Error(t("app.review.notStarted"));
        return extractRunId(await versionPlanApi.planRollback(installed, isCurrent));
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
        planRevision: (_capsuleId, ref, isCurrent) => createRevisionRun(ref, isCurrent),
      };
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
      const [{ previewRetryChange }, run] = await Promise.all([loadSecondaryActions(), getRun(runId)]);
      return previewRetryChange(run, inst);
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
        if (!attempt) {
          const { planCapsule } = await loadRunsApi();
          if (!isCurrent()) return;
          return extractRunId(await planCapsule(capsuleId(), { isCurrent }));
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
      async (isCurrent) => extractRunId(await planCapsule(capsuleId(), { isCurrent })),
      { target: "review_drift" },
    );
  const fixConnection = () => {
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
  const leaveRemovedApp = () => {
    const name = displayName();
    const sessionIsCurrent = currentSessionCheck();
    resetAppOwnershipCache();
    clearCaches();
    refreshNotificationsInBackground(sessionIsCurrent);
    navigate("/", {
      replace: true,
      ...(name
        ? { state: { takosumiHomeToast: t("app.uninstall.doneToast", { name }) } }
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
    (view.primaryAction === "cancel_uninstall" && busyDangerAction() === "cancel_uninstall") ||
    (view.primaryAction === "uninstall_now" && busyDangerAction() === "confirm_uninstall") ||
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

  const preloadReviewPanel = () => preloadOnline(AppReviewPanel.preload);
  const preloadVersionReviewIntent = () => {
    preloadOnline(AppVersionSection.preload);
    preloadOnline(AppReviewPanel.preload);
    preloadOnline(loadSecondaryActions);
  };
  const preloadUninstallIntent = () => {
    preloadOnline(AppDangerSection.preload);
    preloadOnline(AppReviewPanel.preload);
  };
  const preloadPrimaryIntent = (action: CapsuleAppAction) => {
    if (action === "review" || action === "continue_install" || action === "retry") {
      preloadReviewPanel();
      if (action === "continue_install" || action === "retry") {
        preloadOnline(loadSecondaryActions);
        preloadOnline(loadRunsApi);
      }
    } else if (action === "retry_screen") {
      preloadOnline(loadAppsManageApi);
    } else if (action === "uninstall_now" || action === "cancel_uninstall") {
      preloadUninstallIntent();
    }
  };
  const preloadAppPane = (section: AppPageSection) => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void appPanePreloads[section]?.().catch(() => {});
    if (section === "version" || section === "settings" || section === "connections") {
      preloadReviewPanel();
    }
    if (section === "version" || section === "history") {
      preloadOnline(loadSecondaryActions);
      preloadOnline(loadRunsApi);
    }
    if (section === "settings" || section === "connections" || section === "sharing" || section === "created") {
      preloadOnline(loadConnectionsApi);
    }
    if (section === "settings" || section === "connections" || section === "created" || section === "danger") {
      preloadOnline(loadAppsManageApi);
    }
    if (section === "danger") preloadUninstallIntent();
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
    onScheduleUninstall: () => void uninstall(),
    onReviewUninstallWithConnection: reviewUninstallWithConnection,
    loadingFallback: () => sectionLoading("danger"),
  };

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
                <Toast tone="error">
                  {t("app.refreshFailed")}
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    busy={retrying() || context.loading || appView.loading}
                    onClick={() => void retryAppReads()}
                  >
                    {t("common.retry")}
                  </Button>
                </Toast>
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
                          disabled={!primaryBusy(view()) && (uninstallActionBusy() || (reviewBusy() &&
                            !(view().primaryAction === "review" && switchableUninstallReview(view()))))}
                          onPointerEnter={() => preloadPrimaryIntent(view().primaryAction)}
                          onFocus={() => preloadPrimaryIntent(view().primaryAction)}
                          onTouchStart={() => preloadPrimaryIntent(view().primaryAction)}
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
                      onPointerEnter={preloadVersionReviewIntent}
                      onFocus={preloadVersionReviewIntent}
                      onTouchStart={preloadVersionReviewIntent}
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
                    {...(starting()?.section === "attention" && (starting()?.target === "review_drift" || starting()?.action)
                      ? { startingAction: starting()!.target === "review_drift" ? "review_drift" : starting()!.action! }
                      : {})}
                    uninstallBusy={uninstallActionBusy()}
                    busyDangerAction={busyDangerAction()}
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
                </ErrorBoundary>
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
                    {(() => {
                      const overviewUninstallBusy = () =>
                        busyDangerAction() === "confirm_uninstall" || starting()?.action === "uninstall_now";
                      const overviewUninstallBlocked = () =>
                        (uninstallActionBusy() && busyDangerAction() !== "confirm_uninstall") ||
                        (reviewBusy() && starting()?.action !== "uninstall_now") ||
                        Boolean(uninstallRecovery()) ||
                        Boolean(sectionError()?.uninstallPlanUnconfirmed) ||
                        (view().uninstall.mode !== "discard" && runMutationOutcomeUnknown(view().latestRun));
                      return (
                        <div class="ap-danger-zone">
                          <ul class="ap-menu-group">
                            <li>
                              <button
                                type="button"
                                class="ap-menu-row ap-menu-row-danger ap-menu-row-button"
                                data-testid="app-overview-uninstall"
                                disabled={overviewUninstallBlocked()}
                                aria-disabled={overviewUninstallBusy() || overviewUninstallBlocked() ? "true" : undefined}
                                aria-busy={overviewUninstallBusy() ? "true" : undefined}
                                onPointerEnter={preloadUninstallIntent}
                                onFocus={preloadUninstallIntent}
                                onTouchStart={preloadUninstallIntent}
                                onClick={() => {
                                  if (overviewUninstallBusy()) return;
                                  void confirmAndUninstall();
                                }}
                              >
                                <span class="ap-menu-icon" aria-hidden="true"><Trash2 size={19} /></span>
                                <span class="ap-menu-label">{t("app.uninstall.cta")}</span>
                              </button>
                            </li>
                          </ul>
                          <a
                            class="ap-danger-options-link"
                            href={appPaneHref("danger")}
                            onPointerEnter={preloadUninstallIntent}
                            onFocus={preloadUninstallIntent}
                            onTouchStart={preloadUninstallIntent}
                            onClick={(event) => openSectionLink(event, "danger")}
                            data-app-section-link="danger"
                          >
                            {t("app.uninstall.moreOptions")}
                          </a>
                        </div>
                      );
                    })()}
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
                  <Button variant="secondary" type="button" busy={role.loading} onClick={() => void refetchRole()}>{t("common.retry")}</Button>
                </Toast>
              </Show>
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
                  startingTarget={startingIn("version") ? starting()?.target : undefined}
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
                        onReview={create => startReview("version", "update", create, { restartable: false, target: "re_adoption" })}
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
            </div>
            </AppSectionVisibility.Provider>
          );
        }}
    </Show>
  );
}
