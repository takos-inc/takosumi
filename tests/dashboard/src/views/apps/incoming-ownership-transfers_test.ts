import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/apps/IncomingOwnershipTransfers.tsx"),
  "utf8",
);

const appViewsCss = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/styles/app-views.css"),
  "utf8",
);

describe("IncomingOwnershipTransfers error handling and busy feedback", () => {
  test("separates retryable list-load errors from dismissable accept mutation errors", () => {
    // List-load failures and accept mutation failures must not share one
    // undismissable toast where Retry leaves an accept error pinned.
    expect(source).not.toContain("transfers.error || error()");
    expect(source).toContain("<Show when={transfers.error}>");
    expect(source).toContain("busy={transfers.loading}");
    expect(source).toContain("onClick={() => { setError(undefined); void refetch(); }}");

    expect(source).toContain("<Show when={error()}>");
    expect(source).toContain('<Toast tone="error" onDismiss={() => setError(undefined)}>');
  });

  test("tracks per-row busyTransferId so only the clicked row spins while siblings disable", () => {
    expect(source).toContain("const [busyTransferId, setBusyTransferId] = createSignal<string>();");
    expect(source).toContain("const isRowBusy = () => busyTransferId() === transfer.transferId;");
    expect(source).toContain("const isOtherBusy = () => busyTransferId() !== undefined && busyTransferId() !== transfer.transferId;");
    const acceptButtonIdx = source.indexOf('t("app.sharing.acceptTransfer")');
    expect(acceptButtonIdx).toBeGreaterThan(0);
    const buttonSlice = source.slice(source.lastIndexOf("<Button", acceptButtonIdx), acceptButtonIdx);
    expect(buttonSlice).toContain("busy={isRowBusy()}");
    expect(buttonSlice).toContain("disabled={isOtherBusy()}");
    expect(buttonSlice).not.toContain("busy={busy()}");
  });

  test("confirms accepted transfers with a dismissible success toast and restores focus cleanly", () => {
    expect(source).toContain('data-testid="incoming-transfer-accepted-toast"');
    expect(source).toContain('<Toast tone="success" onDismiss={() => setAccepted(undefined)}>');
    expect(source).toContain("props.appNames?.get(transfer.capsuleId) ?? resolvedName");
    expect(source).toContain("href={appPageHref(transfer().capsuleId)}");
    expect(source).toContain('t("apps.manage")');
    expect(source).toContain('sectionRef?.querySelectorAll<HTMLButtonElement>(".av-transfer-actions button")');
    expect(source).toContain('document.querySelector<HTMLElement>(\'[data-testid="home-apps"] h1\')');
    expect(source).toContain('target.setAttribute("tabindex", "-1")');
    expect(source).toContain("target.focus({ preventScroll: true })");
  });

  test("uses dedicated app-views.css transfer row layout with responsive stacking instead of .acct-row", () => {
    expect(source).not.toContain("acct-row");
    expect(source).toContain('class="av-transfer-row tg-card"');
    expect(source).toContain('class="av-transfer-main"');
    expect(source).toContain('class="av-transfer-title"');
    expect(source).toContain('class="av-transfer-copy"');
    expect(source).toContain('class="av-transfer-actions"');

    expect(appViewsCss).toContain(".av-transfer-row {");
    expect(appViewsCss).toContain(".av-transfer-main {");
    expect(appViewsCss).toContain(".av-transfer-title {");
    expect(appViewsCss).toContain(".av-transfer-copy {");
    expect(appViewsCss).toContain(".av-transfer-actions {");
    expect(appViewsCss).toMatch(/@media \(max-width: 640px\)\s*\{[^@]*\.av-transfer-row\s*\{\s*flex-direction:\s*column;/u);
    expect(appViewsCss).toMatch(/@container dashboard-shell \(width < 18rem\)\s*\{[^@]*\.av-transfer-row\s*\{\s*flex-direction:\s*column;/u);
  });
});
