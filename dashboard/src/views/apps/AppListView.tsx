import {
  createMemo,
  createEffect,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { useIsRouting, useLocation, useSearchParams } from "@solidjs/router";
import { Inbox, Plus, Search, Settings, X } from "lucide-solid";
import HomeAppGrid from "./HomeAppGrid.tsx";
import { createHomeLibrary, type HomeApp } from "../../lib/home-apps.ts";
import Page from "../account/components/auth/Page.tsx";
import IncomingOwnershipTransfers from "./IncomingOwnershipTransfers.tsx";
import AppFace from "../../components/AppFace.tsx";
import { resolveAppIcon } from "../../lib/app-face.ts";
import { type AppState } from "../../lib/app-page.ts";
import { homeAppOpens, homeAppWaiting } from "../../lib/home-launcher.ts";
import { type MessageKey, t } from "../../i18n/index.ts";
import { Button, Input, Toast } from "../../components/ui/index.ts";
import { appPageHref } from "../../lib/app-links.ts";
import { screenOpenRoute } from "../../lib/open-choice-state.ts";
import { openRouteAnchor, openRouteAria } from "../../lib/app-launch-link.ts";
import { STANDALONE_EXAMPLE_INSTALL } from "../../lib/install-return-context.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { currentSessionCheck } from "../account/lib/session.ts";

type MarkKind = "alert" | "info" | "warn" | "quiet";
type HomeFocus = {
  readonly capsuleId: string;
  readonly action: "tile" | "settings";
  readonly query: string;
};
const HOME_RETURN_FOCUS = "takosumiHomeReturnFocus";
let homeNavigation = 0;
let savedHomeFocus: (HomeFocus & { key: number; isCurrent: () => boolean }) | undefined;

function homeFocus(state: unknown): HomeFocus | undefined {
  if (!state || typeof state !== "object" || !(HOME_RETURN_FOCUS in state)) return;
  const saved = savedHomeFocus;
  return saved && state[HOME_RETURN_FOCUS] === saved.key && saved.isCurrent() ? saved : undefined;
}

function rememberHomeFocus(event: MouseEvent, focus: HomeFocus) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const key = ++homeNavigation;
  const sameSession = currentSessionCheck();
  const workspaceId = currentWorkspaceId();
  savedHomeFocus = { ...focus, key, isCurrent: () => sameSession() && workspaceId === currentWorkspaceId() };
  window.history.replaceState({ ...window.history.state, [HOME_RETURN_FOCUS]: key }, "");
}

const STATE_MARK: Readonly<Partial<Record<AppState, { readonly label: MessageKey; readonly kind: MarkKind }>>> = {
  needs_attention: { label: "apps.state.needsAttention", kind: "alert" },
  update_available: { label: "apps.state.updateAvailable", kind: "info" },
  installing: { label: "apps.state.installing", kind: "info" },
  uninstalling: { label: "apps.state.uninstalling", kind: "warn" },
  stopped: { label: "apps.state.stopped", kind: "quiet" },
};

export default function AppListView() {
  return <Page title={t("apps.title")}>{() => <Inner />}</Page>;
}

function Inner() {
  const location = useLocation();
  const { home, firstPage, cursor, apps, names, query, setQuery, term, matches,
    setVisible, screens, loadingMore, moreFailed, failedScreens, retryVisible, refresh, loadNext,
    searching, searchComplete } = createHomeLibrary(homeFocus(location.state)?.query);
  const [searchParams, setSearchParams] = useSearchParams<{ manage?: string }>();
  const routing = useIsRouting();
  const [handledRestore, setHandledRestore] = createSignal<unknown>();
  const restoreFocus = createMemo(() => {
    const state = location.state;
    return !routing() && location.pathname === "/" && state !== handledRestore()
      ? homeFocus(state)
      : undefined;
  });
  let library: HTMLDivElement | undefined;
  createEffect(() => {
    const target = restoreFocus();
    if (!target || !matches().some((app) => app.id === target.capsuleId)) return;
    const state = location.state;
    // Wait for the router's main-area focus and the virtual grid to settle.
    const frame = requestAnimationFrame(() => {
      const selector = `[data-capsule-id="${CSS.escape(target.capsuleId)}"]`;
      const tile = library?.querySelector(selector);
      const active = document.activeElement;
      if (active === document.body || active === library?.closest("main")) {
        tile?.querySelector<HTMLElement>(target.action === "settings" ? ".av-tile-settings" : ".av-tile")
          ?.focus({ preventScroll: true });
      }
      setHandledRestore(state);
    });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const managing = createMemo(() => searchParams.manage === "1");
  const titleId = createUniqueId();
  const transferSectionId = createUniqueId();
  const [pendingTransfer, setPendingTransfer] = createSignal(false);
  const showSearch = createMemo((wasShown) => {
    if (term()) return true;
    if (home.loading || home.error) return wasShown;
    return Boolean(firstPage() && (apps().length > 0 || cursor()));
  }, false);
  let searchInput: HTMLInputElement | undefined;
  function clearSearch() { setQuery(""); searchInput?.focus(); }

  return (
    <>
      <div data-testid="home-apps" ref={library}>
        <Show when={showSearch() || (home.loading && !firstPage()) || home.error}>
          <div class="av-section-head">
            <h1 id={titleId}>{t(managing() ? "apps.chooseToManage" : "apps.sectionYours")}</h1>
            <Show when={showSearch()}>
              <div class="av-home-toolbar">
                <Show when={apps().length > 0}>
                  <button
                    type="button"
                    class="av-home-manage-toggle"
                    data-testid="home-manage-toggle"
                    aria-pressed={managing()}
                    onClick={() => setSearchParams({ manage: managing() ? undefined : "1" }, { replace: true, scroll: false })}
                  >
                    {t(managing() ? "apps.doneManaging" : "apps.manageApps")}
                  </button>
                </Show>
                <Show when={pendingTransfer()} fallback={
                  <a class="av-home-browse" href="/new">
                    <Plus size={18} aria-hidden="true" />
                    {t("apps.browse")}
                  </a>
                }>
                  <a
                    class="av-home-browse"
                    href={`#${transferSectionId}`}
                    onClick={(event) => {
                      const section = document.getElementById(transferSectionId);
                      if (!section) return;
                      event.preventDefault();
                      section.focus({ preventScroll: true });
                      section.scrollIntoView({ block: "start" });
                    }}
                  >
                    <Inbox size={18} aria-hidden="true" />
                    {t("apps.incomingTransfer")}
                  </a>
                </Show>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={showSearch()}>
          <div class="av-home-search" role="search" aria-label={t("apps.search")}>
            <Search size={18} aria-hidden="true" />
            <Input
              ref={searchInput}
              name="homeSearch"
              type="search"
              maxLength={200}
              aria-label={t("apps.search")}
              placeholder={t("apps.search")}
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !isImeComposing(event) && query()) {
                  event.preventDefault();
                  event.stopPropagation();
                  clearSearch();
                }
              }}
            />
            <Show when={query() && !home.error}>
              <button type="button" aria-label={t("apps.clearSearch")} onClick={clearSearch}>
                <X size={18} aria-hidden="true" />
              </button>
            </Show>
          </div>
        </Show>
        <Switch>
          <Match when={home.loading && !firstPage()}><LauncherSkeleton /></Match>
          <Match when={home.error}>
            <Toast tone="error">
              {t("common.fetchFailedGeneric")}
              <Button variant="secondary" size="sm" type="button" onClick={() => void refresh()}>{t("common.retry")}</Button>
              <Show when={term()}>
                <Button variant="secondary" size="sm" type="button" onClick={clearSearch}>{t("apps.clearSearch")}</Button>
              </Show>
            </Toast>
          </Match>
          <Match when={firstPage()}>
            <Show when={apps().length > 0 || cursor() || term()} fallback={<AppStartPanel />}>
              <Show when={firstPage()?.surfacesFailed || failedScreens()}>
                <Toast tone="error">
                  {t("apps.listIncomplete")}
                  <Button variant="secondary" size="sm" type="button" onClick={() => firstPage()?.surfacesFailed ? void refresh() : retryVisible()}>{t("common.retry")}</Button>
                </Toast>
              </Show>
              <Show when={moreFailed()}>
                <Toast tone="error">
                  {t("apps.moreFailed")}
                  <Button variant="secondary" size="sm" type="button" onClick={() => void loadNext()}>{t("common.retry")}</Button>
                </Toast>
              </Show>
              <Show when={term() && !matches().length && searchComplete()}>
                <div class="av-search-empty-wrap">
                  <p class="av-search-empty" role="status">{t("apps.noMatches")}</p>
                  <Button variant="secondary" size="sm" type="button" onClick={clearSearch}>
                    {t("apps.showAllApps")}
                  </Button>
                </div>
              </Show>
              <HomeAppGrid
                apps={matches()} labelId={titleId}
                restoreId={restoreFocus()?.capsuleId}
                onVisible={setVisible}
                onNearEnd={() => { if (cursor() && !moreFailed() && !home.loading) void loadNext(); }}
                render={(app, position) => <HomeAppTile managing={managing} position={position} name={names().get(app.id) ?? app.name}
                  app={{ ...app, ...screens().get(app.id)?.detail }}
                  onNavigate={(event, action) => rememberHomeFocus(event, { capsuleId: app.id, query: query(), action })} />}
              />
              <Show when={loadingMore() || searching()}><p class="av-home-loading" role="status">{t("common.loading")}</p></Show>
            </Show>
          </Match>
        </Switch>
      </div>
      <IncomingOwnershipTransfers
        id={transferSectionId}
        appNames={names()}
        onPending={setPendingTransfer}
        onChanged={refresh}
      />
    </>
  );
}

function kindClass(kind: string | undefined): string {
  return kind === "site" || kind === "storage" || kind === "worker"
    ? `av-tile-k-${kind}`
    : "av-tile-k-default";
}

function HomeAppTile(props: {
  readonly name: string;
  readonly app: HomeApp;
  readonly managing: () => boolean;
  readonly position: () => JSX.CSSProperties;
  readonly onNavigate: (event: MouseEvent, action: HomeFocus["action"]) => void;
}) {
  const name = () => props.name;
  const icon = createMemo(() => {
    const surface = props.app.surfaces[0];
    return surface ? resolveAppIcon(surface.icon, surface.url) : {};
  });
  const mark = () => STATE_MARK[props.app.state];
  const shared = () => props.app.role === "member";
  const captionId = createUniqueId();
  const describedBy = () => (mark() || shared() ? captionId : undefined);
  const route = createMemo(() => {
    const surface = homeAppOpens(props.app) ? props.app.surfaces[0] : undefined;
    return surface ? screenOpenRoute(props.app.id, surface) : undefined;
  });
  const pageHref = () => appPageHref(props.app.id);
  const anchor = createMemo(() => { const open = route(); return open && openRouteAnchor(open); });
  const manageMode = () => props.managing();

  return (
    <li
      style={props.position()}
      data-testid="home-app"
      data-app-state={props.app.state}
      data-app-opens={Boolean(route()) ? "true" : "false"}
      data-home-mode={manageMode() ? "manage" : "launch"}
      data-capsule-id={props.app.id}
    >
      <span class="av-tile-wrap">
        <a
          class="av-tile"
          classList={{ "av-tile-waiting": homeAppWaiting(props.app) }}
          href={manageMode() ? pageHref() : anchor()?.href ?? pageHref()}
          target={manageMode() ? undefined : anchor()?.target}
          rel={manageMode() ? undefined : anchor()?.rel}
          data-open-route={manageMode() ? undefined : route()?.kind}
          aria-label={manageMode() ? t("apps.manageAria", { name: name() }) : route() ? openRouteAria(route()!, name()) : name()}
          aria-describedby={describedBy()}
          title={name()}
          onClick={(event) => {
            if (manageMode() || !anchor()) props.onNavigate(event, "tile");
          }}
        >
          <span class="av-tile-face">
            <AppFace
              class="av-tile-icon"
              imageFrameClass="av-tile-icon-image"
              monogramFrameClass={kindClass(props.app.category)}
              imageClass="av-tile-image"
              emojiClass="av-tile-emoji"
              monogramClass="av-tile-mono"
              name={name()}
              iconUrl={props.app.iconUrl ?? icon().imageSrc}
              emoji={icon().emoji}
            />
          </span>
          <span class="av-tile-label">
            <span class="av-tile-name">{name()}</span>
            <Show when={describedBy()}>
              <span class="av-tile-captions" id={captionId}>
                <Show when={mark()}>
                  {(state) => <span class={`av-tile-state av-tile-state-${state().kind}`}>{t(state().label)}</span>}
                </Show>
                <Show when={shared()}>
                  <span class="av-tile-state">{props.app.ownerDisplayName ? t("app.sharing.sharedBy", { name: props.app.ownerDisplayName }) : t("apps.shared")}</span>
                </Show>
              </span>
            </Show>
          </span>
        </a>
        <Show when={!manageMode()}>
          <a class="av-tile-settings" href={appPageHref(props.app.id, "settings")}
            aria-label={t("apps.settingsAria", { name: name() })}
            onClick={(event) => props.onNavigate(event, "settings")}>
            <Settings size={16} aria-hidden="true" />
          </a>
        </Show>
      </span>
    </li>
  );
}

function LauncherSkeleton() {
  return (
    <>
      <span class="sr-only" role="status">{t("common.loading")}</span>
      <ul class="av-launcher" aria-hidden="true">
        <For each={[0, 1, 2, 3, 4, 5]}>
          {() => <li><span class="av-tile"><span class="tg-skel av-tile-skel" /><span class="tg-skel av-tile-name-skel" /></span></li>}
        </For>
      </ul>
    </>
  );
}

function AppStartPanel() {
  return (
    <section class="av-start" aria-label={t("apps.start.aria")}>
      <div class="av-start-copy">
        <h1 class="av-start-title">{t("apps.start.titleEmpty")}</h1>
      </div>
      <div class="av-start-actions">
        <a href="/new" class="av-start-action"><span>{t("apps.start.optionStore")}</span></a>
        <Show when={STANDALONE_EXAMPLE_INSTALL}>
          {(href) => <a href={href()} class="av-start-secondary">{t("apps.start.optionExample")}</a>}
        </Show>
      </div>
    </section>
  );
}
