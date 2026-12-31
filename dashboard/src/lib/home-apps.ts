import { batch, createEffect, createMemo, createResource, createSignal, onCleanup, untrack } from "solid-js";
import { homeAttention, homeSummaryAttention, sortHomeApps, type HomeAttention } from "./home-launcher.ts";
import { ControlApiError, listAccessibleAppsPage, listHomeAppsPage, resetAppOwnershipCache, type AccessibleApp } from "./control-api-core.ts";
import { safeInstalledAppIcon } from "./safe-app-icon.ts";
import { routeModule } from "./route-module.ts";
import type { CapsuleAppReadOptions } from "./control-api-app-view.ts";
import { currentWorkspaceId, selectAvailableWorkspaceId, setCurrentWorkspaceId } from "./workspace-state.ts";
import { openableScreens, type AppState } from "./app-screens.ts";
import { locale } from "../i18n/index.ts";
import type { UnfinishedOwnerAttempt } from "./home-install-attempts.ts";

const loadAppViewApi = routeModule(() => import("./control-api-app-view.ts"));

export type UnfinishedInstall = UnfinishedOwnerAttempt | {
  readonly kind: "app";
  readonly id: string;
  readonly name: string;
  readonly state: "installing" | "needs_attention";
};

export interface UnfinishedInstallRead {
  readonly rows: readonly UnfinishedInstall[];
  readonly incomplete: boolean;
}

/** Explicit Manage read. The launcher projection never supplies these rows. */
export async function readUnfinishedInstalls(
  subject: string, signal: AbortSignal, isCurrent: () => boolean,
): Promise<UnfinishedInstallRead> {
  const candidates: AccessibleApp[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let complete = false;
  for (let pageNumber = 0; pageNumber < 100 && isCurrent(); pageNumber += 1) {
    const page = await listAccessibleAppsPage(cursor, signal, "", { cache: "no-store", isCurrent });
    if (!isCurrent()) return { rows: [], incomplete: false };
    if (!page) throw new Error("Account app history is unavailable");
    for (const app of page.apps) {
      // A changing cursor must not turn one app into two apparent attempts.
      if (ids.has(app.capsuleId)) throw new Error("Account app history changed while reading");
      ids.add(app.capsuleId);
      if (app.role === "owner" && app.applied === false &&
        (app.state === "installing" || app.state === "needs_attention")) candidates.push(app);
    }
    if (!page.nextCursor) { complete = true; break; }
    if (cursors.has(page.nextCursor)) throw new Error("Account app history cursor repeated");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  if (!isCurrent()) return { rows: [], incomplete: false };
  if (!complete) throw new Error("Account app history did not finish");
  const [{ getCapsuleApp }, { readOwnerUnfinishedAttempts, checkedRecoveries }] = await Promise.all([
    loadAppViewApi(), import("./home-install-attempts.ts"),
  ]);
  const appsRead = checkedRecoveries(candidates, isCurrent, async (app): Promise<UnfinishedInstall | undefined> => {
    let view;
    try {
      view = await getCapsuleApp(app.capsuleId, { signal, isCurrent, cache: "no-store" });
    } catch (cause) {
      // Membership can disappear between the account page and the app read.
      if (cause instanceof ControlApiError && (cause.status === 403 || cause.status === 404)) return;
      throw cause;
    }
    if (!isCurrent() || view.capsuleId !== app.capsuleId || view.viewerRole !== "owner" || view.applied !== false ||
      (view.state !== "installing" && view.state !== "needs_attention")) return;
    const display = view.displayName;
    const name = (typeof display === "string" ? display : display?.[locale()] ?? display?.ja ?? display?.en)?.trim() || view.name;
    return { kind: "app", id: view.capsuleId, name, state: view.state };
  });
  const attemptsRead = readOwnerUnfinishedAttempts(subject, signal, isCurrent);
  const [appsResult, attemptsResult] = await Promise.allSettled([appsRead, attemptsRead]);
  if (!isCurrent()) return { rows: [], incomplete: false };
  if (appsResult.status === "rejected") throw appsResult.reason;
  if (attemptsResult.status === "rejected") throw attemptsResult.reason;
  return { rows: [...appsResult.value, ...attemptsResult.value.attempts], incomplete: attemptsResult.value.incomplete };
}

/** Home read model and compatibility adapter for older Takosumi servers. */
export interface HomeApp {
  readonly id: string;
  readonly name: string;
  readonly displayName?: AccessibleApp["displayName"];
  readonly iconUrl?: string;
  readonly category?: string;
  readonly role?: AccessibleApp["role"];
  readonly ownerDisplayName?: string;
  readonly state: AppState;
  readonly primaryAction?: AccessibleApp["primaryAction"];
  readonly attention?: HomeAttention;
  /** True when teardown is scheduled for later rather than actively running. */
  readonly uninstallScheduled?: boolean;
  readonly surfaces: ReturnType<typeof openableScreens>;
  readonly needsScreenRead?: boolean;
  /** Missing launcher metadata, distinct from optional attention enrichment. */
  readonly needsLaunchRead?: boolean;
  readonly screensFailed?: boolean;
  /** Raw authorized registration count, before client-side URL filtering. */
  readonly registeredScreenCount?: number;
  readonly screenReadComplete?: boolean;
}

// Null records a known legacy draft. An absent id alone may be on a later page.
type PendingFace = Pick<HomeApp, "displayName" | "iconUrl"> | null;

interface DraftRecovery {
  readonly id: string;
  readonly name: string;
  readonly displayName?: AccessibleApp["displayName"];
  readonly action: AccessibleApp["primaryAction"];
}

interface HomeRows {
  readonly recoveries?: readonly DraftRecovery[];
  readonly apps: readonly HomeApp[];
  readonly pending?: ReadonlyMap<string, PendingFace>;
}

interface HomePage extends HomeRows {
  readonly nextCursor?: string;
  readonly projection?: "home";
  readonly surfacesFailed?: boolean;
  readonly workspaceId: string;
  readonly requestedQuery: string;
  readonly appliedQuery?: string;
}

interface ScreenRead {
  readonly detail?: Pick<HomeApp, "surfaces" | "attention" | "state" | "primaryAction" | "uninstallScheduled" | "iconUrl" | "category" | "registeredScreenCount" | "screenReadComplete">;
  readonly failed: boolean;
}

function homeState(state: AccessibleApp["state"]): AppState {
  switch (state) {
    case "needs_attention": return "needs_attention";
    case "update_available": return "update_available";
    case "installing": case "updating": return "installing";
    case "uninstalling": case "uninstall_scheduled": return "uninstalling";
    case "uninstalled": case "stopped": return "stopped";
    default: return "ready";
  }
}

function fromSummary(entry: AccessibleApp): HomeApp {
  const state = homeState(entry.state);
  const attention = homeSummaryAttention(entry);
  const needsLaunchRead = entry.screens === undefined &&
    (state === "ready" || state === "update_available");
  return {
    id: entry.capsuleId, name: entry.name ?? entry.capsuleId, displayName: entry.displayName, iconUrl: entry.iconUrl,
    role: entry.role, ownerDisplayName: entry.ownerDisplayName, state, primaryAction: entry.primaryAction,
    ...(attention ? { attention } : {}),
    ...(entry.state === "uninstall_scheduled" ? { uninstallScheduled: true } : {}),
    surfaces: openableScreens(entry.screens ?? []), category: entry.screens?.[0]?.category,
    ...(entry.screens !== undefined ? { registeredScreenCount: entry.screens.length } : {}),
    screenReadComplete: entry.screens !== undefined && !entry.incomplete?.includes("screens"),
    screensFailed: entry.incomplete?.includes("screens"),
    needsLaunchRead,
    needsScreenRead: (state === "needs_attention" && !attention) || needsLaunchRead,
  };
}

function homeRows(page: { readonly apps: readonly AccessibleApp[]; readonly projection?: "home" }): HomeRows {
  const apps: HomeApp[] = [];
  const recoveries: DraftRecovery[] = [];
  let pending: Map<string, PendingFace> | undefined;
  for (const entry of page.apps) {
    // Older servers have no applied fact. Their installing rows are drafts.
    if (entry.applied === true || (entry.applied === undefined && entry.state !== "installing")) {
      apps.push(fromSummary(entry));
    } else if (page.projection === "home") {
      // A draft can decorate an independently verified receipt, never create
      // a tile, supply a launch link, or appear in installed-app/recovery lists.
      pending ??= new Map();
      pending.set(entry.capsuleId, entry.applied === false
        ? { displayName: entry.displayName, iconUrl: safeInstalledAppIcon(entry.iconUrl) }
        : null);
    }
  }
  return { apps, pending, recoveries };
}

/** Only absence of the account collection route selects the old Workspace list. */
async function loadHome(workspaceId: string, q: string, signal: AbortSignal): Promise<HomePage> {
  const first = await listHomeAppsPage(undefined, signal, q);
  const scope = { workspaceId, requestedQuery: q };
  if (first) return { ...first, ...scope, ...homeRows(first) };
  const [
    { listWorkspacesCached },
    { listCapsulesCached },
    { isVisibleServiceCapsule },
    { appState },
    { listAuthorizedUiSurfaces },
  ] = await Promise.all([
    import("./workspace-list.ts"),
    import("./capsule-list.ts"),
    import("./capsules-ui.ts"),
    import("./app-page.ts"),
    import("./ui-surface-interfaces.ts"),
  ]);
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const workspaces = await listWorkspacesCached();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const id = selectAvailableWorkspaceId(workspaceId, workspaces);
  setCurrentWorkspaceId(id);
  if (!id) return { ...scope, apps: [] };
  const [capsules, surfaces] = await Promise.all([
    listCapsulesCached(id, { includeDestroyed: false }),
    listAuthorizedUiSurfaces(id).then((value) => ({ value, failed: false }), () => ({ value: [], failed: true })),
  ]);
  const byApp = new Map<string, (typeof surfaces.value)[number][]>();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  for (const surface of surfaces.value) {
    const own = byApp.get(surface.capsuleId);
    if (own) own.push(surface);
    else byApp.set(surface.capsuleId, [surface]);
  }
  return {
    ...scope,
    apps: capsules.filter((inst) => isVisibleServiceCapsule(inst) &&
      (Boolean(inst.currentStateVersionId) || inst.currentStateGeneration > 0)).map((inst) => {
      const own = byApp.get(inst.id) ?? [];
      const uninstallScheduled = inst.status === "uninstalled" && inst.uninstall?.phase === "scheduled";
      return {
        id: inst.id, name: inst.name, state: appState(inst),
        ...(uninstallScheduled ? { uninstallScheduled: true } : {}),
        surfaces: own, category: own[0]?.category,
      };
    }),
    surfacesFailed: surfaces.failed,
  };
}

function homeAppName(app: HomeApp): string {
  const label = app.displayName;
  return (typeof label === "string" ? label : label?.[locale()]) || app.name ||
    (app.surfaces.length === 1 ? app.surfaces[0]?.name : undefined) || app.id;
}

/** A summary row can link to its own page. Only an authorized screen can launch an app. */
async function readScreen(app: HomeApp, signal: AbortSignal): Promise<ScreenRead> {
  const { getCapsuleApp } = await loadAppViewApi();
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const options: CapsuleAppReadOptions = { signal, ...(app.state === "needs_attention" ? { cache: "no-store" as const } : {}) };
  const view = await getCapsuleApp(app.id, options);
  const surfaces = openableScreens(view.screens);
  const state = view.state === "installed" && view.version.updateAvailable ? "update_available" : homeState(view.state);
  return {
    detail: {
      state,
      primaryAction: view.primaryAction,
      attention: homeAttention(view),
      uninstallScheduled: view.state === "uninstall_scheduled",
      surfaces,
      registeredScreenCount: view.screens.length,
      screenReadComplete: !view.incomplete?.includes("screens"),
      iconUrl: app.iconUrl ?? view.iconUrl,
      category: view.screens[0]?.category,
    },
    failed: view.incomplete?.includes("screens") ?? false,
  };
}


/** Owns collection paging, search and the old-server launch adapter. No DOM or account mutations. */
export function createHomeLibrary(initialQuery = "") {
  const SCREEN_READS_IN_FLIGHT = 4;
  const [extra, setExtra] = createSignal<{
    readonly pages: readonly HomeRows[];
    readonly nextCursor?: string;
  }>();
  const [query, setQueryValue] = createSignal(initialQuery);
  const [acceptedPage, setAcceptedPage] = createSignal<HomePage>();
  const [browsePage, setBrowsePage] = createSignal<HomePage>();
  const term = createMemo(() => query().trim().toLowerCase());
  const [serverQuery, setServerQuery] = createSignal(initialQuery.trim().toLowerCase());
  const [requestRevision, setRequestRevision] = createSignal(0);
  const [visible, setVisible] = createSignal<readonly HomeApp[]>([]);
  const [moreFailed, setMoreFailed] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [seekNextMatch, setSeekNextMatch] = createSignal(false);
  const [screens, setScreens] = createSignal(new Map<string, ScreenRead>());
  const [retryScreens, setRetryScreens] = createSignal(0);
  let pendingPage: Promise<boolean> | undefined;
  let listRead = new AbortController();
  const [requestInvalidated, setRequestInvalidated] = createSignal(false);
  const seenCursors = new Set<string>();
  const retrying = new Set<string>();
  onCleanup(() => listRead.abort());

  function resetCollection() {
    listRead.abort();
    listRead = new AbortController();
    seenCursors.clear(); retrying.clear(); pendingPage = undefined;
    batch(() => {
      setExtra(undefined); setLoadingMore(false); setMoreFailed(false); setSeekNextMatch(false);
      setScreens(new Map()); setVisible([]); setRetryScreens((n) => n + 1);
    });
  }

  function setQuery(value: string) {
    batch(() => {
      if (value.trim().toLowerCase() !== term()) { resetCollection(); setRequestInvalidated(true); }
      setQueryValue(value);
    });
  }

  const [home, { refetch }] = createResource(
    () => ({ workspaceId: currentWorkspaceId(), q: serverQuery(), revision: requestRevision() }),
    async ({ workspaceId, q }) => {
      resetCollection();
      setRequestInvalidated(false);
      const signal = listRead.signal;
      const isCurrent = () => !signal.aborted && q === term() && workspaceId === currentWorkspaceId();
      try {
        const page = await loadHome(workspaceId, q, signal);
        if (!isCurrent()) return undefined;
        batch(() => { setAcceptedPage(page); if (!q) setBrowsePage(page); });
        return page;
      } catch (error) {
        if (!isCurrent()) return undefined;
        throw error;
      }
    },
  );
  createEffect(() => {
    const q = term();
    const commitQuery = () => {
      if (q !== untrack(serverQuery)) setServerQuery(q);
      else if (untrack(requestInvalidated)) setRequestRevision((n) => n + 1);
    };
    if (!q) { commitQuery(); return; }
    const timer = setTimeout(commitQuery, 200);
    onCleanup(() => clearTimeout(timer));
  });

  const firstPage = () => {
    if (home.error) return undefined;
    const page = acceptedPage();
    if (page?.workspaceId === currentWorkspaceId() && page.requestedQuery === term()) return page;
    // While typing retain only the last accepted browse preview, never old search results.
    const browse = browsePage();
    return browse?.workspaceId === currentWorkspaceId() ? browse : undefined;
  };
  const cursor = () => firstPage()?.requestedQuery !== serverQuery() || term() !== serverQuery()
    ? undefined : extra() ? extra()?.nextCursor : firstPage()?.nextCursor;
  const pageCount = () => 1 + (extra()?.pages.length ?? 0);
  // Pages are immutable. Appending a page should not sort all prior pages.
  const sortedPages = createMemo(() => {
    const language = locale();
    const sorted = new WeakMap<readonly HomeApp[], readonly HomeApp[]>();
    return (page: readonly HomeApp[]) => {
      const existing = sorted.get(page);
      if (existing) return existing;
      const rows = sortHomeApps(page, homeAppName, language);
      sorted.set(page, rows);
      return rows;
    };
  });
  const apps = createMemo(() => {
    const byId = new Map<string, HomeApp>();
    // Keep earlier pages in place when the server returns more apps.
    for (const page of [firstPage(), ...(extra()?.pages ?? [])]) {
      if (!page) continue;
      for (const app of sortedPages()(page.apps)) {
        if (!byId.has(app.id)) byId.set(app.id, app);
      }
    }
    return [...byId.values()];
  });
  const names = createMemo(() => new Map(apps().map((app) => [app.id, homeAppName(app)])));
  // Separate management links only. Never borrow a draft's screens or treat it as installed.
  const draftRecoveries = createMemo(() => {
    const byId = new Map<string, DraftRecovery>();
    const search = term();
    for (const page of [firstPage(), ...(extra()?.pages ?? [])]) {
      for (const row of page?.recoveries ?? []) {
        if (names().has(row.id) || byId.has(row.id)) continue;
        const label = row.displayName;
        const name = (typeof label === "string" ? label : label?.[locale()]) || row.name;
        if (search && firstPage()?.appliedQuery !== search &&
          ![name, row.name].some((value) => value.toLowerCase().includes(search))) continue;
        byId.set(row.id, { id: row.id, name, action: row.action });
      }
    }
    return [...byId.values()];
  });
  function installFace(id?: string) {
    const first = firstPage();
    // Follow the same workspace, search preview and error boundary as the
    // displayed grid. Keep its artwork steady during a same-page refresh.
    if (!id || first?.projection !== "home" || names().has(id)) return;
    for (const page of [first, ...(extra()?.pages ?? [])]) {
      const face = page.pending?.get(id);
      if (face === null) return;
      if (!face) continue;
      const name = face.displayName;
      return { label: (typeof name === "string" ? name : name?.[locale()])?.trim(), iconUrl: face.iconUrl };
    }
    // Never walk extra pages for a receipt. When the current inventory is
    // incomplete, only the verified app itself can supply the missing face.
    if ((extra() ? extra()?.nextCursor : first.nextCursor) && apps().length) {
      return { laterPage: true as const, mayRead: !term() && !home.loading && !moreFailed() };
    }
  }
  const matches = createMemo(() => {
    const search = term();
    if (!search || firstPage()?.appliedQuery === search) return apps();
    // Only a local preview or a legacy server needs client-side matching.
    const contains = (part?: string) => part?.toLowerCase().includes(search);
    return apps().filter((app) =>
      contains(app.name) ||
      (typeof app.displayName === "string"
        ? contains(app.displayName)
        : Object.values(app.displayName ?? {}).some(contains)) ||
      (app.role === "member" && contains(app.ownerDisplayName)),
    );
  });

  function loadNext(): Promise<boolean> {
    const next = cursor();
    if (pendingPage) return pendingPage;
    if (!next || home.loading) return Promise.resolve(false);
    const signal = listRead.signal;
    const q = term();
    const workspaceId = currentWorkspaceId();
    const appliedQuery = firstPage()?.appliedQuery;
    const isCurrent = () => !signal.aborted && q === term() && workspaceId === currentWorkspaceId();
    setLoadingMore(true);
    setMoreFailed(false);
    pendingPage = listHomeAppsPage(next, signal, q).then((data) => {
      if (!isCurrent()) return false;
      if (!data || data.projection !== firstPage()?.projection || data.appliedQuery !== appliedQuery) {
        setMoreFailed(true); return false;
      }
      if (data.nextCursor && (data.nextCursor === next || seenCursors.has(data.nextCursor))) {
        setMoreFailed(true);
        return false;
      }
      const page = homeRows(data);
      seenCursors.add(next);
      setSeekNextMatch(page.apps.length === 0 && data.nextCursor !== undefined);
      setExtra((previous) => ({ pages: [...(previous?.pages ?? []), page], nextCursor: data.nextCursor }));
      return true;
    }).catch(() => {
      if (isCurrent()) setMoreFailed(true);
      return false;
    }).finally(() => {
      if (isCurrent()) {
        pendingPage = undefined;
        setLoadingMore(false);
      }
    });
    return pendingPage;
  }

  async function refresh() {
    resetAppOwnershipCache();
    await refetch();
  }

  const searchComplete = () => Boolean(firstPage() && firstPage()!.requestedQuery === term() &&
    serverQuery() === term() && !requestInvalidated() && !home.loading && !home.error && !cursor() && !loadingMore() &&
    !moreFailed() && !firstPage()?.surfacesFailed);
  const searching = () => Boolean(term() && !home.error && !moreFailed() &&
    (requestInvalidated() || serverQuery() !== term() || home.loading || loadingMore()));

  // Pages can contain only drafts. Continue without waiting for a scroll
  // that cannot happen. Legacy search also needs a full client-side scan.
  createEffect(() => {
    if (cursor() && !loadingMore() && !moreFailed() && !home.loading &&
      (apps().length === 0 || seekNextMatch() ||
        (term() && firstPage()?.appliedQuery === undefined))) void untrack(loadNext);
  });

  // Grouping can move a tile while another tile's detail is in flight. Keep
  // reads for those exact rows, but never carry a read to a replacement row.
  const reading = new Map<HomeApp, AbortController>();
  let pending: HomeApp[] = [];
  let frame: number | undefined;
  function fillScreenReads() {
    while (reading.size < SCREEN_READS_IN_FLIGHT && pending.length) {
      const app = pending.shift()!;
      const controller = new AbortController();
      reading.set(app, controller);
      // A detail read used only to classify attention cannot turn an
      // already complete Home screen list into a launcher outage.
      void readScreen(app, controller.signal)
        .catch(() => ({ failed: app.needsLaunchRead === true }))
        .then((result) => {
          if (controller.signal.aborted || reading.get(app) !== controller) return;
          reading.delete(app);
          retrying.delete(app.id);
          setScreens((previous) => new Map(previous).set(app.id, result));
          fillScreenReads();
        });
    }
  }
  function clearScreenReads() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    pending = [];
    for (const controller of reading.values()) controller.abort();
    reading.clear();
  }
  onCleanup(clearScreenReads);
  createEffect(() => {
    retryScreens();
    const shown = visible();
    if (!shown.length) { clearScreenReads(); return; }
    const current = new Set(shown);
    for (const [app, controller] of reading) {
      if (current.has(app)) continue;
      controller.abort();
      reading.delete(app);
    }
    pending = untrack(() => shown.filter((app) => app.needsScreenRead && !reading.has(app) &&
      (!screens().has(app.id) || retrying.has(app.id))));
    // Let the summary paint before kicking off the first detail batch.
    if (frame === undefined && pending.length) {
      frame = requestAnimationFrame(() => { frame = undefined; fillScreenReads(); });
    }
  });

  const failedScreens = () => visible().some((app) => app.screensFailed || screens().get(app.id)?.failed);
  function retryVisible() {
    if (visible().some((app) => app.screensFailed)) { void refresh(); return; }
    for (const app of visible()) if (screens().get(app.id)?.failed) retrying.add(app.id);
    setRetryScreens((n) => n + 1);
  }

  return { home, firstPage, cursor, pageCount, apps, names, draftRecoveries, installFace, query, setQuery, term, matches,
    searchComplete, searching, setVisible, screens, loadingMore, moreFailed, failedScreens, retryVisible, refresh, loadNext };
}
