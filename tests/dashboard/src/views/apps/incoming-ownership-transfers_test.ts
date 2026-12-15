import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/apps/IncomingOwnershipTransfers.tsx"),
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

  test("shows busy feedback on the Accept ownership button while accepting", () => {
    const acceptButtonIdx = source.indexOf('t("app.sharing.acceptTransfer")');
    expect(acceptButtonIdx).toBeGreaterThan(0);
    const buttonSlice = source.slice(source.lastIndexOf("<Button", acceptButtonIdx), acceptButtonIdx);
    expect(buttonSlice).toContain("busy={busy()}");
  });
});
