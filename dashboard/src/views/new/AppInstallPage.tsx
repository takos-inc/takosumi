/** One selected app. Validate the one-shot Store handoff after the chunk
 * and messages load, against the current account, URL and exact source. */
import {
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
} from "solid-js";
import { A, useBeforeLeave, useLocation, useNavigate } from "@solidjs/router";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
} from "lucide-solid";
import { matchingInstalledApps, normalizeInstallConfigSourceUrl, type GitInstallPlan } from "takosumi-contract";
import { currentSessionCheck } from "../account/lib/session.ts";
import AppFace from "../../components/AppFace.tsx";
import { activityReturn } from "./install-attempt-url.ts";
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
import { StoreGallery, StoreOfferDetails, StoreRating } from "../store/StoreListingDetails.tsx";
import { tcsCategoryLabel, tcsProviderLabel } from "../store/store-labels.ts";
import { locale, setDocumentTitle, t } from "../../i18n/index.ts";
import { listConnections } from "../../lib/control-api.ts";
import {
  type createInstallActivityFeed, installActivityLabel, installActivityMatchesSource,
} from "../../lib/install-activity-feed.ts";
import { openRouteAnchor } from "../../lib/app-launch-link.ts";
import { capsuleNameFromUrl, GIT_INSTALL_ENTRY, parseInstallPrefill } from "../../lib/install-link.ts";
import { installReturnPathFromPrefill, providerConnectionsHrefForInstallReturn } from "../../lib/install-return-context.ts";
import {
  appendAppHandoff,
  appHandoffFromSearch,
  appHandoffProductLabel,
  createAppHandoffConnectHref,
  normalizeTakosumiAppHandoffHostUrl,
  type AppHandoff,
} from "../../lib/app-handoff.ts";
import {
  fetchTcsListing,
  recordTcsListingEvent,
  splitTcsListingId,
  tcsListingIdentity,
  type TcsListing,
} from "../../lib/tcs-client.ts";
import { listAuthorizedUiSurfaces } from "../../lib/ui-surface-interfaces.ts";
import { appPageHref } from "../../lib/app-links.ts";
import { providerConnectionDisplayName } from "../../lib/provider-connections.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { InstallScreen } from "./install-screen.ts";
import { useTabBrowse } from "../../lib/tab-browse.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import {
  attemptProblemKey,
  CHOOSE_STORE_CONFIGURATION_PARAM,
  INSTALL_SCREEN_STAGES,
  installAttemptId,
  repositoryLabel,
  versionLabel,
  versionSummaryLabel,
  withInstallAttempt,
  withoutInstallContext,
  hasGitInstallEntry,
} from "./install-attempt.ts";
import { clearLegacyStoreInstallReceipts } from "./install-start-receipt.ts";
import { holdInstallInputs, rememberInstallInputs, returnedInstallInputs } from "./install-input-return.ts";
import { useInstallAttempt, type InstallAttempt } from "./use-install-attempt.ts";
import InstallProgressCard from "./InstallProgressCard.tsx";
import {
  activityPresentation,
  useActivityVisit,
  copyGitDraft,
  installHistoryState,
  installPageIdentity,
  relatedStoreInstalls,
  storeBase,
  storeHandoff,
  type StoreDirectInstallHandoff,
  type StoreInstalledProjectionHandoff,
  useInstalledAppsSource,
  useInstalledAppTargets,
  useInstallHistoryDraft,
} from "./install-route.ts";

const AppPhoneSection = lazy(() => import("../app/AppPhoneSection.tsx"));

function sourceHostLabel(url: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

type StoreHandoff = NonNullable<ReturnType<typeof storeHandoff>>;

interface StoreListingRead {
  readonly listing: TcsListing;
  readonly detailBadge?: TcsListing["badge"];
  readonly verifiedModulePath?: string;
  readonly detailReadFailed?: true;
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

const SCREEN_READ_ATTEMPTS = 10;
const SCREEN_READ_DELAY_MS = 3_000;
const SCREEN_READ_BUDGET_MS = SCREEN_READ_ATTEMPTS * SCREEN_READ_DELAY_MS;

interface InstallCompletionTarget {
  readonly attemptId: string;
  readonly capsuleId: string;
  readonly workspaceId?: string;
  readonly runId?: string;
}

export default function AppInstallPage(props: {
  readonly principalId: string;
  readonly accountId: string;
  readonly installActivity: ReturnType<typeof createInstallActivityFeed>;
  readonly selection: {
    readonly pickedListing?: TcsListing;
    readonly backToStore: (event: MouseEvent) => void;
    readonly entryProjection?: StoreInstalledProjectionHandoff;
    readonly entryDirectInstall?: StoreDirectInstallHandoff;
  };
}) {
  const location = useLocation();
  const navigate = useNavigate();
  onMount(() => {
    clearLegacyStoreInstallReceipts();
  });
  const candidateRoute = `${location.pathname}${location.search}`;
  const candidateIdentity = installPageIdentity(location.pathname, location.search);
  const { pickedListing, entryProjection, entryDirectInstall } = props.selection;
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
  const matchedDirectInstall = !installAttemptId(location.search) &&
    !hasGitInstallEntry(new URLSearchParams(location.search)) &&
    entryDirectInstall?.route === candidateRoute &&
    entryDirectInstall.principalId === props.principalId &&
    entryDirectInstall.accountId === props.accountId &&
    entryDirectInstall.workspaceId === (currentWorkspaceId() || undefined) &&
    entryDirectInstall.sessionIsCurrent() &&
    entryDirectInstall.base === handoffStore?.base &&
    entryDirectInstall.listingId === handoffStore?.listingId &&
    pickedListing?.id === entryDirectInstall.listingId &&
    storeBase(pickedListing.primaryServer) === entryDirectInstall.base &&
    tcsListingIdentity(pickedListing.source) === entryDirectInstall.sourceIdentity
      ? entryDirectInstall : undefined;
  const [directInstallPending, setDirectInstallPending] = createSignal(Boolean(matchedDirectInstall));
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
  let recordedViewKey: string | undefined;
  let skipFirstDirectInstallEvent = Boolean(matchedDirectInstall);
  createEffect(() => {
    const source = store();
    if (!source || attemptId() || matchedDirectInstall) return;
    const key = `${source.base}\0${source.listingId}`;
    if (recordedViewKey === key) return;
    const parsed = splitTcsListingId(source.listingId);
    if (!parsed) return;
    recordedViewKey = key;
    recordTcsListingEvent(source.base, parsed.scope, parsed.slug, "view");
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
  const [completed, setCompleted] = createSignal<InstallCompletionTarget & {
    readonly screen: "reading" | "empty" | "unavailable" | "ready";
    readonly url?: string;
  }>();
  let disposed = false;
  let completionRead: AbortController | undefined;
  const clearCompletion = () => {
    completionRead?.abort();
    completionRead = undefined;
    if (copyFeedbackTimer !== undefined) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = undefined;
    }
    setCopiedHostUrl(false);
    setCompleted(undefined);
  };
  createEffect(on(attemptId, clearCompletion, { defer: true }));
  onCleanup(() => {
    disposed = true;
    completionRead?.abort();
  });

  /** Where to land once the attempt is gone: the same app, never a new start. */
  const leaveSearch = (plan: GitInstallPlan): string => {
    const remaining = withInstallAttempt(location.search, undefined);
    if (store() || prefill()) return remaining;
    const path = installReturnPathFromPrefill({
      git: plan.source.url,
      ref: plan.source.ref === "HEAD" ? "" : plan.source.ref,
      sourcePath: plan.source.path,
      path: plan.options.modulePath ?? "",
      name: capsuleNameFromUrl(plan.source.url),
    });
    return path ? (appendAppHandoff(path, handoff()) ?? path).replace(/^\/new/u, "") : "";
  };

  const browse = useTabBrowse(location.state);
  // Consume the last form on arrival, even if its fresh GET is later refused.
  const takeInputs = browse?.memory.takeInstallInputs;
  if (browse) delete browse.memory.takeInstallInputs;
  if (!browse?.historyStep || !attemptId()) takeInputs?.();
  onCleanup(() => { takeInputs?.(); });
  const attempt = useInstallAttempt({
    repositories: browse?.memory.installRepositories,
    restoreInputs: (fresh) => returnedInstallInputs(takeInputs?.(), props, fresh),
    principalId: props.principalId,
    accountId: props.accountId,
    attemptId,
    onStarted: (id) => {
      navigate(`${location.pathname}${withInstallAttempt(location.search, id)}`, { replace: true, state: installHistoryState(location) });
    },
    onLeft: (plan) => navigate(`${location.pathname}${leaveSearch(plan)}`, { replace: true, state: installHistoryState(location) }),
    fromStore,
  });
  const sameSession = currentSessionCheck();
  useBeforeLeave((event) => {
    if (!browse || event.defaultPrevented) return;
    browse.memory.takeInstallInputs?.();
    delete browse.memory.takeInstallInputs;
    const current = attempt.response();
    if (!current || current.installPlan.id !== installAttemptId(event.from.search) ||
      attempt.locked() || attempt.mutating() || attempt.confirming() || attempt.driving() ||
      attempt.nameDraft() !== undefined || attempt.versionDraft() !== undefined ||
      attempt.outdated() || sourceMismatch()) return;
    // A failed confirmation can leave the same sheet pending. Only its
    // editable, public fields can return, after a matching fresh owner read.
    const saved = rememberInstallInputs(props, current, attempt.drafts(), sameSession);
    if (saved) browse.memory.takeInstallInputs = holdInstallInputs(saved);
  });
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
  const selectedGitUrl = () => fromStore() ? listed()?.source.url ?? storeGit() : storeGit();
  const returnToSource = (event: MouseEvent) => {
    if (fromStore()) return props.selection.backToStore(event);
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
  createEffect(on(sourceMismatch, (mismatch) => {
    if (mismatch) {
      attempt.leaveView();
      clearCompletion();
    }
  }));
  const gitUrl = () => (sourceMismatch() ? selectedGitUrl() : plan()?.source.url ?? selectedGitUrl()) ?? "";
  const candidateSourcePath = () => prefill()?.sourcePath ?? ".";
  const defaultModulePath = () => prefill()?.path ||
    (!gitInstallEntry() && candidateSourcePath() === "." ? listed()?.source.path : undefined);
  const [savedRef, saveRef] = useInstallHistoryDraft(() => {
    const url = selectedGitUrl();
    if (!url) return;
    return JSON.stringify([
      "version", props.principalId, props.accountId, currentWorkspaceId(),
      installPageIdentity(location.pathname, location.search),
      normalizeInstallConfigSourceUrl(url), candidateSourcePath(), defaultModulePath(),
    ]);
  }, () => prefill()?.ref ?? "");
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
  let reuseProjectionOnce = Boolean(transferredProjection) && !matchedDirectInstall;
  const [needsFreshInstalledBeforeStart, setNeedsFreshInstalledBeforeStart] = createSignal(
    Boolean(transferredProjection || matchedDirectInstall),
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
      const handoffWorkspaceId = transferredProjection?.workspaceId ?? matchedDirectInstall?.workspaceId;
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
  // Use the same names as Home when they distinguish all installations.
  // Listings often supply one shared display name; keep the distinct app
  // names in that case, including in the accessible action labels.
  const distinctLabels = createMemo(() => {
    const apps = existingApps();
    return apps.length < 2 ||
      new Set(apps.map(app => app.displayName?.[locale()]?.trim() || app.name)).size === apps.length;
  });
  const installedLabel = () => existingApps().length === 1
    ? t("installStore.installed")
    : t("installStore.installedCount", { count: existingApps().length });
  const { openRoutes, appUrls } = useInstalledAppTargets(
    existingApps,
    () => props.principalId,
    () => props.accountId,
  );
  const [copiedHostUrl, setCopiedHostUrl] = createSignal(false);
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (copyFeedbackTimer !== undefined) clearTimeout(copyFeedbackTimer);
  });
  const copyHostUrl = (url: string) => {
    const value = normalizeTakosumiAppHandoffHostUrl(url) ?? url;
    void navigator.clipboard?.writeText(value).then(() => {
      if (disposed) return;
      setCopiedHostUrl(true);
      if (copyFeedbackTimer !== undefined) clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = setTimeout(() => setCopiedHostUrl(false), 2500);
    }).catch(() => {});
  };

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
    });
    return providerConnectionsHrefForInstallReturn(appendAppHandoff(path, handoff()) ?? path);
  };
  const [connections, { refetch: refetchConnections }] = createResource<
    { readonly rows: Awaited<ReturnType<typeof listConnections>>; readonly isCurrent: () => boolean },
    ConnectionOwner
  >(
    // A public Git candidate does not need its optional source credential list
    // until the person opens these advanced options. Once opened, keep the
    // existing resource lifetime so collapsing the disclosure does not discard
    // a completed read or change workspace-switch/retry behavior.
    () => connectionsDisclosureOpened() && attempt.view().stage === "candidate"
      ? connectionOwner() : undefined,
    async (owner, { refetching }) => {
      // Solid can mount the incoming view before browser history is committed.
      let entryRoute = refetching === false ? browserCandidateRoute() : undefined;
      const isCurrent = () => {
        if (!ownsConnections(owner) || attempt.view().stage !== "candidate") return false;
        const route = browserCandidateRoute();
        if (route !== owner.route) return route === entryRoute;
        entryRoute = undefined;
        return true;
      };
      const rows = await listConnections(owner.workspaceId, { cache: "no-store", isCurrent });
      return { rows, isCurrent };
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
  const retryConnections = () => {
    const owner = connectionOwner();
    if (!owner || !ownsConnections(owner) || owner.route !== browserCandidateRoute() ||
      attempt.view().stage !== "candidate" || connections.loading) return;
    void Promise.resolve(refetchConnections()).catch(() => undefined);
  };

  const visit = useActivityVisit(location);
  const presentation = createMemo(() => activityPresentation(visit(), attempt.response(), props.principalId));
  const localizedListingText = (text: { readonly ja?: string; readonly en?: string } | undefined) =>
    text?.[locale()]?.trim() || text?.en?.trim() || text?.ja?.trim();
  const title = () => {
    const selected = listed();
    const text = localizedListingText(selected?.name) || selected?.suggestedName;
    return text || presentation()?.label || prefill()?.name || (gitUrl() ? capsuleNameFromUrl(gitUrl()) : "");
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
  const isListingCandidate = () => !attemptId() && attempt.view().stage === "candidate";
  const listingProvider = () => {
    const provider = isListingCandidate() && listingMatchesCandidate() ? listed()?.provider : undefined;
    return typeof provider === "string" && provider.trim() ? tcsProviderLabel(provider) : undefined;
  };
  const listingBadge = () => {
    if (!isListingCandidate() || listing.loading || !listingMatchesCandidate()) return undefined;
    const detail = resolvedListing();
    if (!detail) return undefined;
    const text = localizedListingText(detail.detailBadge);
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
  const canStartInstall = () => !sourceMismatch() && Boolean(gitUrl()) &&
    !submitted() && !checkingActivity() && !props.installActivity.unavailable(gitUrl()) &&
    installedApps.state === "ready" && !(needsFreshInstalledBeforeStart() && partialInventory()) &&
    !(store() !== undefined && listing.loading) &&
    !listingInDevelopment() &&
    (!choosingStoreConfiguration() || canChooseStoreConfiguration());

  const preloadInstallScreen = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void InstallScreen.preload().catch(() => {});
  };

  const install = (separateFrom = "") => {
    // A Store tap or an outstanding inventory refresh must not bypass a
    // newly discovered receipt. Only the separate-app action opts into this.
    if (separateFrom !== relatedIds()) return;
    if (!canStartInstall() || attempt.mutating() || verifyingInstalled()) return;
    if (needsFreshInstalledBeforeStart()) {
      const owner = transferredProjection ?? matchedDirectInstall;
      const clickedRoute = `${location.pathname}${location.search}`;
      const source = JSON.stringify([gitUrl(), ref().trim(), candidateSourcePath(), candidateModulePath(),
        selectedSourceAuth()?.id, choosingStoreConfiguration(), clickedRoute]);
      const matches = existingApps().map((app) => app.capsuleId).sort().join("\n");
      setVerifyingInstalled(true);
      void Promise.resolve(refetchInstalledApps()).then((fresh) => {
        if (disposed || !owner?.sessionIsCurrent() ||
          owner.workspaceId !== (currentWorkspaceId() || undefined) ||
          installPageIdentity(location.pathname, location.search) !== candidateIdentity ||
          `${location.pathname}${location.search}` !== clickedRoute ||
          source !== JSON.stringify([gitUrl(), ref().trim(), candidateSourcePath(), candidateModulePath(),
            selectedSourceAuth()?.id, choosingStoreConfiguration(), clickedRoute]) ||
          !fresh?.complete || installedApps.state !== "ready") return;
        setNeedsFreshInstalledBeforeStart(false);
        if (matches !== existingApps().map((app) => app.capsuleId).sort().join("\n")) return;
        setVerifyingInstalled(false);
        install(separateFrom);
      }).catch(() => {
        // The existing installed-app error and Retry keep the action blocked.
      }).finally(() => setVerifyingInstalled(false));
      return;
    }
    setOpenSourceFields(false);
    setOpenPrivateSource(false);
    const selected = selectedSourceAuth();
    const choosing = choosingStoreConfiguration();
    const storeSource = store();
    if (storeSource) {
      if (skipFirstDirectInstallEvent) {
        skipFirstDirectInstallEvent = false;
      } else {
        const parsed = splitTcsListingId(storeSource.listingId);
        if (parsed) {
          recordTcsListingEvent(storeSource.base, parsed.scope, parsed.slug, "install_start");
        }
      }
    }
    void attempt.start(
      {
        url: gitUrl(),
        ref: ref(),
        sourcePath: candidateSourcePath(),
        modulePath: candidateModulePath() ?? "",
        ...(selected ? { authConnectionId: selected.id } : {}),
      },
      {
        fromStore: fromStore(),
        autoApply: true,
        isCurrent: () => choosingStoreConfiguration() === choosing &&
          (!selected || (ownsConnections(selected.owner) &&
            selected.owner.route === browserCandidateRoute() && !installAttemptId(window.location.search))),
      },
    );
  };

  createEffect(() => {
    if (!directInstallPending()) return;
    if (
      listingReadFailed() ||
      listingUnavailable() ||
      listingInDevelopment() ||
      sourceMismatch() ||
      installedApps.error || submitted() || related().length || props.installActivity.unavailable(gitUrl()) ||
      (installedApps.state === "ready" && (installedApps()?.complete === false || existingApps().length > 0))
    ) {
      skipFirstDirectInstallEvent = false;
      setDirectInstallPending(false);
      return;
    }
    if (canStartInstall() && !attempt.mutating() && !verifyingInstalled() && attempt.view().stage === "candidate") {
      setDirectInstallPending(false);
      install();
    }
  });

  const readCompletionScreen = async (target: InstallCompletionTarget, tries: number) => {
    const ownsTarget = () => {
      const current = attempt.response();
      return !disposed && !sourceMismatch() && attemptId() === target.attemptId &&
        current?.installPlan.id === target.attemptId && current.userAction.kind === "review_run" &&
        current.userAction.capsuleId === target.capsuleId;
    };
    if (!ownsTarget()) return;
    completionRead?.abort();
    const controller = new AbortController();
    completionRead = controller;
    setCompleted({ ...target, screen: "reading" });
    const isCurrent = () => completionRead === controller && ownsTarget();
    const isReading = () => isCurrent() && !controller.signal.aborted;
    let outcome: "empty" | "unavailable" = "unavailable";
    // Bound the entire lookup, including a single stalled request or response body.
    const deadline = setTimeout(() => {
      if (isCurrent()) setCompleted({ ...target, screen: outcome });
      controller.abort();
    }, SCREEN_READ_BUDGET_MS);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      for (let index = 0; index < tries; index += 1) {
        outcome = "unavailable";
        try {
          let incomplete = false;
          const screens = await listAuthorizedUiSurfaces(target.workspaceId, {
            capsuleId: target.capsuleId, signal: controller.signal, isCurrent,
            onIncomplete: () => { incomplete = true; },
          });
          if (!isReading()) return;
          const url = screens[0]?.url;
          if (url) {
            setCompleted({ ...target, url, screen: "ready" });
            return;
          }
          if (!incomplete) {
            // An empty authorized result is already enough to use management.
            // Keep listening quietly for a late screen from this fresh Apply.
            outcome = "empty";
            if (index === 0) setCompleted({ ...target, screen: "empty" });
          }
        } catch {
          if (!isReading()) return;
          // Retried within the bounded read; never shown as a launchable screen.
        }
        if (index + 1 < tries) {
          await new Promise((resolve) => setTimeout(resolve, SCREEN_READ_DELAY_MS));
          if (!isReading()) return;
        }
      }
      setCompleted({ ...target, screen: outcome });
    } finally {
      clearTimeout(deadline);
      if (completionRead === controller) completionRead = undefined;
    }
  };

  /** Offer the authorized screen of the completed app and its management page. */
  const finish = (capsuleId: string, managementOnly = false, runId?: string) => {
    const id = attemptId();
    const current = attempt.response();
    const done = completed();
    if (!id || current?.installPlan.id !== id || current.userAction.kind !== "review_run" ||
        current.userAction.capsuleId !== capsuleId || sourceMismatch() ||
        (done?.attemptId === id && done.capsuleId === capsuleId)) return;
    const workspaceId = current.installPlan.workspaceId || undefined;
    clearCapsuleListCache(workspaceId);
    attempt.finish();
    const completedRunId = runId ?? (
      current.backgroundInstall?.stage === "complete"
        ? current.backgroundInstall.applyRunId
        : undefined
    );
    const target: InstallCompletionTarget = {
      attemptId: id,
      capsuleId,
      workspaceId,
      ...(completedRunId ? { runId: completedRunId } : {}),
    };
    if (managementOnly && !handoff()) {
      setCompleted({ ...target, screen: "empty" });
      return;
    }
    void readCompletionScreen(target, SCREEN_READ_ATTEMPTS);
  };

  const reloadCompletionScreen = () => {
    const done = completed();
    if (done?.screen === "unavailable") void readCompletionScreen(done, 1);
  };

  createEffect(() => {
    setDocumentTitle(title() || t("installStore.title"));
  });

  // A pending install is not a replacement for a separate, usable app.
  // Keep the existing open/manage controls outside the submission form too.
  const ExistingInstances = () => (
    <div class="iv-existing-apps" data-testid="install-existing-apps">
      <p class="iv-muted">{installedLabel()}</p>
      <For each={existingApps()}>{(app, index) => {
        const multiple = () => existingApps().length > 1 || submitted();
        const label = () => {
          const display = readableAppTitle(app.displayName?.[locale()], app.capsuleId);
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
  const RetryInstalledRead = () => (
    <>
      <p class="iv-error" role="alert">{t("installStore.installedReadFailed")}</p>
      <Button type="button" variant="secondary" onClick={() => void refetchInstalledApps()}>{t("common.retry")}</Button>
    </>
  );
  // An unresolved status for this repository (or for an unknown one)
  // keeps this candidate read-only. The receipt itself has its own retry.
  const [retryActivityFrom, setRetryActivityFrom] = createSignal<HTMLButtonElement>();
  const activityUnavailable = () => !attemptId() &&
    (props.installActivity.unavailable(gitUrl()) || (retryActivityFrom() && checkingActivity()));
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
  const stage = () => attempt.view().stage;
  // Preparing the form is independent of creating or reopening an attempt.
  // A listing visit alone must never download it or start an installation.
  createEffect(() => {
    if (stage() === "starting" || verifyingInstalled()) void InstallScreen.preload().catch(() => {});
  });
  // A Plan that failed after the sheet stays on the screen with the answers.
  const onScreen = () =>
    (INSTALL_SCREEN_STAGES.has(stage()) && stage() !== "starting") ||
    (stage() === "failed" && attempt.sheet() !== undefined);
  // Entering the install screen, a problem or the end moves focus to its
  // heading, so keyboard and screen reader users land where the page
  // changed. Moving within the screen keeps focus where the person types.
  const place = () => (sourceMismatch() ? "source-mismatch" : completed() ? "complete" : onScreen() ? "screen" : stage());
  createEffect(on(place, (current, previous) => {
    // The sheet focuses its own heading once its delayed module has mounted.
    if (previous === undefined || current === previous || current === "screen") return;
    queueMicrotask(() => {
      if (disposed) return;
      document.querySelector<HTMLElement>("main [data-stage-heading]")?.focus({ preventScroll: true });
    });
  }, { defer: true }));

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

  const versionSummary = () => versionSummaryLabel(ref(), fromStore(), t);

  const startingDirect = () =>
    stage() === "starting" ||
    (stage() === "candidate" && (directInstallPending() || verifyingInstalled()));

  const preparing = () => (
    <section class="iv-workbench iv-start-progress">
      <InstallProgressCard
        stage="preparing"
        statusText={t(verifyingInstalled() || directInstallPending()
          ? "installStore.progress.checkingApps"
          : attemptId() && !attempt.isFreshSession() ? "installStore.checkingSavedApp" : "installStore.progress.preparingHuman")}
        accepted={!!attempt.pendingBackgroundId() && !attempt.backgroundReadFailed()}
        testId="install-starting-progress"
        dataProgress="starting"
      />
    </section>
  );

  // A source on its own fits beneath the name. Avoid a full-width strip
  // for a single host, especially when its label arrives after the form.
  const hostOnly = () => !publisher() &&
    !(fromStore() && listed()?.category?.trim()) ? sourceHostLabel(gitUrl()) : undefined;
  const metaStripItems = createMemo(() => {
    const items: { readonly label: string; readonly value: string }[] = [];
    const category = fromStore() ? listed()?.category?.trim() : undefined;
    if (category) {
      items.push({
        label: t("installStore.metaCategory"),
        value: tcsCategoryLabel(category, locale()),
      });
    }
    const pub = publisher();
    if (pub) {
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

  return (
    <div class="iv-page iv-configure-page" data-install-state={stage()}>
      <Show when={activityReturn(location)} fallback={
        <a class="iv-back-link" href={fromStore() ? "/new" : GIT_INSTALL_ENTRY} onClick={returnToSource}>
          <ArrowLeft size={18} aria-hidden="true" />{t(fromStore() ? "installStore.back" : "installStore.backToGit")}
        </a>
      }>
        {(href) => <A class="iv-back-link" href={href()} state={visit() ? (href() === "/new" ? { browseTab: true, takosumiStoreActivityReturn: visit()!.key } : { browseTab: true }) : undefined}>
          <ArrowLeft size={18} aria-hidden="true" />{t(href() === "/" ? "app.backHome" : "installStore.back")}
        </A>}
      </Show>
      <article class="iv-app-surface" aria-labelledby="iv-app-title">
        <header class="iv-app-detail iv-app-head" data-testid="install-app-header">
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
              <Show when={publisher() || (fromStore() && listed()?.rating && listed()!.rating!.count > 0)}>
                <div class="iv-app-meta">
                  <Show when={publisher()}>{(name) => <span class="iv-app-publisher">{name()}</span>}</Show>
                  <Show when={fromStore()}><StoreRating rating={listed()?.rating} locale={locale()} /></Show>
                </div>
              </Show>
              <Show when={listingInDevelopment()}>
                <p class="iv-app-badge" data-testid="install-in-development">{t("installStore.inDevelopment")}</p>
              </Show>
            </div>
          </div>
          <Show when={listingBadge()}>{(text) => <p class="iv-app-badge">{text()}</p>}</Show>
        </header>

        <Show when={handoff()}>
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

        <Show when={listingUnavailable()}>
          <div class="iv-error" role="alert">{t("installStore.listingUnavailable")}</div>
        </Show>
        <Show when={isListingCandidate() && listingReadFailed()}>
          <div class="iv-detail-retry">
            <p role="alert">{t("installStore.listingReadFailed")}</p>
            <Button type="button" variant="secondary" busy={listing.loading} onClick={() => void refetchListing()}>
              {t("installStore.retryListing")}
            </Button>
          </div>
        </Show>

        <Show when={isListingCandidate() && !sourceMismatch() && related().length}>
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
                <A class="iv-activity" href={row().href} state={{ activityOrigin: "store" }}>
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

        <Show when={sourceMismatch() ? undefined : completed()} fallback={
          <Switch>
            <Match when={sourceMismatch()}>
              <section class="iv-workbench" data-testid="install-source-mismatch" role="alert">
                <h2 data-stage-heading tabindex="-1">{t("installStore.invalidInstallLink")}</h2>
                <Button href={`${location.pathname}${withInstallAttempt(location.search, undefined)}`} variant="primary">
                  {t("installStore.continue")}
                </Button>
              </section>
            </Match>
            <Match when={stage() === "candidate" &&
              (submitted() || activityUnavailable() || (!startingDirect() && checkingActivity()))}>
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
                        <A class="iv-activity" href={location.pathname + withInstallAttempt(location.search, id)} replace state={installHistoryState(location)}>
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
                <Show when={installedApps.error || partialInventory()}><RetryInstalledRead /></Show>
              </section>
            </Match>
            <Match when={startingDirect()}>{preparing()}</Match>
            <Match when={isListingCandidate() && !gitUrl() && (listingReadFailed() || listingUnavailable())}>
              {null}
            </Match>
            <Match when={stage() === "candidate"}>
              <section class="iv-workbench iv-start" data-testid="install-start">
                <Show when={attempt.error()}>{(message) => <div class="iv-error" role="alert">{message()}</div>}</Show>
                <form
                  id="install-start-form"
                  class="iv-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    install();
                  }}
                >
                  <Show
                    when={existingApps().length > 0 || related().length > 0}
                    fallback={
                      <div class="iv-decision">
                        <div class="iv-action-row">
                          <Button
                            type="submit"
                            variant="primary"
                            size="lg"
                            busy={attempt.mutating() === "start" || listing.loading}
                            disabled={!canStartInstall() || verifyingInstalled()}
                            onPointerEnter={preloadInstallScreen}
                            onFocus={preloadInstallScreen}
                            onTouchStart={preloadInstallScreen}
                          >
                            {partialInventory() && !needsFreshInstalledBeforeStart()
                              ? t("installStore.installSeparate") : t("installStore.prepare")}
                          </Button>
                        </div>
                        <Show when={partialInventory() && !needsFreshInstalledBeforeStart()}>
                          <p class="iv-start-hint">{t("installStore.installAnotherHint")}</p>
                        </Show>
                      </div>
                    }
                  >
                    <Show when={existingApps().length}><ExistingInstances /></Show>
                    <div class="iv-install-another">
                      <Button
                        type={related().length ? "button" : "submit"}
                        variant="ghost"
                        size="sm"
                        busy={attempt.mutating() === "start"}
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
                  <Show when={installedApps.error || partialInventory()}>
                    <RetryInstalledRead />
                  </Show>
                </form>
              </section>
            </Match>
            <Match when={stage() === "loading"}>{preparing()}</Match>
            <Match when={onScreen()}>
              <Suspense fallback={preparing()}>
                <InstallScreen
                  attempt={attempt}
                  workspaceId={plan()?.workspaceId || currentWorkspaceId() || undefined}
                  fromStore={fromStore()}
                  storeModulePath={(plan()?.source.path ?? candidateSourcePath()) === "." ? listed()?.source.path : undefined}
                  provenance={gitUrl() ? sourceProvenance() : undefined}
                  handoff={handoff()}
                  onDone={finish}
                />
              </Suspense>
            </Match>
            <Match when={true}>
              <AttemptProblem
                attempt={attempt}
                handoff={handoff()}
                onEditSource={async (problemCode) => {
                  const openPrivate = !fromStore() && problemCode === "source_sync_failed";
                  if (!(await attempt.discard()) || disposed) return;
                  setOpenSourceFields(true);
                  if (openPrivate) {
                    setOpenPrivateSource(true);
                    setConnectionsDisclosureOpened(true);
                  }
                }}
                onReinstall={() => {
                  const current = plan();
                  navigate(
                    `${location.pathname}${current ? leaveSearch(current) : withInstallAttempt(location.search, undefined)}`,
                    { replace: true, state: installHistoryState(location) },
                  );
                }}
              />
            </Match>
          </Switch>
        }>
          {(done) => (<>
            <section class="iv-workbench iv-complete-section" data-testid="install-complete">
              <InstallProgressCard
                stage="complete"
                statusText={t("installStore.completeTitle")}
                hint={done().screen === "empty" || done().screen === "reading"
                  ? undefined
                  : done().screen === "unavailable"
                    ? t("app.incomplete.screens")
                    : handoff()
                      ? t("installStore.completeHint")
                      : t("installStore.completeOpenHint")}
                headingFocusable
                testId="install-complete-progress"
                actions={
                  <div class="iv-action-row">
                    <Show
                      when={handoff()}
                      fallback={
                        <Show
                          when={done().url}
                          fallback={
                            <Show when={done().screen === "reading"}>
                              <span class="iv-complete-reading">
                                <Spinner size={18} />
                                <span class="iv-complete-reading-text" aria-hidden="true">
                                  {t("installStore.progress.finalizingHuman")}
                                </span>
                              </span>
                            </Show>
                          }
                        >
                          {(url) => (
                            <Button
                              href={url()}
                              target="_blank"
                              rel="noopener noreferrer"
                              variant="primary"
                              size="lg"
                              icon={<ExternalLink size={16} />}
                            >
                              {t("installStore.open")}
                            </Button>
                          )}
                        </Show>
                      }
                    >
                      <Show when={createAppHandoffConnectHref(handoff(), done().url, {
                        ...(done().runId ? { runId: done().runId } : {}),
                        capsuleId: done().capsuleId,
                      })} fallback={
                        <Show when={done().screen === "reading"}>
                          <span class="iv-complete-reading">
                            <Spinner size={18} />
                            <span class="iv-complete-reading-text" aria-hidden="true">
                              {t("installStore.progress.finalizingHuman")}
                            </span>
                          </span>
                        </Show>
                      }>
                        {(href) => (
                          <Button href={href()} variant="primary" size="lg" data-testid="install-complete-handoff-open">
                            {t("run.appHandoff.open", { app: appHandoffProductLabel(handoff()!.product) })}
                          </Button>
                        )}
                      </Show>
                    </Show>
                    <Show when={done().screen === "unavailable"}>
                      <Button type="button" variant="secondary" onClick={reloadCompletionScreen}>
                        {t("app.open.reload")}
                      </Button>
                    </Show>
                    <Button
                      href={appPageHref(done().capsuleId)}
                      variant={done().screen === "empty" || done().screen === "unavailable" ? "primary" : done().url ? "ghost" : "secondary"}
                    >
                      {t("installStore.manageApp")}
                    </Button>
                  </div>
                }
              />
              <Show when={handoff() && done().url ? normalizeTakosumiAppHandoffHostUrl(done().url!) : undefined}>
                {(hostUrl) => {
                  const product = () => appHandoffProductLabel(handoff()!.product);
                  return (
                    <div class="iv-handoff-fallback" data-testid="install-complete-host-fallback">
                      <p class="iv-muted">{t("installStore.completeFallbackHint", { product: product() })}</p>
                      <div class="iv-handoff-fallback-row">
                        <code class="iv-handoff-host">{hostUrl()}</code>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          data-testid="install-copy-host-url"
                          icon={copiedHostUrl() ? <Check size={15} /> : <Copy size={15} />}
                          onClick={() => copyHostUrl(hostUrl())}
                        >
                          {copiedHostUrl() ? t("installStore.copiedHostUrl") : t("installStore.copyHostUrl")}
                        </Button>
                      </div>
                    </div>
                  );
                }}
              </Show>
            </section>
            <Show when={!handoff() && done().url}>
              {(url) => {
                const [showPhone, setShowPhone] = createSignal(false);
                return (
                  <details class="iv-app-about" data-testid="installed-phone-options"
                    onToggle={(event) => setShowPhone(event.currentTarget.open)}>
                    <summary>
                      <span>{t("app.phone.title")}</span>
                      <ChevronDown size={16} aria-hidden="true" />
                    </summary>
                    <Show when={showPhone()}>
                      <Suspense fallback={<Spinner size={18} />}>
                        <AppPhoneSection url={url()} appName={title()} />
                      </Suspense>
                    </Show>
                  </details>
                );
              }}
            </Show>
          </>)}
        </Show>

        <Show when={stage() === "candidate" && !startingDirect() && !sourceMismatch() && !completed()}>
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
              <div class="iv-store-product">
                <StoreGallery gallery={item().gallery} appName={title()} locale={locale()} />
                <Show when={description()}>
                  {(text) => (
                    <section class="iv-app-summary">
                      <p class="iv-app-description">{text()}</p>
                    </section>
                  )}
                </Show>
                <StoreOfferDetails listing={item()} locale={locale()} />
              </div>
            )}
          </Show>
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
              <span>{t("installStore.detailsDisclosure")}</span>
              <strong>{versionSummary()}</strong>
              <ChevronDown size={16} aria-hidden="true" />
            </summary>
            <div class="iv-choice-content">
              <Show when={fromStore()}>
                <div class="iv-version-modes" role="group" aria-label={t("installStore.versionLabel")}>
                  <Button type="button" size="sm" variant="ghost" aria-pressed={!ref().trim()}
                    onClick={() => setRef("")}>{t("installStore.latest")}</Button>
                  <Button type="button" size="sm" variant="ghost" aria-pressed={ref().trim() === "HEAD"}
                    onClick={() => setRef("HEAD")}>{t("installStore.developmentPreview")}</Button>
                </div>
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
                    <Show when={connections.loading}>
                      <p class="iv-muted" role="status">{t("common.loading")}</p>
                    </Show>
                    <Show when={connections.error && !connections.loading}>
                      <p class="iv-error" role="alert">{t("installStore.sourceConnectionsLoadFailed")}</p>
                      <Button type="button" variant="secondary" onClick={retryConnections}>{t("common.retry")}</Button>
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
                            {(connection) => <option value={connection.id}>{providerConnectionDisplayName(connection)}</option>}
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

        <Show when={gitUrl() && (sourceMismatch() || completed() || (stage() !== "candidate" && stage() !== "starting" && !onScreen()))}>
          <details class="iv-app-about">
            <summary>
              <span>{t("installStore.detailsDisclosure")}</span>
              <ChevronDown size={16} aria-hidden="true" />
            </summary>
            {sourceProvenance()}
          </details>
        </Show>
      </article>
    </div>
  );
}

function isEditablePreInputProblem(code: string | undefined): boolean {
  return Boolean(
    code &&
    (code === "source_sync_failed" ||
      code === "required_output_not_declared" ||
      code.startsWith("install_module_") ||
      code.startsWith("repository_install_module_")),
  );
}

/** A stopped attempt: why, and the one way forward. */
function AttemptProblem(props: {
  readonly attempt: InstallAttempt;
  readonly handoff?: AppHandoff;
  readonly onEditSource: (code: string | undefined) => Promise<void>;
  readonly onReinstall: () => void;
}) {
  const view = () => props.attempt.view();
  const diagnostic = () => props.attempt.response()?.installPlan.diagnostic;
  const code = () => view().invalidated ?? view().retryCode ?? diagnostic()?.code;
  const title = () => {
    switch (view().stage) {
      case "retry":
        return t("installStore.problem.retryTitle");
      case "invalidated":
        return t("installStore.problem.expiredTitle");
      case "discarded":
        return t("installStore.problem.discardedTitle");
      case "unavailable":
        return t("installStore.recoveryUnverified");
      default:
        return t("installStore.problem.failedTitle");
    }
  };
  const text = () =>
    view().stage === "unavailable"
      ? t("installStore.recoveryUnverifiedHint")
      : view().stage === "discarded" && !code()
        ? t("installStore.problem.discarded")
        : t(attemptProblemKey(code()));
  return (
    <section class="iv-workbench" data-testid="install-attempt-problem" data-install-stage={view().stage}>
      <div class="iv-section-head" role="alert">
        <h2 data-stage-heading tabindex="-1">{title()}</h2>
        <p>{props.attempt.error() || text()}</p>
        <Show when={!props.attempt.error() && attemptProblemKey(code()) === "installStore.problem.generic" && diagnostic()?.message}>
          {(message) => <p class="iv-muted">{message()}</p>}
        </Show>
      </div>
      <div class="iv-action-row">
        <Switch>
          <Match when={view().primary === "retry"}>
            <Button type="button" variant="primary" disabled={view().primaryBlocked} onClick={() => props.attempt.resume()}>
              {t("installStore.problem.retry")}
            </Button>
          </Match>
          <Match when={view().primary === "restart"}>
            <Button
              type="button"
              variant="primary"
              busy={props.attempt.mutating() === "restart"}
              disabled={view().primaryBlocked}
              onClick={() => void props.attempt.restart()}
            >
              {t("installStore.problem.restart")}
            </Button>
          </Match>
          <Match when={view().primary === "reinstall"}>
            <Button type="button" variant="primary" onClick={props.onReinstall}>
              {t("installStore.problem.reinstall")}
            </Button>
          </Match>
          <Match when={view().primary === "reload"}>
            <Button type="button" variant="primary" busy={props.attempt.loading()} onClick={() => void props.attempt.reload()}>
              {t("common.retry")}
            </Button>
          </Match>
        </Switch>
        <Show when={view().stage === "failed" && view().canDiscard && isEditablePreInputProblem(code())}>
          <Button
            type="button"
            variant="secondary"
            busy={props.attempt.mutating() === "discard"}
            disabled={props.attempt.mutating() !== undefined}
            onClick={() => void props.onEditSource(code())}
          >
            {t("installStore.problem.editSource")}
          </Button>
        </Show>
        <Show when={view().canDiscard}>
          <Button
            type="button"
            variant="ghost"
            busy={props.attempt.mutating() === "discard"}
            onClick={() => void props.attempt.discard()}
          >
            {t("installStore.discard")}
          </Button>
        </Show>
        <Show when={view().stage === "unavailable" || view().stage === "discarded"}>
          <Button variant="ghost" href="/new">{t("installStore.chooseAnother")}</Button>
        </Show>
        {/* A failed Plan's reason and logs are on its run's page. */}
        <Show when={view().stage === "failed" ? props.attempt.response()?.installPlan.planRunId : undefined}>
          {(runId) => {
            const path = () => `/runs/${encodeURIComponent(runId())}`;
            return (
              <Button variant="ghost" href={appendAppHandoff(path(), props.handoff) ?? path()} icon={<ExternalLink size={16} />}>
                {t("installStore.runDetails")}
              </Button>
            );
          }}
        </Show>
      </div>
    </section>
  );
}
