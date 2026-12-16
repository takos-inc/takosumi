import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/apps/IncomingOwnershipTransfers.tsx"),
  "utf8",
);

const listSource = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/apps/IncomingOwnershipTransfersList.tsx"),
  "utf8",
);

const appViewsCss = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/styles/app-views.css"),
  "utf8",
);

const transferCss = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/apps/IncomingOwnershipTransfersList.css"),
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
    expect(listSource).toContain("const [busyTransferId, setBusyTransferId] = createSignal<string>();");
    expect(listSource).toContain("const isRowBusy = () => busyTransferId() === transfer.transferId;");
    expect(listSource).toContain("const isOtherBusy = () => busyTransferId() !== undefined && busyTransferId() !== transfer.transferId;");
    const acceptButtonIdx = listSource.indexOf('t("app.sharing.acceptTransfer")');
    expect(acceptButtonIdx).toBeGreaterThan(0);
    const buttonSlice = listSource.slice(listSource.lastIndexOf("<Button", acceptButtonIdx), acceptButtonIdx);
    expect(buttonSlice).toContain("busy={isRowBusy()}");
    expect(buttonSlice).toContain("disabled={isOtherBusy()}");
    expect(buttonSlice).not.toContain("busy={busy()}");
  });

  test("confirms accepted transfers with a dismissible success toast and restores focus cleanly", () => {
    expect(listSource).toContain('data-testid="incoming-transfer-accepted-toast"');
    expect(listSource).toContain('<Toast tone="success" onDismiss={() => setAccepted(undefined)}>');
    expect(listSource).toContain("props.appNames?.get(transfer.capsuleId) ?? resolvedName");
    expect(listSource).toContain("href={appPageHref(transfer().capsuleId)}");
    expect(listSource).toContain('t("apps.manage")');
    expect(listSource).toContain('sectionRef?.querySelectorAll<HTMLButtonElement>(".av-transfer-actions button")');
    expect(listSource).toContain('document.querySelector<HTMLElement>(\'[data-testid="home-apps"] h1\')');
    expect(listSource).toContain('target.setAttribute("tabindex", "-1")');
    expect(listSource).toContain("target.focus({ preventScroll: true })");
  });

  test("uses dedicated IncomingOwnershipTransfersList.css transfer row layout with responsive stacking instead of .acct-row", () => {
    expect(source).not.toContain("acct-row");
    expect(listSource).not.toContain("acct-row");
    expect(listSource).toContain('import "./IncomingOwnershipTransfersList.css";');
    expect(listSource).toContain('class="av-transfer-row tg-card"');
    expect(listSource).toContain('class="av-transfer-main"');
    expect(listSource).toContain('class="av-transfer-title"');
    expect(listSource).toContain('class="av-transfer-copy"');
    expect(listSource).toContain('class="av-transfer-actions"');

    expect(appViewsCss).not.toContain(".av-transfer-row {");
    expect(transferCss).toContain(".av-transfer-row {");
    expect(transferCss).toContain(".av-transfer-main {");
    expect(transferCss).toContain(".av-transfer-title {");
    expect(transferCss).toContain(".av-transfer-copy {");
    expect(transferCss).toContain(".av-transfer-actions {");
    expect(transferCss).toMatch(/@media \(max-width: 640px\)\s*\{[^@]*\.av-transfer-row\s*\{\s*flex-direction:\s*column;/u);
    expect(transferCss).toMatch(/@container dashboard-shell \(width < 18rem\)\s*\{[^@]*\.av-transfer-row\s*\{\s*flex-direction:\s*column;/u);
  });
});
