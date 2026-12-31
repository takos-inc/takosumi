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
const storeBrowserStandaloneSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreBrowserStandalone.tsx"),
  "utf8",
);
const storeDisplayOptionsSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreDisplayOptionsPanel.tsx"),
  "utf8",
);
const storeFallbackDrawerSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreFallbackDrawer.tsx"),
  "utf8",
);
const storeBrowserCss = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreBrowser.css"),
  "utf8",
);
const storeBrowserStandaloneCss = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreBrowserStandalone.css"),
  "utf8",
);
const storeDisplayOptionsCss = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/store/StoreDisplayOptionsPanel.css"),
  "utf8",
);
// The store grid has exactly one host: the merged ストア/追加 page.
const storeHostSource = ["InstallView.tsx", "StorePage.tsx", "AppInstallPage.tsx"].map((file) =>
  readFileSync(resolve(here, "../../../../../dashboard/src/views/new", file), "utf8")
).join("\n");

describe("StoreBrowser install UI", () => {
  test("the local STR tables follow the product vocabulary the i18n guard enforces", () => {
    // StoreBrowser and its lazy companions keep their own locale tables so the
    // takos product can reuse the component without the dashboard dictionary —
    // which also puts them outside tests/dashboard/src/i18n's parity + blocked-term
    // guard. Cover every split STR table here instead of moving them.
    const tables = [
      ["StoreBrowser.tsx", storeBrowserSource],
      ["StoreBrowserStandalone.tsx", storeBrowserStandaloneSource],
      ["StoreDisplayOptionsPanel.tsx", storeDisplayOptionsSource],
      ["StoreFallbackDrawer.tsx", storeFallbackDrawerSource],
    ].map(([name, src]) => {
      const start = src.indexOf("const STR = {");
      const end = src.indexOf("} as const;", start);
      const table = start >= 0 && end > start ? src.slice(start, end) : "";
      expect(table.length, `${name} must declare const STR = { ... } as const`).toBeGreaterThan(0);
      return { name, table };
    });

    const placeholders = (s: string) =>
      [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();

    for (const { name, table } of tables) {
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
        expect(table, `${name} must not leak ${banned}`).not.toContain(banned);
      }
      // This separate locale table follows the canonical app/install contract.
      // Adding a store source remains a different action (addServer).
      expect(table, `${name} must not say サービス/service`).not.toMatch(/サービス|\bservices?\b/iu);
      // Every entry carries both locales...
      const entries = table.match(/ja: "([^"]*)"/g) ?? [];
      const english = table.match(/en: "([^"]*)"/g) ?? [];
      expect(entries.length, `${name} ja/en count parity`).toBe(english.length);
      // ...neither is empty, and both interpolate the same placeholders — the
      // parity the i18n dictionaries get from their own test.
      const ja = [...table.matchAll(/ja: "([^"]*)"/g)].map((m) => m[1]!);
      const en = [...table.matchAll(/en: "([^"]*)"/g)].map((m) => m[1]!);
      for (const [i, jaValue] of ja.entries()) {
        expect(jaValue.length, `${name}[${i}] ja non-empty`).toBeGreaterThan(0);
        expect(en[i]!.length, `${name}[${i}] en non-empty`).toBeGreaterThan(0);
        expect({ name, i, params: placeholders(jaValue) }).toEqual({
          name,
          i,
          params: placeholders(en[i]!),
        });
      }
    }
    const installLine = `install: { ja: "${jaMessages["installStore.allowInstall"]}", en: "${enMessages["installStore.allowInstall"]}" }`;
    // The page lists apps for browsing. Only the standalone drawer can
    // offer its own installation action inside the catalogue.
    expect(tables[0]!.table).not.toContain(installLine);
    expect(tables[1]!.table).toContain(installLine);
  });

  test("presents service choices like installable apps", () => {
    expect(storeBrowserSource).toContain("function listingIcon");
    expect(storeBrowserSource).toContain('class="tcs-app-icon"');
    expect(storeBrowserSource).toContain('class="tcs-card-top"');
    expect(storeBrowserSource).toContain('class="tcs-card-main"');
    expect(storeFallbackDrawerSource).toContain('class="tcs-detail-title"');
    // Card titles wrap the open <button> in an <h2> (or <h3> beneath an <h2>
    // shelf heading) so headings never vanish inside the button's presentational
    // subtree and the document outline never skips a level.
    expect(storeBrowserSource).toContain('<h2 class="tcs-card-title">{openBtn}</h2>');
    expect(storeBrowserSource).toContain('<h3 class="tcs-card-title">{openBtn}</h3>');
    expect(storeBrowserSource).toContain('class="tcs-card-open"');
    expect(storeBrowserSource).toContain("{pick(listing.name, props.locale)}");
    expect(storeBrowserSource).toContain('<p class="tcs-card-desc">');
    expect(storeBrowserSource).toContain(
      "pick(listing.description, props.locale)",
    );
    expect(storeBrowserStandaloneSource).toContain(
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
    // A new listing has one full-card target. The page has no install
    // shortcut, even after the inventory is known to be complete.
    expect(storeBrowserSource).not.toContain('"tcs-btn tcs-primary tcs-install"');
    expect(storeBrowserSource).not.toContain('onClick={() => configureListing(listing)}');
    expect(storeBrowserSource).not.toContain('ja: "入手"');
    expect(storeBrowserSource).not.toContain('ja: "詳細を見る"');
    expect(storeBrowserSource).toContain("const storeCardAction = (listing: AggregatedTcsListing)");
    expect(storeBrowserSource).not.toContain("if (!listing.source.path || props.installedAppsComplete !== true)");
    expect(storeBrowserSource).not.toContain("hasStoreReceipt");
    expect(storeBrowserSource).not.toContain("checkAttempt");
    expect(storeBrowserSource).toContain('class="tcs-status-pill tcs-card-dev" data-testid="tcs-in-development"');
    expect(storeBrowserSource).toContain("openRouteAnchor(route)");
    expect(storeBrowserSource).toContain('class="tcs-btn tcs-open-btn"');
    expect(storeBrowserStandaloneSource).toContain("<div class=\"tcs-card-actions\">{installButton(listing)}</div>");
    expect(storeBrowserStandaloneSource).toContain('data-testid="store-installed-unknown"');
    expect(storeBrowserSource).toContain('props.installedAppsComplete !== true');
    expect(storeBrowserSource).toContain('onRetryInstalledApps?.()');
    expect(storeBrowserSource).toContain('when={Boolean(props.onRetryInstalledApps)}');
    expect(storeBrowserSource).toContain('if (props.installedAppsLoading || props.installedAppsComplete !== true) return undefined;');
    expect(storeBrowserSource).toContain('data-testid="store-installed-inventory-status"');
    expect(storeBrowserStandaloneSource).toContain('data-testid="store-installed-loading"');
    expect(storeBrowserStandaloneSource).toContain("when={props.installedAppsLoading}");
    expect(storeBrowserSource).not.toContain('s("installAria", props.locale)');
    expect(storeBrowserSource).toContain('if (!props.onConfigure) return;');
    expect(storeBrowserCss).toContain(".tcs-btn.tcs-install");
    expect(storeBrowserStandaloneCss).toContain(".tcs-btn.tcs-install");
    expect(storeBrowserCss).toContain(".tcs-btn.tcs-open-btn");
    // Publisher byline (drawer/multi-store only) and subtle inline category label.
    expect(storeBrowserSource).toContain("const publisherLabel = (");
    expect(storeBrowserSource).toContain('class="tcs-card-by"');
    expect(storeBrowserSource).toContain('class="tcs-card-cat"');
    expect(storeBrowserCss).toContain(".tcs-card-by");
    expect(storeBrowserCss).toContain(".tcs-card-cat");
    expect(storeDisplayOptionsSource).toContain('name="storeSource"');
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

  test("the listing opens detail with one target and reserves actions for current installations", () => {
    expect(storeBrowserSource).toContain('detailsAction: { ja: "詳細を開く", en: "Open app details" }');
    expect(storeBrowserSource).toContain('aria-description={s("detailsAction", props.locale)}');
    expect(storeBrowserSource).toContain('<ChevronRight class="tcs-card-detail-cue" size={16} aria-hidden="true" />');
    expect(storeBrowserSource).toContain('<div class="tcs-card-actions">');
    expect(storeBrowserCss).toContain('.tcs-page-list .tcs-card-actions:empty { display: none; }');
    expect(storeBrowserCss).toContain(".tcs-card-detail-cue");
    expect(storeBrowserCss).toContain(".tcs-page-list .tcs-card-open");
  });

  test("keeps flat hairline Store cards calm on desktop and mobile without horizontal overflow", () => {
    expect(storeBrowserCss).toContain(".tcs-card-top");
    expect(storeBrowserCss).toContain(
      "grid-template-columns: auto minmax(0, 1fr)",
    );
    expect(storeBrowserStandaloneCss).toContain("min-height: 204px");
    expect(storeBrowserCss).toContain(".tcs-card-actions .tcs-btn");
    expect(storeBrowserCss).toContain("@media (max-width: 720px)");
    expect(storeBrowserCss).toContain("@media (max-width: 520px)");
    expect(storeBrowserStandaloneCss).toContain("grid-template-columns: 1fr");
    expect(storeBrowserCss).toContain("width: 100%");
    expect(storeBrowserStandaloneCss).toContain("width: 100%");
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
    expect(storeDisplayOptionsSource).toContain('option value="recommended"');
    expect(storeDisplayOptionsSource).toContain('option value="updated"');
    expect(storeDisplayOptionsSource).toContain('option value="created"');
    expect(storeDisplayOptionsSource).not.toContain('option value="name"');
    expect(storeBrowserSource).not.toContain('option value="name"');
    expect(storeBrowserSource).not.toContain("sortName");
  });

  test("keeps search local instead of making the reserved TCS search route a dependency", () => {
    expect(storeBrowserSource).toContain("filterTcsItems(");
    expect(storeBrowserSource).toContain('sort() === "recommended" ? rankStoreMatches(matches, searchInput()) : matches');
    expect(storeBrowserSource).toContain("return sortTcsItems(items, sort(), props.locale);");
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
    expect(storeDisplayOptionsCss).toContain(".tcs-active-chip");
  });

  test("the invalid-server alert is associated with the URL input", () => {
    expect(storeDisplayOptionsSource).toContain(
      "const serverErrorId = createUniqueId()",
    );
    expect(storeDisplayOptionsSource).toContain(
      "aria-describedby={serverError() ? serverErrorId : undefined}",
    );
    expect(storeDisplayOptionsSource).toContain(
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
    // plain text (with cross-locale fallback). Neither the discovery grid nor the install inputs take it.
    expect(storeHostSource).toContain("detailBadge: sameModule ? listing.badge : undefined");
    expect(storeHostSource).toContain("const text = localizedListingText(detail.detailBadge);");
    expect(storeHostSource).toContain('<Show when={listingBadge()}>{(text) => <p class="iv-app-badge">{text()}</p>}</Show>');
    expect(storeHostSource.match(/\bdetailBadge\b/gu)).toHaveLength(3);
    expect(storeHostSource.match(/\blistingBadge\b/gu)).toHaveLength(2);
    expect(storeBrowserSource).not.toContain("listingBadge");
    expect(storeBrowserSource).not.toContain("すぐに使える");
    expect(storeBrowserCss).not.toContain("tcs-ready-badge");
  });

  test("Wave 6 Store UX, preloading, hot-loop indexing, IME guard, lightbox, and craft rules stay intact", async () => {
    const detailsSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreListingDetails.tsx"),
      "utf8",
    );
    const detailsCss = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreListingDetails.css"),
      "utf8",
    );
    const installCss = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/new/install-view.css"),
      "utf8",
    );

    // E#1: intent preload only on user interaction, never on mount.
    expect(storeBrowserSource).toContain("readonly onPreloadListing?: () => void;");
    expect(storeBrowserSource).toContain("if (typeof navigator !== \"undefined\" && navigator.onLine === false) return;");
    expect(storeBrowserSource).toContain("onPointerEnter={preloadListing}");
    expect(storeBrowserSource).toContain("onTouchStart={preloadListing}");

    // E#2: the title is the one route to detail. Remember the listing for Back.
    expect(storeBrowserSource).toMatch(/const selectListing = \(listing: AggregatedTcsListing\) => \{\s*if \(props\.onSelectListing\) \{\s*rememberListing\(listing\);\s*props\.onSelectListing\(listing\);/u);

    // E#3: activity pill exposes data-stage, compact spinner, distinct warn/danger styling, and compact labels.
    expect(storeBrowserSource).toContain("data-stage={activity.stage}");
    expect(storeBrowserSource).toContain('class="tcs-activity-spinner"');
    expect(storeBrowserSource).toContain('activityReview: { ja: "確認が必要", en: "Needs review" }');
    expect(storeBrowserCss).toContain('.tcs-install-activity[data-stage="review"]');
    expect(storeBrowserCss).toContain('.tcs-install-activity[data-stage="failed"]');
    expect(storeBrowserCss).toContain(".tcs-activity-spinner");

    // E#8 / G#8: deferred locale re-sort, IME composition guard, active sort chip.
    expect(storeBrowserSource).toContain("{ defer: true }");
    expect(storeBrowserSource).toMatch(
      /onCompositionStart=\{\(\) => \{\s*searchComposing = true;\s*setSearchEdited\(false\);/u,
    );
    expect(storeBrowserSource).toMatch(
      /if \(searchComposing \|\| e\.isComposing\) return;\s*setSearchInput\(e\.currentTarget\.value\);/u,
    );
    expect(storeBrowserSource).toContain('data-testid="tcs-active-sort-chip"');
    expect(storeBrowserSource).toContain('onSort("recommended")');
    expect(storeBrowserSource).toContain("const hasDisplayFilter = () => Boolean(activeStore()) || sort() !== \"recommended\";");

    // E#8: StoreGallery lightbox backdrop click, Prev/Next, keyboard arrows, counter, and safe target/modifier guards.
    expect(detailsSource).toContain("if (event.target === dialog) dialog?.close();");
    expect(detailsSource).toContain("event.altKey ||");
    expect(detailsSource).toContain("event.target instanceof HTMLVideoElement ||");
    expect(detailsSource).toContain('event.key === "ArrowLeft"');
    expect(detailsSource).toContain('event.key === "ArrowRight"');
    expect(detailsSource).toContain('data-testid="store-gallery-counter"');
    expect(detailsSource).toContain("labels().previous");
    expect(detailsSource).toContain("labels().next");

    // F#5: Store & detail craft rules.
    expect(installCss).toContain(".iv-app-summary { margin: var(--tg-s-5) 0; }");
    expect(storeBrowserCss).toContain("display: inline-block;");
    expect(storeBrowserCss).toContain("vertical-align: -0.18em;");
    expect(storeBrowserCss).toContain("margin-inline-start: 0.2em;");
    expect(storeBrowserCss).toContain("var(--tg-line-control, var(--tg-line-strong))");
    expect(storeBrowserCss).toContain(".tcs-btn:not(:disabled):not(.tcs-primary):hover");
    expect(storeDisplayOptionsCss).toContain(".tcs-sort:hover");
    expect(detailsCss).toContain(".tcs-product-reviews > summary:hover");
  });

  test("O(1) installedBySource index is 100% behaviorally equivalent to matchingInstalledApps", async () => {
    const {
      matchingInstalledApps,
      normalizeInstallConfigSourcePath,
      normalizeInstallConfigSourceUrl,
    } = await import("takosumi-contract");
    const helperSlice = storeBrowserSource.slice(
      storeBrowserSource.indexOf("function installedSourceUrlKey("),
      storeBrowserSource.indexOf("function listingIcon("),
    );
    const transpiled = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(
      `${helperSlice.replaceAll("export function ", "function ")}\nreturn { installedSourceCoordinateKey, indexInstalledAppsBySource };`,
    );
    const { installedSourceCoordinateKey, indexInstalledAppsBySource } = new Function(
      "normalizeInstallConfigSourceUrl",
      "normalizeInstallConfigSourcePath",
      transpiled,
    )(normalizeInstallConfigSourceUrl, normalizeInstallConfigSourcePath) as {
      installedSourceCoordinateKey: (url: string, path: string) => string | undefined;
      indexInstalledAppsBySource: (apps: readonly unknown[]) => ReadonlyMap<string, readonly unknown[]>;
    };

    const apps = [
      { capsuleId: "cap_1", name: "a", state: "installed", installedFrom: { url: "https://GitHub.com/Org/Repo.git/", path: "." } },
      { capsuleId: "cap_2", name: "b", state: "needs_attention", installedFrom: { url: "git@github.com:Org/Repo.git", path: "./" } },
      { capsuleId: "cap_3", name: "c", state: "installed", installedFrom: { url: "ssh://git@github.com/org/repo", path: "deploy/cf/" } },
      { capsuleId: "cap_4", name: "d", state: "installed", installedFrom: { url: "http://example.test/team/app.git", path: "." } },
      { capsuleId: "cap_5", name: "e", state: "installed", installedFrom: { url: "https://user:pass@github.com/org/query.git?foo=1#main", path: "sub" } },
      { capsuleId: "cap_6", name: "f", state: "uninstalled", installedFrom: { url: "https://github.com/org/repo.git", path: "." } },
      { capsuleId: "cap_7", name: "g", state: "installing", installedFrom: { url: "https://github.com/org/repo.git", path: "." } },
      { capsuleId: "cap_8", name: "h", state: "installed", installedFrom: { url: "https://github.com/org/repo.git", path: ".", matchable: false as const } },
      { capsuleId: "cap_9", name: "i", state: "installed", installedFrom: { url: "https://github.com/org/escape.git", path: "../bad" } },
      { capsuleId: "cap_10", name: "j", state: "installed", installedFrom: { url: "https://github.com/org/abs.git", path: "/abs" } },
      { capsuleId: "cap_11", name: "k", state: "installed", installedFrom: { url: "ftp://example.test/org/repo.git", path: "." } },
      { capsuleId: "cap_12", name: "l", state: "installed", installedFrom: { url: "ssh://git@example.com:2222/Org/Port.git", path: "." } },
      { capsuleId: "cap_13", name: "m", state: "installed", installedFrom: { url: "git@git.example.test:Team/App.git?Variant=One", path: "." } },
    ] as const;

    const index = indexInstalledAppsBySource(apps);
    const probes = [
      { url: "https://github.com/org/repo", path: "." },
      { url: "https://github.com/org/repo.git", path: "./deploy/cf" },
      { url: "https://example.test/team/app", path: "." },
      { url: "http://example.test/team/app", path: "." },
      { url: "https://github.com/org/query?foo=1", path: "sub/" },
      { url: "https://github.com/org/query", path: "sub" },
      { url: "https://github.com/org/escape.git", path: "../bad" },
      { url: "https://github.com/org/abs.git", path: "/abs" },
      { url: "ftp://example.test/org/repo.git", path: "." },
      { url: "https://example.com:2222/org/port", path: "." },
      { url: "https://git.example.test/team/app?variant=one", path: "." },
      { url: "https://git.example.test/team/app?Variant=One", path: "." },
      { url: "git@git.example.test:Team/App.git?Variant=One", path: "." },
      { url: "https://github.com/org/missing", path: "." },
      { url: "", path: "." },
    ];

    for (const probe of probes) {
      const expected = matchingInstalledApps(apps as never, probe).map((app) => app.capsuleId);
      const key = installedSourceCoordinateKey(probe.url, probe.path);
      const actual = ((key ? index.get(key) : undefined) ?? []).map((app) => (app as { capsuleId: string }).capsuleId);
      expect({ probe, actual }).toEqual({ probe, actual: expected });
    }
  });

  test("retains display-only Spotlight installed hint on Back, preserves focus on Spotlight/shelf moves, and clears stale focus on push nav", () => {
    const storePageSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/new/StorePage.tsx"),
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
    const storePageBlock = storePageSource;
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

  test("Wave 7C / Wave 14B lazy-loads folded display options, standalone grid, and fallback drawer with local ErrorBoundaries and JS-only card preload", () => {
    expect(storeBrowserSource).toContain('import("./StoreDisplayOptionsPanel.tsx")');
    expect(storeBrowserSource).toContain('import("./StoreBrowserStandalone.tsx")');
    expect(storeBrowserSource).not.toContain('import("./StoreFallbackDrawer.tsx")');
    expect(storeBrowserSource).not.toContain("openModalDialog(");
    expect(storeBrowserStandaloneSource).toContain('import("./StoreFallbackDrawer.tsx")');
    expect(storeBrowserStandaloneSource).toContain("function FallbackDrawerShell(");
    expect(storeBrowserStandaloneSource).toContain("openModalDialog({");
    expect(storeBrowserSource).not.toContain("addTcsServer");
    expect(storeBrowserSource).not.toContain("removeTcsServer");
    expect(storeBrowserSource).not.toContain("prefetchTcsListing");
    expect(storeBrowserSource).not.toContain("preloadListingDetail");
    expect(storeBrowserSource).toContain("onPointerEnter={preloadListing}");
    expect(storeBrowserSource).toContain("onFocusIn={preloadListing}");
    expect(storeBrowserSource).toContain("loaded || optionsOpen() || hasDisplayFilter()");
    expect(storeBrowserSource.match(/<ErrorBoundary/gu)?.length).toBe(2);
    expect(storeBrowserStandaloneSource.match(/<ErrorBoundary/gu)?.length).toBe(1);
    expect(storeBrowserSource).toContain('class="tcs-options-dot"');
  });

  test("Wave 9C / Wave 14B names the search landmark, relies on persistent catalog status for skeleton loading, styles fallback drawer shell in standalone CSS, focuses suspended drawer, and promotes gallery dialog heading to h2", () => {
    const detailsSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreListingDetails.tsx"),
      "utf8",
    );
    const detailsCss = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreListingDetails.css"),
      "utf8",
    );
    const fallbackDrawerCss = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreFallbackDrawer.css"),
      "utf8",
    );
    expect(storeBrowserSource).toContain(
      '<form class="tcs-search" role="search" aria-label={s("search", props.locale)} onSubmit={onSearch}>',
    );
    expect(storeBrowserSource).toContain('if (state.loading || nextSearchPage()) return s("loadingAnnounce", props.locale);');
    expect(storeBrowserSource).toContain(
      '<p class="sr-only" role="status" aria-live="polite">\n        {catalogAnnouncement()}\n      </p>',
    );
    expect(storeBrowserSource).toContain('<div class="tcs-grid" aria-hidden="true">');
    expect(storeBrowserSource).not.toMatch(
      /role="status"[^>]*>[^<]*loadingAnnounce[^<]*<\/span>\s*<div class="tcs-grid" aria-hidden="true">/u,
    );
    expect(storeBrowserSource).toContain('<div class="tcs-options-row" aria-busy="true">');
    expect(storeBrowserSource).toContain('<Skeleton variant="row" count={2}');
    expect(storeBrowserStandaloneSource).toContain('<Skeleton variant="row" count={3} />');
    // A single outer FallbackDrawerShell owns openModalDialog focus trapping across Suspense,
    // ErrorBoundary, and the resolved StoreFallbackDrawer (managedModal) to avoid double inerting.
    expect(storeBrowserStandaloneSource).toContain('tabindex="-1"');
    expect(storeBrowserStandaloneSource.match(/<FallbackDrawerShell\b/gu)?.length).toBe(1);
    expect(storeBrowserStandaloneSource).toContain("managedModal");
    expect(storeBrowserStandaloneSource).toContain("openModalDialog({");
    // Fallback drawer shell rules live in StoreBrowserStandalone.css (neither on bare /new StoreBrowser.css nor duplicated in StoreFallbackDrawer.css).
    for (const selector of [".tcs-overlay {", ".tcs-detail {", ".tcs-detail header {", ".tcs-detail header h2 {", ".tcs-detail section {", ".tcs-detail-actions {", ".tcs-detail-list {"]) {
      expect(storeBrowserStandaloneCss).toContain(selector);
      expect(storeBrowserCss).not.toContain(selector);
      expect(fallbackDrawerCss).not.toContain(selector);
    }
    expect(detailsSource).toContain("<h2 id={titleId}>");
    expect(detailsSource).not.toContain("<h3 id={titleId}>");
    expect(detailsCss).toContain(".tcs-product-media-dialog h2 {");
    expect(detailsCss).not.toContain(".tcs-product-media-dialog h3 {");
  });

  test("Wave 11A: hardens StoreBrowser publisher labels, WeakMap source coordinate keys, drawer dismiss, source input focus, shelf heading scale, and StoreListingDetails lightbox & reviews", () => {
    const detailsSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreListingDetails.tsx"),
      "utf8",
    );
    const detailsCss = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreListingDetails.css"),
      "utf8",
    );

    // publisherLabel never renders "@undefined" when publisher.handle is missing or blank.
    const publisherBlock = storeBrowserSource.slice(
      storeBrowserSource.indexOf("const publisherLabel ="),
      storeBrowserSource.indexOf("const publisherLabel =") + 400,
    );
    expect(publisherBlock).toContain("const handle = publisher.handle?.trim();");
    expect(publisherBlock).toContain('return handle ? (handle.startsWith("@") ? handle : `@${handle}`) : "";');
    expect(publisherBlock).not.toContain("`@${listing.publisher.handle}`");

    // Installed coordinate lookup memoizes per listing.source via WeakMap.
    expect(storeBrowserSource).toContain('const listingCoordinateKeys = new WeakMap<TcsListing["source"], string | null>();');
    expect(storeBrowserSource).toContain("function listingCoordinateKey(listing: TcsListing): string | undefined");
    const installedForBlock = storeBrowserSource.slice(
      storeBrowserSource.indexOf("const installedFor ="),
      storeBrowserSource.indexOf("const spotlight ="),
    );
    expect(installedForBlock).toContain("listingCoordinateKey(listing)");

    // Only the standalone drawer can start its own configuration flow.
    const configureBlock = storeBrowserSource.slice(
      storeBrowserSource.indexOf("const configureListing ="),
      storeBrowserSource.indexOf("const configureListing =") + 220,
    );
    expect(configureBlock).toContain("if (!props.onConfigure) return;");
    expect(configureBlock).not.toContain("rememberListing(listing)");
    expect(configureBlock).toContain("props.onConfigure(listing);");
    const standaloneConfigureBlock = storeBrowserStandaloneSource.slice(
      storeBrowserStandaloneSource.indexOf("const configureListing ="),
      storeBrowserStandaloneSource.indexOf("const configureListing =") + 160,
    );
    expect(standaloneConfigureBlock).toContain("setSelected(null);");

    // "Configure a source" focuses storeServerUrl input once Display Options mounts and clears pending flag when closed.
    expect(storeBrowserSource).toContain('createSignal<"new" | "failed">()');
    expect(storeBrowserSource).toContain("if (!optionsOpen()) {\n      setPendingSourceFocus(undefined);\n      return;\n    }");
    expect(storeBrowserSource).toContain('panel.querySelector<HTMLInputElement>(\'input[name="storeServerUrl"]\')');
    expect(storeBrowserSource).toContain('setPendingSourceFocus("new");');
    expect(storeBrowserSource).toContain('setPendingSourceFocus("failed");');
    expect(storeBrowserSource).toContain('panel.querySelector<HTMLElement>("[data-failed-store]")');
    expect(storeDisplayOptionsSource).toContain("data-failed-store={!st().isDefault && !st().pending && !st().ok");

    // Shelf h2 heading is visually larger than h3 card title (0.95rem).
    const shelfHeadingCss = storeBrowserCss.slice(
      storeBrowserCss.indexOf(".tcs-shelf-heading {"),
      storeBrowserCss.indexOf("}", storeBrowserCss.indexOf(".tcs-shelf-heading {")) + 1,
    );
    expect(shelfHeadingCss).toContain("font-size: 1rem;");
    expect(shelfHeadingCss).toContain("font-weight: 600;");

    // StoreGallery lightbox: showModal guard, closeBtn focus, last-viewed thumbnail restore, cleanup, reactive clamp, live counter.
    expect(detailsSource).toContain("if (dialog && !dialog.open) dialog.showModal();");
    expect(detailsSource).toContain("if (dialog?.open && closeBtn?.isConnected) closeBtn.focus({ preventScroll: true });");
    expect(detailsSource).toContain("const viewed = selectedIndex() ?? lastViewedIndex;");
    expect(detailsSource).toContain('mediaList?.querySelectorAll<HTMLButtonElement>("li > button")[viewed]');
    expect(detailsSource).toContain("onCleanup(() => {\n    if (dialog?.open) dialog.close();\n  });");
    expect(detailsSource).toContain("else if (current >= total) {\n      const clamped = total - 1;");
    expect(detailsSource).toContain('aria-live="polite"\n                    aria-atomic="true"');

    // StoreListingDetails.css: responsive header/controls wrap + clamped lightbox button sizing + aria-disabled styling.
    expect(detailsCss).toMatch(/\.tcs-product-media-dialog header\s*\{[^}]*flex-wrap:\s*wrap;/u);
    expect(detailsCss).toMatch(/\.tcs-product-media-dialog-controls\s*\{[^}]*flex-wrap:\s*wrap;[^}]*max-width:\s*100%;/u);
    expect(detailsCss).toMatch(/\.tcs-product-media-dialog h2\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    expect(detailsCss).toContain("width: clamp(44px, 2.75rem, 56px);");
    expect(detailsCss).toContain("height: clamp(44px, 2.75rem, 56px);");
    expect(detailsCss).toContain('.tcs-product-aux[aria-disabled="true"]');

    // StoreOfferDetails: aria-busy/aria-disabled click guard, role="alert" on error, retrying retention, focus restoration on final page.
    const offerBlock = detailsSource.slice(detailsSource.indexOf("export function StoreOfferDetails("));
    expect(offerBlock).toContain("const [retrying, setRetrying] = createSignal(false);");
    expect(offerBlock).toContain("<Show when={reviews()?.nextCursor || failed() || retrying()}>");
    expect(offerBlock).toContain("{failed() || retrying() ? labels().retry : labels().more}");
    expect(offerBlock).toContain('<p role="alert" class="tcs-product-muted">{labels().failed}</p>');
    expect(offerBlock).not.toContain("disabled={loading()}");
    expect(offerBlock).toContain('aria-busy={loading() ? "true" : undefined}');
    expect(offerBlock).toContain('aria-disabled={loading() ? "true" : undefined}');
    expect(offerBlock).toContain("if (loading()) return;");
    expect(offerBlock).toContain("if (hadMoreFocus && willRemoveMore)");
    expect(offerBlock).toContain('reviewList?.querySelectorAll<HTMLLIElement>(":scope > li")[firstNewIndex]');
  });

  test("Wave 13B: Store WCAG AA placeholders, inline chevron flow, 840px/360px layout, 44px touch targets, custom select, and cold-load CLS coalescing", () => {
    const displayOptionsCss = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/store/StoreDisplayOptionsPanel.css"),
      "utf8",
    );

    // C7A2-01: WCAG AA placeholder contrast + <=360px vertical stack for .tcs-add.
    expect(storeBrowserCss).toMatch(
      /\.tcs-search input::placeholder\s*\{[^}]*color:\s*var\(--tg-fg-subtle,\s*var\(--c-muted\)\);[^}]*opacity:\s*1;/u,
    );
    expect(displayOptionsCss).toMatch(
      /\.tcs-add input::placeholder\s*\{[^}]*color:\s*var\(--tg-fg-subtle,\s*var\(--c-muted\)\);[^}]*opacity:\s*1;/u,
    );
    expect(displayOptionsCss).toMatch(
      /@media \(max-width:\s*360px\)\s*\{[^@]*\.tcs-add\s*\{[^}]*flex-direction:\s*column;/u,
    );

    // C7A2-03: Inline title chevron flow, 840px tablet 1-column grid, 360px card wrapping.
    expect(storeBrowserCss).toMatch(/\.tcs-page-list \.tcs-card-open\s*\{[^}]*display:\s*inline;/u);
    expect(storeBrowserCss).toMatch(
      /\.tcs-card-detail-cue\s*\{[^}]*display:\s*inline-block;[^}]*vertical-align:\s*-0\.18em;[^}]*margin-inline-start:\s*0\.2em;/u,
    );
    expect(storeBrowserCss).toMatch(
      /@media \(max-width:\s*840px\)\s*\{[^@]*\.tcs-page-list \.tcs-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u,
    );
    expect(storeBrowserCss).toMatch(
      /@media \(max-width:\s*360px\)\s*\{[^@]*\.tcs-page-list \.tcs-card-actions\s*\{[^}]*grid-column:\s*2;/u,
    );

    // C7A2-10: 44x44 touch targets on .tcs-btn.tcs-sm and .tcs-search-clear.
    expect(storeBrowserCss).toMatch(/\.tcs-btn\.tcs-sm\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/u);
    expect(storeBrowserCss).toMatch(/\.tcs-search-clear\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;/u);

    // C7A2-11: Custom chevron on .tcs-sort with light theme and forced-colors fallback
    // matching the (0, 3, 0) Light-theme specificity so High Contrast Mode drops the SVG chevron.
    expect(displayOptionsCss).toMatch(/\.tcs-sort\s*\{[^}]*appearance:\s*none;[^}]*background-position:\s*right 12px center;/u);
    const lightSortIdx = displayOptionsCss.indexOf(':root[data-theme="light"] .tcs-sort {');
    const forcedSortIdx = displayOptionsCss.indexOf("@media (forced-colors: active)");
    expect(lightSortIdx).toBeGreaterThan(-1);
    expect(forcedSortIdx).toBeGreaterThan(lightSortIdx);
    expect(displayOptionsCss).toMatch(
      /@media \(forced-colors:\s*active\)\s*\{\s*\.tcs-sort,\s*:root\[data-theme="light"\] \.tcs-sort\s*\{[^}]*appearance:\s*auto;[^}]*background-image:\s*none;/u,
    );

    // C7A2-02: Cold-load CLS coalescing, skeleton initial-load marker, and hidden Load More during initial skeleton.
    expect(storeBrowserSource).toContain("const INITIAL_BATCH_COALESCE_MS = 250;");
    expect(storeBrowserSource).toContain("const INITIAL_INVENTORY_COALESCE_MS = 250;");
    expect(storeBrowserSource).toContain("(agg().loading && agg().items.length === 0)");
    expect(storeBrowserSource).not.toContain("(agg().loading && displayed().length === 0)");
    expect(storeBrowserSource).toContain('data-tcs-initial-load={initialCatalogPending() ? "" : undefined}');
    // The selected Store may have more pages even when the aggregate is done.
    expect(storeBrowserSource).toContain("tcsCatalogHealth(agg(), activeStore())");
    expect(storeBrowserSource).toContain("<Show when={!health().complete && !initialCatalogPending() && !nextSearchPage()}>");
    expect(storeBrowserSource).toContain("cancelInitialCoalesce?.();");
  });
});
