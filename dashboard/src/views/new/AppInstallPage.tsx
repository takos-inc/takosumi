/** One selected app. Validate the one-shot Store handoff after the chunk
 * and messages load, against the current account, URL and exact source. */
import { storeCandidate, storeRelease } from "./store-candidate.ts";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  ErrorBoundary,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
} from "solid-js";
import { A, useLocation, useNavigate } from "@solidjs/router";
import { Portal } from "solid-js/web";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ExternalLink,
} from "lucide-solid";
import { matchingInstalledApps, normalizeInstallConfigSourceUrl, repositoryExampleTitle, type InstalledAppSummary } from "takosumi-contract";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { WORKSPACE_BILLING_ROUTE } from "../../lib/billing-return-url.ts";
import { installBillingReturnCandidate, saveInstallBillingReturn } from "../../lib/install-billing-return.ts";
import { hasPlatformExtensionCapability } from "../../lib/runtime-capabilities.ts";
import AppFace from "../../components/AppFace.tsx";
import {
  activityReturn,
  CHOOSE_STORE_CONFIGURATION_PARAM,
  hasGitInstallEntry,
  installAttemptId,
  withInstallAttempt,
  withoutInstallContext,
} from "./install-attempt-url.ts";
import { repositoryLabel, versionLabel, versionSummaryLabel } from "./install-labels.ts";
import {
  InstallAttemptRunner,
  type InstallRunnerHandle,
  type InstallStartCandidate,
  type InstallStartOptions,
  type InstallStartRequest,
} from "./install-runner.ts";
import { onListInteraction, restoreListFocus } from "../../lib/list-return.ts";
import { pendingInstallChoices } from "../../lib/install-activity-link.ts";
import { readableAppTitle } from "../../lib/workspace-labels.ts";
import { appMonogramTone } from "../../lib/app-face.ts";
import {
  Button,
  FormField,
  Input,
  Select,
  Spinner,
} from "../../components/ui/index.ts";
import { locale, setDocumentTitle, t } from "../../i18n/index.ts";
import {
  type createInstallActivityFeed, installActivityLabel, installActivityMatchesSource,
} from "../../lib/install-activity-feed.ts";
import { openRouteAnchor } from "../../lib/app-launch-link.ts";
import { capsuleNameFromUrl, GIT_INSTALL_ENTRY, parseInstallPrefill, validStoreReturn } from "../../lib/install-link.ts";
import { installReturnPathFromPrefill, providerConnectionsHrefForInstallReturn } from "../../lib/install-return-context.ts";
import {
  appendAppHandoff,
  appHandoffFromSearch,
  appHandoffProductLabel,
  createAppHandoffConnectHref,
} from "../../lib/app-handoff.ts";
import type { TcsListing } from "../../lib/tcs-client.ts";
import { splitTcsListingId, tcsListingIdentity } from "../../lib/tcs-listing-identity.ts";
import { appPageHref } from "../../lib/app-url.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../lib/chunk-reload.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { createRunnerPreference } from "../../lib/runner-preference.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { failedRouteModule } from "../../lib/route-module.ts";
import { currentCustomerRunnerConsent, runnerSelectionMatches } from "./install-destination.ts";
import { ExecutionRecovery } from "./ExecutionRecovery.tsx";
import { installExecutionDecision, type InstallExecutionDecision } from "./install-destination.ts";
import type { InstallRunnerSettings } from "../../lib/control-api-install-profiles.ts";
import { InstallScreen } from "./install-screen.ts";
import { ensureStoreMeta, ensureTcsDetail, peekStoreMeta } from "./install-store-loaders.ts";
import { useTabBrowse } from "../../lib/tab-browse.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import InstallProgressCard, { HomeLinkInInstallHeader } from "./InstallProgressCard.tsx";
import {
  activityPresentation,
  cameFromGitForm,
  copyGitDraft,
  installHistoryState,
  useActivityVisit,
  useInstallHistoryDraft,
} from "./install-draft-history.ts";
import {
  clearLegacyStoreInstallReceipts,
  installPageIdentity,
  relatedStoreInstalls,
  storeBase,
  storeHandoff,
  type StoreInstalledProjectionHandoff,
  useInstalledAppsSource,
  useInstalledAppTargets,
} from "./install-route.ts";
import "./install-browse.css";
import "./install-app-chrome.css";
import "./install-view.css";

function guardImeEnter(event: KeyboardEvent) {
  if (event.key === "Enter" && isImeComposing(event)) {
    event.preventDefault();
  }
}

function sourceHostLabel(url: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

// Coalesce cold `/new?tcsBase=...` Store listing detail reads (`fetchTcsListing`
// + `ensureStoreMeta` + `installedApps`) so the full header, Install CTA, meta
// strip, gallery, and description paint in one settled frame (0 CLS) without
// stalling if a Store server genuinely hangs.
const INITIAL_STORE_DETAIL_COALESCE_MS = 800;

type StoreHandoff = NonNullable<ReturnType<typeof storeHandoff>>;

interface StoreListingRead {
  readonly listing: TcsListing;
  readonly detailBadge?: TcsListing["badge"];
  readonly verifiedModulePath?: string;
  readonly detailReadFailed?: true;
}

interface SourceConnectionOption {
  readonly id: string;
  readonly status: string;
  readonly kind?: string;
  readonly displayName: string;
}

function matchesStoreRepository(listing: TcsListing, expectedGit?: string): boolean {
  if (!expectedGit) return true;
  try {
    return tcsListingIdentity(listing.source) === tcsListingIdentity({ url: expectedGit });
  } catch {
    return false;
  }
}

function cachedListing(handoff: StoreHandoff, picked?: TcsListing, expectedGit?: string): TcsListing | undefined {
  return picked && picked.id === handoff.listingId && storeBase(picked.primaryServer) === handoff.base &&
      matchesStoreRepository(picked, expectedGit)
    ? picked
    : undefined;
}

async function readListing(
  handoff: StoreHandoff, signal: AbortSignal, selected?: TcsListing, expectedGit?: string,
): Promise<StoreListingRead | null> {
  // A product can be repointed after the card or a shared link was made.
  // Don't replace that link's Git source with the new one.
  const picked = cachedListing(handoff, selected, expectedGit);
  try {
    const { fetchTcsListing } = await ensureTcsDetail();
    if (signal.aborted) return null;
    const listing = await fetchTcsListing(handoff.base, handoff.listingId, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    if (!listing || listing.id !== handoff.listingId ||
      !matchesStoreRepository(listing, expectedGit ?? picked?.source.url)) return null;
    const source = picked?.source ?? listing.source;
    const sameModule = source.path === listing.source.path;
    const provider = sameModule ? listing.provider : picked?.provider;
    return {
      listing: { ...listing, source, provider, primaryServer: handoff.base },
      // A cached catalog card may have been attributed to a different Store.
      detailBadge: sameModule ? listing.badge : undefined,
      verifiedModulePath: sameModule ? listing.source.path : undefined,
    };
  } catch (error) {
    if (signal.aborted) return null;
    if (picked) return { listing: picked, detailReadFailed: true };
    throw error;
  }
}

export default function AppInstallPage(props: {
  readonly principalId: string;
  readonly accountId: string;
  readonly installActivity: ReturnType<typeof createInstallActivityFeed>;
  readonly selection: {
    readonly pickedListing?: TcsListing;
    readonly backToStore: (event: MouseEvent) => void;
    readonly entryProjection?: StoreInstalledProjectionHandoff;
  };
}) {
  const location = useLocation();
  const navigate = useNavigate();
  onMount(() => {
    clearLegacyStoreInstallReceipts();
  });
  const billingHintId = createUniqueId();
  const candidateRoute = `${location.pathname}${location.search}`;
  const candidateIdentity = installPageIdentity(location.pathname, location.search);
  const { pickedListing, entryProjection } = props.selection;
  const handoffStore = storeHandoff(location.search);
  const transferredProjection = !installAttemptId(location.search) &&
    !hasGitInstallEntry(new URLSearchParams(location.search)) &&
    entryProjection?.route === candidateRoute &&
    entryProjection.principalId === props.principalId &&
    entryProjection.accountId === props.accountId &&
    entryProjection.workspaceId === (currentWorkspaceId() || undefined) &&
    entryProjection.sessionIsCurrent() &&
    entryProjection.base === handoffStore?.base &&
    entryProjection.listingId === handoffStore?.listingId &&
    pickedListing?.id === entryProjection.listingId &&
    storeBase(pickedListing.primaryServer) === entryProjection.base &&
    tcsListingIdentity(pickedListing.source) === entryProjection.sourceIdentity
      ? entryProjection : undefined;
  const attemptId = createMemo(() => installAttemptId(location.search));
  const handoff = createMemo(() => appHandoffFromSearch(location.search));
  const prefill = createMemo(() => parseInstallPrefill(withoutInstallContext(location.search)));
  const gitInstallEntry = createMemo(() => hasGitInstallEntry(new URLSearchParams(location.search)));
  const store = createMemo(
    () => gitInstallEntry() && !prefill() ? undefined : storeHandoff(location.search),
    undefined,
    { equals: (a, b) => a?.base === b?.base && a?.listingId === b?.listingId },
  );
  const storeGit = createMemo(() => prefill()?.git);
  const fromStore = () => Boolean(store()) && !gitInstallEntry();
  // A standalone Store link contains a Git prefill, but its visitor never
  // filled out the Git form. Only navigation and presentation use this hint.
  // Version, source, credentials and spend approval still follow the Git link.
  const standaloneStoreLink = createMemo(() => {
    const source = store();
    return Boolean(gitInstallEntry() && source && validStoreReturn(source) && !cameFromGitForm(location, props));
  });
  const backToCatalogue = () => fromStore() || standaloneStoreLink();
  // Store-listing UI and category/provider labels load lazily ONLY when a
  // Store listing handoff is present so plain Git URL deep links stay free of
  // `StoreListingDetails`, `store-labels`, and `store-catalogue`.
  // Return `null` (not `undefined`) on load failure so `createResource`'s
  // value signal transitions out of initial `undefined`, detaching the initial
  // `<Suspense>` read before Retry calls `refetchStoreMeta()`.
  const [storeMetaResource, { refetch: refetchStoreMeta }] = createResource(
    () => (store() && !peekStoreMeta() ? true : false),
    () => ensureStoreMeta().catch(() => null),
  );
  const storeMeta = () => (store() ? (peekStoreMeta() ?? storeMetaResource.latest) : undefined);
  let recordedViewKey: string | undefined;
  createEffect(() => {
    const source = store();
    if (!source || attemptId()) return;
    const key = `${source.base}\0${source.listingId}`;
    if (recordedViewKey === key) return;
    const parsed = splitTcsListingId(source.listingId);
    if (!parsed) return;
    recordedViewKey = key;
    void ensureTcsDetail()
      .then(({ recordTcsListingEvent }) =>
        recordTcsListingEvent(source.base, parsed.scope, parsed.slug, "view"),
      )
      .catch(() => {});
  });
  // The listing is presentation only (name, icon, description, its module).
  const [listing, { refetch: refetchListing }] = createResource(
    () => {
      const source = store();
      if (!source) return false;
      // Stop a superseded or abandoned detail read, including its response
      // body. A retry on the same page still gets a fresh timeout.
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      return { source, expectedGit: storeGit(), signal: controller.signal };
    },
    ({ source, expectedGit, signal }) => readListing(source, signal, pickedListing, expectedGit),
  );

  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });

  const browse = useTabBrowse(location.state);
  // Consume the last form on arrival, even if its fresh GET is later refused.
  const takeInputs = browse?.memory.takeInstallInputs;
  if (browse) delete browse.memory.takeInstallInputs;
  if (!browse?.historyStep || !attemptId()) takeInputs?.();
  onCleanup(() => { takeInputs?.(); });
  const sameSession = currentSessionCheck();

  const [runner, setRunner] = createSignal<InstallRunnerHandle>();
  const [runnerActive, setRunnerActive] = createSignal(false);
  const [runnerLoadError, setRunnerLoadError] = createSignal(false);
  const [pendingStart, setPendingStart] = createSignal<InstallStartRequest>();
  createEffect(() => {
    if (!attemptId() && !pendingStart() && !runner()) setRunnerActive(false);
  });
  const showRunner = () => runnerActive() || Boolean(attemptId()) || Boolean(runner());

  const stage = () => runner()?.stage() ?? (attemptId() ? "loading" : "candidate");
  const completed = () => runner()?.completed() ?? false;
  const attempt = {
    response: () => runner()?.response(),
    resolvedVersion: () => runner()?.resolvedVersion(),
    isFreshSession: () => runner()?.isFreshSession() ?? false,
    mutating: () => runner()?.mutating(),
    error: () => runner()?.error(),
    view: () => ({ stage: stage() }),
    start: (candidate: InstallStartCandidate, startOptions: InstallStartOptions) => {
      const live = runner();
      if (live) {
        void live.start(candidate, startOptions);
        return;
      }
      batch(() => {
        setPendingStart({ candidate, options: startOptions });
        setRunnerActive(true);
      });
    },
  };

  const plan = () => attempt.response()?.installPlan;
  // `.latest` throws once a read failed; the listing is optional presentation.
  const resolvedListing = () => {
    const source = store();
    if (!source || listing.error) return undefined;
    // Let the person go back or edit the version while an optional Store
    // detail read is slow. A saved attempt still checks its source first.
    const fetched = attemptId() ? listing.latest : readyOrUndefined(listing);
    if (fetched === null) return null;
    const item = fetched?.listing;
    return item?.id === source.listingId && item.primaryServer === source.base &&
        matchesStoreRepository(item, storeGit())
      ? fetched
      : undefined;
  };
  const listed = () => {
    const source = store();
    const fetched = resolvedListing();
    // Null means the Store removed or repointed the listing.
    return fetched === null || !source ? undefined : fetched?.listing ?? cachedListing(source, pickedListing, storeGit());
  };
  const listingReadFailed = () => Boolean(store() && (listing.error || resolvedListing()?.detailReadFailed));
  const listingUnavailable = () => store() && listing.state === "ready" && listing.latest === null;
  const [retryingListing, setRetryingListing] = createSignal(false);
  const retryListing = async (button?: HTMLButtonElement) => {
    if (retryingListing() || listing.loading) return;
    setRetryingListing(true);
    try {
      if (!peekStoreMeta()) void refetchStoreMeta();
      await refetchListing();
    } catch {
      // Rendered via listing.error or detailReadFailed.
    } finally {
      if (!disposed) {
        setRetryingListing(false);
        if (!listingReadFailed() && button) {
          queueMicrotask(() => {
            if (disposed || button.isConnected) return;
            const active = document.activeElement;
            if (!active || active === document.body || active === document.documentElement) {
              document.getElementById("iv-app-title")?.focus({ preventScroll: true });
            }
          });
        }
      }
    }
  };
  const selectedGitUrl = () => fromStore() ? listed()?.source.url ?? storeGit() : storeGit();
  const returnToSource = (event: MouseEvent) => {
    if (backToCatalogue()) return props.selection.backToStore(event);
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey ||
      event.metaKey || event.altKey || event.shiftKey) return;
    const state = copyGitDraft(location, props, selectedGitUrl());
    if (!state) return;
    event.preventDefault();
    navigate(GIT_INSTALL_ENTRY, { state });
  };
  const sourceMismatch = createMemo(() => {
    const selected = selectedGitUrl();
    const current = plan();
    return Boolean(selected && current &&
      normalizeInstallConfigSourceUrl(selected) !== normalizeInstallConfigSourceUrl(current.source.url));
  });
  const gitUrl = () => (sourceMismatch() ? selectedGitUrl() : plan()?.source.url ?? selectedGitUrl()) ?? "";
  const candidateSourcePath = () => prefill()?.sourcePath ?? ".";
  const defaultModulePath = () => prefill()?.path ||
    (!gitInstallEntry() && candidateSourcePath() === "." ? listed()?.source.path : undefined);
  const storeReview = createMemo(() => {
    const item = listed();
    if (!item || attemptId() || listingUnavailable() || handoff() ||
      item.source.path !== defaultModulePath() ||
      new URLSearchParams(location.search).has(CHOOSE_STORE_CONFIGURATION_PARAM)) return;
    const args = [window.location.origin, store(), item.source.url, defaultModulePath(), candidateSourcePath()] as const;
    const candidate = storeCandidate(import.meta.env.VITE_TAKOSUMI_STORE_CANDIDATES, ...args);
    const stable = storeRelease(import.meta.env.VITE_TAKOSUMI_STORE_RELEASES, ...args);
    if (candidate && stable) return;
    return { candidate: candidate?.commit, stable, installerMcp: (candidate ?? stable)?.installerMcp };
  });
  const candidateCommit = () => storeReview()?.candidate;
  // A Git handoff is always opt-in. Only new internal Store visits default to
  // the reviewed candidate. Explicit versions and edited drafts take priority.
  const suggestedRef = () => prefill()?.ref || (fromStore() ? candidateCommit() : undefined) || "";
  const [savedRef, saveRef] = useInstallHistoryDraft(() => {
    const url = selectedGitUrl();
    if (!url) return;
    return JSON.stringify([
      "version", props.principalId, props.accountId, currentWorkspaceId(),
      installPageIdentity(location.pathname, location.search),
      normalizeInstallConfigSourceUrl(url), candidateSourcePath(), defaultModulePath(), suggestedRef(),
    ]);
  }, suggestedRef);
  // A listing-only link has no repository/module to key history by yet.
  // Keep typing on this one visit through a slow read or Retry. Bind it to
  // history only once this listing has an actual source.
  const [pendingRef, setPendingRef] = createSignal<{ workspace: string; value: string }>();
  const ref = () => {
    const pending = pendingRef();
    return pending && pending.workspace === currentWorkspaceId() && sameSession() ? pending.value : savedRef();
  };
  const setRef = (value: string) => {
    if (fromStore() && !listed() && !prefill()?.path && !listingUnavailable()) {
      setPendingRef({ workspace: currentWorkspaceId(), value });
    } else {
      setPendingRef(undefined);
      saveRef(value);
    }
  };
  createEffect(() => {
    const pending = pendingRef();
    if (!pending) return;
    if (pending.workspace !== currentWorkspaceId() || !sameSession() || listingUnavailable() || attemptId()) {
      setPendingRef(undefined);
    } else if (listed()) {
      saveRef(pending.value);
      setPendingRef(undefined);
    }
  });
  // An explicit choice requests the same pinned source without a module hint.
  // The normal coordinator then selects a sole root or asks about scanned roots.
  const choosingStoreConfiguration = () => {
    const values = new URLSearchParams(location.search).getAll(CHOOSE_STORE_CONFIGURATION_PARAM);
    return Boolean(store() && prefill()) && candidateSourcePath() === "." && values.length === 1 && values[0] === "1";
  };
  const canChooseStoreConfiguration = () => {
    const storePath = resolvedListing()?.verifiedModulePath;
    return Boolean(prefill() && storePath) && candidateSourcePath() === "." && storePath === defaultModulePath();
  };
  const setChooseStoreConfiguration = (choose: boolean) => {
    const params = new URLSearchParams(location.search);
    if (choose) params.set(CHOOSE_STORE_CONFIGURATION_PARAM, "1");
    else params.delete(CHOOSE_STORE_CONFIGURATION_PARAM);
    navigate(`${location.pathname}?${params}`, { replace: true, scroll: false, state: installHistoryState(location) });
  };
  const candidateModulePath = () => choosingStoreConfiguration() ? undefined : defaultModulePath();
  // Keep an already submitted job discoverable even from the app title or a
  // pasted link. A different configuration or explicit version stays separate.
  const waitingForModule = () => fromStore() && listing.loading && !listed() && !prefill()?.path;
  const matchingSubmissions = createMemo(() => {
    if (attemptId() || waitingForModule() || choosingStoreConfiguration() || !gitUrl()) return [];
    return props.installActivity.activities().filter((item) => installActivityMatchesSource(item, {
      url: gitUrl(), sourcePath: candidateSourcePath(), path: candidateModulePath(), ref: ref().trim(),
    }));
  });
  let reuseProjectionOnce = Boolean(transferredProjection);
  const [needsFreshInstalledBeforeStart, setNeedsFreshInstalledBeforeStart] = createSignal(
    Boolean(transferredProjection),
  );
  const [verifyingInstalled, setVerifyingInstalled] = createSignal(false);
  // A saved attempt is already bound to its app. Only a new candidate needs
  // a duplicate-install check, including after the user cancels an attempt.
  const [installedApps, { refetch: refetchInstalledApps }] = createResource(
    useInstalledAppsSource(props, () => !attemptId()),
    async (scope) => {
      if (reuseProjectionOnce && transferredProjection?.sessionIsCurrent() &&
        scope.workspaceId === transferredProjection.workspaceId) {
        reuseProjectionOnce = false;
        setNeedsFreshInstalledBeforeStart(true);
        return transferredProjection.projection;
      }
      reuseProjectionOnce = false;
      const handoffWorkspaceId = transferredProjection?.workspaceId;
      if (scope.workspaceId !== handoffWorkspaceId) setNeedsFreshInstalledBeforeStart(false);
      const result = await scope.read();
      if (result.complete) setNeedsFreshInstalledBeforeStart(false);
      return result;
    },
  );
  createEffect(on(props.installActivity.inventoryChange, (change) => {
    if (change && !attemptId()) void refetchInstalledApps();
  }, { defer: true }));
  const existingApps = createMemo(() => matchingInstalledApps(
    !waitingForModule() && !choosingStoreConfiguration() && !installedApps.loading && !installedApps.error ? installedApps()?.installedApps ?? [] : [],
    {
      url: gitUrl(),
      path: [candidateSourcePath(), candidateModulePath()]
        .filter((part) => part && part !== ".").join("/") || ".",
    },
  ));
  const submissions = createMemo(() => pendingInstallChoices(matchingSubmissions(), existingApps()));
  const submitted = () => submissions().length > 0;
  const related = createMemo(() => {
    const item = listed();
    if (!fromStore() || !item || attemptId() || choosingStoreConfiguration() ||
        candidateSourcePath() !== "." || candidateModulePath()) return [];
    return relatedStoreInstalls(props.installActivity.activities(),
      readyOrUndefined(installedApps)?.installedApps ?? [], { ...item.source, ref: ref().trim() });
  });
  const relatedIds = () => related().map(row => row.attemptId).join(",");
  // A Store detail with an existing app or an unfinished install is primarily
  // a way back to that app. A separate install requires an explicit choice.
  const hasPreviousInstall = () => existingApps().length > 0 || related().length > 0;
  // Bind the choice to this selected listing and account immediately. Local
  // version/module edits stay inside the opened setup, but a new selection
  // cannot briefly display a previous one's installation or price consent.
  const separateInstallContext = () => JSON.stringify([
    store()?.base, store()?.listingId, prefill()?.git, prefill()?.path, prefill()?.name,
    gitInstallEntry(), currentWorkspaceId(), props.principalId, props.accountId,
  ]);
  const [separateInstallFor, setSeparateInstallFor] = createSignal<string>();
  const showSeparateInstall = () => separateInstallFor() === separateInstallContext();
  const setShowSeparateInstall = (show: boolean) =>
    setSeparateInstallFor(show ? separateInstallContext() : undefined);
  createEffect(on(separateInstallContext, () => setSeparateInstallFor(undefined), { defer: true }));
  // Use the same names as Home when they distinguish all installations.
  // Listings often supply one shared display name; keep the distinct app
  // names in that case, including in the accessible action labels.
  const { openRoutes, appUrls, appTitles } = useInstalledAppTargets(
    existingApps,
    () => props.principalId,
    () => props.accountId,
  );
  const installedTitle = (app: InstalledAppSummary) => {
    const title = appTitles().get(app.capsuleId) ?? app.displayName;
    return (typeof title === "string" ? title : title?.[locale()])?.trim();
  };
  const distinctLabels = createMemo(() => {
    const apps = existingApps();
    return apps.length < 2 ||
      new Set(apps.map(app => installedTitle(app) || app.name)).size === apps.length;
  });

  // Private repositories may use a verified Git connection from the current
  // account list, or the existing legacy Workspace list on older servers.
  const browserCandidateRoute = () =>
    `${window.location.pathname}${withInstallAttempt(window.location.search, undefined)}`;
  const connectionOwner = createMemo(() => !fromStore() && selectedGitUrl() ? {
    route: `${location.pathname}${withInstallAttempt(location.search, undefined)}`,
    workspaceId: currentWorkspaceId() || undefined,
    principalId: props.principalId,
    accountId: props.accountId,
    sessionIsCurrent: currentSessionCheck(),
  } : undefined);
  // Settings choose the execution host. An unavailable choice never falls
  // back to a different Runner while preparing an installation.
  const preference = createRunnerPreference(() => ({
    subject: props.principalId, accountId: props.accountId, workspaceId: currentWorkspaceId(),
  }));
  // Retry can recover an explicit synchronized choice. Bind it to the
  // browser setting we observed so a later change requires another review.
  const [restored, setRestored] = createSignal<{
    key: string; localRevision: number; localId: string | null; revision: number; id: string; label: string;
    compute?: "operator" | "customer";
  }>();
  const restoredRunner = createMemo(() => {
    const saved = restored();
    return saved?.key === preference.key() && preference.value() === saved.localId &&
      saved.localRevision === preference.revision() ? saved : undefined;
  });
  const [candidateRunnerSettings, setCandidateRunnerSettings] = createSignal<InstallRunnerSettings>();
  const [runnerSettingsLoading, setRunnerSettingsLoading] = createSignal(true);
  const [runnerReviewProblem, setRunnerReviewProblem] = createSignal<string>();
  const runnerProfile = () => restoredRunner()?.id || preference.value() ||
    candidateRunnerSettings()?.preference?.runnerProfileId || "";
  const [unavailableRunner, setUnavailableRunner] = createSignal<string>();
  const [runnerRetryFailed, setRunnerRetryFailed] = createSignal(false);
  createEffect(on([preference.key, preference.value, preference.revision], () => {
    setUnavailableRunner(undefined);
    setRunnerRetryFailed(false);
  }));
  const missingRunner = () => !runnerProfile() || unavailableRunner() === runnerProfile();
  const candidateExecutionDecision = () => installExecutionDecision(runnerProfile(), candidateRunnerSettings());
  const customerDestination = () => {
    const decision = candidateExecutionDecision();
    return decision.kind === "customer" ? decision : undefined;
  };
  const verifyRunner = async (workspace: string, isCurrent: () => boolean) => {
    const { readInstallRunnerSettings } = await import("../../lib/control-api-install-profiles.ts");
    if (!isCurrent()) return undefined;
    // Explicit browser-only choices still need the full legacy catalog.
    return readInstallRunnerSettings(workspace || undefined, { isCurrent },
      preference.current() === "" ? "current" : "all");
  };
  // A Store visit with an existing installation can open that app without
  // a price review. A new, deliberate setup always obtains a fresh quote.
  const needsExecutionPreview = createMemo(() => {
    if (showSeparateInstall()) return true;
    if ((standaloneStoreLink() || transferredProjection) && installedApps.state === "pending") return false;
    return !hasPreviousInstall() && !submitted();
  });
  createEffect(on([stage, currentWorkspaceId, preference.key, preference.revision, needsExecutionPreview], () => {
    if (stage() !== "candidate" || !sameSession()) return;
    if (!needsExecutionPreview()) {
      setCandidateRunnerSettings(undefined);
      setRunnerSettingsLoading(true);
      setRunnerReviewProblem(undefined);
      return;
    }
    const workspace = currentWorkspaceId();
    const key = preference.key();
    const revision = preference.revision();
    // Returning to the same Workspace can give two reads identical keys.
    // Only the current visit can resolve the loading state or quote a price.
    let currentVisit = true;
    onCleanup(() => { currentVisit = false; });
    const isCurrent = () => currentVisit && !disposed && sameSession() && stage() === "candidate" &&
      currentWorkspaceId() === workspace && preference.key() === key && preference.revision() === revision;
    setRunnerSettingsLoading(true);
    setCandidateRunnerSettings(undefined);
    setRunnerReviewProblem(undefined);
    void verifyRunner(workspace, isCurrent).then((settings) => {
      if (isCurrent()) {
        setCandidateRunnerSettings(settings);
        setRunnerRetryFailed(!settings);
      }
    }).catch(() => {
      if (isCurrent()) setRunnerRetryFailed(true);
    }).finally(() => {
      if (isCurrent()) setRunnerSettingsLoading(false);
    });
  }));
  const computeFor = (profile: { operatorCompute?: true; connectionName?: string }) =>
    profile.operatorCompute ? "operator" as const : profile.connectionName ? "customer" as const : undefined;
  let settingsVisit: AbortController | undefined;
  onCleanup(() => settingsVisit?.abort());
  const retryRunner = async () => {
    settingsVisit?.abort();
    if (verifyingInstalled() || disposed || !sameSession() || stage() !== "candidate" ||
      !needsExecutionPreview() || submitted() || pendingStart()) return;
    setRunnerRetryFailed(false);
    const localId = preference.value();
    const key = preference.key();
    const localRevision = preference.revision();
    const workspaceId = currentWorkspaceId();
    const listing = separateInstallContext();
    const current = () => !disposed && sameSession() && stage() === "candidate" &&
      needsExecutionPreview() && !submitted() && !pendingStart() && separateInstallContext() === listing &&
      currentWorkspaceId() === workspaceId && preference.key() === key &&
      preference.revision() === localRevision && preference.current() === localId;
    setVerifyingInstalled(true);
    try {
      const settings = await verifyRunner(workspaceId, current);
      if (!current()) return;
      if (!settings) return setRunnerRetryFailed(true);
      setCandidateRunnerSettings(settings);
      setRunnerReviewProblem(undefined);
      const saved = settings.preference;
      const id = saved?.revision ? saved.runnerProfileId : localId;
      const profile = settings.profiles.find(item => item.id === id);
      if (id ? !profile : settings.defaultRunnerAvailable === false) return setRunnerRetryFailed(true);
      if (saved?.revision && profile) {
        setRestored({ key, localRevision, localId, revision: saved.revision, id: profile.id,
          label: profile.connectionName ?? profile.id, compute: computeFor(profile) });
      } else {
        // Blocked storage cannot authorize a fallback to the default.
        if (localId === null || (localId && saved?.revision && !id)) return setRunnerRetryFailed(true);
        setRestored(undefined);
      }
      setUnavailableRunner(undefined);
    } catch {
      if (current()) setRunnerRetryFailed(true);
    } finally {
      if (!disposed) setVerifyingInstalled(false);
    }
  };
  const [connectionsDisclosureOpened, setConnectionsDisclosureOpened] = createSignal(false);
  const [openSourceFields, setOpenSourceFields] = createSignal(false);
  const [openPrivateSource, setOpenPrivateSource] = createSignal(false);
  createEffect(on(attemptId, () => {
    setOpenSourceFields(false);
    setOpenPrivateSource(false);
  }, { defer: true }));
  type ConnectionOwner = NonNullable<ReturnType<typeof connectionOwner>>;
  const ownsConnections = (owner: ConnectionOwner) =>
    !disposed && connectionOwner() === owner && owner.sessionIsCurrent();
  const gitConnectionHref = () => {
    const git = selectedGitUrl();
    if (!git) return providerConnectionsHrefForInstallReturn(undefined);
    const path = installReturnPathFromPrefill({
      git,
      ref: ref(),
      sourcePath: candidateSourcePath(),
      path: candidateModulePath(),
      name: prefill()?.name,
      ...(gitInstallEntry() && store() ? { store: store()! } : {}),
    });
    return providerConnectionsHrefForInstallReturn(appendAppHandoff(path, handoff()) ?? path);
  };
  const [connections, { refetch: refetchConnections }] = createResource<
    { readonly rows: readonly SourceConnectionOption[]; readonly isCurrent: () => boolean },
    ConnectionOwner
  >(
    // A public Git candidate does not need its optional source credential list
    // until the person opens these advanced options. Once opened, keep the
    // existing resource lifetime so collapsing the disclosure does not discard
    // a completed read or change workspace-switch/retry behavior.
    () => connectionsDisclosureOpened() && attempt.view().stage === "candidate"
      ? connectionOwner() : undefined,
    async (owner, { refetching }) => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        throw new OfflineRouteError();
      }
      // Solid can mount the incoming view before browser history is committed.
      let entryRoute = refetching === false ? browserCandidateRoute() : undefined;
      const isCurrent = () => {
        if (!ownsConnections(owner) || attempt.view().stage !== "candidate") return false;
        const route = browserCandidateRoute();
        if (route !== owner.route) return route === entryRoute;
        entryRoute = undefined;
        return true;
      };
      const [{ listConnections }, { providerConnectionDisplayName }] = await Promise.all([
        import("../../lib/control-api-connections-read.ts"),
        import("../../lib/provider-connections.ts"),
      ]);
      const rows = await listConnections(owner.workspaceId, { cache: "no-store", isCurrent });
      return {
        rows: rows.map((connection) => ({
          id: connection.id,
          status: connection.status,
          kind: connection.kind,
          displayName: providerConnectionDisplayName(connection),
        })),
        isCurrent,
      };
    },
  );
  const sourceConnections = () => {
    const result = readyOrUndefined(connections);
    return (result?.isCurrent() ? result.rows : []).filter(
      (connection) =>
        connection.status === "verified" &&
        (connection.kind === "source_git_https_token" || connection.kind === "source_git_ssh_key"),
    );
  };
  const [sourceChoice, setSourceChoice] = createSignal<{ readonly id: string; readonly owner: ConnectionOwner }>();
  const selectedSourceAuth = () => {
    const choice = sourceChoice();
    return choice && ownsConnections(choice.owner) && sourceConnections().some((row) => row.id === choice.id)
      ? choice : undefined;
  };
  const setSourceAuth = (id: string) => {
    const owner = connectionOwner();
    setSourceChoice(id && owner ? { id, owner } : undefined);
  };
  const [retryingConnections, setRetryingConnections] = createSignal(false);
  const retryConnections = (button?: HTMLButtonElement) => {
    const owner = connectionOwner();
    if (!owner || !ownsConnections(owner) || owner.route !== browserCandidateRoute() ||
      attempt.view().stage !== "candidate" || connections.loading || retryingConnections()) return;
    setRetryingConnections(true);
    void Promise.resolve(refetchConnections()).catch(() => undefined).finally(() => {
      if (disposed) return;
      setRetryingConnections(false);
      if (!connections.error && button) {
        queueMicrotask(() => {
          if (disposed || button.isConnected) return;
          const active = document.activeElement;
          if (!active || active === document.body || active === document.documentElement) {
            const container = document.querySelector<HTMLElement>('[data-testid="install-private-source"]');
            const target = container?.querySelector<HTMLElement>("select, a, summary");
            target?.focus({ preventScroll: true });
          }
        });
      }
    });
  };

  const visit = useActivityVisit(location);
  const presentation = createMemo(() => activityPresentation(visit(), attempt.response(), props.principalId));
  // A tile's label was read before this visit. A name saved since then wins.
  const visitName = createMemo<{ readonly visit: object; readonly name: string } | undefined>((previous) => {
    const current = presentation();
    const name = plan()?.capsule.name;
    if (!current || !name) return undefined;
    return previous?.visit === current ? previous : { visit: current, name };
  });
  const renamedInVisit = () => {
    const first = visitName();
    return first !== undefined && plan()?.capsule.name !== first.name;
  };
  const localizedListingText = (text: { readonly ja?: string; readonly en?: string } | undefined) =>
    text?.[locale()]?.trim() || text?.en?.trim() || text?.ja?.trim();
  const title = () => {
    const selected = listed();
    const text = localizedListingText(selected?.name) || selected?.suggestedName;
    const repo = gitUrl() ? capsuleNameFromUrl(gitUrl()) : "";
    const current = sourceMismatch() ? undefined : plan();
    // The saved app name is the person's choice unless it was generated or is
    // the old default taken from the repository.
    const saved = current && readableAppTitle(current.capsule.name, current.id);
    const chosen = saved && saved !== repo.toLowerCase() ? saved : undefined;
    const label = text || (renamedInVisit() ? chosen : undefined) || presentation()?.label ||
      chosen || prefill()?.name;
    if (label) return label;
    const example = repositoryExampleTitle(repo, current?.source.path ?? candidateSourcePath(),
      current?.installModulePath ?? current?.options.modulePath ?? candidateModulePath());
    return localizedListingText(example) || repo;
  };
  const displayTitle = () => title() || (fromStore() && !attemptId() && !listingUnavailable()
    ? splitTcsListingId(store()?.listingId ?? "")?.slug : undefined) || t("app.pageTitle");
  const description = () => {
    const text = localizedListingText(listed()?.description);
    return text && text !== title() ? text : undefined;
  };
  const publisher = () => {
    const publisher = listed()?.publisher;
    return publisher?.displayName?.trim() || publisher?.handle?.trim();
  };
  const provenancePlan = () => sourceMismatch() ? undefined : plan();
  const listingMatchesCandidate = () => !choosingStoreConfiguration() && candidateSourcePath() === "." &&
    (candidateModulePath() ?? ".") === (listed()?.source.path ?? ".");
  const provenanceSourcePath = () => {
    const path = provenancePlan()?.source.path ?? prefill()?.sourcePath;
    return path === "." ? undefined : path;
  };
  const provenanceModulePath = () => {
    const current = provenancePlan();
    return current ? current.installModulePath ?? current.options.modulePath : candidateModulePath();
  };
  const readableRunnerProfile = () => {
    const id = provenancePlan()?.options.runnerProfileId;
    return id && !/^oci-[a-f0-9]{64}$/u.test(id) ? id : undefined;
  };
  const isListingCandidate = () => !attemptId() && attempt.view().stage === "candidate";
  const listingProvider = () => {
    const provider = isListingCandidate() && listingMatchesCandidate() ? listed()?.provider : undefined;
    if (typeof provider !== "string" || !provider.trim()) return undefined;
    const meta = storeMeta();
    return meta ? meta.tcsProviderLabel(provider) : provider.trim();
  };
  const listingBadge = () => {
    if (candidateCommit() || !isListingCandidate() || listing.loading || !listingMatchesCandidate()) return undefined;
    const detail = resolvedListing();
    if (!detail) return undefined;
    const text = localizedListingText(detail.detailBadge);
    // A generic type label adds no information beside the app title.
    if (text && /^(?:アプリ|app)$/iu.test(text.trim())) return undefined;
    return text && text !== title() && text !== description() ? text : undefined;
  };
  const version = () => {
    const current = provenancePlan();
    if (!current) {
      const trimmed = ref().trim();
      return versionLabel(trimmed) ?? (trimmed === "HEAD" ? "HEAD" : undefined);
    }
    const resolved = attempt.resolvedVersion();
    return resolved && resolved.commit === current.source.ref
      ? `${resolved.tag} · ${resolved.commit.slice(0, 7)}`
      : versionLabel(current.source.ref) ?? current.source.ref;
  };
  const sourceProvenance = () => (
    <div data-testid="install-provenance">
      <p class="iv-provenance">
        <code>{repositoryLabel(gitUrl())}</code>
        <Show when={version()}>{(text) => <> · <code>{text()}</code></>}</Show>
      </p>
      <Show when={provenanceSourcePath()}>
        {(path) => <p class="iv-provenance">{t("installStore.provenanceSourcePath")} <code>{path()}</code></p>}
      </Show>
      <Show when={provenanceModulePath()}>
        {(path) => <p class="iv-provenance">{t("installStore.provenanceModulePath")} <code>{path()}</code></p>}
      </Show>
      <Show when={readableRunnerProfile()}>
        {(id) => <p class="iv-provenance">{t("installStore.runnerProfile")} <code>{id()}</code></p>}
      </Show>
      <Show when={listingProvider()}>
        {(provider) => <p class="iv-provenance">{t("installStore.provenanceStoreProvider")} <span>{provider()}</span></p>}
      </Show>
      <Show when={fromStore() && !ref().trim() && !provenancePlan()}>
        <p class="iv-provenance">{t("installStore.latestAtStart")}</p>
      </Show>
    </div>
  );

  const listingInDevelopment = () =>
    fromStore() && listed()?.badges?.includes("in_development") === true;

  // A navigation handoff only describes what the Store saw. If the final
  // recheck was incomplete, Retry owns the next read; do not show a live
  // submit action that would just repeat the same incomplete recheck.
  const partialInventory = () => installedApps.state === "ready" && installedApps()?.complete === false;
  const checkingActivity = () => props.installActivity.loading(gitUrl());
  const checkingStoreLink = () => standaloneStoreLink() && !attemptId() && installedApps.state === "pending";
  const checkingInstall = () => checkingActivity() || checkingStoreLink();
  const runnerBlockReason = () => {
    const decision = candidateExecutionDecision();
    return runnerReviewProblem() ?? (runnerRetryFailed() ? "unavailable" :
      candidateRunnerSettings() && decision.kind === "blocked" ? decision.reason : undefined);
  };
  // A replacement quote can be accepted explicitly. A missing or blocked
  // execution destination only offers the recovery action, even on Enter.
  const needsExecutionSetup = () => {
    const problem = runnerBlockReason();
    return missingRunner() || candidateExecutionDecision().kind === "blocked" ||
      (problem !== undefined && problem !== "review_changed");
  };
  const paidReadOnly = () => billingReadOnly() &&
    (candidateExecutionDecision().kind === "operator" || customerDestination()?.approvalRequired === true);
  const nativeBillingAvailable = () => hasPlatformExtensionCapability("takosumi.web-billing.v1");
  const billingReturnInput = () => ({
      subject: props.principalId,
      accountId: props.accountId,
      workspaceId: currentWorkspaceId(),
      source: {
        git: gitUrl(), ref: ref().trim(), sourcePath: candidateSourcePath(),
        path: candidateModulePath(), name: prefill()?.name,
        ...(store() ? { store: store()! } : {}),
      },
      attemptId: attemptId(),
    });
  const safeBillingReturn = () => installBillingReturnCandidate(
    billingReturnInput().source, billingReturnInput().attemptId);
  const rememberBillingReturn = () => { saveInstallBillingReturn(billingReturnInput()); };
  const canStartInstall = () => !needsExecutionSetup() && !runnerSettingsLoading() && !paidReadOnly() &&
    !sourceMismatch() && Boolean(gitUrl()) &&
    !submitted() && !checkingActivity() && !props.installActivity.unavailable(gitUrl()) &&
    installedApps.state === "ready" && !(needsFreshInstalledBeforeStart() && partialInventory()) &&
    !(store() !== undefined && listing.loading) &&
    !listingInDevelopment() &&
    (!choosingStoreConfiguration() || canChooseStoreConfiguration());

  const preloadInstallScreen = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void InstallAttemptRunner.preload().catch(() => {});
    void InstallScreen.preload().catch(() => {});
  };

  const installIntent = () => JSON.stringify([gitUrl(), ref().trim(), candidateSourcePath(), candidateModulePath(),
    selectedSourceAuth()?.id, choosingStoreConfiguration(), runnerProfile()]);
  // Keep the draft in this tab. Only a settings link arms one read on return.
  // A saved preference change already has its own refresh above.
  const watchSettingsReturn = () => {
    settingsVisit?.abort();
    const visit = new AbortController();
    settingsVisit = visit;
    const { signal } = visit;
    const context = separateInstallContext();
    const intent = installIntent();
    const revision = preference.revision();
    let away = false;
    const returned = () => {
      if (document.hidden) {
        away = true;
        return;
      }
      if (!away) return;
      visit.abort();
      if (sameSession() && context === separateInstallContext() && intent === installIntent() &&
        revision === preference.revision() && !runnerSettingsLoading() && (missingRunner() || runnerBlockReason())) {
        void retryRunner();
      }
    };
    window.addEventListener("blur", () => { away = true; }, { signal });
    window.addEventListener("focus", returned, { signal });
    document.addEventListener("visibilitychange", returned, { signal });
  };
  // The price lookup never authorizes work. Bind the click to the exact app,
  // cost and payer even when optional install settings remain closed.
  // The default action names its deployment Host. Choosing a different
  // connection keeps the execution quote, but does not opt into auto-create.
  const [chooseDeployment, setChooseDeployment] = createSignal(false);
  const [installSettingsMount, setInstallSettingsMount] = createSignal<HTMLElement>();
  const [outdatedReview, setOutdatedReview] = createSignal<string>();
  const stableReview = () => {
    const stable = storeReview()?.stable;
    return stable && stable.commit !== outdatedReview() && !ref().trim() ? stable : undefined;
  };
  const reviewedStoreInstall = () => Boolean(fromStore() &&
    ((candidateCommit() && ref().trim() === candidateCommit()) || stableReview()) &&
    !selectedSourceAuth() && candidateSourcePath() === "." &&
    candidateModulePath() && !existingApps().length && !related().length && !partialInventory());
  const installerMcpOffer = () => reviewedStoreInstall() && storeReview()?.installerMcp === true;
  const activeExecutionOffer = createMemo(() => {
    const decision = candidateExecutionDecision();
    if (decision.kind !== "operator" || needsExecutionSetup() || runnerSettingsLoading() ||
      paidReadOnly() || !sameSession() || installedApps.state !== "ready") return;
    return {
      id: decision.id, revision: decision.revision, priceReviewId: decision.priceReviewId,
      totalInstallMaximumMicros: decision.totalInstallMaximumMicros,
      createWhenReady: decision.totalInstallMaximumMicros === 200_000 && reviewedStoreInstall() && !chooseDeployment(),
      installerMcp: decision.totalInstallMaximumMicros === 200_000 && installerMcpOffer() && !chooseDeployment(),
      label: decision.label, intent: installIntent(), workspaceId: currentWorkspaceId(),
      preferenceKey: preference.key(), localRevision: preference.revision(), separateFrom: relatedIds(),
    };
  });
  const reviewAfterPreparation = () => !activeExecutionOffer()?.createWhenReady &&
    !existingApps().length && !related().length && !partialInventory();
  const customerPreparation = () => customerDestination()?.approvalRequired === true && !billingReadOnly();
  const install = (
    separateFrom = "",
    verifiedDecision?: Exclude<InstallExecutionDecision, { readonly kind: "blocked" }>,
    consent?: NonNullable<ReturnType<typeof activeExecutionOffer>>,
    customerConsent?: NonNullable<Awaited<ReturnType<typeof currentCustomerRunnerConsent>>>,
  ) => {
    // A Store tap or an outstanding inventory refresh must not bypass a
    // newly discovered receipt. Only the separate-app action opts into this.
    if (separateFrom !== relatedIds()) return;
    if (!canStartInstall() || attempt.mutating() || verifyingInstalled()) return;
    if (pendingStart() !== undefined) return;
    const selectedRunner = runnerProfile();
    const recovered = restoredRunner();
    if (!selectedRunner || (recovered && preference.current() !== recovered.localId)) return;
    if (verifiedDecision && (verifiedDecision.id !== selectedRunner ||
      (verifiedDecision.kind === "customer" && verifiedDecision.approvalRequired &&
        customerConsent?.runnerProfileId !== selectedRunner))) return;
    const checkInventory = needsFreshInstalledBeforeStart();
    const checkRunner = !verifiedDecision;
    if (checkInventory || checkRunner) {
      const workspaceId = currentWorkspaceId();
      const clickedRoute = `${location.pathname}${location.search}`;
      const clicked = installIntent();
      const preferenceKey = preference.key();
      const preferenceRevision = preference.revision();
      const matches = existingApps().map((app) => app.capsuleId).sort().join("\n");
      const previewDecision = candidateExecutionDecision();
      const previewRegistration = candidateRunnerSettings()?.customerExecutionRegistration;
      setVerifyingInstalled(true);
      void Promise.all([
        checkInventory ? refetchInstalledApps() : undefined,
        checkRunner ? verifyRunner(workspaceId, () => !disposed && sameSession() &&
          currentWorkspaceId() === workspaceId && clicked === installIntent() &&
          runnerProfile() === selectedRunner && preference.key() === preferenceKey &&
          preference.revision() === preferenceRevision).catch(() => undefined) : undefined,
      ]).then(async ([fresh, settings]) => {
        if (disposed || !sameSession() || currentWorkspaceId() !== workspaceId ||
          installPageIdentity(location.pathname, location.search) !== candidateIdentity ||
          `${location.pathname}${location.search}` !== clickedRoute || clicked !== installIntent() ||
          runnerProfile() !== selectedRunner || preference.key() !== preferenceKey ||
          preference.revision() !== preferenceRevision) return;
        if (recovered && (restoredRunner() !== recovered || !settings?.preference ||
          settings.preference.runnerProfileId !== recovered.id || settings.preference.revision !== recovered.revision ||
          !settings.profiles.some(choice => choice.id === recovered.id && computeFor(choice) === recovered.compute))) {
          setRestored(undefined);
          setUnavailableRunner(preference.value() ?? undefined);
          return;
        }
        if (checkRunner && settings) setCandidateRunnerSettings(settings);
        const decision = checkRunner ? installExecutionDecision(selectedRunner, settings) : verifiedDecision;
        if (!decision || decision.kind === "blocked") {
          setRunnerReviewProblem(decision?.reason ?? "unavailable");
          if (decision?.reason === "selection_changed") setUnavailableRunner(selectedRunner);
          return;
        }
        if (checkRunner && decision.kind === "customer" &&
          (previewDecision.kind !== "customer" || previewDecision.id !== decision.id ||
            previewDecision.revision !== decision.revision ||
            previewDecision.approvalRequired !== decision.approvalRequired ||
            (decision.approvalRequired && JSON.stringify(previewRegistration) !==
              JSON.stringify(settings?.customerExecutionRegistration)))) {
          setRunnerReviewProblem("review_changed");
          return;
        }
        if (checkInventory) {
          if (!transferredProjection?.sessionIsCurrent() || transferredProjection.workspaceId !== (workspaceId || undefined) ||
            !fresh?.complete || installedApps.state !== "ready") return;
          setNeedsFreshInstalledBeforeStart(false);
        }
        if (matches !== existingApps().map((app) => app.capsuleId).sort().join("\n")) return;
        let freshCustomerConsent = customerConsent;
        if (decision.kind === "customer" && decision.approvalRequired && !freshCustomerConsent) {
          if (billingReadOnly()) return;
          try {
            const currentConsent = await currentCustomerRunnerConsent(decision.id, settings!, {
              isCurrent: () => !disposed && sameSession() && currentWorkspaceId() === workspaceId &&
                clicked === installIntent(),
            });
            if (disposed || !sameSession() || currentWorkspaceId() !== workspaceId ||
              clicked !== installIntent()) return;
            if (!currentConsent) return setRunnerReviewProblem("unavailable");
            freshCustomerConsent = currentConsent;
          } catch {
            setRunnerReviewProblem("unavailable");
            return;
          }
        }
        setVerifyingInstalled(false);
        if (decision.kind === "operator") {
          if (billingReadOnly()) return;
          if (!consent || consent.id !== decision.id || consent.revision !== decision.revision ||
            consent.priceReviewId !== decision.priceReviewId || consent.label !== decision.label ||
            consent.totalInstallMaximumMicros !== decision.totalInstallMaximumMicros ||
            consent.createWhenReady !== (decision.totalInstallMaximumMicros === 200_000 && reviewedStoreInstall() && !chooseDeployment()) ||
            consent.installerMcp !== (decision.totalInstallMaximumMicros === 200_000 && installerMcpOffer() && !chooseDeployment()) ||
            consent.intent !== clicked || consent.workspaceId !== workspaceId ||
            consent.preferenceKey !== preference.key() || consent.localRevision !== preference.revision() ||
            consent.separateFrom !== separateFrom) {
            setRunnerReviewProblem("review_changed");
            return;
          }
        } else if (consent) {
          setRunnerReviewProblem("review_changed");
          return;
        }
        setRunnerReviewProblem(undefined);
        install(separateFrom, decision, consent, freshCustomerConsent);
      }).catch(() => {
        // Inventory errors are shown beside the existing-app list.
      }).finally(() => setVerifyingInstalled(false));
      return;
    }
    if (verifiedDecision?.kind === "customer" && verifiedDecision.approvalRequired && !customerConsent) return;
    setOpenSourceFields(false);
    setOpenPrivateSource(false);
    const selected = selectedSourceAuth();
    const choosing = choosingStoreConfiguration();
    const startWorkspaceId = currentWorkspaceId();
    const startRef = ref().trim();
    const expectedRelease = consent?.createWhenReady ? stableReview() : undefined;
    // The candidate-only list is unloaded when the attempt starts. Bind
    // source coordinates here and recheck the exact credential owner below,
    // without looking it up in a list that has been deliberately released.
    const startGit = gitUrl();
    const startPath = candidateSourcePath();
    const startModule = candidateModulePath();
    const startSourceAuthId = selected?.id;
    const storeSource = store();
    if (storeSource) {
      const parsed = splitTcsListingId(storeSource.listingId);
      if (parsed) {
        void ensureTcsDetail()
          .then(({ recordTcsListingEvent }) =>
            recordTcsListingEvent(storeSource.base, parsed.scope, parsed.slug, "install_start"),
          )
          .catch(() => {});
      }
    }
    preloadInstallScreen();
    void attempt.start(
      {
        url: startGit,
        ref: startRef,
        sourcePath: startPath,
        modulePath: startModule ?? "",
        ...(selected ? { authConnectionId: selected.id } : {}),
        ...(selectedRunner ? { runnerProfileId: selectedRunner } : {}),
        ...(verifiedDecision?.kind === "operator" ? { executionReview: {
          runnerProfileId: verifiedDecision.id,
          runnerPreferenceRevision: verifiedDecision.revision,
          payer: "operator" as const,
          priceReviewId: verifiedDecision.priceReviewId,
          ...(verifiedDecision.totalInstallMaximumMicros === 200_000
            ? { totalInstallMaximumMicros: 200_000 as const,
              ...(consent?.createWhenReady ? { createWhenReady: true as const,
                completeInBackground: true as const,
                ...(consent.installerMcp ? { allowInstallerMcp: true as const } : {}) } : {}) } : {}),
          acknowledged: true as const,
        } } : {}),
        ...(customerConsent ? { customerExecutionConsent: customerConsent } : {}),
      },
      {
        fromStore: fromStore(),
        ...(expectedRelease ? { expectedRelease,
          onReleaseChanged: () => setOutdatedReview(expectedRelease.commit) } : {}),
        autoApply: verifiedDecision?.kind === "customer" && !verifiedDecision.approvalRequired &&
          startRef !== candidateCommit(),
        onRunnerUnavailable: () => setUnavailableRunner(selectedRunner),
        isCurrent: () =>
          !disposed &&
          sameSession() &&
          currentWorkspaceId() === startWorkspaceId &&
          !submitted() &&
          !activityUnavailable() &&
          choosingStoreConfiguration() === choosing &&
          gitUrl() === startGit && candidateSourcePath() === startPath && candidateModulePath() === startModule &&
          ref().trim() === startRef && runnerProfile() === selectedRunner &&
          (stage() === "candidate"
            ? selectedSourceAuth()?.id
            : selected ? sourceChoice()?.id : undefined) === startSourceAuthId &&
          (!selected || (ownsConnections(selected.owner) &&
            selected.owner.route === browserCandidateRoute() && !installAttemptId(window.location.search))),
      },
    );
  };

  createEffect(() => {
    if (verifyingInstalled() || pendingStart() !== undefined || attemptId()) {
      preloadInstallScreen();
    }
  });

  createEffect(() => {
    setDocumentTitle(title() || t("installStore.title"));
  });

  // A pending install is not a replacement for a separate, usable app.
  // Keep the existing open/manage controls outside the submission form too.
  const ExistingInstances = () => (
    <div class="iv-existing-apps" data-testid="install-existing-apps">
      <Show when={existingApps().length > 1}>
        <p class="iv-muted">{t("installStore.installedCount", { count: existingApps().length })}</p>
      </Show>
      <For each={existingApps()}>{(app, index) => {
        const multiple = () => existingApps().length > 1 || submitted();
        const label = () => {
          const display = readableAppTitle(installedTitle(app), app.capsuleId);
          if (distinctLabels() && display) return display;
          const specific = multiple() && readableAppTitle(app.name, app.capsuleId);
          if (specific) return specific;
          const name = display || displayTitle();
          return existingApps().length > 1 ? name + " (" + (index() + 1) + ")" : name;
        };
        const route = () => openRoutes().get(app.capsuleId);
        const connectHref = () => createAppHandoffConnectHref(
          handoff(),
          appUrls().get(app.capsuleId),
          { capsuleId: app.capsuleId },
        );
        const anchor = () => {
          const resolved = route();
          return resolved && openRouteAnchor(resolved);
        };
        return (
          <div class="iv-existing-instance" role="group" aria-label={label()}>
            <Show when={multiple()}><p class="iv-instance-name">{label()}</p></Show>
            <div class="iv-action-row">
              <Show
                when={connectHref()}
                fallback={
                  <Show when={anchor()}>{(target) => (
                    <Button
                      variant="primary"
                      size="lg"
                      href={target().href}
                      target={target().target}
                      rel={target().rel}
                      icon={route()?.kind === "web" ? <ExternalLink size={16} /> : undefined}
                      aria-label={`${t("installStore.open")}: ${label()}`}
                    >
                      {t("installStore.open")}
                    </Button>
                  )}</Show>
                }
              >
                {(href) => {
                  const product = () => appHandoffProductLabel(handoff()!.product);
                  return (
                    <Button
                      variant="primary"
                      size="lg"
                      href={href()}
                      data-testid="install-existing-connect"
                      aria-label={`${t("installStore.connectExistingAndReturn", { product: product() })}: ${label()}`}
                    >
                      {t("installStore.connectExistingAndReturn", { product: product() })}
                    </Button>
                  );
                }}
              </Show>
              <Button
                variant={route() ? "secondary" : "primary"}
                size={route() ? "md" : "lg"}
                href={appPageHref(app.capsuleId)}
                aria-label={`${t("installStore.manageApp")}: ${label()}`}
              >
                {t("installStore.manageApp")}
              </Button>
              <Show when={app.updateAvailable}>
                <Button
                  variant="secondary"
                  href={appPageHref(app.capsuleId, "version")}
                  aria-label={`${t("app.version.update")}: ${label()}`}
                >
                  {t("app.version.update")}
                </Button>
              </Show>
            </div>
          </div>
        );
      }}</For>
    </div>
  );
  const [retryingInstalledApps, setRetryingInstalledApps] = createSignal(false);
  const retryInstalledApps = async (button?: HTMLButtonElement) => {
    if (retryingInstalledApps() || installedApps.loading) return;
    setRetryingInstalledApps(true);
    try {
      await refetchInstalledApps();
    } catch {
      // Rendered via installedApps.error.
    } finally {
      if (!disposed) {
        setRetryingInstalledApps(false);
        if (!installedApps.error && !partialInventory() && button) {
          queueMicrotask(() => {
            if (disposed || button.isConnected) return;
            const active = document.activeElement;
            if (!active || active === document.body || active === document.documentElement) {
              document.getElementById("iv-app-title")?.focus({ preventScroll: true });
            }
          });
        }
      }
    }
  };
  const RetryInstalledRead = () => (
    <>
      <p class="iv-error" role="alert">{t("installStore.installedReadFailed")}</p>
      <Button
        type="button"
        variant="secondary"
        busy={retryingInstalledApps() || installedApps.loading}
        onClick={(event) => void retryInstalledApps(event.currentTarget)}
      >
        {t("common.retry")}
      </Button>
    </>
  );
  // An unresolved status for this repository (or for an unknown one)
  // keeps this candidate read-only. The receipt itself has its own retry.
  const [retryActivityFrom, setRetryActivityFrom] = createSignal<HTMLButtonElement>();
  const activityUnavailable = () => !attemptId() &&
    (props.installActivity.unavailable(gitUrl()) || (retryActivityFrom() && checkingActivity()));
  // Opening an app with one verified, unfinished setup should lead straight
  // to its input sheet. The attempt route performs a fresh GET only. Never
  // replace a choice between apps, an edited Git link or an active operation.
  const entryWorkspace = currentWorkspaceId();
  let canResumeStoreEntry = Boolean(handoffStore && new URLSearchParams(location.search).size === 2);
  createEffect(() => {
    if (!canResumeStoreEntry) return;
    if (attemptId() || pendingStart() || verifyingInstalled() || activityUnavailable() ||
      entryWorkspace !== currentWorkspaceId() || location.pathname + location.search !== candidateRoute) {
      canResumeStoreEntry = false;
      return;
    }
    if (listing.loading || installedApps.loading || checkingActivity()) {
      onCleanup(onListInteraction(() => { canResumeStoreEntry = false; }));
      return;
    }
    if (listing.state !== "ready" || installedApps.state !== "ready") return;
    canResumeStoreEntry = false;
    const [pending, other] = submissions();
    const reviewedCommit = candidateCommit() ?? stableReview()?.commit;
    if (!pending?.awaitingInputs || other || !reviewedCommit || pending.source.ref !== reviewedCommit ||
      pending.source.url !== gitUrl() || (candidateCommit() && ref().trim() !== reviewedCommit) ||
      !resolvedListing()?.verifiedModulePath || listingInDevelopment() || sourceMismatch() ||
      existingApps().length || related().length || partialInventory() || !sameSession() ||
      (entryWorkspace && pending.workspaceId !== entryWorkspace) ||
      window.location.pathname + window.location.search !== candidateRoute) return;
    navigate(location.pathname + withInstallAttempt(location.search, pending.attemptId),
      { replace: true, state: installHistoryState(location) });
  });
  const clearPendingRunnerStart = () => {
    batch(() => {
      setPendingStart(undefined);
      if (!attemptId() && !runner()) setRunnerActive(false);
    });
  };
  // Cancel a queued install start before the lazy runner mounts if a
  // concurrent submission, activity read failure, or candidate edit
  // supersedes the snapshot captured on click.
  createEffect(() => {
    const pending = pendingStart();
    if (!pending) return;
    if (attemptId() || submitted() || activityUnavailable() || pending.options.isCurrent?.() === false) {
      clearPendingRunnerStart();
    }
  });
  createEffect(on(
    [ref, () => selectedSourceAuth()?.id, choosingStoreConfiguration, currentWorkspaceId],
    () => {
      if (!pendingStart() && !runnerLoadError()) return;
      clearPendingRunnerStart();
    },
    { defer: true },
  ));
  const retryActivity = (button: HTMLButtonElement) => {
    if (checkingActivity()) return;
    props.installActivity.retry(gitUrl());
    if (checkingActivity()) setRetryActivityFrom(button);
  };
  // Retain the retry target through the reader import and status GET. A
  // keyboard retry should lead to the recovered status, never to Install.
  createEffect(on(retryActivityFrom, (button) => {
    if (!button) return;
    let ownsFocus = document.activeElement === button;
    const stop = onListInteraction(() => { ownsFocus = false; });
    onCleanup(stop);
    createEffect(() => {
      if (checkingActivity()) return;
      queueMicrotask(() => {
        if (disposed || retryActivityFrom() !== button || checkingActivity()) return;
        setRetryActivityFrom(undefined);
        if (!ownsFocus || document.hidden || attemptId() || button.isConnected ||
          document.activeElement !== document.body) return;
        const target = document.querySelector<HTMLElement>(".iv-app-surface .iv-activity") ??
          document.getElementById("iv-app-title");
        if (target) restoreListFocus(target);
      });
    });
  }));

  // Late Store content can otherwise push the active field underneath
  // the mobile tab bar. Never move focus or scroll a different control.
  createEffect(on([() => listing.state, () => installedApps.state], () => {
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement) || active.id !== "install-source-ref") return;
    const frame = requestAnimationFrame(() => {
      if (active.isConnected && active === document.activeElement && !document.hidden) {
        active.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      }
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }, { defer: true }));

  const versionSummary = () => activeExecutionOffer()?.createWhenReady && stableReview()
    ? stableReview()!.tag
    : versionSummaryLabel(ref(), fromStore(), t);

  const needsInitialStoreDetailCoalesce = () => {
    const source = store();
    return Boolean(
      fromStore() &&
      source &&
      !attemptId() &&
      !cachedListing(source, pickedListing, storeGit()),
    );
  };
  const [initialStoreDetailSettled, setInitialStoreDetailSettled] = createSignal(
    !needsInitialStoreDetailCoalesce(),
  );
  const [initialStoreDetailTimedOut, setInitialStoreDetailTimedOut] = createSignal(false);
  if (!initialStoreDetailSettled()) {
    const timer = setTimeout(() => {
      if (!disposed) setInitialStoreDetailTimedOut(true);
    }, INITIAL_STORE_DETAIL_COALESCE_MS);
    onCleanup(() => clearTimeout(timer));
  }
  createEffect(() => {
    if (initialStoreDetailSettled()) return;
    if (!needsInitialStoreDetailCoalesce()) {
      setInitialStoreDetailSettled(true);
      return;
    }
    const listingSettled = !listing.loading && listing.state !== "unresolved";
    const metaSettled =
      Boolean(peekStoreMeta()) ||
      (!storeMetaResource.loading && storeMetaResource.state !== "unresolved");
    const installedSettled = !installedApps.loading && installedApps.state !== "unresolved";
    if (listingSettled && metaSettled && installedSettled) {
      setInitialStoreDetailSettled(true);
    }
  });
  const holdInitialStoreDetail = () =>
    !initialStoreDetailSettled() &&
    !initialStoreDetailTimedOut() &&
    needsInitialStoreDetailCoalesce();

  const startingDirect = () =>
    stage() === "starting" ||
    (stage() === "candidate" && (verifyingInstalled() || pendingStart() !== undefined));

  const preparing = () => (
    <section class="iv-workbench iv-start-progress">
      <InstallProgressCard
        stage="preparing"
        statusText={t(verifyingInstalled()
          ? "installStore.progress.checkingApps"
          : attemptId() && !attempt.isFreshSession() ? "installStore.checkingSavedApp" : "installStore.progress.preparingHuman")}
        testId="install-starting-progress"
        dataProgress="starting"
      />
    </section>
  );

  const runnerErrorFallback = (error: unknown, retry: () => void) => {
    const unrequested = error instanceof OfflineRouteError;
    const staleAsset = !unrequested &&
      (Boolean(failedRouteModule(error)) || isLikelyStaleAssetError(error));
    // Isolate only chunk/offline load failures here; unexpected readiness or
    // application render errors must bubble to RouteErrorBoundary so the page
    // fails closed cleanly.
    if (!unrequested && !staleAsset) throw error;
    if (!unrequested) console.error("[dashboard] Install runner error", error);
    const offline = createOfflineState();
    setRunnerLoadError(true);
    onCleanup(() => {
      setRunnerLoadError(false);
      if (!unrequested) cancelDashboardRecovery(error);
    });
    if (staleAsset && !offline()) {
      const frame = requestAnimationFrame(() => reloadForStaleAsset(error));
      onCleanup(() => cancelAnimationFrame(frame));
    }
    createEffect(on(attemptId, (id) => {
      if (id) retry();
    }, { defer: true }));
    return (
      <section class="iv-workbench" role="alert" data-testid="install-runner-load-error">
        <p class="iv-error">
          {unrequested
            ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
            : t(offline() ? "errorBoundary.routeOffline"
              : staleAsset ? "errorBoundary.routeInterrupted" : "errorBoundary.routeBody")}
        </p>
        <div class="iv-action-row">
          <Show when={!staleAsset}>
            <Button
              type="button"
              variant="primary"
              disabled={unrequested && offline()}
              onClick={(event) => {
                if (unrequested && offline()) return;
                const button = event.currentTarget;
                preloadInstallScreen();
                retry();
                queueMicrotask(() => {
                  if (disposed || button.isConnected) return;
                  const active = document.activeElement;
                  if (!active || active === document.body || active === document.documentElement) {
                    const target =
                      document.querySelector<HTMLElement>("[data-stage-heading]") ??
                      document.getElementById("iv-app-title");
                    target?.focus({ preventScroll: true });
                  }
                });
              }}
            >
              {t("errorBoundary.tryAgain")}
            </Button>
          </Show>
          <Show when={!unrequested}>
            <Button
              type="button"
              variant={staleAsset ? "primary" : "secondary"}
              busy={checkingDashboardAsset(error)}
              disabled={offline()}
              onClick={() => {
                if (!offline()) reloadDashboard(error);
              }}
            >
              {t("errorBoundary.reload")}
            </Button>
          </Show>
          <Show when={!attemptId()}>
            <Button
              type="button"
              variant="ghost"
              onClick={(event) => {
                const button = event.currentTarget;
                batch(() => {
                  setPendingStart(undefined);
                  setRunnerActive(false);
                });
                queueMicrotask(() => {
                  if (disposed || button.isConnected) return;
                  const active = document.activeElement;
                  if (!active || active === document.body || active === document.documentElement) {
                    const primaryInstall = document.querySelector<HTMLElement>(
                      '[data-testid="install-start"] button[type="submit"]:not([disabled]), [data-testid="install-start"] .tg-btn-primary:not([disabled])',
                    );
                    const target = primaryInstall?.isConnected
                      ? primaryInstall
                      : document.getElementById("iv-app-title");
                    target?.focus({ preventScroll: true });
                  }
                });
              }}
            >
              {t("common.cancel")}
            </Button>
          </Show>
        </div>
      </section>
    );
  };

  // A source on its own fits beneath the name. Avoid a full-width strip
  // for a single host, especially when its label arrives after the form.
  const hostOnly = () => standaloneStoreLink() || (!publisher() && !(fromStore() && listed()?.category?.trim()))
    ? sourceHostLabel(gitUrl()) : undefined;
  const metaStripItems = createMemo(() => {
    const items: { readonly label: string; readonly value: string }[] = [];
    const category = fromStore() ? listed()?.category?.trim() : undefined;
    if (category) {
      const meta = storeMeta();
      items.push({
        label: t("installStore.metaCategory"),
        value: meta ? meta.tcsCategoryLabel(category, locale()) : category,
      });
    }
    const pub = publisher();
    if (pub && !standaloneStoreLink()) {
      items.push({
        label: t("installStore.metaPublisher"),
        value: pub,
      });
    }
    const host = sourceHostLabel(gitUrl());
    if (host && !hostOnly()) {
      items.push({
        label: t("installStore.metaSource"),
        value: host,
      });
    }
    return items;
  });

  const keepInlineConnectionFocusVisible = (event: FocusEvent) => {
    const field = event.target;
    if (!(field instanceof HTMLElement) || !field.closest(".iv-inline-connect")) return;
    requestAnimationFrame(() => {
      if (!field.isConnected) return;
      const tabs = document.querySelector<HTMLElement>(".mobile-tabs");
      const header = document.querySelector<HTMLElement>(".topbar");
      if (!tabs || getComputedStyle(tabs).display === "none") return;
      const top = (header?.getBoundingClientRect().bottom ?? 0) + 8;
      const visualBottom = window.visualViewport
        ? window.visualViewport.offsetTop + window.visualViewport.height : window.innerHeight;
      const bottom = Math.min(tabs.getBoundingClientRect().top, visualBottom) - 8;
      const rect = field.getBoundingClientRect();
      if (bottom <= top) return;
      const delta = rect.height > bottom - top || rect.top < top
        ? rect.top - top
        : rect.bottom > bottom ? rect.bottom - bottom : 0;
      if (delta) window.scrollBy(0, delta);
    });
  };

  return (
    <HomeLinkInInstallHeader.Provider value={() => activityReturn(location) === "/"}>
      <div class="iv-page iv-configure-page" data-install-state={stage()}>
      <Show when={activityReturn(location)} fallback={
        <a class="iv-back-link" href={backToCatalogue() ? "/new" : GIT_INSTALL_ENTRY} onClick={returnToSource}>
          <ArrowLeft size={18} aria-hidden="true" />{t(backToCatalogue() ? "installStore.back" : "installStore.backToGit")}
        </a>
      }>
        {(href) => <A class="iv-back-link" href={href()} state={visit() ? (href() === "/new" ? { browseTab: true, takosumiStoreActivityReturn: visit()!.key } : { browseTab: true }) : undefined}>
          <ArrowLeft size={18} aria-hidden="true" />{t(href() === "/" ? "app.backHome" : "installStore.back")}
        </A>}
      </Show>
      <article
        class="iv-app-surface"
        aria-labelledby="iv-app-title"
        data-route-pending={holdInitialStoreDetail() ? "" : undefined}
        onFocusIn={keepInlineConnectionFocusVisible}
      >
        <Show when={holdInitialStoreDetail()}>
          <section class="iv-workbench iv-start-progress">
            <InstallProgressCard
              stage="preparing"
              statusText={t("common.loading")}
              testId="install-store-initial-pending"
            />
          </section>
        </Show>
        <header
          class="iv-app-detail iv-app-head"
          data-testid="install-app-header"
          data-store-meta={store() ? (storeMeta() ? "ready" : "fallback") : undefined}
          hidden={holdInitialStoreDetail()}
        >
          <div class="iv-app-identity">
            <AppFace
              name={displayTitle()}
              iconUrl={listed()?.iconUrl ?? presentation()?.iconUrl}
              class="iv-app-icon"
              monogramFrameClass={`iv-app-monogram iv-app-tone-${appMonogramTone(listed()?.category)}`}
            />
            <div class="iv-app-intro">
              <h1 id="iv-app-title" tabindex="-1">{displayTitle()}</h1>
              <Show when={hostOnly()}>{(host) =>
                <span class="iv-app-source">{t("installStore.metaSource")} <bdi>{host()}</bdi></span>
              }</Show>
              <Show when={publisher() || (fromStore() && Boolean(storeMeta()?.StoreRating) && listed()?.rating && listed()!.rating!.count > 0)}>
                <div class="iv-app-meta">
                  <Show when={publisher()}>{(name) => <span class="iv-app-publisher">{name()}</span>}</Show>
                  <Show when={fromStore() ? storeMeta()?.StoreRating : undefined} keyed>
                    {(Rating) => <Rating rating={listed()?.rating} locale={locale()} />}
                  </Show>
                </div>
              </Show>
              <Show when={listingInDevelopment()}>
                <p class="iv-app-badge" data-testid="install-in-development">{t("installStore.inDevelopment")}</p>
              </Show>
            </div>
          </div>
          <Show when={listingBadge()}>{(text) => <p class="iv-app-badge">{text()}</p>}</Show>
        </header>

        <Show when={!holdInitialStoreDetail() && handoff()}>
          {(context) => {
            const product = () => appHandoffProductLabel(context().product);
            return (
              <aside class="iv-handoff" role="status" data-testid="install-handoff-notice">
                <strong>{product()}</strong>
                <p>{t("installStore.handoffReturnHint", { product: product() })}</p>
              </aside>
            );
          }}
        </Show>

        <Show when={!holdInitialStoreDetail() && listingUnavailable()}>
          <div class="iv-error" role="alert">{t("installStore.listingUnavailable")}</div>
          <Show when={isListingCandidate() && gitUrl() && hasPreviousInstall() && !showSeparateInstall()}>
            {sourceProvenance()}
          </Show>
        </Show>
        <Show when={!holdInitialStoreDetail() && isListingCandidate() && (listingReadFailed() || retryingListing())}>
          <div class="iv-detail-retry">
            <p role="alert">{t("installStore.listingReadFailed")}</p>
            <Button
              type="button"
              variant="secondary"
              busy={retryingListing() || listing.loading}
              onClick={(event) => void retryListing(event.currentTarget)}
            >
              {t("installStore.retryListing")}
            </Button>
          </div>
        </Show>

        <Show when={!holdInitialStoreDetail() && isListingCandidate() && !sourceMismatch() && related().length}>
          <section class="iv-activities iv-related" aria-labelledby="iv-related-title" data-testid="install-related-activity">
            <h2 id="iv-related-title">{t("installStore.relatedInstalls")}</h2>
            <For each={related().map(row => row.attemptId)}>{(id, index) => {
              const row = () => related()[index()]!;
              const label = () => {
                const current = row();
                const currentVersion = versionSummaryLabel(current.source.ref, fromStore(), t);
                const same = related().filter(item => item.label === current.label &&
                  item.modulePath === current.modulePath &&
                  versionSummaryLabel(item.source.ref, fromStore(), t) === currentVersion);
                return same.length < 2 ? current.label
                  : current.label + " (" + (same.findIndex(item => item.attemptId === id) + 1) + ")";
              };
              return (
                <A
                  class="iv-activity"
                  href={row().href}
                  state={{ activityOrigin: "store" }}
                  onPointerEnter={preloadInstallScreen}
                  onFocus={preloadInstallScreen}
                  onTouchStart={preloadInstallScreen}
                >
                  <span class="iv-activity-name">
                    <strong>{label()}</strong>
                    <span><bdi>{row().modulePath}</bdi> · <bdi>{versionSummaryLabel(row().source.ref, fromStore(), t)}</bdi></span>
                  </span>
                  <span class="iv-activity-status" data-stage={row().stage}>
                    {installActivityLabel(row().stage, locale())}
                    <ArrowRight size={16} aria-hidden="true" />
                  </span>
                </A>
              );
            }}</For>
          </section>
        </Show>

        <Show when={showRunner()}>
          <ErrorBoundary fallback={runnerErrorFallback}>
            <Suspense fallback={preparing()}>
              <InstallAttemptRunner
                principalId={props.principalId}
                accountId={props.accountId}
                attemptId={attemptId}
                fromStore={fromStore}
                selectedGitUrl={selectedGitUrl}
                gitUrl={gitUrl}
                title={title}
                candidateSourcePath={candidateSourcePath}
                storeModulePath={() => listed()?.source.path}
                hasStoreOrPrefill={() => Boolean(store() || prefill())}
                handoff={handoff}
                browse={browse}
                takeInputs={takeInputs}
                sameSession={sameSession}
                verifyingInstalled={verifyingInstalled}
                pendingStart={pendingStart}
                clearPendingStart={(request) => setPendingStart((current) => current === request ? undefined : current)}
                onReady={setRunner}
                onEditSourceReady={(openPrivate) => {
                  // Editing a saved attempt explicitly resumes its setup.
                  setShowSeparateInstall(true);
                  setOpenSourceFields(true);
                  if (openPrivate) {
                    setOpenPrivateSource(true);
                    setConnectionsDisclosureOpened(true);
                  }
                }}
                renderProvenance={() => gitUrl() ? sourceProvenance() : undefined}
              />
            </Suspense>
          </ErrorBoundary>
        </Show>

        <Show when={!holdInitialStoreDetail() && !runnerLoadError() && !sourceMismatch() && !completed()}>
          <Switch>
            <Match when={stage() === "candidate" && pendingStart() === undefined &&
              (submitted() || activityUnavailable() || (!startingDirect() && checkingInstall()))}>
              <section class="iv-workbench iv-start">
                <Show when={!submitted() && !activityUnavailable()}>
                  <p class="iv-activity-check" role="status" data-testid="install-activity-pending">
                    <Spinner decorative size={16} />{t("installStore.progress.checkingApps")}
                  </p>
                </Show>
                <Show when={submitted()}>
                  <div class="iv-activities" classList={{ "iv-single-progress": submissions().length === 1 && !existingApps().length }} data-testid="install-saved-activity">
                    <For each={submissions().map(row => row.attemptId)}>{(id, index) => {
                      const row = () => submissions()[index()]!;
                      const label = () => {
                        const name = row().label;
                        const same = submissions().filter(item => item.label === name);
                        if (same.length < 2) return name;
                        return name + " (" + (same.findIndex(item => item.attemptId === id) + 1) + ")";
                      };
                      return (
                        <A
                          class="iv-activity"
                          href={location.pathname + withInstallAttempt(location.search, id)}
                          replace
                          state={installHistoryState(location)}
                          onPointerEnter={preloadInstallScreen}
                          onFocus={preloadInstallScreen}
                          onTouchStart={preloadInstallScreen}
                        >
                          <Show when={submissions().length > 1 || existingApps().length}>
                            <strong>{label()}</strong>
                          </Show>
                          <span class="iv-activity-status" data-stage={row().stage}>
                            {installActivityLabel(row().stage, locale())}
                            <ArrowRight size={16} aria-hidden="true" />
                          </span>
                        </A>
                      );
                    }}</For>
                  </div>
                </Show>
                <Show when={activityUnavailable()}>
                  <div class="install-status-notice" data-testid="install-activity-unavailable">
                    <p role="alert">{t("installStore.activityUnavailable")}</p>
                    <button type="button" class="tg-btn tg-btn-secondary"
                      aria-busy={checkingActivity()}
                      aria-disabled={checkingActivity()}
                      onClick={event => retryActivity(event.currentTarget)}>
                      {t(checkingActivity() ? "common.loading" : "common.retry")}
                    </button>
                  </div>
                </Show>
                <Show when={existingApps().length}><ExistingInstances /></Show>
                <Show when={installedApps.error || partialInventory() || retryingInstalledApps()}><RetryInstalledRead /></Show>
              </section>
            </Match>
            <Match when={!showRunner() && startingDirect()}>{preparing()}</Match>
            <Match when={startingDirect()}>{null}</Match>
            <Match when={isListingCandidate() && !gitUrl() && (listingReadFailed() || listingUnavailable() || retryingListing())}>
              {null}
            </Match>
            <Match when={stage() === "candidate"}>
              <section class="iv-workbench iv-start" data-testid="install-start">
                <Show when={existingApps().length}><ExistingInstances /></Show>
                <Show when={hasPreviousInstall()}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    class="iv-separate-install-toggle"
                    data-testid="install-separate-toggle"
                    aria-expanded={showSeparateInstall()}
                    onClick={() => setShowSeparateInstall(!showSeparateInstall())}
                  >
                    {t("installStore.addSeparateApp")}
                    <ChevronDown size={16} aria-hidden="true" />
                  </Button>
                </Show>
                <Show when={!hasPreviousInstall() || showSeparateInstall()}>
                  <Show when={attempt.error()}>
                    {(message) => (
                      <Show when={runner()?.reviewManagement() && restoredRunner()?.compute === "operator" &&
                        sameSession() && !billingReadOnly()}
                        fallback={<div class="iv-error" role="alert">{message()}</div>}>
                        <section class="install-status-notice" data-testid="install-management-review">
                          <p role="alert">{message()}</p>
                          <p id={billingHintId}>{t(nativeBillingAvailable() && safeBillingReturn()
                            ? "installStore.managementReturn" : "installStore.managementReturnLegacy")}</p>
                          <Button variant="secondary" href={nativeBillingAvailable() && safeBillingReturn()
                            ? "/account/usage?intent=management" : WORKSPACE_BILLING_ROUTE}
                            target={nativeBillingAvailable() && safeBillingReturn() ? undefined : "_blank"}
                            rel={nativeBillingAvailable() && safeBillingReturn() ? undefined : "noopener noreferrer"}
                            onClick={() => { if (nativeBillingAvailable() && safeBillingReturn()) rememberBillingReturn(); }}
                            aria-describedby={billingHintId}>
                            {t("installStore.reviewManagement")}
                            <Show when={!nativeBillingAvailable() || !safeBillingReturn()}><ExternalLink size={16} aria-hidden="true" /></Show>
                          </Button>
                        </section>
                      </Show>
                    )}
                  </Show>
                  <Show when={candidateCommit() && ref().trim() === candidateCommit()}>
                    <aside class="install-status-notice iv-candidate-note" data-testid="store-candidate">
                      <strong>{t("installStore.selectedCandidate")} · <code>{candidateCommit()!.slice(0, 7)}</code></strong>
                      <p>{t("installStore.candidateHint")}</p>
                    </aside>
                  </Show>
                  <Show when={!runnerSettingsLoading() && missingRunner()}>
                    <section class="install-status-notice install-recovery iv-runner-settings-required" data-testid="runner-settings-required">
                      <p role="alert">{t(preference.value() === null
                        ? "installStore.runnerStorageUnavailable" : "installStore.runnerProfileUnavailable")}</p>
                      <Show when={runnerRetryFailed()}>
                        <p role="status">{t("installStore.runnerRetryFailed")}</p>
                      </Show>
                      <Button variant="primary" href="/account#runner-settings" target="_blank" rel="noopener noreferrer"
                        onClick={watchSettingsReturn}>
                        {t("installStore.runnerSettings")}
                        <ExternalLink size={16} aria-hidden="true" />
                      </Button>
                      <Button type="button" variant="ghost" busy={verifyingInstalled()} disabled={verifyingInstalled()} onClick={() => void retryRunner()}>
                        {t("common.retry")}
                      </Button>
                    </section>
                  </Show>
                  <Show when={runnerSettingsLoading()}>
                    <p role="status" class="iv-setup-note">{t("installStore.executionChecking")}</p>
                  </Show>
                  <Show when={!missingRunner() && !runnerSettingsLoading() && runnerBlockReason()}>
                    {(reason) => <section class="iv-execution-blocked" data-testid="install-execution-blocked">
                      <ExecutionRecovery reason={reason()} busy={verifyingInstalled()}
                        operator={candidateRunnerSettings()?.profiles.some((item) =>
                          item.id === runnerProfile() && item.operatorCompute === true &&
                          candidateRunnerSettings()?.preference?.runnerProfileId === item.id &&
                          candidateRunnerSettings()?.executionReviews?.[item.id]?.status === reason()) === true}
                        onSettings={watchSettingsReturn}
                        onBilling={nativeBillingAvailable() && safeBillingReturn() && sameSession()
                          ? rememberBillingReturn : undefined}
                        recheck={() => void retryRunner()} />
                    </section>}
                  </Show>
                  <Show when={!needsExecutionSetup() && !runnerSettingsLoading() && paidReadOnly()}>
                    <p class="iv-setup-note" role="status" data-testid="install-execution-read-only">
                      {t("installStore.runnerReadOnly")}
                    </p>
                  </Show>
                  <Show when={stage() === "candidate" ? installSettingsMount() : undefined}>
                    {(mount) => <Portal mount={mount()}>
                      <Show when={!runnerSettingsLoading() && !missingRunner() && !activeExecutionOffer() && !paidReadOnly() && restoredRunner()}>
                        {(profile) => <p class="iv-setup-note" data-testid="runner-settings-restored">
                          {t("installStore.runnerProfile")} · <bdi style={{ "overflow-wrap": "anywhere" }}>{profile().label}</bdi>
                          <Show when={profile().compute}>
                            <br />{t(profile().compute === "operator" ? "installStore.runnerOperatorSummary" : "installStore.runnerCustomerCost")}
                          </Show>
                        </p>}
                      </Show>
                      <Show when={!restoredRunner() && customerDestination()}>
                        {(destination) => <p class="iv-setup-note" data-testid="install-customer-execution-consent">
                          {t("installStore.runnerProfile")} · <bdi>{destination().label}</bdi><br />
                          {t("installStore.runnerCustomerCost")}
                        </p>}
                      </Show>
                      <Show when={activeExecutionOffer()}>
                        {(offer) => <div class="iv-install-settings-content" data-testid="install-execution-settings">
                          <div class="iv-destination-row">
                            <h3>{t(offer().createWhenReady ? "installStore.combinedTitle"
                              : chooseDeployment() ? "installStore.chooseAfterPreparation" : "installStore.executionConsentTitle")}</h3>
                            <Show when={offer().totalInstallMaximumMicros === 200_000 && reviewedStoreInstall()}>
                              <button type="button" class="iv-destination-switch" disabled={verifyingInstalled()}
                                onClick={() => setChooseDeployment(!chooseDeployment())}>
                                {t(chooseDeployment() ? "installStore.useSameHost" : "installStore.chooseOtherHost")}
                              </button>
                            </Show>
                          </div>
                          <dl class="iv-install-facts">
                            <div>
                              <dt>{t("installStore.runnerProfile")}</dt>
                              <dd><bdi>{offer().label}</bdi>
                                <Show when={!offer().createWhenReady}>
                                  <span>{t("installStore.runnerOperatorSummary")}</span>
                                </Show>
                              </dd>
                            </div>
                            <div>
                              <dt>{t("installStore.installCharge")}</dt>
                              <dd>
                                <span id="iv-preparation-price">{t(offer().createWhenReady ? "installStore.allInCap" :
                                  offer().totalInstallMaximumMicros === 200_000
                                  ? "installStore.combinedCap" : "installStore.executionConsentCap")}</span>
                                <Show when={offer().createWhenReady}>
                                  <span>{t("installStore.installPriceParts")}</span>
                                </Show>
                              </dd>
                            </div>
                            <div>
                              <dt>{t("installStore.billing")}</dt>
                              <dd>
                                <span>{t("installStore.planSharedBase")}</span>
                                <Show when={offer().createWhenReady} fallback={
                                  <span id="iv-install-price">{t(offer().totalInstallMaximumMicros === 200_000
                                    ? "installStore.combinedHint" : "installStore.executionConsentHint")}</span>
                                }>
                                  <span>{t("installStore.hostedUsage")}</span>
                                </Show>
                              </dd>
                            </div>
                          </dl>
                          <Show when={offer().createWhenReady}><p>{t("installStore.createIfReady")}</p></Show>
                        </div>}
                      </Show>
                    </Portal>}
                  </Show>
                  <Show when={!needsExecutionSetup() && !runnerSettingsLoading() && customerPreparation()}>
                    <p class="iv-setup-note" id="iv-customer-preparation" data-testid="install-customer-approval-required">
                      {t("installStore.runnerProfile")} · <bdi>{customerDestination()!.label}</bdi><br />
                      {t("installStore.runnerCustomerApproval")}
                    </p>
                  </Show>
                  <Show when={activeExecutionOffer()}>
                    {(offer) => <section class="iv-execution-consent" data-testid="install-execution-consent">
                      <Show when={reviewAfterPreparation()}>
                        <p class="muted" id="iv-preparation-review" data-testid="install-store-paid-preparation-review">
                          {t("installStore.storePreparationReview")}
                        </p>
                      </Show>
                      <Show when={offer().createWhenReady && offer().installerMcp}>
                        <p id="iv-installer-mcp-consent" data-testid="install-installer-mcp-consent">
                          {t("installStore.installerMcpConsent")}
                        </p>
                      </Show>
                      <Show when={existingApps().length > 0 || related().length > 0 || partialInventory()}>
                        <p>{t("installStore.installAnotherHint")}</p>
                      </Show>
                      <Show when={!billingReadOnly()} fallback={<p role="status">{t("installStore.runnerReadOnly")}</p>}>
                        <Button type="button" variant="primary" busy={verifyingInstalled()} disabled={!canStartInstall() || verifyingInstalled()}
                          aria-describedby={offer().createWhenReady && offer().installerMcp
                            ? "iv-installer-mcp-consent" : reviewAfterPreparation() ? "iv-preparation-review" : undefined}
                          onClick={() => install(offer().separateFrom, undefined, offer())}>
                          {t(offer().createWhenReady ? "installStore.installNowButton" :
                            offer().totalInstallMaximumMicros === 200_000
                            ? "installStore.combinedButton" : "installStore.executionConsentButton")}
                        </Button>
                      </Show>
                    </section>}
                  </Show>
                  <form
                    id="install-start-form"
                    class="iv-form"
                    onKeyDown={guardImeEnter}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!activeExecutionOffer()) install();
                    }}
                  >
                    <Show when={!runnerSettingsLoading() && !needsExecutionSetup() && !paidReadOnly() && !activeExecutionOffer()}>
                      <Show
                        when={existingApps().length > 0 || related().length > 0}
                        fallback={
                          <div class="iv-decision">
                            <div class="iv-action-row">
                              <Button
                                type="submit"
                                variant="primary"
                                size="lg"
                                aria-describedby={customerPreparation() ? "iv-customer-preparation" : undefined}
                                busy={attempt.mutating() === "start" || listing.loading || installedApps.loading}
                                disabled={!canStartInstall() || verifyingInstalled()}
                                onPointerEnter={preloadInstallScreen}
                                onFocus={preloadInstallScreen}
                                onTouchStart={preloadInstallScreen}
                              >
                                {partialInventory() && !needsFreshInstalledBeforeStart()
                                  ? t("installStore.installSeparate")
                                  : customerPreparation()
                                    ? t("installStore.executionConsentButton")
                                    : t("installStore.prepare")}
                              </Button>
                            </div>
                            <Show when={partialInventory() && !needsFreshInstalledBeforeStart()}>
                              <p class="iv-start-hint">{t("installStore.installAnotherHint")}</p>
                            </Show>
                          </div>
                        }
                      >
                        <div class="iv-install-another">
                          <Button
                            type={related().length ? "button" : "submit"}
                            variant="ghost"
                            size="sm"
                            busy={attempt.mutating() === "start" || installedApps.loading}
                            disabled={!canStartInstall() || verifyingInstalled()}
                            onPointerEnter={preloadInstallScreen}
                            onFocus={preloadInstallScreen}
                            onTouchStart={preloadInstallScreen}
                            onClick={event => {
                              if (!related().length) return;
                              event.preventDefault();
                              install(relatedIds());
                            }}
                          >
                            {related().length ? t("installStore.installSeparate")
                              : handoff() ? t("installStore.createNewAnother") : t("installStore.prepareAnother")}
                          </Button>
                          <p class="iv-start-hint">{t("installStore.installAnotherHint")}</p>
                        </div>
                      </Show>
                    </Show>
                  </form>
                </Show>
                <Show when={installedApps.error || partialInventory() || retryingInstalledApps()}>
                  <RetryInstalledRead />
                </Show>
              </section>
            </Match>
          </Switch>
        </Show>

        <Show when={!holdInitialStoreDetail() && ((stage() === "candidate" && !startingDirect() && !sourceMismatch() && !completed()) || (runnerLoadError() && !attemptId()))}>
          <Show when={metaStripItems().length > 0}>
            <dl class="iv-meta-strip" data-testid="install-app-meta-strip">
              <For each={metaStripItems()}>
                {(item) => (
                  <div class="iv-meta-strip-item">
                    <dt>{item.label}</dt>
                    <dd>{item.value}</dd>
                  </div>
                )}
              </For>
            </dl>
          </Show>
          <Show when={fromStore() && listed()}>
            {(item) => (
              <Show
                when={storeMeta()?.StoreProductSection}
                keyed
                fallback={
                  <Show when={description()}>
                    {(text) => (
                      <div class="iv-store-product">
                        <section class="iv-app-summary">
                          <p class="iv-app-description">{text()}</p>
                        </section>
                      </div>
                    )}
                  </Show>
                }
              >
                {(ProductSection) => (
                  <ProductSection
                    listing={item()}
                    appName={title()}
                    description={description()}
                    locale={locale()}
                  />
                )}
              </Show>
            )}
          </Show>
          <Show when={standaloneStoreLink() && listingMatchesCandidate() &&
            resolvedListing()?.verifiedModulePath && description()}>
            {(text) => <p class="iv-app-description">{text()}</p>}
          </Show>
          <Show when={(!standaloneStoreLink() || !checkingInstall()) && (!hasPreviousInstall() || showSeparateInstall())}>
            <details
              class="iv-disclosure iv-choice iv-version-choice iv-start-version"
              data-testid="install-source-fields"
              ref={(element) => {
                createEffect(() => {
                  if (!openSourceFields()) return;
                  element.open = true;
                  setOpenSourceFields(false);
                });
              }}
            >
              <summary>
                <span>{t("installStore.installSettings")}</span>
                <ChevronDown size={16} aria-hidden="true" />
              </summary>
              <div class="iv-choice-content">
                <div ref={setInstallSettingsMount} />
                <p class="iv-muted">{t("installStore.versionLabel")} · {versionSummary()}</p>
                <Show when={fromStore()}>
                  <div class="iv-version-modes" classList={{ "iv-with-candidate": !!candidateCommit() }}
                    role="group" aria-label={t("installStore.versionLabel")}>
                    <Show when={candidateCommit()}>
                      {(commit) => <Button type="button" size="sm" variant="ghost"
                        aria-pressed={ref().trim() === commit()} onClick={() => setRef(commit())}>
                        {t("installStore.candidateVersion")}
                      </Button>}
                    </Show>
                    <Button type="button" size="sm" variant="ghost" aria-pressed={!ref().trim()}
                      onClick={() => setRef("")}>{t("installStore.latest")}</Button>
                    <Button type="button" size="sm" variant="ghost" aria-pressed={ref().trim() === "HEAD"}
                      onClick={() => setRef("HEAD")}>{t("installStore.developmentPreview")}</Button>
                  </div>
                </Show>
                <Show when={candidateCommit()}>
                  {(commit) => (
                    <>
                      <Show when={!fromStore() && ref().trim() !== commit()}>
                        <Button type="button" variant="secondary" onClick={() => setRef(commit())}>
                          {t("installStore.candidateVersion")} · {commit().slice(0, 7)}
                        </Button>
                      </Show>
                      <Show when={prefill()?.ref && prefill()!.ref !== ref().trim() &&
                        prefill()!.ref !== commit() && (!fromStore() || prefill()!.ref !== "HEAD")}>
                        <Button type="button" variant="secondary" onClick={() => setRef(prefill()!.ref!)}>
                          {t("installStore.restoreLinkVersion")}
                        </Button>
                      </Show>
                    </>
                  )}
                </Show>
                <FormField
                  label={t("installStore.sourceRef")}
                  hint={fromStore() ? undefined : t("installStore.sourceRefHint")}
                >
                  <Input
                    id="install-source-ref"
                    name="ref"
                    form="install-start-form"
                    value={ref()}
                    placeholder={fromStore() ? t("installStore.sourceRefStable") : undefined}
                    spellcheck={false}
                    onKeyDown={guardImeEnter}
                    onInput={(event) => setRef(event.currentTarget.value)}
                  />
                </FormField>
                <Show when={canChooseStoreConfiguration() || choosingStoreConfiguration()}>
                  <FormField
                    label={t("installStore.configuration")}
                    error={choosingStoreConfiguration() && !listing.loading && !canChooseStoreConfiguration()
                      ? t("installStore.configurationChoiceUnavailable") : undefined}
                  >
                    <Select
                      id="install-source-configuration"
                      name="configuration"
                      form="install-start-form"
                      value={choosingStoreConfiguration() ? "choose" : "store"}
                      disabled={attempt.mutating() === "start"}
                      onChange={(event) => setChooseStoreConfiguration(event.currentTarget.value === "choose")}
                    >
                      <option value="store" selected={!choosingStoreConfiguration()}>{t("installStore.configurationStoreDefault")}</option>
                      <option value="choose" selected={choosingStoreConfiguration()}>{t("installStore.configurationChooseFromSource")}</option>
                    </Select>
                  </FormField>
                </Show>
                <Show when={gitUrl()}>
                  <div class="iv-details-provenance">
                    <p class="iv-details-label">{t("installStore.provenance")}</p>
                    {sourceProvenance()}
                  </div>
                </Show>
                <Show when={connectionOwner()}>
                  <details
                    class="iv-disclosure iv-sub-disclosure"
                    data-testid="install-private-source"
                    ref={(element) => {
                      createEffect(() => {
                        if (!openPrivateSource()) return;
                        element.open = true;
                        setOpenPrivateSource(false);
                      });
                    }}
                    onToggle={(event) => {
                      if (event.currentTarget.open) setConnectionsDisclosureOpened(true);
                    }}
                  >
                    <summary>
                      <span>{t("installStore.privateSourceOptions")}</span>
                      <ChevronDown size={16} aria-hidden="true" />
                    </summary>
                    <div class="iv-sub-disclosure-body">
                      <Show when={connections.loading && !retryingConnections()}>
                        <p class="iv-muted" role="status">{t("common.loading")}</p>
                      </Show>
                      <Show when={connections.error || retryingConnections()}>
                        <p class="iv-error" role="alert">{t("installStore.sourceConnectionsLoadFailed")}</p>
                        <Button
                          type="button"
                          variant="secondary"
                          busy={retryingConnections() || connections.loading}
                          onClick={(event) => retryConnections(event.currentTarget)}
                        >
                          {t("common.retry")}
                        </Button>
                      </Show>
                      <Show when={sourceConnections().length > 0}>
                        <FormField label={t("installStore.sourceAuth")}>
                          <Select
                            form="install-start-form"
                            value={selectedSourceAuth()?.id ?? ""}
                            onChange={(event) => setSourceAuth(event.currentTarget.value)}
                          >
                            <option value="">{t("installStore.publicSource")}</option>
                            <For each={sourceConnections()}>
                              {(connection) => <option value={connection.id}>{connection.displayName}</option>}
                            </For>
                          </Select>
                        </FormField>
                      </Show>
                      <Button variant="secondary" size="sm" href={gitConnectionHref()}>{t("installStore.connectGit")}</Button>
                    </div>
                  </details>
              </Show>
            </div>
          </details>
          </Show>
        </Show>
      </article>
      </div>
    </HomeLinkInInstallHeader.Provider>
  );
}
