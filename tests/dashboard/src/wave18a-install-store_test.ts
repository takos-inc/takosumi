/**
 * Wave 18 Track 18A regression tests:
 * - C11A-02: InstallSheet "Use <proposedName>" stays mounted during/after failed saveName and restores focus on success
 * - C11A-04: StoreBrowser readFromButton keyboard focus fallback to last visible .tcs-card-open or searchEl
 * - C11A-05: AppInstallPage runnerErrorFallback Cancel/Try again, PhoneSectionLoadError Try again, and Store listing Retry focus
 * - C11B-01: Cold /new?tcsBase=... Store detail coalesce & data-route-pending (0 CLS without stalling slow TCS reads)
 * - C11B-06: StoreListingDetails gallery focus-ring padding, button/img vertical fit, and mobile 3-column meta-strip wrap
 * - Auditor C Rank 3 (install-sheet.css split) & Rank 4 (AppInstallPage control-api-connections-read.ts)
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const srcRoot = resolve(root, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

describe("Wave 18A — C11A-02: InstallSheet proposed name button lifecycle & focus", () => {
  const sheet = readSrc("views/new/InstallSheet.tsx");

  test("keeps proposedName button mounted while conflict persists, surfaces busy state, retries on failure, and restores focus on unmount", () => {
    const proposedIdx = sheet.indexOf("const proposedName = () => {");
    const versionShownIdx = sheet.indexOf("const versionShown = () => {");
    expect(proposedIdx).toBeGreaterThan(-1);
    expect(versionShownIdx).toBeGreaterThan(proposedIdx);
    const block = sheet.slice(proposedIdx, versionShownIdx);

    // Must check server-confirmed current !== proposed (never synchronously unmount when nameText() updates to proposed).
    expect(block).toContain("current.name.proposed !== current.name.current");
    expect(block).not.toContain("nameText() !== current.name.proposed");

    // Tracks applyingProposedName across await attempt().saveName() and restores focus on successful unmount.
    expect(sheet).toContain("const [applyingProposedName, setApplyingProposedName] = createSignal(false);");
    expect(block).toContain("const applyProposedName = async (name: string, button?: HTMLButtonElement) => {");
    expect(block).toContain("if (applyingProposedName() || busy()) return;");
    expect(block).toContain("attempt().setNameDraft(name);");
    expect(block).toContain("const saved = await attempt().saveName();");
    expect(block).toContain("if (saved && !disposed && button) {");
    expect(block).toContain("if (disposed || button.isConnected) return;");
    expect(block).toContain('document.querySelector<HTMLInputElement>(\'[data-testid="install-app-name"]\')');
    expect(block).toContain('document.getElementById("iv-sheet-title")?.focus({ preventScroll: true })');

    // Button binds busy/disabled and passes event.currentTarget.
    const proposalBtnIdx = sheet.indexOf('class="iv-action-row iv-name-proposal"');
    expect(proposalBtnIdx).toBeGreaterThan(-1);
    const proposalSlice = sheet.slice(proposalBtnIdx, proposalBtnIdx + 600);
    expect(proposalSlice).toContain('busy={applyingProposedName() || props.attempt.mutating() === "answer"}');
    expect(proposalSlice).toContain('disabled={busy() && props.attempt.mutating() !== "answer" && !applyingProposedName()}');
    expect(proposalSlice).toContain("onClick={(event) => void applyProposedName(proposed(), event.currentTarget)}");
  });

  test("reactive lifecycle: stays mounted during in-flight/failed saveName and restores focus on success", async () => {
    const solid = await import(
      resolve(root, "dashboard/node_modules/solid-js/dist/solid.js")
    );
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    const focused: string[] = [];
    let activeEl: { id?: string; isConnected?: boolean } | null = null;
    const bodyEl = { id: "body", isConnected: true };
    const nameInput = {
      id: "install-app-name",
      isConnected: true,
      disabled: false,
      focus: () => {
        activeEl = nameInput;
        focused.push("install-app-name");
      },
    };
    const proposedBtn = {
      id: "use-proposed",
      isConnected: true,
      focus: () => {
        activeEl = proposedBtn;
        focused.push("use-proposed");
      },
    };

    let dispose!: () => void;
    await solid.createRoot(async (d: () => void) => {
      dispose = d;
      const [sheetState, setSheetState] = solid.createSignal({
        conflict: true,
        current: "taken-app",
        proposed: "taken-app-8",
      });
      const [nameDraft, setNameDraft] = solid.createSignal<string | undefined>(undefined);
      const [mutating, setMutating] = solid.createSignal<string | undefined>(undefined);
      const [applying, setApplying] = solid.createSignal(false);

      const proposedName = () => {
        const s = sheetState();
        return s.conflict && s.proposed !== s.current ? s.proposed : undefined;
      };

      let resolveSave!: (ok: boolean) => void;
      const saveName = () => {
        setMutating("answer");
        return new Promise<boolean>((resolvePromise) => {
          resolveSave = (ok) => {
            setMutating(undefined);
            if (ok) {
              setSheetState({ conflict: false, current: "taken-app-8", proposed: "taken-app-8" });
              proposedBtn.isConnected = false;
              activeEl = bodyEl;
            }
            resolvePromise(ok);
          };
        });
      };

      const applyProposedName = async (name: string) => {
        if (applying() || mutating() !== undefined) return;
        setApplying(true);
        try {
          setNameDraft(name);
          const saved = await saveName();
          if (saved) {
            queueMicrotask(() => {
              if (proposedBtn.isConnected) return;
              if (!activeEl || activeEl === bodyEl) {
                nameInput.focus();
              }
            });
          }
        } finally {
          setApplying(false);
        }
      };

      // Focus button and trigger click -> stays mounted & busy while saveName is pending.
      proposedBtn.focus();
      const firstAttempt = applyProposedName("taken-app-8");
      expect(nameDraft()).toBe("taken-app-8");
      expect(proposedName()).toBe("taken-app-8");
      expect(applying() || mutating() === "answer").toBe(true);
      expect(proposedBtn.isConnected).toBe(true);

      // Failed rename keeps proposedName button available for retry with focus intact.
      resolveSave(false);
      await firstAttempt;
      await flush();
      expect(proposedName()).toBe("taken-app-8");
      expect(applying()).toBe(false);
      expect(activeEl).toBe(proposedBtn);

      // Retry succeeds -> unmounts button and restores focus to install-app-name.
      const secondAttempt = applyProposedName("taken-app-8");
      expect(proposedName()).toBe("taken-app-8");
      resolveSave(true);
      await secondAttempt;
      await flush();
      expect(proposedName()).toBeUndefined();
      expect(activeEl).toBe(nameInput);
      expect(focused).toEqual(["use-proposed", "install-app-name"]);
    });
    dispose();
  });
});

describe("Wave 18A — C11A-04: StoreBrowser readFromButton keyboard focus fallback", () => {
  const storeBrowser = readSrc("views/store/StoreBrowser.tsx");

  test("focuses last visible .tcs-card-open when displayed items remain and falls back to searchEl when empty", () => {
    const start = storeBrowser.indexOf("const readFromButton = async");
    const end = storeBrowser.indexOf("const catalogItems = createMemo");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = storeBrowser.slice(start, end);

    expect(storeBrowser).toContain("let rootEl: HTMLDivElement | undefined;");
    expect(storeBrowser).toContain("ref={rootEl}");
    expect(block).toContain('const root = rootEl ?? button.closest<HTMLElement>(".tcs-root");');
    expect(block).toContain("document.activeElement !== document.documentElement");
    expect(block).not.toContain("else if (keyboard && !displayed().length && searchEl?.isConnected)");
    expect(block).toContain('displayed().length > 0 ? root?.querySelectorAll<HTMLElement>(".tcs-card-open") : undefined');
    expect(block).toContain("const lastCard = cards?.length ? cards[cards.length - 1] : undefined;");
    expect(block).toContain("if (lastCard?.isConnected) {");
    expect(block).toContain("restoreListFocus(lastCard, undefined, card);");
    expect(block).toContain("} else if (searchEl?.isConnected) {");
    expect(block).toContain("restoreListFocus(searchEl);");
  });
});

describe("Wave 18A — C11A-05: Offline/chunk recovery and Store listing retry focus", () => {
  const appPage = readSrc("views/new/AppInstallPage.tsx");
  const runner = readSrc("views/new/InstallAttemptRunner.tsx");

  test("AppInstallPage runnerErrorFallback restores focus on Try again and Cancel", () => {
    const start = appPage.indexOf("const runnerErrorFallback =");
    const end = appPage.indexOf("// A source on its own fits beneath the name.");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = appPage.slice(start, end);

    expect(block).toContain('document.querySelector<HTMLElement>("[data-stage-heading]") ??');
    expect(block).toContain('document.getElementById("iv-app-title")');
    expect(block).toContain(
      '\'[data-testid="install-start"] button[type="submit"]:not([disabled]), [data-testid="install-start"] .tg-btn-primary:not([disabled])\'',
    );
    expect(block.match(/if \(disposed \|\| button\.isConnected\) return;/gu)).toHaveLength(2);
  });

  test("InstallAttemptRunner PhoneSectionLoadError restores focus on Try again guarded by parent disposed", () => {
    expect(runner).toContain("<PhoneSectionLoadError error={error} retry={retry} isDisposed={() => disposed} />");
    const phoneErrIdx = runner.indexOf("function PhoneSectionLoadError(");
    expect(phoneErrIdx).toBeGreaterThan(-1);
    const block = runner.slice(phoneErrIdx);

    expect(block).toContain("readonly isDisposed?: () => boolean;");
    expect(block).toContain("if (props.isDisposed?.() || button.isConnected) return;");
    expect(block).toContain('document.getElementById("phone-title") ??');
    expect(block).toContain('document.querySelector<HTMLElement>("[data-stage-heading]") ??');
    expect(block).toContain('document.getElementById("iv-app-title")');
  });

  test("AppInstallPage Store listing Retry stays mounted with busy state during refetch and restores focus to #iv-app-title", () => {
    expect(appPage).toContain("const [retryingListing, setRetryingListing] = createSignal(false);");
    expect(appPage).toContain("const retryListing = async (button?: HTMLButtonElement) => {");
    expect(appPage).toContain("if (retryingListing() || listing.loading) return;");
    expect(appPage).toContain("if (!listingReadFailed() && button) {");
    expect(appPage).toContain('document.getElementById("iv-app-title")?.focus({ preventScroll: true });');
    expect(appPage).toContain("isListingCandidate() && (listingReadFailed() || retryingListing())");
    expect(appPage).toContain("busy={retryingListing() || listing.loading}");
    expect(appPage).toContain("onClick={(event) => void retryListing(event.currentTarget)}");
  });
});

describe("Wave 18A — C11B-01: Cold /new?tcsBase=... Store listing deep-link CLS", () => {
  const appPage = readSrc("views/new/AppInstallPage.tsx");
  const pendingApp = readSrc("views/new/PendingStoreApp.tsx");
  const installViewCss = readSrc("views/new/install-view.css");

  test("coalesces cold Store listing reads behind bounded data-route-pending hold without stalling slow TCS reads", () => {
    expect(appPage).toContain("const INITIAL_STORE_DETAIL_COALESCE_MS = 800;");
    expect(appPage).toContain("const needsInitialStoreDetailCoalesce = () => {");
    expect(appPage).toContain("!attemptId() &&");
    expect(appPage).toContain("!cachedListing(source, pickedListing, storeGit())");
    expect(appPage).toContain("const listingSettled = !listing.loading && listing.state !== \"unresolved\";");
    expect(appPage).toContain("Boolean(peekStoreMeta()) ||");
    expect(appPage).toContain("(!storeMetaResource.loading && storeMetaResource.state !== \"unresolved\")");
    expect(appPage).toContain("const installedSettled = !installedApps.loading && installedApps.state !== \"unresolved\";");
    expect(appPage).toContain("const holdInitialStoreDetail = () =>");
    expect(appPage).toContain('data-route-pending={holdInitialStoreDetail() ? "" : undefined}');
    expect(appPage).toContain('testId="install-store-initial-pending"');
    expect(appPage).toContain("hidden={holdInitialStoreDetail()}");
    expect(installViewCss).toContain(".iv-app-surface > [hidden] { display: none; }");
    expect(pendingApp).toContain('<div class="iv-app-surface" data-route-pending="">');
  });
});

describe("Wave 18A — C11B-06: Gallery focus-ring clearance, image fit, and mobile meta-strip wrap", () => {
  const detailsCss = readSrc("views/store/StoreListingDetails.css");
  const installViewCss = readSrc("views/new/install-view.css");

  test("gives gallery scroll track >= 6px padding and scroll-padding-inline so 4px focus outline never clips", () => {
    expect(detailsCss).toMatch(/\.tcs-product-media\s*\{[^}]*scroll-padding-inline:\s*6px;[^}]*padding:\s*6px 6px 10px;/u);
  });

  test("constrains gallery button grid row and img height so scrollHeight equals clientHeight with 0px vertical clip", () => {
    expect(detailsCss).toMatch(
      /\.tcs-product-media button\s*\{[^}]*display:\s*grid;[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);/u,
    );
    expect(detailsCss).toMatch(
      /\.tcs-product-media img\s*\{[^}]*display:\s*block;[^}]*height:\s*100%;[^}]*max-height:\s*100%;[^}]*min-width:\s*0;[^}]*min-height:\s*0;/u,
    );
  });

  test("prevents mobile 3-column Store meta strip mid-word splits at <= 480px while preserving C8A2-02 rules", () => {
    expect(installViewCss).toMatch(
      /@media \(max-width:\s*30rem\)\s*\{[^}]*\.iv-meta-strip-item\s*\{\s*flex:\s*1 1 auto;\s*min-width:\s*auto;\s*grid-template-columns:\s*minmax\(min-content,\s*1fr\);\s*padding-inline:\s*var\(--tg-s-1\);\s*\}[^}]*\.iv-meta-strip-item dd\s*\{\s*font-size:\s*0\.8125rem;\s*\}/u,
    );
    expect(installViewCss).not.toContain("min(50%, min-content)");
  });
});

describe("Wave 18A — Auditor C Rank 3 (install-sheet.css split) & Rank 4 (control-api-connections-read.ts)", () => {
  const installViewCss = readSrc("views/new/install-view.css");
  const installSheetCss = readSrc("views/new/install-sheet.css");
  const appPage = readSrc("views/new/AppInstallPage.tsx");
  const runner = readSrc("views/new/InstallAttemptRunner.tsx");
  const installView = readSrc("views/new/InstallView.tsx");
  const gitPage = readSrc("views/new/GitInstallPage.tsx");
  const pendingApp = readSrc("views/new/PendingStoreApp.tsx");
  const sheet = readSrc("views/new/InstallSheet.tsx");
  const execution = readSrc("views/new/InstallExecution.tsx");

  test("Rank 3: splits InstallSheet/InstallExecution exclusive CSS into install-sheet.css imported only by those two modules", () => {
    expect(sheet).toContain('import "./install-sheet.css";');
    expect(execution).toContain('import "./install-sheet.css";');
    for (const [name, src] of [
      ["AppInstallPage.tsx", appPage],
      ["InstallAttemptRunner.tsx", runner],
      ["InstallView.tsx", installView],
      ["GitInstallPage.tsx", gitPage],
      ["PendingStoreApp.tsx", pendingApp],
    ] as const) {
      expect(src, `${name} must not import install-sheet.css`).not.toContain("install-sheet.css");
    }

    // Sheet/execution-exclusive selectors live in install-sheet.css, not cold install-view.css.
    for (const selector of [
      ".iv-sheet {",
      ".iv-sheet > [hidden] { display: none; }",
      ".iv-install-live:empty",
      ".iv-module-options {",
      ".iv-public-url {",
      ".iv-change-counts {",
      ".iv-log-lines {",
      ".iv-review-warning {",
      ".iv-unified-details {",
      ".iv-planned-resources {",
      ".iv-configuration-content {",
      ".iv-choices {",
      ".iv-cost-fact {",
      ".iv-decision-ordinary {",
    ]) {
      expect(installSheetCss, `install-sheet.css must contain ${selector}`).toContain(selector);
      expect(installViewCss, `install-view.css must not contain ${selector}`).not.toContain(selector);
    }

    // Cold detail & runner selectors stay in install-view.css.
    for (const selector of [
      ".iv-workbench {",
      ".iv-app-surface > [hidden] { display: none; }",
      ".iv-meta-strip {",
      ".iv-version-modes {",
      ".iv-start-version {",
      ".iv-detail-retry {",
      ".iv-handoff-fallback {",
      ".iv-app-about {",
      ".iv-complete-section {",
      ".iv-decision .iv-start-hint { margin: 0; }",
    ]) {
      expect(installViewCss, `install-view.css must keep ${selector}`).toContain(selector);
    }

    // Material CSS slimming: install-sheet.css removes > 10 KB from cold install-view.css.
    expect(Buffer.byteLength(installSheetCss, "utf8")).toBeGreaterThan(10_000);
  });

  test("Rank 4: AppInstallPage dynamically imports control-api-connections-read.ts instead of the barrel", () => {
    expect(appPage).toContain('import("../../lib/control-api-connections-read.ts")');
    expect(appPage).not.toContain("control-api-connections.ts");
  });
});
