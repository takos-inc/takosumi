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
    expect(source).toMatch(/finally \{\s*setTestBusy\(id, false\);\s*\}/);
    // Errors render inside the owning connection's row, not one global toast.
    expect(source).toContain("<Show when={testError(id)}>");
    expect(source).toContain("busy={testBusy(id)}");
  });

  test("the verified hint only follows the last-created connection", () => {
    // Testing some OTHER row must not corrupt lastCreatedReady() / the
    // install-return offer for a connection that was never verified.
    expect(source).toContain(
      "const isLastCreated = lastCreatedConnectionId() === id;",
    );
    expect(source).toContain(
      "if (isLastCreated) setLastCreatedVerifiedHint(false);",
    );
    expect(source).toContain(
      "if (isLastCreated) setLastCreatedVerifiedHint(true);",
    );
    // No unconditional hint writes remain inside runTest.
    const runTestBody = source.slice(
      source.indexOf("const runTest = async"),
      source.indexOf("const remove = createAction"),
    );
    expect(runTestBody).not.toMatch(/^\s*setLastCreatedVerifiedHint\(/m);
  });

  test("remove is busy per connection row, not for the whole list", () => {
    expect(source).toContain("const [removingId, setRemovingId]");
    expect(source).toContain("setRemovingId(id);");
    expect(source).toMatch(/finally \{\s*setRemovingId\(null\);\s*\}/);
    expect(source).toContain(
      "busy={remove.busy() && removingId() === id}",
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
    expect(formSource).toContain("const openByokEditor = ()");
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
    expect(source).toContain("initialProviderSource={props.initialProviderSource}");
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
    expect(formSource.match(/await connectionSaved\(connection, true\);/g)).toHaveLength(2);
    expect(formSource).toContain("await connectionSaved(connection, false, connection.workspaceId);");
    expect(formSource).toContain("connectProviderWithPopup");
    // ConnectionsTab delegates creating new OAuth connections to ConnectionCreateForm,
    // and invokes connectProviderWithPopup only with reconnectConnectionId for in-place reconnect.
    const tabOAuthCalls = source.match(/connectProviderWithPopup\([\s\S]*?\)/g) ?? [];
    expect(tabOAuthCalls).toHaveLength(1);
    expect(tabOAuthCalls[0]).toContain("reconnectConnectionId: connection.id");
    expect(source).toContain("EXPIRING_SOON_WINDOW_MS");
    expect(source).toContain('t("conn.reconnect.cta")');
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
    expect(source).toContain('if (event.currentTarget.open && !props.embedded) void loadUsage();');
    expect(source).toContain("await loadUsage(true);");
    expect(source).toContain("if (known.incomplete) return undefined;");
    expect(source).toContain("usageScope() === scope");
    expect(source).toContain("isCurrent,");
    expect(source).not.toContain("createResource(\n    () => {\n      if (props.embedded) return null;");
    expect(source).toContain('t("conn.apps.label")');
    expect(source).toContain('t("conn.apps.none")');
    expect(source).toContain('t("conn.apps.unknown")');
    // Each app links to its page.
    expect(source).toContain("href={appPageHref(app.capsuleId)}");
    // An incomplete read never claims "no app uses this".
    expect(source).toContain("fresh = false");
  });

  test("removal names the affected apps and what is kept", () => {
    expect(source).toContain('t("conn.remove.affectsApps", { apps: appNames(apps) })');
    expect(source).toContain('t("conn.remove.noApps")');
    expect(source).toContain('t("conn.remove.appsUnknown")');
    expect(source).toContain('t("conn.remove.keepsResources")');
    expect(ja["conn.remove.affectsApps"]).toContain("{apps}");
    // Operator-provided connections cannot be removed from here.
    expect(source).toContain('connection.scope !== "operator"');
    // One primary action per card: test is the action, remove is quiet.
    expect(source).not.toContain('variant="danger"');
    // OAuth revocation hint appears only for OAuth / Direct Login connections.
    expect(source).toContain('t("conn.remove.oauthRevokeNote")');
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
    expect(source).toContain("<ConnectionUsageBlock");
    expect(source).toContain("conn-summary-badges");
    expect(connectionsView).toContain("actions={");
    expect(connectionsView).toContain('t("conn.add.open")');
    expect(connectionsView).toContain("hideInlineAddButton");
  });

  test("failed provider usage reads can be retried from the open connection detail", () => {
    expect(source).toContain('status: "loading" | "error"');
    expect(source).toContain('status: "error" },');
    expect(source).toContain('<Show when={providerUsageReadState(connection())}>');
    expect(source).toContain('role="alert"');
    expect(source).toContain('onClick={(event) => refreshProviderUsageForConnection(connection(), event.currentTarget)}');
    expect(source).toContain('t("common.retry")');
    expect(source).toContain('aria-disabled={readState().status === "loading"}');
    // Auto-read and disclosure-open reads share the same in-flight request;
    // only the explicit retry bypasses the per-revision attempt cache.
    expect(source).toContain('providerUsageReadState(connection)?.status === "loading"');
    expect(source).toContain('if (!retryButton && fetchedUsageRevision.get(connection.id) === revision) return;');
    expect(source).toContain('providerUsageRequestById.get(connection.id) === requestId');
    expect(source).toContain('current.id === connection.id && providerUsageRevision(current) === revision');
    // The retry button stays mounted and keeps its Retry label during loading;
    // the adjacent status span is the only loading message, preserving focus.
    const detailBody = source.slice(
      source.indexOf('<div class="conn-detail-body">'),
      source.indexOf('<Show when={connection().scope === "operator"', source.indexOf('<div class="conn-detail-body">')),
    );
    expect(detailBody).toContain('class="conn-usage-state"');
    expect(detailBody.match(/t\("conn\.usage\.loading"\)/gu)).toHaveLength(1);
    expect(detailBody).not.toContain('t("common.loading")');
    expect(detailBody).toContain('{t("conn.usage.retry")}');
  });

  test("provider usage is read at startup because closed rows show its inline summary", () => {
    expect(source).toContain('const eligible = rows.filter(');
    expect(source).toContain('refreshProviderUsageForConnection(row);');
    expect(source).toContain('connectionUsageInlineSummary(providerUsageById()[id])');
  });
});
