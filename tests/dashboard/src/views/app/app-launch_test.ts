import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/views/app/AppLaunch.tsx"),
  "utf8",
);

describe("AppLaunch retry, manage link authorization, and error surfacing", () => {
  test("manual Retry keeps unavailable UI mounted with busy feedback and reserves loading state for initial mount", () => {
    const resolveBlock = source.slice(
      source.indexOf("const resolve = async (initial = false) => {"),
      source.indexOf("onMount(() =>"),
    );
    expect(resolveBlock).toContain("if (retrying()) return;");
    expect(resolveBlock).toContain('if (initial) {\n      setState("loading");');
    expect(source).toContain("onMount(() => { void resolve(true); });");

    const actionsBlock = source.slice(source.indexOf('<div class="tg-page-actions">'));
    const retryBtnStart = actionsBlock.indexOf('t("common.retry")');
    expect(retryBtnStart).toBeGreaterThan(0);
    const retryBtnSlice = actionsBlock.slice(actionsBlock.lastIndexOf("<Button", retryBtnStart), retryBtnStart);
    expect(retryBtnSlice).toContain("busy={retrying()}");
    expect(retryBtnSlice).not.toContain("disabled={retrying()}");
    expect(retryBtnSlice).toContain("onClick={() => void resolve()}");
  });

  test("gates the management link strictly on an authorized non-destroyed app and uses home-slice copy", () => {
    expect(source).toContain("const [accessibleApp, setAccessibleApp] = createSignal(false);");
    expect(source).not.toContain('t("installStore.manageApp")');

    // Invalid, destroyed, mismatched, 403/404, and route-changed paths all clear accessibleApp.
    const resolveBlock = source.slice(
      source.indexOf("const resolve = async (initial = false) => {"),
      source.indexOf("onMount(() =>"),
    );
    expect(resolveBlock).toContain('if (app.capsuleId !== capsuleId || !app.workspaceId || app.status === "destroyed") {\n        setAccessibleApp(false);');
    expect(resolveBlock).toContain("const target = exactAppScreenUrl(app, capsuleId, request.interfaceId);\n      if (!isCurrent()) return;\n      if (!target) {\n        setAccessibleApp(true);");
    expect(resolveBlock).toContain("catch (cause) {\n      if (isCurrent()) {\n        setAccessibleApp(false);");
    expect(resolveBlock).toContain('if (!routeIsCurrent()) {\n          setAccessibleApp(false);');

    // Manage link renders only inside unavailable state when accessibleApp() is true.
    const unavailableActions = source.slice(
      source.indexOf('<Show when={state() === "unavailable"}>'),
      source.indexOf('<Button variant="secondary" href="/">'),
    );
    expect(unavailableActions).toContain("<Show when={accessibleApp()}>");
    expect(unavailableActions).toContain('<Button variant="secondary" href={appPageHref(props.capsuleId)}>');
    expect(unavailableActions).toContain('{t("apps.menuManage")}');
  });

  test("surfaces friendlyError detail for non-403/404 failures while keeping 403/404 refusals opaque", () => {
    expect(source).toContain('import { ControlApiError } from "../../lib/control-api-error.ts";');
    expect(source).toContain('import { friendlyError } from "../../lib/error-copy-core.ts";');
    expect(source).toContain("const refusal = cause instanceof ControlApiError && (cause.status === 403 || cause.status === 404);");
    expect(source).toContain("setErrorDetail(refusal ? undefined : friendlyError(cause, t).message);");
    expect(source).toContain('<Show when={state() === "unavailable" && errorDetail()}>');
    expect(source).toContain('data-testid="app-launch-error-detail"');
  });
});
