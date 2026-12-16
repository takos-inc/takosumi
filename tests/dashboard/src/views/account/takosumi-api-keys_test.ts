import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  TAKOSUMI_ACCOUNTS_PAT_SCOPE_CATALOG_KIND,
  TAKOSUMI_ACCOUNTS_PAT_SCOPE_CATALOG_PATH,
  TAKOSUMI_ACCOUNTS_PAT_SCOPES,
  TAKOSUMI_ACCOUNTS_SELF_SERVICE_PAT_SCOPES,
} from "@takosjp/takosumi-accounts-contract";
import type { Resource } from "solid-js";
import {
  buildSelfServiceTakosumiApiKeyRequest,
  listTakosumiApiKeyScopeCatalog,
  normalizeTakosumiApiKeyScopeCatalog,
} from "../../../../../dashboard/src/views/account/lib/tokens.ts";
import { settledOrUndefined } from "../../../../../dashboard/src/lib/resource-read.ts";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";

const read = (relativePath: string) =>
  readFileSync(
    resolve(
      import.meta.dir,
      "../../../../../dashboard/src/views/account",
      relativePath,
    ),
    "utf8",
  );

const component = read("components/TakosumiApiKeysCard.tsx");
const accountView = read("AccountView.tsx");
const client = read("lib/tokens.ts");

const CATALOG = {
  kind: TAKOSUMI_ACCOUNTS_PAT_SCOPE_CATALOG_KIND,
  scopes: [
    {
      scope: "read",
      label: { ja: "読み取り", en: "Read" },
      description: {
        ja: "アカウント情報を読み取ります。",
        en: "Read account information.",
      },
      selfService: true,
      workspaceBinding: "optional",
    },
    {
      scope: "write",
      label: { ja: "変更", en: "Write" },
      description: {
        ja: "アカウント情報を変更します。",
        en: "Change account information.",
      },
      selfService: true,
      workspaceBinding: "optional",
    },
    {
      scope: "admin",
      label: { ja: "管理", en: "Admin" },
      description: {
        ja: "運用者向けの管理権限です。",
        en: "Operator-issued administrative access.",
      },
      selfService: false,
      workspaceBinding: "optional",
    },
    {
      scope: "resources:read",
      label: { ja: "リソースの読み取り", en: "Read resources" },
      description: {
        ja: "選択したワークスペースのリソースを読み取ります。",
        en: "Read resources in the selected workspace.",
      },
      selfService: true,
      workspaceBinding: "required",
    },
  ],
} as const;

describe("Takosumi API key management", () => {
  test("uses the canonical Accounts PAT contract and supports revoke", () => {
    expect(client).toContain("TAKOSUMI_ACCOUNTS_ACCOUNT_TOKENS_PATH");
    expect(client).toContain("TAKOSUMI_ACCOUNTS_PAT_SCOPE_CATALOG_PATH");
    expect(client).toContain("takosumiAccountsAccountTokenRevokePath");
    expect(client).toContain('method: "POST"');
    // Keep this negative assertion: the view must consume the canonical
    // Accounts contract instead of reintroducing a retired literal.
    expect(client).not.toContain('"/v1/account/tokens"');
    expect(TAKOSUMI_ACCOUNTS_PAT_SCOPE_CATALOG_PATH).toBe(
      "/api/v1/account/tokens/scopes",
    );
  });

  test("CLI・APIから使う: the list leads and the create form opens only on request", () => {
    expect(component).toContain("const [formOpen, setFormOpen] = createSignal(false);");
    expect(component).toContain("<Show when={formOpen()}>");
    expect(component).toContain("<Show when={!formOpen()}>");
    // CLI and API implementation details stay out of the route title.
    expect(ja["account.apiKeys.subtitle"]).toContain("--token");
    expect(en["account.apiKeys.subtitle"]).toContain("--token");
    expect(accountView).toContain('href: "/account/cli", labelKey: "account.section.cli"');
    expect(ja["account.section.cli"]).not.toContain("/api/v1");
    expect(en["account.section.cli"]).not.toContain("/api/v1");
    expect(ja["account.apiKeys.apiHelp"]).toContain("/api/v1");
    expect(component).toContain('t("account.apiKeys.apiHelp")');
    // Revoking states its consequence before it happens.
    expect(component).toContain('t("account.apiKeys.revokeConsequence")');
    // Do not introduce a horizontally scrolling table on a phone.
    expect(component).not.toContain("<DataTable");
    expect(component).toContain('<ul class="acct-list tg-settings-group">');
  });

  test("shows a new secret once and keeps list rows metadata-only", () => {
    expect(component).toContain("created()?.token");
    expect(component).toContain('t("account.apiKeys.createdHint")');
    expect(component).toContain("TakosumiAccountsPatMetadata");
    expect(component).toContain("key.prefix");
    expect(component).not.toContain("key.token");
  });

  test("uses least-privilege, catalog-approved personal scopes and expiry", () => {
    expect(TAKOSUMI_ACCOUNTS_PAT_SCOPES).toEqual([
      "read",
      "write",
      "admin",
      "resources:read",
      "ai.models.read",
      "ai.chat",
      "ai.embeddings",
    ]);
    expect(TAKOSUMI_ACCOUNTS_SELF_SERVICE_PAT_SCOPES).toEqual([
      "read",
      "write",
    ]);
    expect(component).toContain("listTakosumiApiKeyScopeCatalog");
    expect(component).toContain("selfService");
    expect(component).toContain("scope.selfService &&");
    expect(component).toContain('scope.workspaceBinding === "optional"');
    // Hosted-resource and AI keys stay out of the card until 9B.
    expect(component).toContain("CORE_ACCOUNT_KEY_SCOPES.has(scope.scope)");
    expect(component).not.toContain(
      "TAKOSUMI_ACCOUNTS_SELF_SERVICE_PAT_SCOPES",
    );
    expect(component).not.toContain('"resources:read"');
    expect(component).toContain("expires_at:");
    expect(component).not.toContain("props.workspaceId");
    expect(component).not.toContain("workspaceBinding === \"required\"");
    const createBody = component.slice(
      component.indexOf("const create = async"),
      component.indexOf("const revoke = async"),
    );
    expect(createBody).not.toContain("workspace_id");
  });

  test("never sends operator-issued admin scope through self-service", () => {
    expect(() =>
      buildSelfServiceTakosumiApiKeyRequest(
        {
          name: "Development CLI",
          scopes: ["read", "admin", "write"],
        },
        CATALOG.scopes,
      ),
    ).toThrow("not available for self-service");
  });

  test("accepts only catalog-advertised self-service scopes", () => {
    expect(
      buildSelfServiceTakosumiApiKeyRequest(
        {
          name: "Development CLI",
          scopes: ["read", "write"],
        },
        CATALOG.scopes,
      ),
    ).toEqual({
      name: "Development CLI",
      scopes: ["read", "write"],
    });
  });

  test("requires a workspace for every required-binding scope", () => {
    expect(() =>
      buildSelfServiceTakosumiApiKeyRequest(
        { name: "Inventory", scopes: ["resources:read"] },
        CATALOG.scopes,
      ),
    ).toThrow("requires a workspace binding");

    expect(
      buildSelfServiceTakosumiApiKeyRequest(
        {
          name: "Inventory",
          scopes: ["resources:read"],
          workspace_id: "ws_inventory",
        },
        CATALOG.scopes,
      ),
    ).toEqual({
      name: "Inventory",
      scopes: ["resources:read"],
      workspace_id: "ws_inventory",
    });
  });

  test("rejects empty and duplicate create scopes", () => {
    expect(() =>
      buildSelfServiceTakosumiApiKeyRequest(
        { name: "Empty", scopes: [] },
        CATALOG.scopes,
      ),
    ).toThrow("at least one scope");
    expect(() =>
      buildSelfServiceTakosumiApiKeyRequest(
        { name: "Duplicate", scopes: ["read", "read"] },
        CATALOG.scopes,
      ),
    ).toThrow("duplicate scope");
  });

  test("rejects malformed or unversioned scope catalogs", () => {
    expect(normalizeTakosumiApiKeyScopeCatalog(CATALOG)).toEqual(CATALOG);
    expect(() =>
      normalizeTakosumiApiKeyScopeCatalog({
        kind: "takosumi.account-pat-scope-catalog@old",
        scopes: CATALOG.scopes,
      }),
    ).toThrow("scope catalog");
    expect(() =>
      normalizeTakosumiApiKeyScopeCatalog({
        kind: TAKOSUMI_ACCOUNTS_PAT_SCOPE_CATALOG_KIND,
        scopes: ["read"],
      }),
    ).toThrow("scope catalog");
  });

  test("rejects catalog key drift and widened built-in authority", () => {
    expect(() =>
      normalizeTakosumiApiKeyScopeCatalog({ ...CATALOG, extra: true }),
    ).toThrow("scope catalog");
    expect(() =>
      normalizeTakosumiApiKeyScopeCatalog({
        ...CATALOG,
        scopes: [
          { ...CATALOG.scopes[0], extra: true },
          ...CATALOG.scopes.slice(1),
        ],
      }),
    ).toThrow("scope catalog");
    expect(() =>
      normalizeTakosumiApiKeyScopeCatalog({
        ...CATALOG,
        scopes: [
          {
            ...CATALOG.scopes[0],
            label: { ...CATALOG.scopes[0].label, extra: "unsafe" },
          },
          ...CATALOG.scopes.slice(1),
        ],
      }),
    ).toThrow("scope catalog");
    expect(() =>
      normalizeTakosumiApiKeyScopeCatalog({
        ...CATALOG,
        scopes: CATALOG.scopes.map((entry) =>
          entry.scope === "admin" ? { ...entry, selfService: true } : entry,
        ),
      }),
    ).toThrow("scope catalog");
    // Hosted-resource and AI scopes are Workspace-optional since 9.1;
    // both catalog generations validate.
    expect(
      normalizeTakosumiApiKeyScopeCatalog({
        ...CATALOG,
        scopes: CATALOG.scopes.map((entry) =>
          entry.scope === "resources:read"
            ? { ...entry, workspaceBinding: "optional" }
            : entry,
        ),
      }).scopes.find((entry) => entry.scope === "resources:read")?.workspaceBinding,
    ).toBe("optional");
    expect(() =>
      normalizeTakosumiApiKeyScopeCatalog({
        ...CATALOG,
        scopes: CATALOG.scopes.map((entry) =>
          entry.scope === "read"
            ? { ...entry, workspaceBinding: "required" }
            : entry,
        ),
      }),
    ).toThrow("scope catalog");
  });

  test("fails closed with a visible catalog retry", () => {
    expect(component).toContain("scopeCatalog.error");
    expect(component).toContain("refetchScopeCatalog");
    expect(component).toContain('t("account.apiKeys.scopeCatalog.retry")');
    expect(component).toContain('t("account.apiKeys.scopeCatalog.loadFailed")');
  });

  test("uses server-provided localized scope labels and descriptions", () => {
    expect(component).toContain("scope.label[locale()]");
    expect(component).toContain("scope.description[locale()]");
    expect(component).not.toContain("account.apiKeys.scopeCatalog.workspaceRequired");
    expect(component).not.toContain("account.apiKeys.restrictWorkspace");
    expect(component).toContain('t("account.apiKeys.scopeRestricted")');
  });

  test("explains why administrative access is unavailable", () => {
    expect(component).toContain('hint={t("account.apiKeys.scopesHint")}');
    expect(en["account.apiKeys.scopesHint"]).toContain(
      "cannot be created here",
    );
    expect(ja["account.apiKeys.scopesHint"]).toContain(
      "この画面からは作成できません",
    );
  });

  test("Wave 9A: uses non-suspending settledOrUndefined reads, aborts catalog fetches, guards rAF focus, and locks inputs while busy", async () => {
    // Behavioral test of settledOrUndefined: never reads .latest while pending/errored.
    let latestReads = 0;
    const makeResource = <T,>(state: {
      readonly state: Resource<T>["state"];
      readonly value?: T;
      readonly error?: unknown;
    }): Resource<T> =>
      Object.defineProperties(() => state.value as T, {
        state: { get: () => state.state },
        error: { get: () => state.error },
        loading: {
          get: () => state.state === "pending" || state.state === "refreshing",
        },
        latest: {
          get: () => {
            latestReads += 1;
            if (state.error !== undefined) throw state.error;
            return state.value as T;
          },
        },
      }) as unknown as Resource<T>;

    expect(settledOrUndefined(makeResource({ state: "pending" }))).toBeUndefined();
    expect(settledOrUndefined(makeResource({ state: "unresolved" }))).toBeUndefined();
    expect(
      settledOrUndefined(makeResource({ state: "errored", error: new Error("503") })),
    ).toBeUndefined();
    expect(
      settledOrUndefined(
        makeResource({ state: "refreshing", value: [1], error: new Error("503") }),
      ),
    ).toBeUndefined();
    expect(latestReads).toBe(0);
    expect(settledOrUndefined(makeResource({ state: "ready", value: [1, 2] }))).toEqual([1, 2]);
    expect(
      settledOrUndefined(makeResource({ state: "refreshing", value: [1, 2] })),
    ).toEqual([1, 2]);

    // listTakosumiApiKeyScopeCatalog forwards AbortSignal to fetch.
    const originalFetch = globalThis.fetch;
    let capturedSignal: AbortSignal | null | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal;
      return Response.json(CATALOG);
    }) as typeof fetch;
    try {
      const controller = new AbortController();
      const loaded = await listTakosumiApiKeyScopeCatalog(controller.signal);
      expect(capturedSignal).toBe(controller.signal);
      expect(loaded.scopes.length).toBe(CATALOG.scopes.length);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(component).toContain("settledOrUndefined(scopeCatalog)");
    expect(component).toContain("settledOrUndefined(keys)");
    expect(component).not.toContain("keys.latest");
    expect(component).not.toContain("scopeCatalog.latest");
    expect(component).toContain("listTakosumiApiKeyScopeCatalog(requests.signal)");
    expect(component).toContain("if (requests.signal.aborted || !sessionIsCurrent() || !sectionRef?.isConnected) return;");
    expect(component).toMatch(/class="wc-api-key-scope-field"\s+required/u);
    expect(component).toContain("setError(undefined);\n    setFormOpen(true);");
    expect(component).toContain("setError(undefined);\n    setFormOpen(false);");
    expect(component).toContain("ref={formRef}");
    expect(component).toContain("queueMicrotask(");
    expect(component).toContain(
      "if (requests.signal.aborted || !formOpen() || formRef?.contains(document.activeElement)) return;",
    );
  });
});
