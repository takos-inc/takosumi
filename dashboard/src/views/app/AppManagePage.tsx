/**
 * The installed-app page (TASK-0115): lightweight Overview shell for `/apps/:id`.
 *
 * Healthy installed apps render synchronously from this entry chunk — header,
 * status pill, Open / shortcut actions, management rows, and gone/error states
 * — without pulling lazy management controllers or detail-pane helpers
 * (`AppManageWorkspace`, `app-page-details`, `capsule-uninstall`,
 * `app-attention-problems`, `run-errors`, `app-history-return`,
 * `uninstall-review-hold`). Non-Overview sections, attention/review/uninstall
 * workflows, and working-state polling mount lazily via `AppManageWorkspace`.
 */
import "./app-page.css";
import {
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
  untrack,
  type JSX,
} from "solid-js";
import { A, useLocation, useNavigate } from "@solidjs/router";
import {
  ChevronLeft, Clock3, FolderOpen, Link2, Plug, RefreshCw, Settings2, Smartphone, Trash2, Users,
} from "lucide-solid";
import AppFace from "../../components/AppFace.tsx";
import { managedAppIcon } from "../../lib/app-face.ts";
import LazySectionError from "../../components/LazySectionError.tsx";
import { Badge, Button, EmptyState, Skeleton, Toast, type Tone } from "../../components/ui/index.ts";
import {
  type Capsule,
  type CapsuleAppAction,
  type CapsuleAppView,
  ControlApiError,
} from "../../lib/control-api-core.ts";
import { friendlyError } from "../../lib/error-copy-core.ts";
import { createLastGoodValue } from "../../lib/resource-read.ts";
import { routeModule } from "../../lib/route-module.ts";
import { OfflineRouteError } from "../../lib/offline.ts";
import type { AppManagementReads } from "./app-management-reads.ts";
import type { PaneLoaders } from "./app-pane-loading.tsx";
import { removalPending } from "../../lib/app-screens.ts";
import { capsuleDisplayName } from "../../lib/capsules-ui.ts";
import { readableAppTitle } from "../../lib/workspace-labels.ts";
import {
  appInstalledRef,
  appPrimaryActionLabel,
  appOperationFailed,
  appStateSentence,
  appVersionChangeBusy,
  appViewIncomplete,
  openableScreens,
  versionLabel,
} from "../../lib/app-page.ts";
import {
  APP_PAGE_SECTIONS,
  appPageHref,
  type AppPageSection,
} from "../../lib/app-url.ts";
import { ensurePageMessages, locale, setDocumentTitle, t, type Locale, type MessageKey } from "../../i18n/index.ts";
import { AppManagementRow, AppSection, AppSectionVisibility, OpenAppButton } from "./app-ui.tsx";
import { currentOpenPlatform, rememberedOpenChoice } from "../../lib/open-choice-state.ts";
import { phoneClient } from "../../lib/open-routing.ts";
import { appPrimaryAllowed, appRemovalStateIssue, resolveAppRole } from "../../lib/app-access.ts";
import { HOME_RETURN_FOCUS, matchingHomeApp, useTabBrowse } from "../../lib/tab-browse.ts";
import { nativeHomeShortcutHref } from "../../lib/app-launch.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import type { AppWorkspaceHandle, AppWorkspacePanes } from "./AppManageWorkspace.tsx";

const loadManageMessages = () => ensurePageMessages("app-manage");
const loadConnectionsMessages = async (): Promise<void> => {
  await Promise.all([ensurePageMessages("app-manage"), ensurePageMessages("connections")]);
};
const loadHistoryMessages = async (): Promise<void> => {
  await Promise.all([ensurePageMessages("app-manage"), ensurePageMessages("run-review")]);
};
const loadPhoneMessages = () => ensurePageMessages("app-phone");
const loadWorkspace = routeModule(() => import("./AppManageWorkspace.tsx"), loadManageMessages);
const loadDangerBundle = routeModule(() => import("./AppDangerSection.tsx"), loadManageMessages);
const loadCreatedSection = routeModule(() => import("./AppCreatedSection.tsx"), loadManageMessages);

const AppManageWorkspace = lazy(loadWorkspace);
const AppSettingsSection = lazy(routeModule(() => import("./AppSettingsSection.tsx"), loadConnectionsMessages));
const AppVersionSection = lazy(routeModule(() => import("./AppVersionSection.tsx"), loadConnectionsMessages));
const AppReAdoptionInputs = lazy(routeModule(() => import("./AppReAdoptionInputs.tsx"), loadConnectionsMessages));
const AppCreatedSection = lazy(loadCreatedSection);
const AppHistorySection = lazy(routeModule(() => import("./AppHistorySection.tsx"), loadHistoryMessages));
const AppLinkedSection = lazy(routeModule(() => import("./AppLinkedSection.tsx"), loadManageMessages));
const AppPhoneSection = lazy(routeModule(() => import("./AppPhoneSection.tsx"), loadPhoneMessages));
const AppSharingSection = lazy(routeModule(() => import("./AppSharingSection.tsx"), loadConnectionsMessages));
const AppDangerSection = lazy(loadDangerBundle);

function preloadOnline(load: () => Promise<unknown>): void {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void load().catch(() => {});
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

const workspacePanes: AppWorkspacePanes = {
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
};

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

/**
 * True when the app's view needs the lazy management workspace (attention,
 * in-progress work, problems, scheduled uninstall, pending review/revision,
 * display-recovery read, or non-Overview primary actions). Healthy installed
 * and clean uninstalled Overviews stay `false`.
 */
export function needsWorkspaceForView(
  view: CapsuleAppView | undefined,
  lang: Locale = locale(),
): boolean {
  if (!view) return false;
  if (view.state !== "installed" && view.state !== "uninstalled") return true;
  if (view.state === "installed" && !view.applied) return true;
  if (view.problems.length > 0) return true;
  if (view.uninstall.scheduled) return true;
  if (
    view.progress.review ||
    view.progress.run ||
    view.progress.revisionPreparing ||
    view.progress.revisionPlanId ||
    view.progress.installPlanAwaitingInput
  ) {
    return true;
  }
  if (appViewIncomplete(view, "screen_problems")) return true;
  if (
    appViewIncomplete(view, "display") &&
    (!view.displayName?.[lang] || !(view.screens[0]?.icon ?? view.iconUrl))
  ) {
    return true;
  }
  if (appRemovalStateIssue(view)) return true;
  const action = view.primaryAction;
  if (
    action !== "open" &&
    action !== "reinstall" &&
    action !== "none" &&
    !(action === "view_resources" && view.applied && view.state !== "uninstalled")
  ) {
    return true;
  }
  return false;
}

/** True only for a genuine "this app does not exist" answer. */
function isCapsuleNotFound(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 404 || error.code === "not_found")
  );
}

/** True when the server explicitly refused management access to this app. */
function isAppAccessDenied(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    error.code === "app_access_denied"
  );
}

type PendingOverviewActionInput =
  | { readonly kind: "primary"; readonly view: CapsuleAppView; readonly triggerEl?: HTMLElement }
  | { readonly kind: "update"; readonly triggerEl?: HTMLElement }
  | { readonly kind: "confirm_uninstall"; readonly triggerEl?: HTMLElement };

type PendingOverviewAction = PendingOverviewActionInput & {
  readonly sessionIsCurrent: () => boolean;
};

const INITIAL_SECTION_SETTLE_CAP_MS = 3_000;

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
  // On a deep link or explicit intent, load workspace + selected pane in
  // parallel with the app reads. Healthy Overview fetches neither.
  const hasOpenChooser = props.openChooser?.interfaceId !== undefined || props.openChooser?.missing === true;
  if (props.section || props.initialAction === "uninstall" || hasOpenChooser) {
    preloadOnline(loadWorkspace);
  }
  if (props.section) {
    const loadPane = appPanePreloads[props.section];
    if (loadPane) preloadOnline(loadPane);
  }
  if (props.initialAction === "uninstall") preloadOnline(AppDangerSection.preload);
  if (hasOpenChooser) preloadOnline(AppPhoneSection.preload);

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
  let pageDisposed = false;
  onCleanup(() => { pageDisposed = true; });
  const handleRetryInitialLoad = (button: HTMLButtonElement) => {
    if (retrying() || pageDisposed) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(retryAppReads()).finally(() => {
      if (!hadFocus || pageDisposed || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (pageDisposed || button.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target =
          document.getElementById("ap-app-title") ??
          document.querySelector<HTMLElement>('[data-testid="app-home-back"]');
        target?.focus({ preventScroll: true });
      });
    });
  };
  // Only the Capsule record can establish that the app is missing. A missing
  // App projection can also indicate an unavailable endpoint.
  const notFound = () => !contextLatest() && isCapsuleNotFound(context.error);
  createEffect(() => {
    if (loadError()) setDocumentTitle(notFound() ? t("app.notFound") : t("app.loadFailedTitle"));
  });
  createEffect(() => {
    const view = app();
    if (!view) return;
    if (needsWorkspaceForView(view)) {
      preloadOnline(loadWorkspace);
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
                  message={
                    isAppAccessDenied(error())
                      ? t("app.accessDenied")
                      : friendlyError(error(), t).message
                  }
                  action={
                    <Button
                      variant="secondary"
                      type="button"
                      busy={retrying()}
                      onClick={(event) => handleRetryInitialLoad(event.currentTarget)}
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
  const { context, contextLatest, appView, app, refetchApp, retrying, retryAppReads } = reads;
  const navigate = useNavigate();
  const location = useLocation();
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const ownsPage = () => !disposed && (props.routeIsCurrent?.() ?? true);
  const capsuleId = () => props.capsuleId;
  const activeSection = () => props.section;
  const [hasSettingsDraft, setHasSettingsDraft] = createSignal(false);
  const [sharingAvailable, setSharingAvailable] = createSignal<boolean>();
  const [workspace, setWorkspace] = createSignal<AppWorkspaceHandle>();
  const [workspaceLoadFailed, setWorkspaceLoadFailed] = createSignal(false);
  const [workspaceRetryKey, setWorkspaceRetryKey] = createSignal(1);
  const [pendingAction, setPendingAction] = createSignal<PendingOverviewAction>();
  let pendingOverviewRetryFocus: { readonly triggerEl?: HTMLElement } | undefined;
  const initialHashSection = untrack(activeSection);
  const [initialSectionSettled, setInitialSectionSettled] = createSignal(
    initialHashSection === undefined,
  );
  const [workspaceActivated, setWorkspaceActivated] = createSignal(
    Boolean(
      props.section ||
      props.initialAction === "uninstall" ||
      props.openChooser?.interfaceId !== undefined ||
      props.openChooser?.missing ||
      needsWorkspaceForView(app()),
    ),
  );
  const activeTriggerElement = (): HTMLElement | undefined => {
    if (typeof document === "undefined") return undefined;
    const active = document.activeElement;
    return active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
      ? active
      : undefined;
  };
  const restoreOverviewActionFocus = (triggerEl?: HTMLElement) => {
    queueMicrotask(() => {
      if (disposed || !ownsPage() || typeof document === "undefined") return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const target =
        triggerEl &&
        triggerEl !== document.body &&
        triggerEl !== document.documentElement &&
        triggerEl.isConnected &&
        !triggerEl.hasAttribute("disabled") &&
        !triggerEl.closest("[hidden]")
          ? triggerEl
          : document.getElementById("ap-app-title");
      target?.focus({ preventScroll: true });
    });
  };
  let refreshRetryFocused = false;
  createEffect(
    on(
      () => Boolean(context.error || appView.error),
      (hasError, hadError) => {
        if (hadError && !hasError && refreshRetryFocused) {
          refreshRetryFocused = false;
          queueMicrotask(() => {
            if (disposed || typeof document === "undefined") return;
            const active = document.activeElement;
            if (active && active !== document.body && active !== document.documentElement) return;
            document.getElementById("ap-app-title")?.focus({ preventScroll: true });
          });
        }
      },
    ),
  );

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

  const destroyed = () => app()?.state === "uninstalled";
  const applied = () => app()?.applied === true;
  const managed = () => applied() && !destroyed();
  const currentRef = () => appInstalledRef(app(), capsule());
  const revisionReady = () => {
    const ref = currentRef();
    return managed() && typeof ref === "string" && ref.trim().length > 0;
  };
  const versionChangeBusy = appVersionChangeBusy;
  const updateAvailable = (view: CapsuleAppView) =>
    managed() && revisionReady() && (view.version.updateAvailable || view.version.stale) &&
    view.state === "installed" && !versionChangeBusy(view);
  const canShowUninstallAction = (view: CapsuleAppView | undefined = app()) =>
    Boolean(
      view &&
        !destroyed() &&
        isOwner() &&
        !view.uninstall.scheduled &&
        view.state !== "uninstalling" &&
        view.state !== "uninstall_scheduled",
    );
  const installConfigValue = () => workspace()?.installConfigValue();
  const displayName = () => {
    const view = app();
    return view?.displayName?.[locale()] ??
      // A complete view without a title means the app goes by its own name.
      (view && !appViewIncomplete(view, "display") ? view.name : undefined) ??
      capsuleDisplayName(installConfigValue(), locale()) ??
      capsule()?.name ?? "";
  };

  createEffect(() => {
    const inst = capsule();
    if (inst) setDocumentTitle(displayName() || inst.name);
  });

  createEffect(() => {
    const inst = capsule();
    if (inst) props.onCapsule?.(inst);
  });

  let initialSectionCapTimer: ReturnType<typeof setTimeout> | undefined;
  const clearInitialSectionCap = () => {
    if (initialSectionCapTimer !== undefined) {
      clearTimeout(initialSectionCapTimer);
      initialSectionCapTimer = undefined;
    }
  };
  if (initialHashSection !== undefined) {
    initialSectionCapTimer = setTimeout(() => {
      initialSectionCapTimer = undefined;
      if (!disposed) setInitialSectionSettled(true);
    }, INITIAL_SECTION_SETTLE_CAP_MS);
    onCleanup(clearInitialSectionCap);
  }
  createEffect(() => {
    if (initialSectionSettled()) {
      clearInitialSectionCap();
      return;
    }
    if (
      activeSection() !== initialHashSection ||
      workspaceLoadFailed() ||
      (destroyed() && initialHashSection !== "history")
    ) {
      clearInitialSectionCap();
      setInitialSectionSettled(true);
    }
  });
  const initialRoutePending = () =>
    !initialSectionSettled() && activeSection() === initialHashSection;

  // Activate the lazy workspace as soon as a section, intent, or non-healthy
  // app view requires it. Once loaded, it stays mounted across Overview <-> pane
  // navigation so drafts and active reviews persist.
  createEffect(() => {
    if (workspaceActivated()) return;
    if (
      activeSection() !== undefined ||
      props.initialAction === "uninstall" ||
      props.openChooser?.interfaceId !== undefined ||
      props.openChooser?.missing ||
      needsWorkspaceForView(app())
    ) {
      setWorkspaceActivated(true);
    }
  });
  // The Overview owns its rows even when the first pane was opened
  // offline and the management workspace never mounted.
  createEffect(on([activeSection, capsuleId], ([section, id], previous) => {
    const from = previous?.[0];
    if (section || !from || previous?.[1] !== id || typeof document === "undefined") return;
    const current = () => ownsPage() && capsuleId() === id && !activeSection();
    let secondFrame = 0;
    const frame = requestAnimationFrame(() => {
      if (!current()) return;
      const row = document.querySelector<HTMLElement>(`[data-app-section-link="${from}"]`) ??
        document.getElementById("ap-app-title");
      const disclosure = row?.closest<HTMLDetailsElement>("details");
      if (disclosure && !disclosure.open) {
        disclosure.open = true;
        secondFrame = requestAnimationFrame(() => {
          if (current() && row?.isConnected) row.focus();
        });
      } else {
        row?.focus();
      }
    });
    onCleanup(() => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(secondFrame);
    });
  }));

  // Returning to a healthy Overview after an offline/failed workspace load
  // clears the failed boundary so the next pane click retries cleanly.
  // Selecting any management section (or chooser) after reconnecting recovers
  // automatically instead of staying stranded on a stale LazySectionError.
  createEffect(
    on(activeSection, (section, prev) => {
      if (!workspaceLoadFailed() || workspace()) return;
      if (section !== prev) {
        pendingOverviewRetryFocus = undefined;
        setPendingAction(undefined);
      }
      if (!section && prev !== undefined && !needsWorkspaceForView(app())) {
        setWorkspaceLoadFailed(false);
        setWorkspaceActivated(false);
        return;
      }
      if (
        section !== undefined &&
        section !== prev &&
        (typeof navigator === "undefined" || navigator.onLine !== false)
      ) {
        setWorkspaceLoadFailed(false);
        setWorkspaceRetryKey((key) => key + 1);
        setWorkspaceActivated(true);
      }
    }),
  );
  createEffect(
    on(
      () => [capsuleId(), props.accountId, props.principalId] as const,
      () => {
        pendingOverviewRetryFocus = undefined;
        setPendingAction(undefined);
      },
      { defer: true },
    ),
  );
  createEffect(() => {
    const ws = workspace();
    const pending = pendingAction();
    if (!ws) return;
    if (!pending) {
      const retryFocus = pendingOverviewRetryFocus;
      if (retryFocus) {
        pendingOverviewRetryFocus = undefined;
        if (!activeSection()) restoreOverviewActionFocus(retryFocus.triggerEl);
      }
      return;
    }
    pendingOverviewRetryFocus = undefined;
    setPendingAction(undefined);
    const onOverview = !activeSection();
    untrack(() => {
      let executed = false;
      try {
        const current = app();
        if (!ownsPage() || !pending.sessionIsCurrent() || !current) return;
        if (pending.kind === "confirm_uninstall") {
          if (!canShowUninstallAction(current)) return;
          if (
            typeof document !== "undefined" &&
            pending.triggerEl &&
            pending.triggerEl !== document.body &&
            pending.triggerEl !== document.documentElement &&
            pending.triggerEl.isConnected &&
            !pending.triggerEl.hasAttribute("disabled") &&
            (document.activeElement === null ||
              document.activeElement === document.body ||
              document.activeElement === document.documentElement)
          ) {
            pending.triggerEl.focus({ preventScroll: true });
          }
          executed = true;
          void ws.confirmAndUninstall().finally(() => {
            if (onOverview && !activeSection()) {
              restoreOverviewActionFocus(pending.triggerEl);
            }
          });
        } else if (pending.kind === "update") {
          if (!updateAvailable(current)) return;
          executed = true;
          ws.startUpdate();
          if (onOverview && !activeSection()) {
            restoreOverviewActionFocus(pending.triggerEl);
          }
        } else if (pending.kind === "primary") {
          if (current.capsuleId !== pending.view.capsuleId || current.primaryAction !== pending.view.primaryAction) {
            return;
          }
          executed = true;
          ws.runPrimary(current);
          if (onOverview && !activeSection()) {
            restoreOverviewActionFocus(pending.triggerEl);
          }
        }
      } finally {
        if (!executed && onOverview && !activeSection()) {
          restoreOverviewActionFocus(pending.triggerEl);
        }
      }
    });
  });

  const dispatchWorkspaceAction = (action: PendingOverviewActionInput) => {
    if (!ownsPage()) return;
    const sessionIsCurrent = currentSessionCheck();
    setPendingAction({ ...action, sessionIsCurrent });
    if (workspaceLoadFailed() && !workspace()) {
      setWorkspaceLoadFailed(false);
      setWorkspaceRetryKey((key) => key + 1);
      setWorkspaceActivated(true);
      return;
    }
    setWorkspaceActivated(true);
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

  // --- header & overview helpers -------------------------------------------------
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
    } else if (
      workspaceLoadFailed() &&
      !workspace() &&
      (typeof navigator === "undefined" || navigator.onLine !== false)
    ) {
      setWorkspaceLoadFailed(false);
      setWorkspaceRetryKey((key) => key + 1);
      setWorkspaceActivated(true);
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
    const name = view.displayName?.[locale()] ?? readableAppTitle(view.name, view.capsuleId);
    return reinstallHref({
      repositoryUrl: source.url,
      ref: source.commit,
      sourcePath: source.sourcePath,
      path: source.modulePath,
      ...(name ? { name } : {}),
    });
  };
  const face = createMemo(() =>
    managedAppIcon(screens(), app()?.iconUrl ?? installConfigValue()?.store?.iconUrl));
  /** Open as a secondary action: screens listed, primary is something else. */
  const secondaryScreens = (view: CapsuleAppView) =>
    view.primaryAction !== "open" && screens().length > 0 &&
    view.state !== "uninstalling" && view.state !== "uninstalled" &&
    !(view.state === "needs_attention" && removalPending(view));

  const sectionVisible = (id: string): boolean => {
    const ws = workspace();
    if (ws) return ws.sectionVisible(id);
    if (id === "app-gone") return true;
    const selected = activeSection();
    if (id === "attention") return !selected || selected === id || selected === "danger";
    return selected === id;
  };

  // --- workspace action bridges & online-guarded preloads ------------------------
  const review = () => workspace()?.review();
  const reviewBusy = () =>
    Boolean(
      workspace()?.reviewBusy() ||
        (!workspaceLoadFailed() &&
          (pendingAction()?.kind === "update" ||
            pendingAction()?.kind === "primary")),
    );
  const uninstallActionBusy = () =>
    Boolean(
      workspace()?.uninstallActionBusy() ||
        (!workspaceLoadFailed() && pendingAction()?.kind === "confirm_uninstall"),
    );
  const startingIn = (section: "attention" | "version" | "settings") =>
    Boolean(
      workspace()?.startingIn(section) ||
        (!workspaceLoadFailed() && section === "version" && pendingAction()?.kind === "update"),
    );
  const primaryOpenInPlace = (view: CapsuleAppView) => {
    const ws = workspace();
    if (ws) return ws.primaryOpenInPlace(view);
    if (view.primaryAction === "view_resources" && managed()) return true;
    if ((view.primaryAction === "fix_connection" || view.primaryAction === "retry") && workspaceActivated()) {
      return true;
    }
    return false;
  };
  const primaryBusy = (view: CapsuleAppView) =>
    Boolean(workspace()?.primaryBusy(view) || (!workspaceLoadFailed() && pendingAction()?.kind === "primary"));
  const primaryLabel = (view: CapsuleAppView): MessageKey | undefined => {
    const ws = workspace();
    return ws ? ws.primaryLabel(view) : appPrimaryActionLabel(view.primaryAction);
  };
  const overviewUninstallBusy = () =>
    Boolean(
      workspace()?.overviewUninstallBusy() ||
        (!workspaceLoadFailed() && pendingAction()?.kind === "confirm_uninstall"),
    );
  const overviewUninstallBlocked = (view: CapsuleAppView) => {
    const ws = workspace();
    if (ws) return ws.overviewUninstallBlocked(view);
    return (!workspaceLoadFailed() && pendingAction() !== undefined && pendingAction()?.kind !== "confirm_uninstall") ||
      Boolean(appRemovalStateIssue(view));
  };

  const runPrimary = (view: CapsuleAppView, triggerEl?: HTMLElement) => {
    const ws = workspace();
    if (ws) {
      ws.runPrimary(view);
      return;
    }
    dispatchWorkspaceAction({ kind: "primary", view, triggerEl: triggerEl ?? activeTriggerElement() });
  };
  const startUpdate = (triggerEl?: HTMLElement) => {
    const ws = workspace();
    if (ws) {
      ws.startUpdate();
      return;
    }
    dispatchWorkspaceAction({ kind: "update", triggerEl: triggerEl ?? activeTriggerElement() });
  };
  const confirmAndUninstall = (triggerEl?: HTMLElement) => {
    if (overviewUninstallBusy() || !ownsPage()) return;
    const ws = workspace();
    if (ws) {
      void ws.confirmAndUninstall();
      return;
    }
    dispatchWorkspaceAction({ kind: "confirm_uninstall", triggerEl: triggerEl ?? activeTriggerElement() });
  };

  const preloadVersionReviewIntent = () => {
    preloadOnline(loadWorkspace);
    preloadOnline(AppVersionSection.preload);
  };
  const preloadUninstallIntent = () => {
    preloadOnline(loadWorkspace);
    preloadOnline(AppDangerSection.preload);
  };
  const preloadPrimaryIntent = (action: CapsuleAppAction) => {
    preloadOnline(loadWorkspace);
    if (action === "uninstall_now" || action === "cancel_uninstall") {
      preloadOnline(AppDangerSection.preload);
    }
  };
  const preloadAppPane = (section: AppPageSection) => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    preloadOnline(loadWorkspace);
    const loadPane = appPanePreloads[section];
    if (loadPane) preloadOnline(loadPane);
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

  const installedWithoutScreens = (view: CapsuleAppView) =>
    view.state === "installed" && managed() && appRole() === "owner" &&
    !appViewIncomplete(view, "screens") && view.primaryAction === "view_resources" && view.screens.length === 0;

  const appStatusPill = (view: CapsuleAppView): { readonly label: MessageKey; readonly tone: Tone } | undefined => {
    // The app may be installed while its newest change is not. Name that change
    // first, so the header never reads as if the operation had succeeded.
    if ((view.state === "installed" || view.state === "uninstalling") && view.progress.review && !view.progress.run) {
      return { label: "app.status.reviewWaiting", tone: "warn" };
    }
    switch (view.state) {
      case "installed":
        if (appOperationFailed(view)) return { label: "apps.state.needsAttention", tone: "warn" };
        return updateAvailable(view)
          ? { label: "apps.state.updateAvailable", tone: "info" }
          : { label: "app.status.ready", tone: installedWithoutScreens(view) ? "muted" : "ok" };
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
        const view = () => loaded().view;
        const attentionResolved = () => workspace()?.attentionResolved(view()) === true;
        const statusPill = () => attentionResolved() ? undefined : appStatusPill(view());
        const sourceModulePath = () => {
          if (!isOwner() || !installedWithoutScreens(view()) || appViewIncomplete(view(), "version") || updateAvailable(view())) return;
          const path = view().configuredModulePath;
          return typeof path === "string" && path !== "." && isCanonicalRepoDirPath(path) ? path : undefined;
        };
        const showAppSettingsGroup = () =>
          managed() ||
          (!destroyed() && appRole() !== undefined && sharingAvailable() !== false) ||
          (!destroyed() && (view().primaryAction === "open" || secondaryScreens(view())) && Boolean(chooserScreen()));
        const runningUninstallRunId = () => {
          const current = view();
          const run = current.progress.run;
          return isOwner() && !review() && current.state === "uninstalling" &&
            current.primaryAction === "none" &&
            (run?.type === "destroy_apply" || (run?.type === "destroy_plan" && !current.uninstall.scheduled))
            ? run.id : undefined;
        };
        return (
          <AppSectionVisibility.Provider value={sectionVisible}>
            <div
              class="ap-page"
              data-testid="app-page"
              data-route-pending={initialRoutePending() ? "" : undefined}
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
                    onFocus={() => { refreshRetryFocused = true; }}
                    onBlur={(event) => {
                      if (event.relatedTarget) refreshRetryFocused = false;
                    }}
                    onClick={() => void retryAppReads()}
                  >
                    {t("common.retry")}
                  </Button>
                </Toast>
              </Show>
              <header class="ap-header" data-testid="app-header">
                <AppFace
                  name={displayName()}
                  iconUrl={face().imageSrc}
                  emoji={face().emoji}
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
                          <span class="ap-header-status" data-testid="app-status-pill">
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
                  <Show when={sourceModulePath()}>
                    {(path) => <p class="ap-muted ap-source-path" data-testid="app-source-module">{t("app.source.modulePath", { path: path() })}</p>}
                  </Show>
                  <Show when={!attentionResolved() && (view().state !== "installed" || view().primaryAction !== "open") &&
                    statusPill()?.label !== "apps.state.needsAttention" &&
                    !(view().state === "installed" && view().progress.review) &&
                    appStateSentence(view()) !== "app.state.sentence.ready"}>
                    <p class="ap-state" data-testid="app-state-sentence">{t(appStateSentence(view()))}</p>
                  </Show>
                  <Show when={appViewIncomplete(view(), "screens")}>
                    <p class="ap-muted" role="alert" data-incomplete="screens">{t("app.incomplete.screens")}</p>
                  </Show>
                  <Show when={appViewIncomplete(view(), "identity")}>
                    <p class="ap-muted" role="status" data-incomplete="identity">{t("app.incomplete.identity")}</p>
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
                    <Match when={!primaryOpenInPlace(view()) && appPrimaryAllowed(appRole(), view()) && primaryLabel(view())}>
                      {(label) => (
                        <Button
                          variant={view().primaryAction === "uninstall_now" ? "danger" : "primary"}
                          type="button"
                          busy={primaryBusy(view())}
                          disabled={!primaryBusy(view()) && (uninstallActionBusy() || (reviewBusy() &&
                            !(view().primaryAction === "review" && workspace()?.switchableUninstallReview(view()))))}
                          onPointerEnter={() => preloadPrimaryIntent(view().primaryAction)}
                          onFocus={() => preloadPrimaryIntent(view().primaryAction)}
                          onTouchStart={() => preloadPrimaryIntent(view().primaryAction)}
                          onClick={(event) => runPrimary(view(), event.currentTarget)}
                        >
                          {t(label())}
                        </Button>
                      )}
                    </Match>
                  </Switch>
                  {/* The version section has this action itself. */}
                  <Show when={activeSection() !== "version" && updateAvailable(view()) && (!reviewBusy() || startingIn("version"))}>
                    <Button
                      variant="secondary"
                      type="button"
                      data-testid="app-header-update"
                      icon={<RefreshCw size={16} />}
                      busy={startingIn("version")}
                      disabled={(reviewBusy() && !startingIn("version")) || uninstallActionBusy()}
                      onPointerEnter={preloadVersionReviewIntent}
                      onFocus={preloadVersionReviewIntent}
                      onTouchStart={preloadVersionReviewIntent}
                      onClick={(event) => {
                        if (uninstallActionBusy()) return;
                        const triggerEl = event.currentTarget;
                        openSection("version");
                        startUpdate(triggerEl);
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

              <Show when={props.justInstalled && managed() && !activeSection() && view().primaryAction !== "open"}>
                <p class="ap-notice" role="status">{t("app.installedNotice")}</p>
              </Show>

              <Show when={workspace()}>
                {(ws) => ws().renderTop()}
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
                  <Show when={canShowUninstallAction(view())}>
                    <div class="ap-danger-zone">
                      <ul class="ap-menu-group">
                        <li>
                          <button
                            type="button"
                            class="ap-menu-row ap-menu-row-danger ap-menu-row-button"
                            data-testid="app-overview-uninstall"
                            disabled={overviewUninstallBlocked(view())}
                            aria-disabled={overviewUninstallBusy() || overviewUninstallBlocked(view()) ? "true" : undefined}
                            aria-busy={overviewUninstallBusy() ? "true" : undefined}
                            onPointerEnter={preloadUninstallIntent}
                            onFocus={preloadUninstallIntent}
                            onTouchStart={preloadUninstallIntent}
                            onClick={(event) => {
                              if (overviewUninstallBusy()) return;
                              confirmAndUninstall(event.currentTarget);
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

              <Show when={workspaceActivated() ? workspaceRetryKey() : undefined} keyed>
                <ErrorBoundary
                  fallback={(error, retry) => {
                    setWorkspaceLoadFailed(true);
                    return (
                      <LazySectionError
                        error={error}
                        retry={() => {
                          if (!ownsPage()) return;
                          if (!activeSection()) {
                            pendingOverviewRetryFocus = { triggerEl: pendingAction()?.triggerEl };
                          }
                          setWorkspaceLoadFailed(false);
                          retry();
                        }}
                        testId={activeSection() && error instanceof OfflineRouteError
                          ? "app-pane-interrupted"
                          : "app-lazy-panel-error"}
                        logLabel="[dashboard] App workspace render error"
                        hasDraft={hasSettingsDraft}
                        current={ownsPage}
                        onClose={!activeSection() && !needsWorkspaceForView(view()) ? () => {
                          const triggerEl = pendingAction()?.triggerEl;
                          pendingOverviewRetryFocus = undefined;
                          setPendingAction(undefined);
                          setWorkspaceLoadFailed(false);
                          setWorkspaceActivated(false);
                          restoreOverviewActionFocus(triggerEl);
                        } : undefined}
                        closeLabel={t("common.cancel")}
                      />
                    );
                  }}
                >
                  <Suspense fallback={activeSection() ? sectionLoading(activeSection()) : undefined}>
                    <AppManageWorkspace
                      capsuleId={capsuleId()}
                      routeIsCurrent={props.routeIsCurrent}
                      principalId={props.principalId}
                      accountId={props.accountId}
                      section={activeSection()}
                      initialHashSection={initialHashSection}
                      onInitialSectionSettled={() => setInitialSectionSettled(true)}
                      initialAction={props.initialAction}
                      reads={reads}
                      panes={workspacePanes}
                      capsule={capsule}
                      authorityGuard={authorityGuard}
                      workspaceId={workspaceId}
                      appRole={appRole}
                      isOwner={isOwner}
                      roleLoading={() => role.loading}
                      refetchRole={refetchRole}
                      destroyed={destroyed}
                      applied={applied}
                      managed={managed}
                      displayName={displayName}
                      secondaryScreens={secondaryScreens}
                      chooserScreen={chooserScreen}
                      missingScreenId={missingScreenId}
                      hasSettingsDraft={hasSettingsDraft}
                      setHasSettingsDraft={setHasSettingsDraft}
                      setSharingAvailable={setSharingAvailable}
                      appPaneHref={appPaneHref}
                      openSection={openSection}
                      isPlainClick={isPlainClick}
                      backToOverview={backToOverview}
                      sectionLoading={sectionLoading}
                      onReady={setWorkspace}
                    />
                  </Suspense>
                </ErrorBoundary>
              </Show>
            </div>
          </AppSectionVisibility.Provider>
        );
      }}
    </Show>
  );
}
