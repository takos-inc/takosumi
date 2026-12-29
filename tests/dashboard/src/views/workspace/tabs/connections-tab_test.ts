/**
 * Source-assertion regression tests for the Connections tab (ConnectionsTab):
 * connection tests track busy/error state PER connection id. A single shared
 * signal let concurrent tests clear each other's spinner and showed whichever
 * error finished last, attributed to nothing in particular.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../../dashboard/src/i18n/ja.ts";
import { applyLocale, locale } from "../../../../../../dashboard/src/i18n/runtime.ts";
import { enConnectionUsage } from "../../../../../../dashboard/src/i18n/connection-usage/en.ts";
import { jaConnectionUsage } from "../../../../../../dashboard/src/i18n/connection-usage/ja.ts";
import { startTakoformV1DirectLogin } from "../../../../../../dashboard/src/lib/control-api-connections.ts";
import {
  completeDirectLoginReconnect,
  waitForDirectLoginPoll,
  DirectLoginReconnectError,
  isTransientPollError,
  ProviderOAuthPopupError,
  reconnectErrorKey,
} from "../../../../../../dashboard/src/lib/connection-oauth-popup.ts";
import {
  budgetHeadline,
  connectionUsageInlineSummary,
} from "../../../../../../dashboard/src/lib/connection-usage-summary.ts";
import { isUninstallReplacementReady } from "../../../../../../dashboard/src/lib/uninstall-replacement-ready.ts";
import { isUninstallReplacementReady as reExportedReplacementReady } from "../../../../../../dashboard/src/lib/capsule-uninstall.ts";

const source = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/tabs/ConnectionsTab.tsx",
  ),
  "utf8",
);
// The add flow is the extracted ConnectionCreateForm the tab renders.
const formSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/connections/ConnectionCreateForm.tsx",
  ),
  "utf8",
);
const popupSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/lib/connection-oauth-popup.ts",
  ),
  "utf8",
);
const usageBlockSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/connections/ConnectionUsageBlock.tsx",
  ),
  "utf8",
);
const rowDetailsSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/connections/ConnectionRowDetails.tsx",
  ),
  "utf8",
);
const rowActionsSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/connections/connection-row-actions.ts",
  ),
  "utf8",
);
const rowDetailsCss = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/connections/connection-row-details.css",
  ),
  "utf8",
);

describe("ConnectionsTab per-connection test state", () => {
  test("busy and error state are keyed by connection id", () => {
    expect(source).toContain("const [testBusyIds, setTestBusyIds]");
    expect(source).toContain("const [testErrors, setTestErrors]");
    expect(source).toContain(
      "const testBusy = (id: string) => testBusyIds().has(id);",
    );
    expect(source).toContain(
      "const testError = (id: string) => testErrors()[id] ?? null;",
    );
    // The old single-flight signals must not come back.
    expect(source).not.toContain("testBusyId()");
    expect(source).not.toContain("setTestBusyId(");
    expect(source).not.toContain("testError()");
  });

  test("runTest scopes every state write to its own connection", () => {
    expect(source).toContain("setTestBusy(id, true);");
    expect(source).toContain("setTestError(id, null);");
    expect(source).toMatch(/finally \{[^}]*setTestBusy\(id, false\);[^}]*\}/);
    expect(rowActionsSource).toContain("options.setTestBusy(id, true);");
    expect(rowActionsSource).toContain("options.setTestError(id, null);");
    expect(rowActionsSource).toMatch(/finally \{[^}]*options\.setTestBusy\(id, false\);[^}]*\}/);
    // Errors render inside the owning connection's row, not one global toast.
    expect(source).toContain("<Show when={testError(id)}>");
    expect(source).toContain("testBusy={testBusy(id)}");
    expect(rowDetailsSource).toContain("busy={props.testBusy}");
  });

  test("the verified hint only follows the last-created connection", () => {
    // Testing some OTHER row must not corrupt lastCreatedReady() / the
    // install-return offer for a connection that was never verified.
    expect(rowActionsSource).toContain(
      "const isLastCreated = options.lastCreatedConnectionId() === id;",
    );
    expect(rowActionsSource).toContain(
      "if (isLastCreated) options.setLastCreatedVerifiedHint(false);",
    );
    expect(rowActionsSource).toContain(
      "if (isLastCreated) options.setLastCreatedVerifiedHint(true);",
    );
    // No unconditional hint writes remain inside executeConnectionTest.
    const runTestBody = rowActionsSource.slice(
      rowActionsSource.indexOf("export async function executeConnectionTest("),
      rowActionsSource.indexOf("export async function confirmAndRemoveConnection("),
    );
    expect(runTestBody).not.toMatch(/^\s*(?:options\.)?setLastCreatedVerifiedHint\(/m);
  });

  test("remove is busy per connection row, not for the whole list", () => {
    expect(source).toContain("const [removingId, setRemovingId]");
    expect(source).toContain("const [preparingRemoveId, setPreparingRemoveId]");
    expect(rowActionsSource).toContain("options.setRemovingId(connection.id);");
    expect(rowActionsSource).toMatch(/finally \{[^}]*options\.setRemovingId\(null\);[^}]*\}/);
    expect(rowDetailsSource).toContain(
      "busy={props.preparingRemoveId === id() || (props.removeBusy && props.removingId === id())}",
    );
    expect(rowDetailsSource).toContain(
      "disabled={props.removeBusy || props.preparingRemoveId !== null || props.reconnectingId === id()}",
    );
  });
});

describe("ConnectionsTab guided-first add flow", () => {
  test("personal Account connections need no workspace selector", () => {
    expect(source).toContain("readonly workspaceId?: string;");
    expect(formSource).toContain("readonly workspaceId?: string;");
    expect(source).toContain("const connectionListWorkspaceId = () => workspaceId() || currentWorkspaceId() || undefined;");
    expect(source).toContain("({ workspaceId: connectionListWorkspaceId() })");
    expect(source).toContain("listProviderConnections(scope.workspaceId,");
    expect(source).toContain("loadConnectionUsage(");
    expect(formSource).toContain("connection.scope !== \"operator\"");
    expect(source).toContain("connection.scope !== \"operator\"");
    expect(formSource).toContain("...(workspaceId() ? { workspaceId: workspaceId() } : {})");
  });

  test("installed recipes are the default surface; keys for an unlisted cloud are the other path", () => {
    expect(source).toContain("<ConnectionCreateForm");
    expect(formSource).toContain("providerSetupOptionsFromCredentialRecipes");
    expect(formSource).toContain("groupProviderSetupOptions");
    expect(formSource).toContain("setProvider(groups[0].id)");
    for (const current of [source, formSource]) {
      expect(current).not.toContain("PROVIDERS");
      expect(current).not.toContain("providerDescriptor");
      expect(current).not.toContain("tokenHelper");
      // The old inverted IA (BYOK-first with a preset-shortcut intro) is gone.
      expect(current).not.toContain("wc-preset-intro");
      expect(current).not.toContain('t("conn.presets.body")');
      expect(current).not.toContain('t("conn.byok.backToByok")');
    }
    // The entry for a cloud missing from the list.
    expect(formSource).toContain('const openByokEditor = (source = "")');
    expect(formSource).toContain("setGenericEnvProvider(source)");
    expect(formSource).toContain('t("conn.add.genericEnvOption")');
  });

  test("a cloud without a guided method is phrased as the behavior, not env vars", () => {
    for (const key of [
      "conn.genericEnv.providerPlaceholder",
      "conn.genericEnv.envNamePlaceholder",
      "conn.genericEnv.invalidName",
    ] as const) {
      expect(ja[key]).not.toContain("example");
      expect(ja[key]).not.toContain("EXAMPLE_");
      expect(en[key]).not.toContain("examplecorp");
      expect(en[key]).not.toContain("EXAMPLE_");
    }
    expect(ja["conn.genericEnv.envName"]).toBe("キーの名前");
    expect(ja["conn.add.genericEnvOption"]).not.toContain("詳細");
    // Without a key path the form says so instead of offering a dead form.
    expect(formSource).toContain("const genericEnvAvailable = () =>");
    expect(formSource).toContain('t("conn.byok.unavailable")');
    // Optional fields and setup steps are shown, not folded away.
    expect(formSource).not.toContain("<details");
  });

  test("the BYOK panel heading sits at h2 under the page h1", () => {
    expect(formSource).toContain('<h2 class="wc-byok-title">');
    expect(formSource).not.toContain("<h4");
    expect(source).not.toContain("<h4");
  });
});

describe("ConnectionsTab create-form wiring", () => {
  test("the tab shares one recipe read and owns post-create state", () => {
    expect(source).toContain("setupCatalog={credentialRecipes}");
    expect(source).toContain("initialProviderSource={props.initialProviderSource ?? initialHostSource()}");
    expect(source).toContain("if (!formRequested()) setInitialHostSource(connection().providerSource)");
    expect(source).toContain("onCreated={afterConnectionCreated}");
    expect(source).toContain("verifyConnection={verifyCreatedConnection}");
    // The first test still runs through the tab's per-connection runTest,
    // even when the form closed itself in onCreated; only unmount skips it.
    expect(source).toMatch(
      /const verifyCreatedConnection = async \(id: string\) => \{\s*if \(!disposed\) await runTest\(id\);\s*\};/,
    );
    // The form never gates the callbacks on its own open/mounted state.
    const saved = formSource.slice(
      formSource.indexOf("const connectionSaved = async"),
      formSource.indexOf("const connectOAuth = async"),
    );
    expect(saved).toContain("await props.onCreated(connection);");
    expect(saved).toContain("await props.verifyConnection(connection.id);");
    expect(saved).not.toContain("disposed");
  });

  test("typed-credential paths verify; the OAuth path arrives checked and ConnectionsTab only uses OAuth popup for in-place reconnect", () => {
    expect(formSource.match(/await connectionSaved\(connection, true(?:,[^)]*)?\);/g)).toHaveLength(2);
    expect(formSource).toMatch(/await connectionSaved\(connection, false, connection\.workspaceId(?:,[^)]*)?\);/u);
    expect(formSource).toContain("connectProviderWithPopup");
    // ConnectionsTab delegates creating new OAuth connections to ConnectionCreateForm,
    // and lazy row actions invoke reconnectProviderConnection (which passes
    // reconnectConnectionId to connectProviderWithPopup) for in-place reconnect.
    expect(rowActionsSource).toContain("oauthPopup.reconnectProviderConnection({");
    expect(source).not.toContain("connectProviderWithPopup(");
    const popupReconnectCalls = popupSource.match(/connectProviderWithPopup\([\s\S]*?\)/g) ?? [];
    expect(popupReconnectCalls.some((call) => call.includes("reconnectConnectionId: input.connection.id"))).toBe(true);
    expect(source).toContain("EXPIRING_SOON_WINDOW_MS");
    expect(rowDetailsSource).toContain('t("conn.reconnect.cta")');
  });

  test("disallowed providers show a clear policy notice instead of an empty create form", () => {
    expect(formSource).toContain("providerDisallowedByPolicy");
    expect(formSource).toContain('t("conn.policy.providerDisallowedTitle")');
  });

  test("the OAuth callback relay stays on the Connections route", () => {
    expect(source).toContain("takosumi.oauth.${flow}");
    expect(formSource).not.toContain("connection_flow");
  });
});

describe("接続 shows which apps use each connection", () => {
  test("usage reads wait for an opened disclosure or a removal confirmation", () => {
    expect(source).toContain("loadConnectionUsage(");
    expect(source).toContain('if (isOpen && !props.embedded) void loadUsage();');
    expect(rowActionsSource).toContain("await options.loadUsage(true);");
    expect(source).toContain("if (known.incomplete) return undefined;");
    expect(source).toContain("usageScope() === scope");
    expect(source).toContain("isCurrent,");
    expect(source).not.toContain("createResource(\n    () => {\n      if (props.embedded) return null;");
    expect(rowDetailsSource).toContain('t("conn.apps.label")');
    expect(rowDetailsSource).toContain('t("conn.apps.none")');
    expect(rowDetailsSource).toContain('t("conn.apps.unknown")');
    // Each app links to its page.
    expect(rowDetailsSource).toContain("href={appPageHref(app.capsuleId)}");
    // An incomplete read never claims "no app uses this".
    expect(source).toContain("fresh = false");
  });

  test("removal names the affected apps and what is kept", () => {
    expect(rowActionsSource).toContain('t("conn.remove.affectsApps", { apps: appNames(apps) })');
    expect(rowActionsSource).toContain('t("conn.remove.noApps")');
    expect(rowActionsSource).toContain('t("conn.remove.appsUnknown")');
    expect(rowActionsSource).toContain('t("conn.remove.keepsResources")');
    expect(ja["conn.remove.affectsApps"]).toContain("{apps}");
    // Operator-provided connections cannot be removed from here.
    expect(rowDetailsSource).toContain('props.connection.scope !== "operator"');
    // One primary action per card: test is the action, remove is quiet.
    expect(source).not.toContain('variant="danger"');
    expect(rowDetailsSource).not.toContain('variant="danger"');
    // OAuth revocation hint appears only for OAuth / Direct Login connections.
    expect(rowActionsSource).toContain('t("conn.remove.oauthRevokeNote")');
    expect(ja["conn.remove.keepsResources"]).not.toContain("OAuth");
    expect(en["conn.remove.keepsResources"]).not.toContain("OAuth");
  });

  test("native provider usage is loaded read-only and ConnectionsView places + Add in PageHeader actions", () => {
    const connectionsView = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../../../dashboard/src/views/workspace/ConnectionsView.tsx",
      ),
      "utf8",
    );
    expect(source).toContain("getConnectionUsage(");
    expect(source).toContain("MAX_AUTO_CONNECTION_USAGE_READS = 12");
    expect(rowDetailsSource).toContain("<ConnectionUsageBlock");
    expect(source).toContain("conn-summary-badges");
    expect(connectionsView).toContain("actions={");
    expect(connectionsView).toContain('t("conn.add.open")');
    expect(connectionsView).toContain("hideInlineAddButton");
  });

  test("failed provider usage reads can be retried from the open connection detail", () => {
    expect(rowDetailsSource).toContain('status: "loading" | "error"');
    expect(source).toContain('status: "error" },');
    expect(source).toContain("usageReadState={providerUsageReadState(connection())}");
    expect(rowDetailsSource).toContain("<Show when={props.usageReadState}>");
    expect(rowDetailsSource).toContain('role="alert"');
    expect(rowDetailsSource).toContain('onClick={(event) => props.onRefreshProviderUsage(props.connection, event.currentTarget)}');
    expect(rowDetailsSource).toContain('t("common.retry")');
    expect(rowDetailsSource).toContain('aria-disabled={readState().status === "loading"}');
    // Auto-read and disclosure-open reads share the same in-flight request;
    // a retry or successful same-revision recheck can refresh a failed read.
    expect(source).toContain('providerUsageReadState(connection)?.status === "loading"');
    expect(source).toContain('if (!retryButton && !force && fetchedUsageRevision.get(connection.id) === revision) return;');
    expect(source).toContain('providerUsageReadState(connection)?.status === "loading" && !force');
    expect(source).toContain('providerUsageRequestById.get(connection.id) === requestId');
    expect(source).toContain('current.id === connection.id && providerUsageRevision(current) === revision');
    // The retry button stays mounted and keeps its Retry label during loading;
    // the adjacent status span is the only loading message, preserving focus.
    const detailBody = rowDetailsSource.slice(
      rowDetailsSource.indexOf('<div class="conn-detail-body">'),
      rowDetailsSource.indexOf('<Show when={props.connection.scope === "operator"', rowDetailsSource.indexOf('<div class="conn-detail-body">')),
    );
    expect(detailBody).toContain('class="conn-usage-state"');
    expect(detailBody.match(/t\("conn\.usage\.loading"\)/gu)).toHaveLength(1);
    expect(detailBody).not.toContain('t("common.loading")');
    expect(detailBody).toContain('{t("conn.usage.retry")}');
  });

  test("provider usage is read at startup because closed rows show its inline summary", () => {
    expect(source).toContain('const eligible = rows.filter(');
    expect(source).toContain('refreshProviderUsageForConnection(row);');
    expect(source).toContain('providerUsageRevision(connection) !== checkedRevision');
    expect(source).toContain('if (usage?.status === "unsupported") return undefined');
    expect(source).toContain('connectionUsageInlineSummary(usage)');
    expect(source).toContain('providerUsageInlineSummary(connection())');
    expect(source).toContain('refreshProviderUsageForConnection(connection, undefined, true)');
    expect(rowActionsSource).toContain('options.refreshProviderUsage?.();');
    expect(jaConnectionUsage["conn.usage.inlineProviderUnreachable"]).toBe("利用量は確認できません");
    expect(enConnectionUsage["conn.usage.inlineProviderUnreachable"]).toBe("Usage read failed");
  });
});

describe("Wave 3 Connections, OAuth, Direct Login & CSS regressions", () => {
  const connectionsViewsCss = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../../../dashboard/src/styles/connections-views.css",
    ),
    "utf8",
  );
  const connectionUsageBlockCss = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../../../dashboard/src/views/workspace/connections/ConnectionUsageBlock.css",
    ),
    "utf8",
  );
  const connectionsViewSource = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../../../dashboard/src/views/workspace/ConnectionsView.tsx",
    ),
    "utf8",
  );

  test("credential-recipes load failure shows a retryable error toast instead of operator policy block", () => {
    expect(source).toContain("const [credentialRecipes, { refetch: refetchCredentialRecipes }] =");
    expect(source).toContain("onRetryCatalog={() => void refetchCredentialRecipes()}");
    expect(formSource).toContain("readonly onRetryCatalog?: () => void;");
    expect(formSource).toContain("void fallbackCatalog[1].refetch()");
    expect(formSource).toContain("!credentialRecipes.error");
    expect(formSource).toContain('data-testid="connection-catalog-error"');
    expect(formSource).toContain("busy={credentialRecipes.loading}");
    expect(formSource).toContain('t("conn.catalog.error")');
    expect(formSource).not.toContain("<details");
    const policyGuard = formSource.slice(
      formSource.indexOf("const providerDisallowedByPolicy = () =>"),
      formSource.indexOf("return (", formSource.indexOf("const providerDisallowedByPolicy = () =>")),
    );
    expect(policyGuard).toContain("!credentialRecipes.error");
  });

  test("OAuth errors localize typed popup errors and surface API errors, and fallback links detach popup watching", () => {
    expect(formSource).toContain("ProviderOAuthPopupError");
    expect(formSource).toContain("providerOAuthPopupErrorKey");
    expect(formSource).toContain("friendlyError(error, t).message");
    expect(formSource).not.toMatch(/\}\s*catch\s*\{\s*if \(!disposed && !controller\.signal\.aborted/u);
    expect(formSource).toContain("detachOAuthPopupWatch = controls.detachPopupWatch");
    expect(formSource).toContain("onClick={() => detachOAuthPopupWatch?.()}");
    expect(popupSource).toContain("ProviderOAuthPopupError");
    expect(popupSource).toContain("providerOAuthPopupErrorKey");
    expect(rowActionsSource).toContain("oauthPopup?.reconnectErrorKey(error)");
    expect(rowActionsSource).toContain("detachPopupWatch: controls.detachPopupWatch");
    expect(rowDetailsSource).toContain("onClick={() => pending().detachPopupWatch()}");
  });

  test("usage status unavailable offers Retry while preserving manageUrl/focus, and open rows >= 12 refresh on revision change", () => {
    expect(rowDetailsSource).toContain('status: "loading" | "error" | "unavailable"');
    expect(source).toContain('retryButton && prev[connection.id]?.status === "unavailable"');
    expect(source).toContain('summary.status !== "unavailable"');
    expect(rowDetailsSource).toContain('readState().status === "unavailable"');
    const watchUsageBody = source.slice(
      source.indexOf("const watchUsage ="),
      source.indexOf("const refreshConnections ="),
    );
    const openCheckIdx = watchUsageBody.indexOf("if (details.open)");
    const autoUsageIdx = watchUsageBody.indexOf("if (!autoUsageIds().has(id))");
    expect(openCheckIdx).toBeGreaterThan(0);
    expect(autoUsageIdx).toBeGreaterThan(openCheckIdx);
  });

  test("Takoform resume action is a validated external owner link with its destination named", () => {
    expect(usageBlockSource).toContain("safeTakoformResumeUrl(props.usage.resumeUrl)");
    expect(usageBlockSource).toContain('from "takosumi-contract"');
    expect(usageBlockSource).toContain('t("conn.usage.resumeApps", { host: resumeHost() ?? "" })');
    expect(usageBlockSource).toContain('target="_blank" rel="noreferrer noopener"');
    expect(usageBlockSource).toContain('props.usage.status !== "unsupported" || resumeHref()');
    expect(jaConnectionUsage["conn.usage.resumeApps"]).toBe("停止中のアプリを確認（{host}）");
    expect(enConnectionUsage["conn.usage.resumeApps"]).toBe("Review stopped apps on {host}");
  });

  test("sub-cent USD headroom is visibly marked below one cent in English and Japanese", () => {
    const previous = locale();
    const tinyBalance = {
      status: "available" as const,
      budgets: [{ asset: "USD", remaining: "0.004", limit: "10.00" }],
    };
    try {
      applyLocale("en", en, false);
      expect(connectionUsageInlineSummary(tinyBalance)).toContain("less than");
      expect(budgetHeadline({ asset: "USD", spent: "1.009", spentIsEstimate: true })).toBe("Estimated spend this month $1.009");
      applyLocale("ja", ja, false);
      expect(connectionUsageInlineSummary(tinyBalance)).toContain("未満");
    } finally {
      applyLocale(previous, previous === "ja" ? ja : en, false);
    }
  });

  test("expanded connection usage labels provider estimates and pending held capacity without calculating a balance", () => {
    expect(usageBlockSource).toContain("budget.spentIsEstimate === true");
    expect(usageBlockSource).toContain("budget.held !== undefined");
    expect(usageBlockSource).toContain('formatUsageAmount(budget.held, budget.asset)');
    expect(jaConnectionUsage["conn.usage.monthlyEstimatedSpend"]).toBe("今月の利用見込み {amount}");
    expect(enConnectionUsage["conn.usage.monthlyEstimatedSpend"]).toBe("Estimated spend this month {amount}");
    expect(jaConnectionUsage["conn.usage.pendingReservation"]).toContain("予約中");
    expect(jaConnectionUsage["conn.usage.pendingReservation"]).toContain("料金は利用後に確定します");
    expect(enConnectionUsage["conn.usage.pendingReservation"]).toContain("deducted from the available balance");
    expect(enConnectionUsage["conn.usage.pendingReservation"]).toContain("Charges depend on actual usage");
  });

  test("ConnectionsTab passes readable provider fallbacks to providerConnectionDisplayName everywhere", () => {
    expect(source).not.toContain("providerConnectionDisplayName(connection) ||");
    expect(source).not.toContain("providerConnectionDisplayName(connection()) ||");
    expect(source).toContain("providerConnectionDisplayName(connection, labels.provider)");
    expect(source).toContain("providerConnectionDisplayName(connection, providerLabel(connection))");
    expect(source).toContain("providerConnectionDisplayName(connection(), provider())");
  });

  test("removal confirmation guards re-entry, forwards AbortSignal, and restores focus on delete/cancel", () => {
    expect(rowDetailsSource).toContain("if (props.preparingRemoveId !== null || props.removeBusy) return;");
    expect(rowActionsSource).toContain("options.setPreparingRemoveId(connection.id);");
    expect(rowActionsSource).toContain("signal: options.signal,");
    expect(source).toContain("captureRemovalFocusRowId");
    expect(source).toContain("restoreFocusAfterRemoval");
    expect(source).toContain('".conn-details > summary"');
    expect(source).toContain('"[data-add-connection]"');
    expect(source).toContain("let reconnectTrigger: HTMLElement | null = null;");
    expect(source).toContain("trigger.focus({ preventScroll: true })");
    expect(rowActionsSource).toContain("trigger.focus({ preventScroll: true })");
    expect(formSource).toContain("let oauthTrigger: HTMLElement | null = null;");
    expect(formSource).toContain("const cancelOAuthFromForm = () =>");
    expect(formSource).toContain("onClick={cancelOAuthFromForm}");
  });

  test("Direct Login reconnect renders userCode/CTA, waits before polling, maps denied/expired, updates uninstall return, and provider switch clears stale errors", () => {
    expect(rowDetailsSource).toContain('data-testid="direct-login-user-code"');
    expect(rowDetailsSource).toContain('t("conn.directLogin.userCodeLabel")');
    expect(rowDetailsSource).toContain('t("conn.directLogin.openVerification")');
    expect(rowDetailsSource).toContain("href={pending().verificationUrl}");
    expect(rowDetailsSource).not.toContain("href={pending().started.verificationUrl}");
    expect(popupSource).toContain('return "conn.directLogin.denied";');
    expect(popupSource).toContain('return "conn.directLogin.expired";');
    expect(popupSource).toContain("const safeVerificationUrl = parseHttpsVerificationUrl(started.verificationUrl);");
    expect(popupSource).toContain("navigateDirectLoginPopup(popup, safeVerificationUrl);");
    expect(popupSource).toContain("let approved = false;");
    expect(popupSource).toContain("if (!approved) {");
    const reconnectDirectLoginLoop = popupSource.slice(
      popupSource.indexOf("export async function completeDirectLoginReconnect("),
      popupSource.indexOf("if (!approved)"),
    );
    const delayIdx = reconnectDirectLoginLoop.indexOf("await waitForDirectLoginPoll(");
    expect(formSource).toContain("await popupModule.waitForDirectLoginPoll(");
    for (const source of [formSource, reconnectDirectLoginLoop]) {
      expect(source).toContain("let retryAfterSeconds = started.retryAfterSeconds;");
      expect(source).toContain("retryAfterSeconds = polled.retryAfterSeconds;");
    }
    const pollIdx = reconnectDirectLoginLoop.indexOf("pollTakoformV1DirectLogin(");
    expect(delayIdx).toBeGreaterThan(0);
    expect(pollIdx).toBeGreaterThan(delayIdx);

    const runReconnectBody = rowActionsSource.slice(
      rowActionsSource.indexOf("export async function executeConnectionReconnect("),
    );
    expect(runReconnectBody).toContain("options.markReverifiedUninstallId(connection.id)");
    expect(source).toContain("setReverifiedUninstallConnectionIds((ids) => new Set(ids).add(connectionId))");
    expect(source).toContain("resolvedLastCreatedConnectionName()");

    expect(formSource).toContain("createFromRecipe.clearError()");
    expect(formSource).toContain("createGenericEnvProvider.clearError()");
  });

  test("connections-views.css prevents horizontal overflow at narrow/200% zoom widths, keeps 44px manage-link targets, and drops wave-c/account-views from /connections", () => {
    expect(connectionsViewSource).toContain('import "../../styles/connections-views.css";');
    expect(connectionsViewSource).not.toContain('import "../../styles/wave-c.css";');
    expect(connectionsViewSource).not.toContain('import "../../styles/account-views.css";');
    expect(source).toContain('import "../../../styles/connections-views.css";');
    expect(source).not.toContain('import "../../../styles/wave-c.css";');
    expect(source).toContain("batch(() => {");
    expect(rowDetailsCss).toMatch(/\.conn-detail-body[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\);/u);
    expect(connectionsViewsCss).not.toMatch(/\.conn-detail-body\s*\{/u);
    expect(connectionsViewsCss).not.toMatch(/\.conn-usage-block\s*\{/u);
    expect(connectionsViewsCss).not.toMatch(/\.conn-usage-meta\s*\{/u);
    expect(connectionUsageBlockCss).toMatch(/\.conn-usage-block\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/u);
    expect(connectionsViewsCss).toMatch(/\.conn-summary-badges\s*\{[^}]*flex:\s*0 1 auto;[^}]*justify-content:\s*flex-end;[^}]*min-width:\s*0;/u);
    expect(connectionsViewsCss).toMatch(/@media \(max-width:\s*720px\)\s*\{[^}]*\.conn-summary-badges > :is\(\.tg-badge, \.conn-usage-inline-pill\)\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/u);
    expect(connectionUsageBlockCss).toMatch(/\.conn-usage-meta a\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*min-height:\s*44px;[^}]*gap:\s*var\(--tg-s-1\);/u);
  });

  test("Wave 6B: ConnectionsTab uses shared-auth probe reuse on initial loads, force-retries catalog, and wires session-fenced SWR return cache", () => {
    expect(source).toContain("reuseRecentSharedAuthProbe: !refetching");
    expect(source).toContain("force: Boolean(refetching)");
    expect(source).toContain("reuseRecentSharedAuthProbe: !retryButton");
    expect(source).toContain("readConnectionsReturn(");
    expect(source).toContain("rememberConnectionsReturn(");
    expect(source).toContain("forgetConnectionsReturn()");

    const runTestBody = rowActionsSource.slice(
      rowActionsSource.indexOf("export async function executeConnectionTest("),
      rowActionsSource.indexOf("export async function confirmAndRemoveConnection("),
    );
    expect(runTestBody.indexOf("forgetConnectionsReturn();")).toBeLessThan(
      runTestBody.indexOf("await testConnection("),
    );
    expect(runTestBody).toMatch(/finally \{[^}]*forgetConnectionsReturn\(\);[^}]*options\.setTestBusy\(id, false\);/u);

    const removeBody = rowActionsSource.slice(
      rowActionsSource.indexOf("export async function confirmAndRemoveConnection("),
      rowActionsSource.indexOf("export async function executeConnectionReconnect("),
    );
    expect(removeBody.indexOf("forgetConnectionsReturn();")).toBeLessThan(
      removeBody.indexOf("await revokeConnection("),
    );
    expect(removeBody).toMatch(/finally \{[^}]*forgetConnectionsReturn\(\);[^}]*options\.setRemovingId\(null\);/u);

    const runReconnectBody = rowActionsSource.slice(
      rowActionsSource.indexOf("export async function executeConnectionReconnect("),
    );
    expect(runReconnectBody.indexOf("forgetConnectionsReturn();")).toBeLessThan(
      runReconnectBody.indexOf("try {"),
    );
    expect(runReconnectBody).toMatch(/finally \{\s*forgetConnectionsReturn\(\);/u);
  });

  test("Direct Login waits once per Host hint, then falls back and stops at expiry or cancellation", async () => {
    const realFetch = globalThis.fetch;
    const realTimeout = globalThis.setTimeout;
    const waits: number[] = [];
    const input = {
      connection: { id: "conn_wait", providerSource: "registry.opentofu.org/takos-inc/edge" },
      config: { presetId: "fixture" },
      signal: new AbortController().signal,
      isCurrent: () => true,
    };
    let polls = 0;
    let expiresAt = "2099-01-01T00:00:00Z";
    try {
      globalThis.setTimeout = ((cb: TimerHandler, ms?: number, ...args: unknown[]) => {
        waits.push(ms ?? 0);
        return realTimeout(cb, 0, ...args);
      }) as typeof setTimeout;
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        if (String(url).endsWith("/start")) return Response.json({
          state: "pending", verificationUrl: "https://host.example/verify", userCode: "CODE",
          expiresAt, retryAfterSeconds: 9, pollIntervalSeconds: 3,
        });
        polls++;
        if (polls === 1) return Response.json({ status: "pending", retryAfterSeconds: 44 });
        if (polls === 2) return Response.json({ status: "pending" });
        return Response.json({ status: "approved" });
      }) as typeof fetch;
      expect(await completeDirectLoginReconnect(input)).toBe(true);
      expect(waits).toEqual([9000, 44000, 3000]);
      expiresAt = new Date(Date.now() + 1500).toISOString();
      await expect(completeDirectLoginReconnect(input)).rejects.toMatchObject({ code: "expired" });
      expect(waits.at(-1)).toBeLessThanOrEqual(1500);
      expect(polls).toBe(3);
      const controller = new AbortController();
      const pending = waitForDirectLoginPoll(3, 60, Date.now() + 120_000, controller.signal);
      controller.abort();
      expect(await pending).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realTimeout;
    }
  });

  test("Wave 9A: Direct Login transient retry & signal forwarding, install-return fixes, reconnect fencing, form a11y/validation, and bundle trim", async () => {
    // 1. startTakoformV1DirectLogin forwards signal without leaking it into JSON body.
    const originalFetch = globalThis.fetch;
    let capturedSignal: AbortSignal | null | undefined;
    let capturedBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal;
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({
        state: "st_1",
        userCode: "CODE",
        verificationUrl: "https://host.example/approve",
        expiresAt: "2099-01-01T00:00:00.000Z",
        pollIntervalSeconds: 2,
      });
    }) as typeof fetch;
    try {
      const controller = new AbortController();
      await startTakoformV1DirectLogin({
        presetId: "fixture",
        provider: "registry.opentofu.org/takos-inc/edge",
        signal: controller.signal,
      });
      expect(capturedSignal).toBe(controller.signal);
      expect(capturedBody).toEqual({
        presetId: "fixture",
        provider: "registry.opentofu.org/takos-inc/edge",
      });
      expect("signal" in (capturedBody ?? {})).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 2. isTransientPollError is exported and classifies transient vs fatal errors.
    const liveSignal = new AbortController().signal;
    expect(isTransientPollError({ status: 503 }, liveSignal)).toBe(true);
    expect(isTransientPollError(new TypeError("Failed to fetch"), liveSignal)).toBe(true);
    expect(isTransientPollError({ status: 401 }, liveSignal)).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    expect(isTransientPollError({ status: 503 }, aborted.signal)).toBe(false);

    // 3. Direct Login loops retry transient poll failures and forward AbortSignal.
    expect(popupSource).toContain("isTransientPollError(pollError, input.signal)");
    expect(popupSource).toContain("signal: input.signal");
    expect(rowActionsSource).toContain("signal: controller.signal");
    expect(formSource).toContain("isTransientPollError(pollError, controller.signal)");
    expect(formSource).toContain("signal: controller.signal");

    // 4. Install-return UX: Return link stays rendered alongside Test, completed OAuth does not auto-open form,
    //    form closes on create, installReturn reacts to location.search, history.state is preserved, pending status uses neutral toast.
    expect(source).toContain("!hasOAuthConnectedReturn && (installReturn() || uninstallReturn)");
    expect(source).toContain("if (isCurrent()) closeCreateForm();");
    expect(source).toContain("mayHaveInstallReturnContext(search)");
    expect(source).toContain("currentInstallReturnContext(search, mod, owner)");
    expect(source).toContain("window.history.replaceState(\n        window.history.state,");
    expect(source).toContain('kind: connectionStatus === "pending" ? "pending" : "ok"');
    expect(source).toContain('<Match when={notice().kind === "pending"}>');

    // 5. Active reconnect fencing: uses currentConnectionOwner, aborts on scope change, blocks test & remove on reconnecting row.
    expect(source).toContain("const isCurrent = currentConnectionOwner();");
    expect(source).toContain("on(\n      connectionListScope,");
    expect(source).toContain("if (disposed || testBusy(id) || reconnectingId() === id ||");
    expect(rowDetailsSource).toContain("if (props.reconnectingId === id()) return;");
    expect(rowDetailsSource).toContain("disabled={props.reconnectingId === id()}");

    // 6. ConnectionCreateForm card-level focus, non-IME Escape, inline field errors, disabled inputs, removeEnvPair focus.
    expect(formSource).toContain("ref={cardContainerRef} onKeyDown={handleCardKeyDown}");
    expect(formSource).toContain('event.key === "Escape"');
    expect(formSource).toContain("!isImeComposing(event)");
    expect(formSource).toContain("error={recipeFieldErrors()[credentialFieldKey(field())]}");
    expect(formSource).toContain("error={genericProviderError()}");
    expect(formSource).toContain("error={envPairErrors()[index]}");
    expect(formSource).toContain("error={directLoginEndpointError()}");
    expect(formSource).toContain("disabled={createFromRecipe.busy()}");
    expect(formSource).toContain("disabled={createGenericEnvProvider.busy()}");
    expect(formSource).toContain("findFieldById(`connection-generic-env-name-${nextIndex}`)");

    // 7. Bundle leak trim on /connections: lazy uninstall-replacement-ready, connections.ts, and lazy connection-oauth-popup.
    expect(isUninstallReplacementReady).toBe(reExportedReplacementReady);
    expect(source).toMatch(/routeModule\(\s*\(\) => import\("\.\.\/\.\.\/\.\.\/lib\/uninstall-replacement-ready\.ts"\),?\s*\)/u);
    expect(source).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/uninstall-replacement-ready\.ts"/mu);
    expect(source).not.toContain('from "../../../lib/capsule-uninstall.ts"');
    expect(source).toContain('from "../../account/lib/recipe-presentation-text.ts"');
    expect(source).not.toContain('from "../../account/lib/connections.ts"');
    expect(source).not.toContain('from "../../account/lib/api.ts"');
    expect(rowActionsSource).toContain('routeModule(() => import("../../../lib/connection-oauth-popup.ts"))');
    expect(source).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/connection-oauth-popup\.ts"/mu);
    expect(formSource).toContain('from "../../account/lib/connections.ts"');
    expect(formSource).not.toContain('from "../../account/lib/api.ts"');
    expect(formSource).toContain('import("../../../lib/connection-oauth-popup.ts")');
    expect(formSource).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/connection-oauth-popup\.ts"/mu);
  });

  test("Wave 12B/14C/16B slims cold /connections with lazy ConnectionRowDetails, ConnectionUsageBlock, connection-usage/summary, and extracted Direct Login reconnect", async () => {
    // 1. Static imports stay slim on cold /connections: row details, row actions, inline summary, full block, usage fan-out, and direct login RPCs are all lazy.
    expect(source).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/connection-usage-summary\.ts"/mu);
    expect(source).toMatch(/routeModule\(\s*\(\) => import\("\.\.\/\.\.\/\.\.\/lib\/connection-usage-summary\.ts"\),?\s*\)/u);
    expect(source).not.toMatch(/^import\s+ConnectionUsageBlock/mu);
    expect(source).toMatch(/const ConnectionRowDetails = lazy\(\s*routeModule\(\(\) => import\("\.\.\/connections\/ConnectionRowDetails\.tsx"\)\),\s*\);/u);
    expect(source).toMatch(/const loadRowActions = routeModule\(\s*\(\) => import\("\.\.\/connections\/connection-row-actions\.ts"\),\s*\);/u);
    expect(rowDetailsSource).toMatch(/const ConnectionUsageBlock = lazy\(\s*routeModule\(\(\) => import\("\.\/ConnectionUsageBlock\.tsx"\)\),\s*\);/u);
    expect(source).toContain('const loadConnectionUsageModule = routeModule(() => import("../../../lib/connection-usage.ts"));');
    expect(source).not.toMatch(/^import\s+\{[^}]*\bloadConnectionUsage\b[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/connection-usage\.ts"/mu);
    expect(source).not.toContain("startTakoformV1DirectLogin");
    expect(source).not.toContain("pollTakoformV1DirectLogin");
    expect(source).toContain("<Show when={rowDetailsMounted()}>");
    expect(source).toContain("<RowDetailsLoadError error={error} retry={retry} />");
    expect(rowDetailsSource).toContain('props.usageSummary?.status !== "unsupported" || props.usageSummary.resumeUrl');
    expect(rowDetailsSource).toContain("<UsageBlockLoadError error={error} retry={retry} />");
    expect(rowDetailsSource).toContain("if (!unrequested && !staleAsset) throw props.error;");
    expect(source).toContain("onPointerEnter={preloadRowDetails}");
    expect(source).toContain("onFocus={preloadRowDetails}");
    expect(source).toContain("onTouchStart={preloadRowDetails}");

    // 2. connectionUsageInlineSummary is re-exported by ConnectionUsageBlock and formats budgets/quotas cleanly.
    expect(usageBlockSource).toContain('from "../../../lib/connection-usage-summary.ts"');
    expect(usageBlockSource).toContain("export { connectionUsageInlineSummary };");
    expect(connectionUsageInlineSummary(undefined)).toBeUndefined();
    expect(connectionUsageInlineSummary({ status: "unavailable" })).toBeUndefined();
    expect(connectionUsageInlineSummary({
      status: "available",
      quotas: [{ key: "req", used: 40, limit: 100, unit: "requests" }],
    })).toBe("40 / 100 requests");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "12.50", limit: "25.00" }],
    })).toContain("$12.50");
    const usdInline = connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "9.95453429", limit: "10.00" }],
    });
    expect(usdInline).toContain("9.95");
    expect(usdInline).not.toContain("9.95453429");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "0.004", limit: "10.00" }],
    })).toContain("0.01");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "9.00", limit: "10.00" }],
    })).toContain("9.00");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "9.00", limit: "10.00" }],
    })).not.toContain("9.01");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "9.0000001", limit: "10.00" }],
    })).toContain("9.00");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "0", limit: "10.00" }],
    })).toContain("0.00");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "0.0199", limit: "10.00" }],
    })).toContain("0.01");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "USD", remaining: "-9.95453429", limit: "10.00" }],
    })).toContain("9.95453429");
    expect(connectionUsageInlineSummary({
      status: "available",
      budgets: [{ asset: "EUR", remaining: "9.95453429", limit: "10.00" }],
    })).toContain("9.95453429");
    expect(budgetHeadline({ asset: "USD", remaining: "9.95453429", limit: "10.00" }))
      .toContain("9.95453429");
    expect(usageBlockSource).toContain("periodLabel(budget.periodStart, budget.periodEnd, true)");
    expect(usageBlockSource).toContain("const datesDiffer = () =>");
    expect(usageBlockSource).toContain("<Show when={dates() && datesDiffer()}>");
    expect(jaConnectionUsage["conn.usage.period"]).toContain("集計期間");
    expect(jaConnectionUsage["conn.usage.budgetPeriod"]).toContain("利用枠の期間");
    expect(jaConnectionUsage["conn.usage.lessThan"]).toBe("{amount} 未満");
    expect(enConnectionUsage["conn.usage.period"]).toContain("Reporting period");
    expect(enConnectionUsage["conn.usage.budgetPeriod"]).toContain("Allowance period");
    expect(enConnectionUsage["conn.usage.lessThan"]).toBe("less than {amount}");

    // 3. reconnectErrorKey maps both OAuth popup and Direct Login typed errors to localized keys.
    expect(reconnectErrorKey(new ProviderOAuthPopupError("cancelled"))).toBe("conn.oauth.cancelled");
    expect(reconnectErrorKey(new ProviderOAuthPopupError("failed"))).toBe("conn.oauth.failed");
    expect(reconnectErrorKey(new ProviderOAuthPopupError("timeout"))).toBe("conn.oauth.timeout");
    expect(reconnectErrorKey(new DirectLoginReconnectError("invalid_url"))).toBe("conn.oauth.failed");
    expect(reconnectErrorKey(new DirectLoginReconnectError("denied"))).toBe("conn.directLogin.denied");
    expect(reconnectErrorKey(new DirectLoginReconnectError("expired"))).toBe("conn.directLogin.expired");
    expect(reconnectErrorKey(new Error("other"))).toBeUndefined();

    // 4. completeDirectLoginReconnect enforces HTTPS URLs, retries bounded transient poll errors, fails closed on denied/expired/timeout, and honors isCurrent/AbortSignal.
    const realFetch = globalThis.fetch;
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((cb: TimerHandler, _ms?: number, ...args: unknown[]) => realTimeout(cb, 0, ...args)) as typeof setTimeout;
    const connection = { id: "conn_dl_1", providerSource: "registry.opentofu.org/takos-inc/edge" };
    try {
      // 4a. Rejects non-HTTPS verificationUrl before touching popup.
      let popupNavigated = false;
      globalThis.fetch = (async () => Response.json({
        state: "st_bad_url",
        verificationUrl: "javascript:alert(1)",
        expiresAt: "2099-01-01T00:00:00.000Z",
        pollIntervalSeconds: 2,
      })) as typeof fetch;
      const badUrlErr = await completeDirectLoginReconnect({
        connection,
        config: { presetId: "fixture" },
        signal: new AbortController().signal,
        isCurrent: () => true,
        popup: {
          closed: false,
          opener: {},
          location: { replace: () => { popupNavigated = true; } },
        } as unknown as Window,
      }).catch((err: unknown) => err);
      expect(badUrlErr).toBeInstanceOf(DirectLoginReconnectError);
      expect((badUrlErr as DirectLoginReconnectError).code).toBe("invalid_url");
      expect(popupNavigated).toBe(false);

      // 4b. Survives up to 4 transient poll errors then resolves approved; clears popup.opener and navigates to validated URL.
      let polls = 0;
      let navigatedTo = "";
      const link = {
        href: "", rel: "", referrerPolicy: "",
        click() { navigatedTo = this.href; },
      };
      const popup = {
        closed: false,
        opener: {},
        location: { href: "about:blank" },
        document: { createElement: () => link },
      };
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path.includes("/start")) {
          return Response.json({
            state: "st_transient",
            userCode: "ABCD-1234",
            verificationUrl: "https://edge.example.test/verify?code=ABCD-1234",
            expiresAt: "2099-01-01T00:00:00.000Z",
            pollIntervalSeconds: 2,
          });
        }
        polls += 1;
        if (polls <= 4) {
          return Response.json({ error: { code: "unavailable", message: "retry" } }, { status: 503 });
        }
        return Response.json({ status: "approved" });
      }) as typeof fetch;
      const ok = await completeDirectLoginReconnect({
        connection,
        config: { presetId: "fixture" },
        signal: new AbortController().signal,
        isCurrent: () => true,
        popup: popup as unknown as Window,
      });
      expect(ok).toBe(true);
      expect(polls).toBe(5);
      expect(popup.opener).toBeNull();
      expect(navigatedTo).toBe("https://edge.example.test/verify?code=ABCD-1234");
      expect(link.rel).toBe("noopener noreferrer");
      expect(link.referrerPolicy).toBe("no-referrer");

      // 4c. Bounded transient retries stop on the 5th consecutive failure and denied maps cleanly.
      let failPolls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path.includes("/start")) {
          return Response.json({
            state: "st_5fail",
            verificationUrl: "https://edge.example.test/verify",
            expiresAt: "2099-01-01T00:00:00.000Z",
            pollIntervalSeconds: 2,
          });
        }
        failPolls += 1;
        return Response.json({ error: { code: "unavailable", message: "down" } }, { status: 503 });
      }) as typeof fetch;
      const exhaustedErr = await completeDirectLoginReconnect({
        connection,
        config: { presetId: "fixture" },
        signal: new AbortController().signal,
        isCurrent: () => true,
      }).catch((err: unknown) => err);
      expect(failPolls).toBe(5);
      expect(exhaustedErr).toBeInstanceOf(Error);

      // 4d. Denied and stale isCurrent() fail closed / stop cleanly.
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path.includes("/start")) {
          return Response.json({
            state: "st_denied",
            verificationUrl: "https://edge.example.test/verify",
            expiresAt: "2099-01-01T00:00:00.000Z",
            pollIntervalSeconds: 2,
          });
        }
        return Response.json({ status: "denied" });
      }) as typeof fetch;
      const deniedErr = await completeDirectLoginReconnect({
        connection,
        config: { presetId: "fixture" },
        signal: new AbortController().signal,
        isCurrent: () => true,
      }).catch((err: unknown) => err);
      expect(deniedErr).toBeInstanceOf(DirectLoginReconnectError);
      expect((deniedErr as DirectLoginReconnectError).code).toBe("denied");

      let current = true;
      const staleResult = await completeDirectLoginReconnect({
        connection,
        config: { presetId: "fixture" },
        signal: new AbortController().signal,
        isCurrent: () => current,
        onStarted: () => { current = false; },
      });
      expect(staleResult).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realTimeout;
    }
  });
});
