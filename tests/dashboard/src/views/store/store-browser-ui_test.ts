import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ja as jaMessages } from "../../../../../dashboard/src/i18n/ja.ts";
import { en as enMessages } from "../../../../../dashboard/src/i18n/en.ts";

const here = dirname(fileURLToPath(import.meta.url));
const storeBrowserSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreBrowser.tsx"),
  "utf8",
);
const storeBrowserCss = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreBrowser.css"),
  "utf8",
);
// The store grid has exactly one host: the merged ストア/追加 page.
const storeHostSource = ["InstallView.tsx", "AppInstallPage.tsx"].map((file) =>
  readFileSync(resolve(here, "../../../../../dashboard/src/views/new", file), "utf8")
).join("\n");

describe("StoreBrowser install UI", () => {
  test("the local STR table follows the product vocabulary the i18n guard enforces", () => {
    // StoreBrowser deliberately keeps its own locale table so the takos product
    // can reuse the component without the dashboard dictionary — which also
    // puts it outside tests/dashboard/src/i18n's parity + blocked-term guard.
    // Cover it here instead of moving it.
    const table = storeBrowserSource.slice(
      storeBrowserSource.indexOf("const STR = {"),
      storeBrowserSource.indexOf("} as const;"),
    );
    expect(table.length).toBeGreaterThan(0);
    // Mirrors tests/dashboard/src/i18n's blocked list. `InstallConfig` and
    // `fail-closed` were missing here, so the only copy the i18n guard cannot
    // see was also the only copy allowed to leak those two.
    for (const banned of [
      "Capsule",
      "InstallConfig",
      "fail-closed",
      "TargetPool",
      "SpacePolicy",
      "Resource Shape",
      "OpenTofu",
      "Terraform",
      "リポジトリ",
    ]) {
      expect(table).not.toContain(banned);
    }
    // This separate locale table follows the canonical app/install contract.
    // Adding a store source remains a different action (addServer).
    expect(table).not.toMatch(/サービス|\bservices?\b/iu);
    expect(table).toContain(
      `install: { ja: "${jaMessages["installStore.allowInstall"]}", en: "${enMessages["installStore.allowInstall"]}" }`,
    );
    // Every entry carries both locales...
    const entries = table.match(/ja: "([^"]*)"/g) ?? [];
    const english = table.match(/en: "([^"]*)"/g) ?? [];
    expect(entries.length).toBe(english.length);
    // ...neither is empty, and both interpolate the same placeholders — the
    // parity the i18n dictionaries get from their own test.
    const ja = [...table.matchAll(/ja: "([^"]*)"/g)].map((m) => m[1]!);
    const en = [...table.matchAll(/en: "([^"]*)"/g)].map((m) => m[1]!);
    const placeholders = (s: string) =>
      [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
    for (const [i, jaValue] of ja.entries()) {
      expect(jaValue.length).toBeGreaterThan(0);
      expect(en[i]!.length).toBeGreaterThan(0);
      expect({ i, params: placeholders(jaValue) }).toEqual({
        i,
        params: placeholders(en[i]!),
      });
    }
  });

  test("presents service choices like installable apps", () => {
    expect(storeBrowserSource).toContain("function listingIcon");
    expect(storeBrowserSource).toContain('class="tcs-app-icon"');
    expect(storeBrowserSource).toContain('class="tcs-card-top"');
    expect(storeBrowserSource).toContain('class="tcs-card-main"');
    expect(storeBrowserSource).toContain('class="tcs-detail-title"');
    // Card titles wrap the open <button> in an <h2> (or <h3> beneath an <h2>
    // shelf heading) so headings never vanish inside the button's presentational
    // subtree and the document outline never skips a level.
    expect(storeBrowserSource).toContain('<h2 class="tcs-card-title">{openBtn}</h2>');
    expect(storeBrowserSource).toContain('<h3 class="tcs-card-title">{openBtn}</h3>');
    expect(storeBrowserSource).toContain('class="tcs-card-open"');
    expect(storeBrowserSource).toContain("{pick(listing.name, props.locale)}");
    expect(storeBrowserSource).toContain('<p class="tcs-card-desc">');
    expect(storeBrowserSource).toContain(
      "{pick(listing.description, props.locale)}",
    );
    expect(storeBrowserSource).not.toContain(
      "<h3>{pick(listing.name, props.locale)}</h3>",
    );
    expect(storeBrowserCss).toContain(".tcs-card-title");
    expect(storeBrowserCss).not.toContain(".tcs-card-open h3");
    // Face is the repo's declared icon (full-bleed) with a monogram fallback
    // whose tone matches the app category across Store, Detail, and Home.
    expect(storeBrowserSource).toContain("<AppFace");
    expect(storeBrowserSource).not.toContain("function monogramInitials");
    expect(storeBrowserSource).toContain('monogramClass="tcs-app-mono"');
    expect(storeBrowserSource).toContain("appMonogramTone(listing.category)");
    expect(storeBrowserCss).toContain(".tcs-app-mono");
    expect(storeBrowserSource).not.toContain("data-kind");
    expect(storeBrowserSource).not.toContain("tcsKindLabel");
    expect(storeBrowserSource).toContain("tcsCategoryLabel");
    // Category filter chips and old gradient Featured Spotlight cards are retired;
    // algorithmic Spotlight reuses the same calm flat hairline rows with strict
    // deduplication so every listing renders once.
    expect(storeBrowserSource).not.toContain('data-testid="store-category-chips"');
    expect(storeBrowserSource).not.toContain('class="tcs-filters"');
    expect(storeBrowserSource).not.toContain('class="tcs-chip"');
    expect(storeBrowserSource).not.toContain("activeCategory");
    expect(storeBrowserSource).not.toContain("allCategories");
    expect(storeBrowserSource).not.toContain("categoryFilterAria");
    expect(storeBrowserCss).not.toContain(".tcs-filters");
    expect(storeBrowserCss).not.toContain(".tcs-chip");
    expect(storeBrowserSource).not.toContain('data-testid="tcs-featured"');
    expect(storeBrowserSource).not.toContain('data-testid="tcs-featured-card"');
    expect(storeBrowserSource).not.toContain("data-tcs-featured-id");
    expect(storeBrowserCss).not.toContain(".tcs-featured");
    expect(storeBrowserCss).not.toContain("radial-gradient(");
    expect(storeBrowserSource).toContain('data-testid="tcs-spotlight"');
    expect(storeBrowserSource).toContain("selectAlgorithmicSpotlight(");
    expect(storeBrowserSource).toContain("rankStoreListings(");
    expect(storeBrowserSource).toContain("spotlightKeys");
    expect(storeBrowserSource).toContain("recordTcsListingEvent(");
    expect(storeBrowserSource).toContain('data-testid="tcs-shelf"');
    expect(storeBrowserSource).toContain("SHELF_CATEGORY_ORDER");
    expect(storeBrowserSource).toContain("singletonKeys");
    expect(storeBrowserSource).not.toContain("tcsProviderLabel");
    expect(storeBrowserSource).not.toContain("tcs-badge");
    expect(storeBrowserSource).not.toContain("showKindFilters");
    expect(storeBrowserSource).not.toContain("localListings");
    // Catalog cards show direct pill actions only when the current inventory
    // confirms installation status; incomplete inventory keeps unknown cards
    // on the detail route. Open requires an actual launch route.
    expect(storeBrowserSource).toContain('"tcs-btn tcs-primary tcs-install"');
    expect(storeBrowserSource).not.toContain('ja: "入手"');
    expect(storeBrowserSource).not.toContain('ja: "詳細を見る"');
    expect(storeBrowserSource).toContain("const storeCardAction = (listing: AggregatedTcsListing)");
    expect(storeBrowserSource).not.toContain("if (!listing.source.path || props.installedAppsComplete !== true)");
    expect(storeBrowserSource).not.toContain("hasStoreReceipt");
    expect(storeBrowserSource).not.toContain("checkAttempt");
    expect(storeBrowserSource).toContain('class="tcs-status-pill tcs-card-dev" data-testid="tcs-in-development"');
    expect(storeBrowserSource).toContain("openRouteAnchor(route)");
    expect(storeBrowserSource).toContain('class="tcs-btn tcs-open-btn"');
    expect(storeBrowserSource).toContain("<div class=\"tcs-card-actions\">{installButton(listing)}</div>");
    expect(storeBrowserSource).toContain('data-testid="store-installed-unknown"');
    expect(storeBrowserSource).toContain('props.installedAppsComplete !== true');
    expect(storeBrowserSource).toContain('onRetryInstalledApps?.()');
    expect(storeBrowserSource).toContain('when={Boolean(props.onRetryInstalledApps)}');
    expect(storeBrowserSource).toContain('if (props.installedAppsLoading || props.installedAppsComplete !== true) return undefined;');
    expect(storeBrowserSource).toContain('data-testid="store-installed-inventory-status"');
    expect(storeBrowserSource).toContain('data-testid="store-installed-loading"');
    expect(storeBrowserSource).toContain("when={props.installedAppsLoading}");
    expect(storeBrowserSource).toContain('aria-label={s("installAria", props.locale).replace');
    expect(storeBrowserCss).toContain(".tcs-btn.tcs-install");
    expect(storeBrowserCss).toContain(".tcs-btn.tcs-open-btn");
    // Publisher byline (drawer/multi-store only) and subtle inline category label.
    expect(storeBrowserSource).toContain("const publisherLabel = (");
    expect(storeBrowserSource).toContain('class="tcs-card-by"');
    expect(storeBrowserSource).toContain('class="tcs-card-cat"');
    expect(storeBrowserCss).toContain(".tcs-card-by");
    expect(storeBrowserCss).toContain(".tcs-card-cat");
    expect(storeBrowserSource).toContain('name="storeSource"');
    expect(storeBrowserSource).toContain("tcsListingForStore(listing, base)");
    expect(storeBrowserSource).toContain("filterTcsItems(storeScopedItems(), searchInput())");
    expect(storeBrowserSource).toContain("data-tcs-listing-id={listing.id}");
    expect(storeBrowserSource).not.toContain("canQuickInstall");
    expect(storeBrowserSource).not.toContain("installState");
    expect(storeBrowserSource).not.toContain("handleInstall");
    expect(storeBrowserSource).not.toContain('s("settings"');
    expect(storeBrowserSource).not.toContain('s("inputs"');
    expect(storeBrowserSource).not.toContain("inputId");
    // App detail page carries the elevated header and real metadata strip.
    expect(storeHostSource).toContain("iv-app-head");
    expect(storeHostSource).toContain('data-testid="install-app-meta-strip"');
  });

  test("the listing has an explicit detail cue while Install/Open stays separate", () => {
    expect(storeBrowserSource).toContain('detailsAction: { ja: "詳細を開く", en: "Open app details" }');
    expect(storeBrowserSource).toContain('aria-description={s("detailsAction", props.locale)}');
    expect(storeBrowserSource).toContain('<ChevronRight class="tcs-card-detail-cue" size={16} aria-hidden="true" />');
    expect(storeBrowserSource).toContain('<div class="tcs-card-actions" data-action-label={s("install", props.locale)}>');
    expect(storeBrowserCss).toContain(".tcs-card-detail-cue");
    expect(storeBrowserCss).toContain(".tcs-page-list .tcs-card-open");
  });

  test("keeps flat hairline Store cards calm on desktop and mobile without horizontal overflow", () => {
    expect(storeBrowserCss).toContain(".tcs-card-top");
    expect(storeBrowserCss).toContain(
      "grid-template-columns: auto minmax(0, 1fr)",
    );
    expect(storeBrowserCss).toContain("min-height: 204px");
    expect(storeBrowserCss).toContain(".tcs-card-actions .tcs-btn");
    expect(storeBrowserCss).toContain("@media (max-width: 720px)");
    expect(storeBrowserCss).toContain("@media (max-width: 520px)");
    expect(storeBrowserCss).toContain("grid-template-columns: 1fr");
    expect(storeBrowserCss).toContain("width: 100%");
    expect(storeBrowserCss).toContain(".tcs-page-list .tcs-card-actions .tcs-btn");
    expect(storeBrowserCss).toContain("min-width: 84px");
    expect(storeBrowserCss).toContain("min-height: 44px");
    expect(storeBrowserCss).toContain("z-index: 1");
    expect(storeBrowserCss).not.toContain("backdrop-filter:");
    expect(storeBrowserCss).toContain(".tcs-shelf-heading");
    expect(storeBrowserCss).not.toContain(".tcs-page-list .tcs-card::before");
    expect(storeBrowserCss).toMatch(/\.tcs-app-icon:has\(> img\)\s*\{\s*background:\s*var\(--c-panel2\);/u);
    expect(storeBrowserCss).toContain("background: var(--tg-bg-hi, var(--c-panel2));");
    expect(storeBrowserCss).toContain("background: var(--tg-accent-soft, var(--c-panel2));");
    expect(storeBrowserCss).toContain("outline: 2px solid transparent;");
    expect(storeBrowserCss).not.toMatch(/\.tcs-search input,[^}]*box-shadow/u);
    expect(storeBrowserCss.lastIndexOf("@media (pointer: coarse)")).toBeGreaterThan(
      storeBrowserCss.lastIndexOf("@media (max-width: 520px)"),
    );
    expect(storeBrowserCss.lastIndexOf("@media (pointer: coarse)")).toBeGreaterThan(
      storeBrowserCss.lastIndexOf("@media (max-width: 359px)"),
    );
    expect(storeBrowserCss).toContain(".tcs-search-reset");
  });

  test("the Store tab is store-driven, not a hardcoded template list", () => {
    // Discovery comes from the takosumi-store node(s); the dashboard no longer
    // injects a local template list.
    expect(storeHostSource).not.toContain("installableAppStoreListings");
    expect(storeHostSource).not.toContain("localListings");
    expect(storeHostSource).not.toContain("onInstall=");
    expect(storeHostSource).toContain("<StoreBrowser");
    // Merged page: the store tab carries the source controls AND the sort
    // control that the separate store page used to own.
    expect(storeHostSource).toContain("showSourceControls={true}");
    expect(storeHostSource).toContain("showSortControl={true}");
  });

  test("offers only TCS v2 sort choices", () => {
    expect(storeBrowserSource).toContain('option value="recommended"');
    expect(storeBrowserSource).toContain('option value="updated"');
    expect(storeBrowserSource).toContain('option value="created"');
    expect(storeBrowserSource).not.toContain('option value="name"');
    expect(storeBrowserSource).not.toContain("sortName");
  });

  test("keeps search local instead of making the reserved TCS search route a dependency", () => {
    expect(storeBrowserSource).toContain("filterTcsItems(");
    expect(storeBrowserSource).not.toContain("setActiveQuery");
    expect(storeBrowserSource).not.toContain("q: activeQuery");
    expect(storeBrowserSource).not.toContain("search the whole store");
    expect(storeBrowserSource).not.toContain("ストア全体を検索");
  });

  test("restores Store scroll with the focused listing after returning from details", () => {
    // Browser cases exercise the actual relative position and reflow. This
    // host contract keeps the selection scoped to the route's catalogue.
    expect(storeBrowserSource).toContain("readonly focusTop?: number;");
    // Both detail and progress links must retain the same listing and its position.
    expect(storeBrowserSource).toMatch(
      /const (\w+) = listingKey\(listing\);\s*props\.catalogCache\.browse = \{[^}]*focusListing: \1,[^}]*focusTop: listingButtons\.get\(\1\)/u,
    );
    expect(storeBrowserSource).toMatch(/rememberListing\(listing\);\s*props\.onSelectListing\(/u);
    expect(storeBrowserSource).toMatch(/rememberListing\(listing\);\s*props\.onOpenActivity\(/u);
    expect(storeBrowserSource).toContain("restoreListFocus(button, browse.focusTop, card ?? button)");
    expect(storeBrowserSource).toContain("restoreListFocus(searchEl)");
    expect(storeBrowserSource).toContain("onListInteraction(finishReturn)");
  });

  test("provides search clear button, Escape shortcut, active filter chip, and empty-result filter recovery", () => {
    expect(storeBrowserSource).toContain('class="tcs-search-clear"');
    expect(storeBrowserSource).toContain('aria-label={s("clearSearch", props.locale)}');
    expect(storeBrowserSource).toContain(
      'if (e.key === "Escape" && !isImeComposing(e) && searchInput())',
    );
    expect(storeBrowserSource).not.toContain("e.keyCode !== 229");
    expect(storeBrowserSource).toContain("e.stopPropagation();");
    expect(storeBrowserSource).toContain('class="tcs-active-chip"');
    expect(storeBrowserSource).toContain("optionsTriggerEl?.focus()");
    expect(storeBrowserSource).toContain("onClick={clearFilters}");
    expect(storeBrowserSource).toContain('s(activeStore() ? "clearFilters" : "clearSearch", props.locale)');
    expect(storeBrowserCss).toContain(".tcs-search-clear");
    expect(storeBrowserCss).toContain(".tcs-active-chip");
  });

  test("the invalid-server alert is associated with the URL input", () => {
    expect(storeBrowserSource).toContain(
      "const serverErrorId = createUniqueId()",
    );
    expect(storeBrowserSource).toContain(
      "aria-describedby={serverError() ? serverErrorId : undefined}",
    );
    expect(storeBrowserSource).toContain(
      '<p class="tcs-err" role="alert" id={serverErrorId}>',
    );
  });

  test("keeps provider readiness out of discovery; the install attempt resolves it after Install", () => {
    // Reading the repository, connections and settings is the coordinator's
    // work, started only by the Install action.
    expect(storeHostSource).not.toContain("checkCapsuleCompatibility");
    expect(storeHostSource).toContain("void attempt.start(");
    expect(storeHostSource).not.toContain("deriveInstallReadiness");
    // The selected Store's localized badge flows from the matching detail to
    // plain text. Neither the discovery grid nor the install inputs take it.
    expect(storeHostSource).toContain("detailBadge: sameModule ? listing.badge : undefined");
    expect(storeHostSource).toContain("const value = detail.detailBadge?.[locale()];");
    expect(storeHostSource).toContain('<Show when={listingBadge()}>{(text) => <p class="iv-app-badge">{text()}</p>}</Show>');
    expect(storeHostSource.match(/\bdetailBadge\b/gu)).toHaveLength(3);
    expect(storeHostSource.match(/\blistingBadge\b/gu)).toHaveLength(2);
    expect(storeBrowserSource).not.toContain("listingBadge");
    expect(storeBrowserSource).not.toContain("すぐに使える");
    expect(storeBrowserCss).not.toContain("tcs-ready-badge");
  });

  test("retains display-only Spotlight installed hint on Back, preserves focus on Spotlight/shelf moves, and clears stale focus on push nav", () => {
    const installViewSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/new/InstallView.tsx"),
      "utf8",
    );
    const appInstallSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/new/AppInstallPage.tsx"),
      "utf8",
    );

    // StoreCatalogCache carries display-only coordinates scoped by isCurrent().
    expect(storeBrowserSource).toContain("spotlightInstalledHint?: {");
    expect(storeBrowserSource).toContain("readonly coordinates: readonly { readonly url: string; readonly path: string }[];");
    expect(storeBrowserSource).toContain("readonly isCurrent: () => boolean;");

    // Action gating MUST NEVER consult spotlightInstalledHint.
    const installedForBlock = storeBrowserSource.slice(
      storeBrowserSource.indexOf("const installedFor ="),
      storeBrowserSource.indexOf("const isBrowsingRecommendedDiscovery ="),
    );
    expect(installedForBlock).not.toContain("spotlightInstalledHint");
    expect(installedForBlock).not.toContain("spotlightInstalled");
    expect(installedForBlock).toContain("if (props.installedAppsLoading || props.installedAppsComplete !== true) return undefined;");

    // Spotlight uses the hint strictly while props.installedAppsLoading is true and hint.isCurrent().
    const spotlightBlock = storeBrowserSource.slice(
      storeBrowserSource.indexOf("const spotlightInstalled ="),
      storeBrowserSource.indexOf("const shelves ="),
    );
    expect(spotlightBlock).toContain("if (!props.installedAppsLoading) return props.installedApps ?? [];");
    expect(spotlightBlock).toContain("const hint = props.catalogCache?.spotlightInstalledHint;");
    expect(spotlightBlock).toContain("if (!hint?.isCurrent()) return props.installedApps ?? [];");

    // Moving a focused .tcs-card-open card between Spotlight and a shelf preserves focus on that listing.
    const renderCardTitleBlock = storeBrowserSource.slice(
      storeBrowserSource.indexOf("const renderCardTitle ="),
      storeBrowserSource.indexOf("const renderPageRow ="),
    );
    expect(renderCardTitleBlock).toContain("const wasFocused = document.activeElement === title || focusedOpenCard?.button === title;");
    expect(renderCardTitleBlock).toContain("const replacement = listingButtons.get(key);");
    expect(renderCardTitleBlock).toContain("restoreListFocus(replacement, top,");
    expect(renderCardTitleBlock).toContain("replacement.focus({ preventScroll: true });");

    // StorePage clears stale focusListing/focusTop/historyEntryKey on !historyStep push navigations,
    // and clears browse when neither historyStep nor browseTab is set (preserving verified activity back).
    const storePageBlock = installViewSource.slice(
      installViewSource.indexOf("function StorePage("),
      installViewSource.indexOf("function GitInstallPage("),
    );
    expect(storePageBlock).toContain("if (tab?.historyStep) {");
    expect(storePageBlock).toContain("} else if (returningFromStoreActivity) {");
    expect(storePageBlock).toContain("props.catalogCache.historyEntryKey = undefined;");
    expect(storePageBlock).toContain("if (browseTab && props.catalogCache.browse) {");
    expect(storePageBlock).toContain("const { search, store, sort } = props.catalogCache.browse;");
    expect(storePageBlock).toContain("props.catalogCache.browse = { search, store, sort };");
    expect(storePageBlock).toContain("props.catalogCache.browse = undefined;");
    expect(storePageBlock).toContain("if (result.complete !== true) {");
    expect(storePageBlock).toContain("props.catalogCache.spotlightInstalledHint = {");
    expect(appInstallSource).toContain("takosumiStoreActivityReturn: visit()!.key");
  });
});
