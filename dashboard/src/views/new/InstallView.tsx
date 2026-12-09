/**
 * `/new`: the Store and an app's page while it is not installed yet
 * (TASK-0115).
 *
 * - `/new` lists the Store.
 * - `/new?tcsBase&tcsListing…`, `/new?git=…` (and `/install`, `/store`, which
 *   forward here) show one app, not installed. Opening it creates nothing.
 * - 「設定を確認」 starts one install attempt and opens the one install
 *   screen: everything the install needs, visible at once, while the
 *   coordinator reads the repository and makes the Plan. Its id joins the
 *   URL (`installPlan=gip_…`) so a reload reopens the same attempt, read-only
 *   until the person acts again.
 * - Nothing applies before 「インストール」; the install then finishes
 *   on the same screen, which offers 「開く」 and the app's own page.
 */
import { createEffect, createMemo, createResource, createSignal, For, lazy, Match, on, onCleanup, onMount, Show, Suspense, Switch } from "solid-js";
import { type Location, Navigate, useLocation, useNavigate } from "@solidjs/router";
import { ArrowLeft, ChevronDown, ExternalLink } from "lucide-solid";
import { matchingInstalledApps, normalizeInstallConfigSourceUrl, type GitInstallPlan } from "takosumi-contract";
import Page from "../account/components/auth/Page.tsx";
import { currentSessionCheck } from "../account/lib/session.ts";
import AppFace from "../../components/AppFace.tsx";
import { Button, FormField, Input, Select, Spinner } from "../../components/ui/index.ts";
import { StoreBrowser, type StoreCatalogCache } from "../store/StoreBrowser.tsx";
import { StoreGallery, StoreOfferDetails, StoreRating } from "../store/StoreListingDetails.tsx";
import { tcsProviderLabel } from "../store/store-labels.ts";
import { buildNewQuery } from "../store/store-link.ts";
import { formatDateTime, locale, setDocumentTitle, t } from "../../i18n/index.ts";
import { ControlApiError, getCapsuleApp, getGitInstallPlan, isImmutableSourceRevision, listConnections, listInstalledApps } from "../../lib/control-api.ts";
import { capsuleNameFromUrl, GIT_INSTALL_ENTRY, hasInstallPrefillParams, isSafeHttpsGitUrl, parseInstallPrefill } from "../../lib/install-link.ts";
import { installReturnPathFromPrefill, PROVIDER_CONNECTIONS_PATH, providerConnectionsHrefForInstallReturn } from "../../lib/install-return-context.ts";
import {
  appendAppHandoff,
  appHandoffFromSearch,
  appHandoffProductLabel,
  createAppHandoffConnectHref,
} from "../../lib/app-handoff.ts";
import { fetchTcsListing, tcsListingIdentity, type TcsListing } from "../../lib/tcs-client.ts";
import { listAuthorizedUiSurfaces } from "../../lib/ui-surface-interfaces.ts";
import { appPageHref } from "../../lib/app-links.ts";
import { providerConnectionDisplayName } from "../../lib/provider-connections.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import {
  attemptBelongsHere,
  attemptProblemKey,
  CHOOSE_STORE_CONFIGURATION_PARAM,
  INSTALL_SCREEN_STAGES,
  installAttemptId,
  legacyCapsuleLocator,
  repositoryLabel,
  versionLabel,
  withInstallAttempt,
  withoutInstallContext,
  hasGitInstallEntry,
} from "./install-attempt.ts";
import { readStoreInstallReceiptKeys, readStoreInstallReceipts, releaseStoreInstallReceipt, retainStoreInstallReceipt, storeInstallReceiptIndexKey, storeInstallReceiptKey } from "./install-start-receipt.ts";
import {
  useInstallAttempt,
  type InstallAttempt,
} from "./use-install-attempt.ts";
import "./install-view.css";

const InstallScreen = lazy(() => import("./InstallSheet.tsx").then((module) => ({ default: module.InstallScreen })));
const AppPhoneSection = lazy(() => import("../app/AppPhoneSection.tsx"));

function storeBase(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.hash = "";
    url.search = "";
    return url.toString().replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

/** A Store hand-off (`tcsBase` + `tcsListing`), read-only presentation input. */
function storeHandoff(search: string): { readonly base: string; readonly listingId: string } | undefined {
  const params = new URLSearchParams(search);
  const bases = params.getAll("tcsBase");
  const listings = params.getAll("tcsListing");
  if (bases.length !== 1 || listings.length !== 1) return undefined;
  const base = storeBase(bases[0]);
  const listingId = listings[0]?.trim();
  if (!base || !listingId || !/^[A-Za-z0-9_.:@/-]{1,256}$/u.test(listingId)) return undefined;
  return { base, listingId };
}

/** The most recent selection lets its page render while the detail is read. */
let pickedListing: TcsListing | undefined;

interface StoreInstalledProjectionHandoff {
  readonly route: string;
  readonly base: string;
  readonly listingId: string;
  readonly sourceIdentity: string;
  readonly principalId: string;
  readonly accountId: string;
  readonly workspaceId?: string;
  readonly sessionIsCurrent: () => boolean;
  readonly projection: Awaited<ReturnType<typeof listInstalledApps>>;
}

// One verified, read-only projection may cross one explicit Store -> detail
// SPA navigation. A deep link, reload, Get action, or different actor reads.
let pendingStoreInstalledProjection: StoreInstalledProjectionHandoff | undefined;

interface StorePreparationIntent {
  readonly route: string;
  readonly base: string;
  readonly listingId: string;
  readonly sourceIdentity: string;
  readonly modulePath: string;
  readonly principalId: string;
  readonly accountId: string;
  readonly workspaceId?: string;
  readonly sessionIsCurrent: () => boolean;
}

// A direct Store action may start review preparation only in this document.
// URLs, reloads, history restores, and copied links cannot arm this intent.
let pendingStorePreparation: StorePreparationIntent | undefined;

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

function cachedListing(handoff: StoreHandoff, expectedGit?: string): TcsListing | undefined {
  const picked = pickedListing;
  return picked && picked.id === handoff.listingId && storeBase(picked.primaryServer) === handoff.base &&
      matchesStoreRepository(picked, expectedGit)
    ? picked
    : undefined;
}

async function readListing(handoff: StoreHandoff, expectedGit?: string): Promise<StoreListingRead | null> {
  // A product can be repointed after the card or a shared link was made.
  // Don't replace that link's Git source with the new one.
  const picked = cachedListing(handoff, expectedGit);
  try {
    const listing = await fetchTcsListing(handoff.base, handoff.listingId, AbortSignal.timeout(8000));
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
}

interface InstallHistoryState {
  readonly takosumiInstallDraft?: string;
}

const INSTALL_HISTORY_DRAFT_LIMIT = 24;
const installHistoryDrafts = new Map<string, {
  readonly scope: string;
  readonly value: string;
  readonly sessionIsCurrent: () => boolean;
}>();

function installPageIdentity(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.delete(CHOOSE_STORE_CONFIGURATION_PARAM);
  return `${pathname}${withInstallAttempt(params.toString(), undefined)}`;
}

function browserOwnsInstallHistoryEntry(location: Location): boolean {
  const browser = window.location;
  return `${browser.pathname}${browser.search}${browser.hash}` === `${location.pathname}${location.search}${location.hash}`;
}

function installHistoryState(location: Location): unknown {
  return browserOwnsInstallHistoryEntry(location) ? window.history.state : location.state;
}

/** Keep values in this document's memory. History only carries the entry's opaque id. */
function useInstallHistoryDraft(scope: () => string | undefined, fallback: () => string, retainedValue: (value: string) => string = (value) => value) {
  const location = useLocation<InstallHistoryState>();
  const restore = (owner: string | undefined, state: unknown) => {
    const id = (state as InstallHistoryState | null | undefined)?.takosumiInstallDraft;
    const draft = id ? installHistoryDrafts.get(id) : undefined;
    return draft?.scope === owner && draft?.sessionIsCurrent() ? draft.value : fallback();
  };
  const [value, setValue] = createSignal(restore(scope(), location.state));
  createEffect(on([scope, () => location.state], ([owner, state], previous) => {
    // Native history navigation supplies the incoming state. A same-entry data
    // refresh instead needs the id replaceState wrote after the Router read it.
    const entry = previous && state === previous[1] ? installHistoryState(location) : state;
    setValue(restore(owner, entry));
  }));
  onMount(() => {
    const restorePoppedEntry = () => {
      // The Router may skip an update when adjacent entries have the same URL
      // and its last state never saw the id our browser replaceState wrote.
      if (browserOwnsInstallHistoryEntry(location)) setValue(restore(scope(), window.history.state));
    };
    window.addEventListener("popstate", restorePoppedEntry);
    onCleanup(() => window.removeEventListener("popstate", restorePoppedEntry));
  });

  const edit = (next: string) => {
    setValue(next);
    const owner = scope();
    if (!owner || !browserOwnsInstallHistoryEntry(location)) return;
    const state: unknown = window.history.state;
    if (state !== null && (typeof state !== "object" || Array.isArray(state))) return;
    const previousId = (state as InstallHistoryState | null)?.takosumiInstallDraft;
    const previous = previousId ? installHistoryDrafts.get(previousId) : undefined;
    const id = previousId && previous?.scope === owner && previous.sessionIsCurrent() ? previousId : randomUuid();
    try {
      if (id !== previousId) window.history.replaceState({ ...state, takosumiInstallDraft: id }, "");
    } catch {
      return;
    }
    installHistoryDrafts.delete(id);
    if (installHistoryDrafts.size === INSTALL_HISTORY_DRAFT_LIMIT) {
      const oldest = installHistoryDrafts.keys().next().value;
      if (oldest) installHistoryDrafts.delete(oldest);
    }
    installHistoryDrafts.set(id, { scope: owner, value: retainedValue(next), sessionIsCurrent: currentSessionCheck() });
  };
  return [value, edit] as const;
}

export default function InstallView() {
  return (
    <Page title={t("installStore.title")}>
      {(session) => <InstallRoute principalId={session().subject} accountId={session().primaryAccountId ?? session().subject} />}
    </Page>
  );
}

function InstallRoute(props: { readonly principalId: string; readonly accountId: string }) {
  const location = useLocation();
  const catalogCache: StoreCatalogCache = {};
  const namesApp = () =>
    Boolean(
      installAttemptId(location.search) ||
        (!hasGitInstallEntry(new URLSearchParams(location.search)) && storeHandoff(location.search)) ||
        parseInstallPrefill(withoutInstallContext(location.search)),
    );
  const pageIdentity = () => installPageIdentity(location.pathname, location.search);
  return (
    <Switch fallback={
      <StorePage
        catalogCache={catalogCache}
        rejectedInstallLink={hasInstallPrefillParams(withoutInstallContext(location.search))}
        principalId={props.principalId}
        accountId={props.accountId}
      />
    }>
      <Match when={legacyCapsuleLocator(location.search)}>
        {(capsuleId) => <Navigate href={appPageHref(capsuleId())} />}
      </Match>
      <Match when={namesApp()}>
        {/* The locator and configuration preference can change within one
          install page. A different link gets a fresh controller. */}
        <Show keyed when={pageIdentity()}>
          {(_installLocation) => <AppInstallPage principalId={props.principalId} accountId={props.accountId} />}
        </Show>
      </Match>
      <Match when={`${location.pathname}${location.search}` === GIT_INSTALL_ENTRY}>
        <GitInstallPage principalId={props.principalId} accountId={props.accountId} />
      </Match>
    </Switch>
  );
}

// --- The Store -------------------------------------------------------------------

function StorePage(props: {
  readonly rejectedInstallLink: boolean;
  readonly catalogCache: StoreCatalogCache;
  readonly principalId: string;
  readonly accountId: string;
}) {
  const navigate = useNavigate();
  const [receiptReadFailed, setReceiptReadFailed] = createSignal(false);
  const [receiptChoices, setReceiptChoices] = createSignal<readonly {
    readonly id: string;
    readonly href: string;
    readonly name: string;
    readonly ref: string;
    readonly createdAt: string;
  }[]>([]);
  const [installedApps] = createResource(
    () => ({
      principalId: props.principalId,
      accountId: props.accountId,
      workspaceId: currentWorkspaceId() || undefined,
    }),
    ({ workspaceId }) => listInstalledApps(workspaceId),
  );
  onCleanup(() => {
    // A cancelled navigation must never make a later direct detail visit look
    // like the Store click that created this one-document handoff.
    const pending = pendingStoreInstalledProjection;
    if (pending) setTimeout(() => {
      if (pendingStoreInstalledProjection === pending) pendingStoreInstalledProjection = undefined;
    }, 0);
  });
  createEffect(() => {
    setDocumentTitle(t("installStore.title"));
  });
  // Selecting a listing reflects it into the URL, so back and share work.
  const choose = (listing: TcsListing) => {
    const target = `/new?${buildNewQuery(listing)}`;
    const projection = readyOrUndefined(installedApps);
    const base = storeBase(listing.primaryServer);
    let sourceIdentity: string | undefined;
    try {
      sourceIdentity = tcsListingIdentity(listing.source);
    } catch {
      // The destination will perform its normal source and installed reads.
    }
    pendingStoreInstalledProjection = projection?.complete === true &&
      installedApps.state === "ready" && base && listing.id && sourceIdentity
      ? {
        route: target, base, listingId: listing.id, sourceIdentity,
        principalId: props.principalId, accountId: props.accountId,
        workspaceId: currentWorkspaceId() || undefined,
        sessionIsCurrent: currentSessionCheck(), projection,
      }
      : undefined;
    pickedListing = listing;
    navigate(target);
  };
  const prepare = (listing: TcsListing) => {
    pendingStoreInstalledProjection = undefined;
    const base = storeBase(listing.primaryServer);
    const modulePath = listing.source.path;
    let sourceIdentity: string;
    try {
      sourceIdentity = tcsListingIdentity(listing.source);
    } catch {
      choose(listing);
      return;
    }
    if (!base || !listing.id || !modulePath) {
      choose(listing);
      return;
    }
    const target = `/new?${buildNewQuery(listing)}`;
    pendingStorePreparation = {
      route: target,
      base,
      listingId: listing.id,
      sourceIdentity,
      modulePath,
      principalId: props.principalId,
      accountId: props.accountId,
      workspaceId: currentWorkspaceId() || undefined,
      sessionIsCurrent: currentSessionCheck(),
    };
    pickedListing = listing;
    navigate(target);
  };
  const hasStoreReceipt = (listing: TcsListing) => {
    const base = storeBase(listing.primaryServer);
    const modulePath = listing.source.path;
    if (!base || !listing.id || !modulePath) return false;
    const key = storeInstallReceiptKey(
      [props.principalId, props.accountId, currentWorkspaceId() || undefined],
      { base, listingId: listing.id },
      { url: normalizeInstallConfigSourceUrl(listing.source.url), modulePath, ref: "" },
    );
    const indexKey = storeInstallReceiptIndexKey(
      [props.principalId, props.accountId, currentWorkspaceId() || undefined],
      { base, listingId: listing.id },
      { url: normalizeInstallConfigSourceUrl(listing.source.url), modulePath },
    );
    return readStoreInstallReceiptKeys(indexKey).some((savedKey) => readStoreInstallReceipts(savedKey).length > 0) ||
      readStoreInstallReceipts(key).length > 0;
  };
  const checkStoreAttempt = async (listing: TcsListing) => {
    setReceiptReadFailed(false);
    setReceiptChoices([]);
    const base = storeBase(listing.primaryServer);
    const modulePath = listing.source.path;
    if (!base || !listing.id || !modulePath) return choose(listing);
    const scope = [props.principalId, props.accountId, currentWorkspaceId() || undefined] as const;
    const sourceUrl = normalizeInstallConfigSourceUrl(listing.source.url);
    const indexKey = storeInstallReceiptIndexKey(scope, { base, listingId: listing.id },
      { url: sourceUrl, modulePath });
    const defaultKey = storeInstallReceiptKey(scope, { base, listingId: listing.id },
      { url: sourceUrl, modulePath, ref: "" });
    const keys = [...new Set([...readStoreInstallReceiptKeys(indexKey), defaultKey])];
    const workspaceId = currentWorkspaceId() || undefined;
    const sessionIsCurrent = currentSessionCheck();
    const isCurrent = () => sessionIsCurrent() && currentWorkspaceId() === (workspaceId ?? "") &&
      props.principalId === scope[0] && props.accountId === scope[1];
    let uncertain = false;
    const choices = new Map<string, { id: string; href: string; name: string; ref: string; createdAt: string }>();
    for (const key of keys) {
      for (const receipt of readStoreInstallReceipts(key)) {
        try {
          const reply = await getGitInstallPlan(receipt.attemptId, { isCurrent });
          if (!isCurrent()) return;
          const saved = reply.installPlan;
          if (!attemptBelongsHere(reply, { attemptId: receipt.attemptId, principalId: props.principalId }) ||
            saved.workspaceId !== receipt.workspaceId || (workspaceId && saved.workspaceId !== workspaceId) ||
            saved.requestDigest !== receipt.requestDigest ||
            normalizeInstallConfigSourceUrl(saved.source.url) !== sourceUrl ||
            saved.source.path !== "." || saved.source.authConnectionId !== undefined ||
            saved.options.modulePath !== modulePath ||
            (saved.installModulePath !== undefined && saved.installModulePath !== modulePath)) continue;
          if (reply.invalidated || saved.phase === "discarded") {
            releaseStoreInstallReceipt(key, receipt, indexKey);
            continue;
          }
          if (saved.capsuleId) {
            const app = await getCapsuleApp(saved.capsuleId, { isCurrent, cache: "no-store" });
            if (!isCurrent()) return;
            if (app.capsuleId !== saved.capsuleId || app.workspaceId !== saved.workspaceId) continue;
            if (app.status === "destroyed") {
              releaseStoreInstallReceipt(key, receipt, indexKey);
              continue;
            }
          }
          choices.set(receipt.attemptId, {
            id: receipt.attemptId,
            href: `/new${withInstallAttempt(buildNewQuery(listing), receipt.attemptId)}`,
            name: saved.capsule.name,
            ref: saved.source.ref,
            createdAt: saved.createdAt,
          });
        } catch (cause) {
          if (!isCurrent()) return;
          if (cause instanceof ControlApiError && cause.status === 404) {
            releaseStoreInstallReceipt(key, receipt, indexKey);
          } else {
            uncertain = true;
          }
        }
      }
    }
    if (!isCurrent()) return;
    if (!uncertain && choices.size === 1) {
      pendingStoreInstalledProjection = undefined;
      navigate([...choices][0]![1].href);
    } else if (choices.size > 0) {
      setReceiptChoices([...choices.values()]);
      setReceiptReadFailed(uncertain);
    } else if (uncertain) setReceiptReadFailed(true);
    else choose(listing);
  };
  return (
    <div class="iv-page iv-browse-page">
      <header class="iv-hero iv-page-heading">
        <h1>{t("installStore.title")}</h1>
        <a class="iv-git-link" href={GIT_INSTALL_ENTRY}>{t("installStore.fromGit")}</a>
      </header>
      <Show when={props.rejectedInstallLink}>
        <div class="iv-error" role="alert" data-testid="install-link-refusal">
          <p>{t("installStore.invalidInstallLink")}</p>
        </div>
      </Show>
      <Show when={receiptReadFailed()}>
        <p class="iv-error" role="alert">{t("installStore.recoveryUnverifiedHint")}</p>
      </Show>
      <Show when={receiptChoices().length > 0}>
        <section class="iv-existing-apps" aria-label={t("installStore.resumeAttempt")} data-testid="store-attempt-choices">
          <For each={receiptChoices()}>{(choice) => (
            <Button href={choice.href} variant="secondary">
              {t("installStore.resumeAttempt")} · {choice.name} · {choice.ref} · {formatDateTime(choice.createdAt)}
            </Button>
          )}</For>
        </section>
      </Show>
      <section class="iv-catalogue iv-catalogue-browse" aria-label={t("installStore.browseTitle")}>
        <StoreBrowser
          locale={locale()}
          catalogCache={props.catalogCache}
          installedApps={readyOrUndefined(installedApps)?.installedApps}
          installedAppsLoading={installedApps.loading}
          installedAppsComplete={installedApps.state === "ready" && installedApps()?.complete === true}
          hasStoreReceipt={hasStoreReceipt}
          onCheckAttempt={(listing) => void checkStoreAttempt(listing)}
          onConfigure={prepare}
          onSelectListing={choose}
          showSourceControls={true}
          showSortControl={true}
        />
      </section>
    </div>
  );
}

// Direct Git URL install entry.
function GitInstallPage(props: { readonly principalId: string; readonly accountId: string }) {
  const navigate = useNavigate();
  const [gitUrl, setGitUrl] = useInstallHistoryDraft(
    () => JSON.stringify(["git", props.principalId, props.accountId, currentWorkspaceId()]),
    () => "",
    (value) => isSafeHttpsGitUrl(value) ? value.trim() : "",
  );
  const [invalid, setInvalid] = createSignal(false);
  createEffect(() => {
    setDocumentTitle(t("installStore.fromGit"));
  });
  return (
    <div class="iv-page iv-browse-page iv-git-entry">
      <a class="iv-back-link" href="/new">
        <ArrowLeft size={18} aria-hidden="true" />{t("installStore.back")}
      </a>
      <header class="iv-hero iv-page-heading"><h1>{t("installStore.fromGit")}</h1></header>
      <form class="iv-form" onSubmit={(event) => {
        event.preventDefault();
        const path = installReturnPathFromPrefill({ git: gitUrl() });
        if (!path) {
          setInvalid(true);
          return;
        }
        navigate(path);
      }}>
        <FormField label={t("installStore.sourceUrl")} error={invalid() ? t("installStore.invalidSource") : undefined}>
          <Input
            name="gitUrl"
            value={gitUrl()}
            onInput={(event) => { setGitUrl(event.currentTarget.value); setInvalid(false); }}
            placeholder="https://github.com/example/service.git"
            autocomplete="off"
            spellcheck={false}
          />
        </FormField>
        <Button type="submit">{t("installStore.continue")}</Button>
      </form>
      <p class="iv-muted iv-git-example">
        <a href={PROVIDER_CONNECTIONS_PATH}>{t("installStore.connectFirst")}</a>
      </p>
    </div>
  );
}

// --- One app, not installed yet ------------------------------------------------

function AppInstallPage(props: { readonly principalId: string; readonly accountId: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const candidateRoute = `${location.pathname}${location.search}`;
  const entryStorePreparation = pendingStorePreparation;
  const storePreparation = entryStorePreparation?.route === candidateRoute
    ? entryStorePreparation
    : undefined;
  if (entryStorePreparation && !storePreparation) pendingStorePreparation = undefined;
  const entryProjection = pendingStoreInstalledProjection;
  pendingStoreInstalledProjection = undefined;
  const handoffStore = storeHandoff(location.search);
  const transferredProjection = !storePreparation && !installAttemptId(location.search) &&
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
  // The listing is presentation only (name, icon, description, its module).
  const [listing, { refetch: refetchListing }] = createResource(
    () => {
      const source = store();
      return source ? { ...source, expectedGit: storeGit() } : false;
    },
    ({ expectedGit, ...source }) => readListing(source, expectedGit),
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
    setCompleted(undefined);
  };
  createEffect(on(attemptId, clearCompletion, { defer: true }));
  const [historyCommitCheck, setHistoryCommitCheck] = createSignal(0);
  let historyCommitTimer: ReturnType<typeof setTimeout> | undefined;
  let historyCommitWaited = false;
  onCleanup(() => {
    disposed = true;
    if (historyCommitTimer !== undefined) clearTimeout(historyCommitTimer);
    completionRead?.abort();
    if (storePreparation && pendingStorePreparation === storePreparation) {
      pendingStorePreparation = undefined;
    }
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

  let startingStoreSelection: ReturnType<typeof storeResumeSelection>;
  const attempt = useInstallAttempt({
    principalId: props.principalId,
    accountId: props.accountId,
    attemptId,
    onStarted: (id, started) => {
      const selection = startingStoreSelection;
      if (selection && started.requestDigest && matchesStoreResumePlan(started, selection)) {
        retainStoreInstallReceipt(selection.key, { attemptId: id, workspaceId: started.workspaceId, requestDigest: started.requestDigest }, selection.indexKey);
      }
      navigate(`${location.pathname}${withInstallAttempt(location.search, id)}`, { replace: true, state: installHistoryState(location) });
    },
    onLeft: (plan) => navigate(`${location.pathname}${leaveSearch(plan)}`, { replace: true, state: installHistoryState(location) }),
    fromStore,
  });
  const plan = () => attempt.response()?.installPlan;
  // `.latest` throws once a read failed; the listing is optional presentation.
  const resolvedListing = () => {
    const source = store();
    if (!source || listing.error) return undefined;
    const fetched = listing.latest;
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
    return fetched === null || !source ? undefined : fetched?.listing ?? cachedListing(source, storeGit());
  };
  const listingReadFailed = () => Boolean(store() && (listing.error || resolvedListing()?.detailReadFailed));
  const listingUnavailable = () => store() && listing.state === "ready" && listing.latest === null;
  const selectedGitUrl = () => fromStore() ? listed()?.source.url ?? storeGit() : storeGit();
  const sourceMismatch = createMemo(() => {
    const selected = selectedGitUrl();
    const current = plan();
    return Boolean(selected && current &&
      normalizeInstallConfigSourceUrl(selected) !== normalizeInstallConfigSourceUrl(current.source.url));
  });
  createEffect(on(sourceMismatch, (mismatch) => {
    if (mismatch) {
      attempt.finish();
      clearCompletion();
    }
  }));
  const gitUrl = () => (sourceMismatch() ? selectedGitUrl() : plan()?.source.url ?? selectedGitUrl()) ?? "";
  const candidateSourcePath = () => prefill()?.sourcePath ?? ".";
  const defaultModulePath = () => prefill()?.path ||
    (!gitInstallEntry() && candidateSourcePath() === "." ? listed()?.source.path : undefined);
  const [ref, setRef] = useInstallHistoryDraft(() => {
    const url = selectedGitUrl();
    if (!url) return;
    return JSON.stringify([
      "version", props.principalId, props.accountId, currentWorkspaceId(),
      installPageIdentity(location.pathname, location.search),
      normalizeInstallConfigSourceUrl(url), candidateSourcePath(), defaultModulePath(),
    ]);
  }, () => prefill()?.ref ?? "");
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
  const storeResumeSelection = createMemo(() => {
    const listing = store();
    const url = selectedGitUrl();
    const modulePath = resolvedListing()?.verifiedModulePath;
    if (!listing || !fromStore() || !url || !modulePath || attemptId() ||
      candidateSourcePath() !== "." || candidateModulePath() !== modulePath) return;
    const source = { url: normalizeInstallConfigSourceUrl(url), modulePath, ref: ref().trim() };
    const key = storeInstallReceiptKey([props.principalId, props.accountId, currentWorkspaceId() || undefined], listing, source);
    const indexKey = storeInstallReceiptIndexKey([props.principalId, props.accountId, currentWorkspaceId() || undefined], listing, source);
    return { ...source, key, indexKey, sessionIsCurrent: currentSessionCheck() };
  });
  function matchesStoreResumePlan(saved: GitInstallPlan, selection: NonNullable<ReturnType<typeof storeResumeSelection>>): boolean {
    return normalizeInstallConfigSourceUrl(saved.source.url) === selection.url &&
      saved.source.path === "." && saved.source.authConnectionId === undefined &&
      saved.options.modulePath === selection.modulePath &&
      (saved.installModulePath === undefined || saved.installModulePath === selection.modulePath) &&
      (selection.ref ? saved.source.ref === selection.ref : isImmutableSourceRevision(saved.source.ref));
  }
  const [resume] = createResource(storeResumeSelection, async (selection) => {
    const isCurrent = () => !disposed && storeResumeSelection() === selection && selection.sessionIsCurrent();
    const candidates = await Promise.all(readStoreInstallReceipts(selection.key).map(async (receipt) => {
      try {
        const reply = await getGitInstallPlan(receipt.attemptId, { isCurrent });
        const saved = reply.installPlan;
        if (!isCurrent() || !attemptBelongsHere(reply, { attemptId: receipt.attemptId, principalId: props.principalId }) ||
          saved.workspaceId !== receipt.workspaceId || saved.requestDigest !== receipt.requestDigest ||
          !matchesStoreResumePlan(saved, selection)) return;
        if (reply.invalidated || saved.phase === "discarded") {
          releaseStoreInstallReceipt(selection.key, receipt, selection.indexKey);
          return;
        }
        if (saved.capsuleId) {
          const app = await getCapsuleApp(saved.capsuleId, { isCurrent, cache: "no-store" });
          if (!isCurrent() || app.capsuleId !== saved.capsuleId || app.workspaceId !== saved.workspaceId) return;
          if (app.applied || app.status === "destroyed") {
            releaseStoreInstallReceipt(selection.key, receipt, selection.indexKey);
            return;
          }
        }
        return { id: receipt.attemptId, name: saved.capsule.name, createdAt: saved.createdAt };
      } catch (cause) {
        // Retain the locator across transient and authorization failures.
        if (isCurrent() && cause instanceof ControlApiError && cause.status === 404) {
          releaseStoreInstallReceipt(selection.key, receipt, selection.indexKey);
        }
      }
    }));
    return { key: selection.key, attempts: candidates.filter((entry) => entry !== undefined) };
  });
  const resumableAttempts = () => {
    const current = readyOrUndefined(resume);
    return current && current.key === storeResumeSelection()?.key ? current.attempts : [];
  };
  let reuseProjectionOnce = Boolean(transferredProjection);
  let needsFreshInstalledBeforeStart = false;
  const [verifyingInstalled, setVerifyingInstalled] = createSignal(false);
  const [installedApps, { refetch: refetchInstalledApps }] = createResource(
    () => ({ workspaceId: currentWorkspaceId() || undefined }),
    (scope) => {
      if (reuseProjectionOnce && transferredProjection?.sessionIsCurrent() &&
        scope.workspaceId === transferredProjection.workspaceId) {
        reuseProjectionOnce = false;
        needsFreshInstalledBeforeStart = true;
        return transferredProjection.projection;
      }
      reuseProjectionOnce = false;
      if (scope.workspaceId !== transferredProjection?.workspaceId) needsFreshInstalledBeforeStart = false;
      return listInstalledApps(scope.workspaceId);
    },
  );
  const existingApps = createMemo(() => matchingInstalledApps(
    !choosingStoreConfiguration() && !installedApps.loading && !installedApps.error ? installedApps()?.installedApps ?? [] : [],
    {
      url: gitUrl(),
      path: [candidateSourcePath(), candidateModulePath()]
        .filter((part) => part && part !== ".").join("/") || ".",
    },
  ));
  const installedLabel = () => existingApps().length === 1
    ? t("installStore.installed")
    : t("installStore.installedCount", { count: existingApps().length });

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
  type ConnectionOwner = NonNullable<ReturnType<typeof connectionOwner>>;
  const ownsConnections = (owner: ConnectionOwner) =>
    !disposed && connectionOwner() === owner && owner.sessionIsCurrent();
  const gitConnectionHref = () => {
    const params = new URLSearchParams(location.search);
    if (ref().trim()) params.set("ref", ref().trim());
    else params.delete("ref");
    return providerConnectionsHrefForInstallReturn(`${location.pathname}?${params}`);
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

  const title = () => {
    const selected = listed();
    const text = selected?.name?.[locale()]?.trim() || selected?.suggestedName;
    return text || prefill()?.name || (gitUrl() ? capsuleNameFromUrl(gitUrl()) : "");
  };
  const description = () => {
    const text = listed()?.description?.[locale()]?.trim();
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
    const value = detail.detailBadge?.[locale()];
    if (typeof value !== "string") return undefined;
    const text = value.trim();
    return text && text !== title() && text !== description() ? text : undefined;
  };
  const version = () => {
    const current = provenancePlan();
    if (!current) return versionLabel(ref()) ?? (ref() === "HEAD" ? "HEAD" : undefined);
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

  const canStartInstall = () => !sourceMismatch() && Boolean(gitUrl()) &&
    installedApps.state === "ready" && !(store() !== undefined && listing.loading) &&
    !listingInDevelopment() &&
    (!choosingStoreConfiguration() || canChooseStoreConfiguration());

  const install = () => {
    if (!canStartInstall() || attempt.mutating() || verifyingInstalled()) return;
    if (needsFreshInstalledBeforeStart) {
      const owner = transferredProjection;
      const source = JSON.stringify([gitUrl(), ref(), candidateSourcePath(), candidateModulePath(),
        selectedSourceAuth()?.id, choosingStoreConfiguration(), candidateRoute]);
      const matches = existingApps().map((app) => app.capsuleId).sort().join("\n");
      setVerifyingInstalled(true);
      void Promise.resolve(refetchInstalledApps()).then((fresh) => {
        if (disposed || !owner?.sessionIsCurrent() ||
          owner.workspaceId !== (currentWorkspaceId() || undefined) ||
          `${location.pathname}${location.search}` !== candidateRoute ||
          source !== JSON.stringify([gitUrl(), ref(), candidateSourcePath(), candidateModulePath(),
            selectedSourceAuth()?.id, choosingStoreConfiguration(), candidateRoute]) ||
          !fresh?.complete || installedApps.state !== "ready") return;
        needsFreshInstalledBeforeStart = false;
        if (matches !== existingApps().map((app) => app.capsuleId).sort().join("\n")) return;
        setVerifyingInstalled(false);
        install();
      }).catch(() => {
        // The existing installed-app error and Retry keep the action blocked.
      }).finally(() => setVerifyingInstalled(false));
      return;
    }
    const selected = selectedSourceAuth();
    const choosing = choosingStoreConfiguration();
    const selection = storeResumeSelection();
    startingStoreSelection = selection;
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
        isCurrent: () => choosingStoreConfiguration() === choosing &&
          (!selection || storeResumeSelection() === selection) &&
          (!selected || (ownsConnections(selected.owner) &&
            selected.owner.route === browserCandidateRoute() && !installAttemptId(window.location.search))),
      },
    ).finally(() => {
      if (startingStoreSelection === selection) startingStoreSelection = undefined;
    });
  };

  // A Store card click can enter ordinary review preparation directly, but
  // only after the exact listing and actor-scoped installation state are
  // verified. The intent exists in memory for this route entry only.
  createEffect(() => {
    historyCommitCheck();
    const intent = storePreparation;
    if (!intent || pendingStorePreparation !== intent) return;
    const clearIntent = () => {
      if (pendingStorePreparation === intent) pendingStorePreparation = undefined;
    };
    const route = `${location.pathname}${location.search}`;
    const workspaceId = currentWorkspaceId() || undefined;
    if (route !== intent.route) {
      clearIntent();
      return;
    }
    // Solid Router can mount the new route before pushState updates the browser
    // address. Let that navigation commit land before treating this as a
    // non-owned (direct or restored) route.
    if (!browserOwnsInstallHistoryEntry(location)) {
      if (!historyCommitWaited && historyCommitTimer === undefined) {
        historyCommitWaited = true;
        historyCommitTimer = setTimeout(() => {
          historyCommitTimer = undefined;
          setHistoryCommitCheck((value) => value + 1);
        }, 0);
      } else if (historyCommitWaited && historyCommitTimer === undefined) {
        clearIntent();
      }
      return;
    }
    if (props.principalId !== intent.principalId || props.accountId !== intent.accountId ||
      workspaceId !== intent.workspaceId || !intent.sessionIsCurrent()) {
      clearIntent();
      return;
    }
    const selectedListing = store();
    if (!selectedListing || !fromStore() || attemptId()) {
      clearIntent();
      return;
    }
    if (listing.loading || installedApps.loading) return;
    if (listing.error || installedApps.error || listing.state !== "ready") {
      clearIntent();
      return;
    }
    const details = resolvedListing();
    if (!details?.verifiedModulePath || !listed() ||
      selectedListing.base !== intent.base || selectedListing.listingId !== intent.listingId ||
      tcsListingIdentity(details.listing.source) !== intent.sourceIdentity ||
      details.verifiedModulePath !== intent.modulePath ||
      normalizeInstallConfigSourceUrl(details.listing.source.url) !==
        normalizeInstallConfigSourceUrl(gitUrl())) {
      clearIntent();
      return;
    }
    const installed = installedApps();
    if (!installed || installed.complete !== true || existingApps().length > 0) {
      clearIntent();
      return;
    }
    const selection = storeResumeSelection();
    if (!selection) {
      clearIntent();
      return;
    }
    if (resume.loading || resume.state === "unresolved") return;
    if (resume.error || resumableAttempts().length > 0 ||
      readStoreInstallReceipts(selection.key).length > 0 ||
      readStoreInstallReceiptKeys(selection.indexKey).some((key) => readStoreInstallReceipts(key).length > 0)) {
      clearIntent();
      return;
    }
    if (ref().trim() || candidateModulePath() !== intent.modulePath ||
      choosingStoreConfiguration() || selectedSourceAuth() || sourceMismatch() ||
      attempt.view().stage !== "candidate" || !canStartInstall() || attempt.mutating()) {
      clearIntent();
      return;
    }
    clearIntent();
    install();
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
          if (!incomplete) outcome = "empty";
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
  const finish = (capsuleId: string) => {
    const id = attemptId();
    const current = attempt.response();
    const done = completed();
    if (!id || current?.installPlan.id !== id || current.userAction.kind !== "review_run" ||
        current.userAction.capsuleId !== capsuleId || sourceMismatch() ||
        (done?.attemptId === id && done.capsuleId === capsuleId)) return;
    const workspaceId = current.installPlan.workspaceId || undefined;
    clearCapsuleListCache(workspaceId);
    attempt.finish();
    void readCompletionScreen({ attemptId: id, capsuleId, workspaceId }, SCREEN_READ_ATTEMPTS);
  };

  const reloadCompletionScreen = () => {
    const done = completed();
    if (done?.screen === "unavailable") void readCompletionScreen(done, 1);
  };

  createEffect(() => {
    setDocumentTitle(title() || t("installStore.title"));
  });

  const stage = () => attempt.view().stage;
  // A Plan that failed after the sheet stays on the screen with the answers.
  const onScreen = () =>
    (INSTALL_SCREEN_STAGES.has(stage()) && stage() !== "starting") ||
    (stage() === "failed" && attempt.sheet() !== undefined);
  // Entering the install screen, a problem or the end moves focus to its
  // heading, so keyboard and screen reader users land where the page
  // changed. Moving within the screen keeps focus where the person types.
  const place = () => (sourceMismatch() ? "source-mismatch" : completed() ? "complete" : onScreen() ? "screen" : stage());
  createEffect(on(place, (current, previous) => {
    if (previous === undefined || current === previous) return;
    queueMicrotask(() => {
      if (disposed) return;
      document.querySelector<HTMLElement>("main [data-stage-heading]")?.focus({ preventScroll: true });
    });
  }, { defer: true }));

  return (
    <div class="iv-page iv-configure-page" data-install-state={stage()}>
      <a class="iv-back-link" href={fromStore() ? "/new" : GIT_INSTALL_ENTRY}>
        <ArrowLeft size={18} aria-hidden="true" />{t(fromStore() ? "installStore.back" : "installStore.fromGit")}
      </a>
      <article class="iv-app-surface" aria-labelledby="iv-app-title">
        <header class="iv-app-detail" data-testid="install-app-header">
          <div class="iv-app-identity">
            <AppFace name={title()} iconUrl={listed()?.iconUrl} class="iv-app-icon" monogramFrameClass="iv-app-monogram" />
            <div class="iv-app-intro">
              <h1 id="iv-app-title">{title() || t("app.pageTitle")}</h1>
              <Show when={listingInDevelopment()}>
                <p class="iv-app-badge" data-testid="install-in-development">{t("installStore.inDevelopment")}</p>
              </Show>
              <Show when={publisher()}>{(name) => <span class="iv-app-publisher">{name()}</span>}</Show>
              <Show when={fromStore()}><StoreRating rating={listed()?.rating} locale={locale()} showEmpty /></Show>
            </div>
          </div>
          <Show when={description()}>{(text) => <p class="iv-app-description">{text()}</p>}</Show>
          <Show when={listingBadge()}>{(text) => <p class="iv-app-badge">{text()}</p>}</Show>
        </header>

        <Show when={handoff()}>
          {(context) => (
            <aside class="iv-handoff" role="status">
              <strong>{appHandoffProductLabel(context().product)} {t("installStore.title")}</strong>
              <p>{context().returnUri}</p>
            </aside>
          )}
        </Show>

        <Show when={listingUnavailable()}>
          <div class="iv-error" role="alert">{t("installStore.listingUnavailable")}</div>
        </Show>
        <Show when={isListingCandidate() && listingReadFailed()}>
          <div class="iv-action-row">
            <p class="iv-error" role="alert">{t("installStore.listingReadFailed")}</p>
            <Button type="button" variant="secondary" busy={listing.loading} onClick={() => void refetchListing()}>
              {t("installStore.retryListing")}
            </Button>
          </div>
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
            <Match when={stage() === "candidate" || stage() === "starting"}>
              <section class="iv-workbench iv-start" data-testid="install-start">
                <Show when={attempt.error()}>{(message) => <div class="iv-error" role="alert">{message()}</div>}</Show>
                <form
                  class="iv-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    install();
                  }}
                >
                  <Show when={existingApps().length > 0}>
                    <div class="iv-existing-apps" data-testid="install-existing-apps">
                      <p class="iv-muted">{installedLabel()}</p>
                      <div class="iv-action-row">
                        <For each={existingApps()}>{(app) => {
                          const multiple = () => existingApps().length > 1;
                          const label = () => multiple() ? app.name : app.displayName?.[locale()] || title();
                          const versionAction = () => t(app.updateAvailable ? "app.version.update" : "installStore.manageVersion");
                          return (
                            <>
                              <Button variant="primary" href={appPageHref(app.capsuleId)} aria-label={`${t("installStore.manageApp")}: ${label()}`}>
                                {t("installStore.manageApp")}<Show when={multiple()}> · {label()}</Show>
                              </Button>
                              <Button variant="secondary" href={appPageHref(app.capsuleId, "version")} aria-label={`${versionAction()}: ${label()}`}>
                                {versionAction()}<Show when={multiple()}> · {label()}</Show>
                              </Button>
                            </>
                          );
                        }}</For>
                      </div>
                    </div>
                  </Show>
                  <Show when={installedApps.error || (!installedApps.loading && installedApps()?.complete === false)}>
                    <p class="iv-error" role="alert">{t("installStore.installedReadFailed")}</p>
                    <Button type="button" variant="secondary" onClick={() => void refetchInstalledApps()}>{t("common.retry")}</Button>
                  </Show>
                  <Show when={connectionOwner()}>
                    <details class="iv-disclosure" data-testid="install-private-source" onToggle={(event) => {
                      if (event.currentTarget.open) setConnectionsDisclosureOpened(true);
                    }}>
                      <summary>{t("installStore.privateSourceOptions")}<ChevronDown size={16} aria-hidden="true" /></summary>
                      <Show when={connections.loading}>
                        <p class="iv-muted" role="status">{t("common.loading")}</p>
                      </Show>
                      <Show when={connections.error && !connections.loading}>
                        <p class="iv-error" role="alert">{t("installStore.sourceConnectionsLoadFailed")}</p>
                        <Button type="button" variant="secondary" onClick={retryConnections}>{t("common.retry")}</Button>
                      </Show>
                      <Show when={sourceConnections().length > 0}>
                        <FormField label={t("installStore.sourceAuth")}>
                          <Select value={selectedSourceAuth()?.id ?? ""} onChange={(event) => setSourceAuth(event.currentTarget.value)}>
                            <option value="">{t("installStore.publicSource")}</option>
                            <For each={sourceConnections()}>
                              {(connection) => <option value={connection.id}>{providerConnectionDisplayName(connection)}</option>}
                            </For>
                          </Select>
                        </FormField>
                      </Show>
                      <Button variant="secondary" size="sm" href={gitConnectionHref()}>{t("installStore.connectGit")}</Button>
                    </details>
                  </Show>
                  <div class="iv-decision">
                    <div class="iv-action-row">
                      <For each={resumableAttempts()}>{(saved) => (
                        <Button variant="primary" size="lg" href={`${location.pathname}${withInstallAttempt(location.search, saved.id)}`}>
                          {t("installStore.resumeAttempt")}
                          <Show when={resumableAttempts().length > 1}>
                            {` · ${saved.name} · ${formatDateTime(saved.createdAt)}`}
                            <Show when={resumableAttempts().some((other) => other.id !== saved.id &&
                              other.name === saved.name && formatDateTime(other.createdAt) === formatDateTime(saved.createdAt))}>
                              {` · ${saved.id.slice(-6)}`}
                            </Show>
                          </Show>
                        </Button>
                      )}</For>
                      <Button
                        type="submit"
                        variant={existingApps().length > 0 || resumableAttempts().length > 0 ? "secondary" : "primary"}
                        size="lg"
                        busy={attempt.mutating() === "start"}
                        disabled={!canStartInstall() || verifyingInstalled()}
                      >
                        {existingApps().length > 0 || resumableAttempts().length > 0 ? t("installStore.prepareAnother") : t("installStore.prepare")}
                      </Button>
                    </div>
                    <Show when={existingApps().length > 0}>
                      <p class="iv-start-hint">{t("installStore.installAnotherHint")}</p>
                    </Show>
                  </div>
                  <details class="iv-disclosure iv-choice iv-version-choice iv-start-version" data-testid="install-source-fields">
                    <summary>
                      <span>{t("installStore.provenance")}</span>
                      <strong>{ref() === "HEAD" && fromStore() ? t("installStore.developmentPreview") : ref() ? versionLabel(ref()) ?? t("installStore.defaultBranch") : t(fromStore() ? "installStore.latest" : "installStore.defaultBranch")}</strong>
                      <ChevronDown size={16} aria-hidden="true" />
                    </summary>
                    <div class="iv-choice-content">
                      <Show when={gitUrl()}>{sourceProvenance()}</Show>
                      <Show when={fromStore()}>
                        <div class="iv-action-row" role="group" aria-label={t("installStore.versionLabel")}>
                          <Button type="button" size="sm" variant={ref().trim() ? "ghost" : "secondary"} aria-pressed={!ref().trim()}
                            onClick={() => setRef("")}>{t("installStore.latest")}</Button>
                          <Button type="button" size="sm" variant={ref() === "HEAD" ? "secondary" : "ghost"} aria-pressed={ref() === "HEAD"}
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
                            value={choosingStoreConfiguration() ? "choose" : "store"}
                            disabled={attempt.mutating() === "start"}
                            onChange={(event) => setChooseStoreConfiguration(event.currentTarget.value === "choose")}
                          >
                            <option value="store" selected={!choosingStoreConfiguration()}>{t("installStore.configurationStoreDefault")}</option>
                            <option value="choose" selected={choosingStoreConfiguration()}>{t("installStore.configurationChooseFromSource")}</option>
                          </Select>
                        </FormField>
                      </Show>
                    </div>
                  </details>
                </form>
              </section>
            </Match>
            <Match when={stage() === "loading"}>
              <section class="iv-workbench iv-centered" role="status" aria-live="polite" data-testid="install-loading">
                <Spinner size={24} decorative />
                <h2 data-stage-heading tabindex="-1">{t("common.loading")}</h2>
              </section>
            </Match>
            <Match when={onScreen()}>
              <Suspense fallback={<section class="iv-workbench iv-centered" role="status">{t("common.loading")}</section>}>
                <InstallScreen
                  attempt={attempt}
                  workspaceId={plan()?.workspaceId || currentWorkspaceId() || undefined}
                  fromStore={fromStore()}
                  storeModulePath={(plan()?.source.path ?? candidateSourcePath()) === "." ? listed()?.source.path : undefined}
                  onDone={(capsuleId) => void finish(capsuleId)}
                />
              </Suspense>
            </Match>
            <Match when={true}>
              <AttemptProblem
                attempt={attempt}
                onReinstall={() => {
                  const current = plan();
                  navigate(
                    `${location.pathname}${current ? leaveSearch(current) : withInstallAttempt(location.search, undefined)}`,
                    { replace: true },
                  );
                }}
              />
            </Match>
          </Switch>
        }>
          {(done) => (<>
            <section class="iv-workbench iv-centered" role="status" data-testid="install-complete">
              <h2 data-stage-heading tabindex="-1">{t("installStore.completeTitle")}</h2>
              <Show when={done().screen !== "empty"}>
                <p>{done().screen === "unavailable" ? t("app.incomplete.screens") :
                  handoff() ? t("installStore.completeHint") : t("installStore.completeOpenHint")}</p>
              </Show>
              <div class="iv-action-row">
                <Show
                  when={handoff()}
                  fallback={
                    <Show when={done().url} fallback={<Show when={done().screen === "reading"}><Spinner size={18} /></Show>}>
                      {(url) => (
                        <Button
                          href={url()}
                          target="_blank"
                          rel="noopener noreferrer"
                          variant="primary"
                          icon={<ExternalLink size={16} />}
                        >
                          {t("installStore.open")}
                        </Button>
                      )}
                    </Show>
                  }
                >
                  <Show when={createAppHandoffConnectHref(handoff(), done().url)} fallback={
                    <Show when={done().screen === "reading"}><Spinner size={18} /></Show>
                  }>
                    {(href) => (
                      <Button href={href()} variant="primary">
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
                  variant={done().screen !== "reading" && !done().url ? "primary" : "secondary"}
                >
                  {t("installStore.manageApp")}
                </Button>
              </div>
            </section>
            <Show when={!handoff() && done().url}>
              {(url) => <Suspense><AppPhoneSection url={url()} appName={title()} /></Suspense>}
            </Show>
          </>)}
        </Show>
        <Show when={fromStore() && (stage() === "candidate" || stage() === "starting") && listed()}>
          {(item) => (
            <div class="iv-store-product">
              <StoreGallery gallery={item().gallery} appName={title()} locale={locale()} />
              <StoreOfferDetails listing={item()} locale={locale()} />
            </div>
          )}
        </Show>
        <Show when={gitUrl() && (sourceMismatch() || completed() || (stage() !== "candidate" && stage() !== "starting"))}>
          <details class="iv-app-about">
            <summary>{t("installStore.provenance")}<ChevronDown size={16} aria-hidden="true" /></summary>
            {sourceProvenance()}
          </details>
        </Show>
      </article>
    </div>
  );
}

/** A stopped attempt: why, and the one way forward. */
function AttemptProblem(props: { readonly attempt: InstallAttempt; readonly onReinstall: () => void }) {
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
          {(runId) => (
            <Button variant="ghost" href={`/runs/${encodeURIComponent(runId())}`} icon={<ExternalLink size={16} />}>
              {t("installStore.runDetails")}
            </Button>
          )}
        </Show>
      </div>
    </section>
  );
}
