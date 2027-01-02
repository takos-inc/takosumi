import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { billingContributionHref, isHostedBillingLink } from "../../../../../../dashboard/src/lib/hosted-billing-link.ts";
import { appNamesByHostname, localizedServiceNames } from "../../../../../../dashboard/src/lib/service-names.ts";
import {
  ControlApiError,
  ControlReadTransportError,
  type ProviderConnection,
  type UsageEvent,
} from "../../../../../../dashboard/src/lib/control-api.ts";
import { readableProviderSourceLabel } from "../../../../../../dashboard/src/lib/provider-labels.ts";
import { SharedAuthSessionPreflightError } from "../../../../../../dashboard/src/lib/shared-auth-session-preflight.ts";
import { formatBillingNumber } from "../../../../../../dashboard/src/lib/billing-format.ts";
import { setLocale, locale } from "../../../../../../dashboard/src/i18n/index.ts";
import { quotaBalance, remainingRuns, runQuotaDurationLabel } from "../../../../../../dashboard/src/views/account/lib/run-quota.ts";
import { groupLoadedUsage, rollingSlotTime, usageDateRange, usageEstimate } from "../../../../../../dashboard/src/views/workspace/tabs/usage-summary.ts";
import { en } from "../../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../../dashboard/src/i18n/ja.ts";

const source = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/tabs/BillingTab.tsx",
  ),
  "utf8",
);
const cloudUsageSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../../dashboard/src/views/workspace/tabs/BillingCloudUsageSection.tsx",
  ),
  "utf8",
);

test("BillingTab is provider-neutral and keeps usage/showback visible", () => {
  expect(source).toContain("readonly workspaceId?: string");
  expect(source).toContain("getWorkspaceBilling");
  expect(source).toContain("listWorkspaceUsagePage");
  expect(source).toContain("listPersonalUsagePage(undefined, options)");
  expect(source).toContain('"workspace.billing"');
  expect(source).toContain("loadPlatformContributions");
  expect(source).toContain('"native"');
  expect(source).toContain("CommercialBillingPanel");
  expect(source).toContain(
    'hasPlatformExtensionCapability("billing.commercial.v1")',
  );
  expect(source).toContain('"inline-frame"');
  expect(source).toContain("InlinePlatformContribution");
  expect(source).toContain('"takosumi.platform-contribution-resize@v1"');
  expect(source).toContain('rel="external"');
  expect(source).not.toContain("Stripe");
  expect(source).not.toContain("checkout");
  expect(source).not.toContain("portal");
  expect(source).not.toContain("invoice");
  expect(source).not.toContain("hasCommercialBillingCapability");
  expect(source).toContain("props.workspaceId && current() && !commercialBillingEnabled()");
  expect(source).toContain('<Show when={workspace()} keyed>');
});

test("Hosted Account links resolve both exact routes and only the legacy view receives lang", () => {
  const legacy = {
    id: "hosted-workspace-billing", slot: "workspace.billing",
    href: "/api/v1/billing", presentation: "link", label: "使用量と課金",
  } as const;
  const account = { ...legacy, href: "/api/v1/billing/account" } as const;
  expect(isHostedBillingLink(legacy)).toBe(true);
  expect(isHostedBillingLink(account)).toBe(true);
  for (const lang of ["ja", "en"]) {
    expect(billingContributionHref(legacy, "ws:mine", false, lang))
      .toBe(`/api/v1/billing?workspaceId=ws%3Amine&lang=${lang}`);
    expect(billingContributionHref(account, "ws:mine", false, lang))
      .toBe("/api/v1/billing/account?workspaceId=ws%3Amine");
  }
  for (const changed of [
    { id: "another" }, { slot: "navigation" }, { presentation: "inline-frame" },
    { href: "/api/v1/billing/account/" }, { href: "/api/v1/billing/account?workspaceId=other" },
    { href: "/api/v1/billing/subscription" },
  ] as const) expect(isHostedBillingLink({ ...account, ...changed })).toBe(false);
});

test("account Hosted billing fails closed without a canonical owned personal Workspace", () => {
  expect(source).toContain(
    'const hostedBillingEnabled = () => !props.workspaceId &&\n' +
      '    isKnownSharedAuthRoutePresent() && billingContributions().some(isHostedBillingLink);',
  );
  expect(source).toContain("if (!session) return undefined;");
  expect(source).toContain(
    'workspace.type === "personal" && workspace.ownerUserId === session.subject && !workspace.archivedAt',
  );
  expect(source).toContain('<Show when={workspace()} keyed>');
});

test("BillingTab shows usage directly, as cards, with paging", () => {
  // This section exists to show use: it reads on open instead of hiding the
  // list behind a disclosure.
  expect(source).toContain("USAGE_PAGE_SIZE = 25");
  expect(source).toContain('void loadUsage("history")');
  expect(source).not.toContain("<details");
  expect(source).not.toContain("<DataTable");
  expect(cloudUsageSource).toContain('class="acct-row tg-card"');
  expect(source).toContain("usageCursor");
  expect(source).toContain('loadUsage("more")');
  // Usage rows name the app, falling back for removed apps.
  expect(source).toContain("createServiceNames(() => props.workspaceId, locale)");
  expect(source).toContain('t("billing.usage.removedApp")');
});

test("BillingTab distinguishes unpriced usage from a rated zero with calm copy", () => {
  expect(source).toContain('event.ratingStatus === "rated"');
  expect(source).toContain('t("billing.usage.amountUnknown")');
  expect(ja["billing.usage.amountUnknown"]).toBe("未計算");
  expect(en["billing.usage.amountUnknown"]).toBe("Not priced");
});

test("BillingTab surfaces provider-neutral connected cloud usage alongside Takosumi run quota", () => {
  expect(source).toContain('routeModule(() => import("./BillingCloudUsageSection.tsx"))');
  expect(source).toContain("<BillingCloudUsageSection");
  expect(cloudUsageSource).toContain("getConnectionUsage");
  expect(cloudUsageSource).toContain("listProviderConnections");
  expect(cloudUsageSource).toContain('data-testid="provider-usage-section"');
  expect(cloudUsageSource).toContain("<ConnectionUsageBlock");
  expect(source).not.toMatch(/takoform|takoserver|cloudflare/iu);
  expect(cloudUsageSource).not.toMatch(/takoform|takoserver|cloudflare/iu);
});

test("billing copy is plain: no showback, recording mode or provider-neutral jargon", () => {
  for (const [key, value] of Object.entries(ja)) {
    if (!key.startsWith("billing.") || key.startsWith("billing.commercial.")) continue;
    expect({ key, value }).not.toEqual(
      expect.objectContaining({ value: expect.stringMatching(/ショーバック|記録モード|プロバイダー非依存|ワークスペース/u) }),
    );
  }
  for (const [key, value] of Object.entries(en)) {
    if (!key.startsWith("billing.") || key.startsWith("billing.commercial.")) continue;
    expect({ key, value }).not.toEqual(
      expect.objectContaining({ value: expect.stringMatching(/showback|provider-neutral/iu) }),
    );
  }
  // Members and viewers learn who can see charges instead of an error.
  expect(source).toContain('t("billing.ownersOnly")');
});

test("quota bars show headroom for the server's rolling windows and never a negative allowance", () => {
  expect(quotaBalance(3, 12)).toEqual({ remaining: 9, usedPercent: 25 });
  expect(quotaBalance(0, 5)).toEqual({ remaining: 5, usedPercent: 0 });
  expect(quotaBalance(10, 10)).toEqual({ remaining: 0, usedPercent: 100 });
  expect(quotaBalance(15, 10)).toEqual({ remaining: 0, usedPercent: 100 });
  for (const input of [-1, 1.2, NaN, Infinity]) {
    expect(quotaBalance(2, input)).toBeUndefined();
    expect(quotaBalance(input, 5)).toBeUndefined();
  }
  expect(quotaBalance(0, 0)).toBeUndefined();
});

test("run headroom is bounded by the tightest rolling window and needs valid limits", () => {
  const period = (used: number, limit: number) => ({ balance: quotaBalance(used, limit) });
  expect(remainingRuns([])).toBeUndefined();
  expect(remainingRuns([period(3, 12)])).toBe(9);
  expect(remainingRuns([period(3, 12), period(14, 140)])).toBe(9);
  expect(remainingRuns([period(3, 12), period(138, 140)])).toBe(2);
  expect(remainingRuns([period(3, 12), period(141, 140)])).toBe(0);
  expect(remainingRuns([period(12, 12), period(11, 140)])).toBe(0);
  expect(remainingRuns([period(0, 0), period(11, 140)])).toBeUndefined();
  expect(remainingRuns([period(0, 12), period(1.5, 140)])).toBeUndefined();
});

test("the usage page accepts only complete minute estimates from the server", () => {
  const iso = "2026-12-20T16:11:00.000Z";
  expect(rollingSlotTime(iso)).toBe(Date.parse(iso));
  for (const raw of [undefined, null, 0, "", "12:30", "2026-02-31T16:11:00.000Z", "2026-12-20T16:11:55.000Z"]) {
    expect(rollingSlotTime(raw)).toBeUndefined();
  }
});

test("the dates shown for a subtotal use the two local days and include the year when needed", () => {
  const row = (stamp: string) => ({ createdAt: stamp });
  const now = new Date(2026, 11, 14, 10);
  const newest = new Date(2026, 11, 14, 11);
  const earlier = new Date(2026, 11, 2, 10);
  const oldYear = new Date(2025, 11, 31, 23, 59);
  const make = (...times: Date[]) => times.map(date => row(date.toISOString()));
  expect(usageDateRange([], "ja-JP", now)).toBeUndefined();
  expect(usageDateRange([row("not a date")], "ja-JP", now)).toBeUndefined();
  expect(usageDateRange(make(earlier, newest), "ja-JP", now)).toBeUndefined();
  for (const locale of ["ja-JP", "en-US"]) {
    const month = locale === "ja-JP" ? "numeric" : "short";
    const short = new Intl.DateTimeFormat(locale, { month, day: "numeric" });
    expect(usageDateRange(make(newest, earlier), locale, now)).toBe(short.formatRange(earlier, newest));
    expect(usageDateRange(make(newest, now), locale, now)).toBe(short.format(newest));
    const across = usageDateRange(make(newest, oldYear), locale, now);
    expect(across).toContain("2025");
    expect(across).toContain("2026");
  }
});

test("a small nonzero quantity is never displayed as zero", () => {
  expect(formatBillingNumber(0.0003)).toBe("0.0003");
  expect(formatBillingNumber(0.0000001)).toBe("0.0000001");
  expect(formatBillingNumber(0)).toBe("0");
  expect(formatBillingNumber(0.1 + 0.2)).toBe("0.3");
});

test("the per-run cap keeps seconds for non-minute limits", () => {
  const label = (maxDurationMs: number) => runQuotaDurationLabel({ usedToday: 1, usedMonth: 2, active: 0, maxDurationMs });
  const initial = locale();
  try {
    setLocale("ja");
    expect(label(28_500)).toBe("28.5 秒");
    expect(label(90_000)).toBe("1 分 30 秒");
    expect(label(60_000)).toBe("1 分");
    expect(label(0)).toBeUndefined();
    expect(label(NaN)).toBeUndefined();
    setLocale("en");
    expect(label(1_250)).toBe("1.25 sec");
    expect(label(75_000)).toBe("1 min 15 sec");
  } finally {
    setLocale(initial);
  }
});

test("application groups keep events, separate units and never turn quantities into prices", () => {
  const event = (id: string, capsuleId: string | undefined, kind: string, quantity: number): UsageEvent => ({
    id, workspaceId: "workspace", capsuleId, kind, quantity, ratingStatus: "unrated", usdMicros: 0,
    source: "fixture", idempotencyKey: id, createdAt: "2026-12-10T00:00:00Z",
  });
  const first = event("a", "one", "runner_minute", 0.5);
  const second = event("b", "one", "operation", 0);
  const other = event("c", "two", "operation", 42);
  const unlabeled = event("d", undefined, "storage", 124);
  const extra = event("e", "one", "runner_minute", 2);
  const custom = event("f", "one", "custom-unit", 1_000);
  const rows = [first, second, other, unlabeled, extra, custom];
  const groups = groupLoadedUsage(rows);
  expect([...groups.keys()]).toEqual(["one", "two", ""]);
  expect(groups.get("one")).toEqual({ events: [first, second, extra, custom], minutes: 2.5, operations: 0 });
  expect(groups.get("two")).toEqual({ events: [other], operations: 42 });
  expect(groups.get("")).toEqual({ events: [unlabeled] });
  expect(groupLoadedUsage([]).size).toBe(0);
  expect(usageEstimate(rows)).toBeUndefined();
  const zero = { ...first, ratingStatus: "rated" as const };
  expect(usageEstimate([zero, other])).toEqual({ micros: 0, priced: 1 });
  expect(usageEstimate([first, { ...zero, usdMicros: 12_000 }, { ...zero, id: "g", usdMicros: 1 }]))
    .toEqual({ micros: 12_001, priced: 2 });
  expect(usageEstimate([{ ...zero, usdMicros: -1 }])).toBeUndefined();
  expect(usageEstimate([{ ...zero, usdMicros: Number.MAX_SAFE_INTEGER }, { ...zero, usdMicros: 1 }])).toBeUndefined();
});

test("two installations with the same title stay recognizable without exposing generated identifiers", () => {
  const title = { ja: "朝のノート", en: "Notes" };
  const first = { id: "cap_first", name: "personal", displayName: title };
  const second = { id: "cap_second", name: "team", displayName: { ...title, en: "Team notes" } };
  const labels = localizedServiceNames([first, second], "ja");
  expect(labels.get(first.id)).toBe("朝のノート · personal");
  expect(labels.get(second.id)).toBe("朝のノート · team");
  expect(localizedServiceNames([first, second], "en").get(second.id)).toBe("Team notes");
  const auto = [
    { ...first, name: "app-abcddcba-1122-4abc-8abc-1234ccddffee" },
    { ...second, name: "app-abcddeed11228abc8abc1234ccddffee" },
  ];
  const names = localizedServiceNames(auto, "ja");
  expect(names.get(first.id)).toBe("朝のノート (1)");
  expect(names.get(second.id)).toBe("朝のノート (2)");
  expect(localizedServiceNames([...auto].reverse(), "ja")).toEqual(names);
  expect(localizedServiceNames([
    { id: first.id, displayName: title }, { id: second.id, displayName: title },
  ], "ja")).toEqual(names);
  expect(localizedServiceNames([{ id: "cap_removed", name: "cap_removed" }], "ja").size).toBe(0);
  const fallback = localizedServiceNames([
    { ...first, displayName: first.id },
    { ...second, displayName: { ja: auto[1]!.name } },
  ], "ja");
  expect(fallback.get(first.id)).toBe("personal");
  expect(fallback.get(second.id)).toBe("team");
});

test("an app name is found by the address of each screen", () => {
  const app = (capsuleId: string, name: string, ...urls: string[]) => ({
    capsuleId, name, displayName: { ja: "ノート", en: "Notes" }, role: "owner", ownerDisplayName: "", state: "installed",
    primaryAction: "open", screens: urls.map((url, index) => ({ interfaceId: `if_${index}`, name, url })),
  } as const);
  const apps = [
    app("cap_one", "personal", "https://one.example/start", "https://admin.one.example/", "not a url"),
    app("cap_two", "team", "https://two.example/"),
    { ...app("cap_bare", "cap_bare", "https://bare.example/"), displayName: undefined },
    { ...app("cap_old", "old"), screens: undefined },
  ];
  expect([...appNamesByHostname(apps, "ja")]).toEqual([
    ["one.example", "ノート · personal"], ["admin.one.example", "ノート · personal"], ["two.example", "ノート · team"],
  ]);
});

test("BillingTab preserves loaded usage pages on transient 503 preflight failures during load-more", () => {
  expect(source).toContain("if (append && temporaryDetailFailure(error))");
  expect(source).not.toContain("if (append && temporaryReadFailure(error))");

  const tempReadStart = source.indexOf("function temporaryReadFailure(");
  const tempReadEnd = source.indexOf("\n// The clock", tempReadStart);
  const tempDetailStart = source.indexOf("  const temporaryDetailFailure =");
  const tempDetailEnd = source.indexOf("\n  const nameScope =", tempDetailStart);
  expect(tempReadStart).toBeGreaterThan(0);
  expect(tempDetailStart).toBeGreaterThan(0);

  const transpiled = new Bun.Transpiler({
    loader: "ts",
    target: "bun",
  }).transformSync(
    `${source.slice(tempReadStart, tempReadEnd)}\n${source.slice(tempDetailStart, tempDetailEnd)}`,
  );
  const temporaryDetailFailure = new Function(
    "ControlReadTransportError",
    "ControlApiError",
    "SharedAuthSessionPreflightError",
    `${transpiled}; return temporaryDetailFailure;`,
  )(
    ControlReadTransportError,
    ControlApiError,
    SharedAuthSessionPreflightError,
  ) as (error: unknown) => boolean;

  expect(
    temporaryDetailFailure(
      new SharedAuthSessionPreflightError(
        503,
        "Service Unavailable",
        new Headers(),
        undefined,
        "Hosted session probe failed (503).",
      ),
    ),
  ).toBe(true);
  expect(temporaryDetailFailure(new TypeError("Failed to fetch"))).toBe(true);
  expect(temporaryDetailFailure(new ControlReadTransportError("offline"))).toBe(
    true,
  );
  expect(temporaryDetailFailure(new ControlApiError(503, undefined, "503"))).toBe(
    true,
  );
  expect(
    temporaryDetailFailure(
      new SharedAuthSessionPreflightError(
        401,
        "Unauthorized",
        new Headers(),
        undefined,
        "Unauthorized",
      ),
    ),
  ).toBe(false);
  expect(
    temporaryDetailFailure(new ControlApiError(403, "forbidden", "Forbidden")),
  ).toBe(false);
});

test("BillingTab offers Retry recovery when billingWorkspace resolution fails", () => {
  expect(source).toContain(
    "const [billingWorkspace, { refetch: refetchBillingWorkspace }] = createResource(",
  );
  expect(source).toContain("refetching ? { force: true } : undefined");
  const errorBlockStart = source.indexOf("<Show when={billingWorkspace.error}>");
  const errorBlockEnd = source.indexOf("</Show>", errorBlockStart);
  expect(errorBlockStart).toBeGreaterThan(0);
  const errorBlock = source.slice(errorBlockStart, errorBlockEnd);
  expect(errorBlock).toContain("friendlyError(billingWorkspace.error, t).message");
  expect(errorBlock).toContain("busy={billingWorkspace.loading}");
  expect(errorBlock).toContain("refetchBillingWorkspace()");
  expect(errorBlock).toContain('t("common.retry")');
});

test("BillingTab cloud usage row falls back to readable provider label instead of raw conn_ id", () => {
  expect(cloudUsageSource).toContain("{cloudConnectionLabel(row.connection)}");
  expect(cloudUsageSource).not.toContain("providerConnectionDisplayName(row.connection)");

  const fnStart = cloudUsageSource.indexOf("export function cloudConnectionLabel(");
  const fnEnd = cloudUsageSource.indexOf("\nexport function ", fnStart + 1);
  expect(fnStart).toBeGreaterThan(0);
  const fnSlice = fnEnd > fnStart
    ? cloudUsageSource.slice(fnStart, fnEnd)
    : cloudUsageSource.slice(fnStart);
  const transpiled = new Bun.Transpiler({
    loader: "ts",
    target: "bun",
  }).transformSync(fnSlice.replace(/^export /u, ""));
  const cloudConnectionLabel = new Function(
    "readableProviderSourceLabel",
    `${transpiled}; return cloudConnectionLabel;`,
  )(readableProviderSourceLabel) as (connection: ProviderConnection) => string;

  const base: ProviderConnection = {
    id: "conn_01JXYZ",
    provider: "aws",
    providerSource: "registry.opentofu.org/hashicorp/aws",
    scope: "personal",
    status: "verified",
    materialization: "env",
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
  };
  expect(
    cloudConnectionLabel({ ...base, displayName: "  Production AWS  " }),
  ).toBe("Production AWS");
  expect(cloudConnectionLabel({ ...base, displayName: undefined })).toBe("AWS");
  expect(cloudConnectionLabel({ ...base, displayName: "   " })).toBe("AWS");
  expect(
    cloudConnectionLabel({
      ...base,
      displayName: undefined,
      providerSource: "registry.opentofu.org/example/cloud_dns",
      provider: "cloud_dns",
    }),
  ).toBe("Cloud Dns");
  expect(
    cloudConnectionLabel({
      ...base,
      displayName: undefined,
      providerSource: "",
      provider: "hetzner",
    }),
  ).toBe("Hetzner");
  expect(
    cloudConnectionLabel({
      ...base,
      displayName: undefined,
      providerSource: "",
      provider: "",
    }),
  ).toBe("conn_01JXYZ");
});

test("BillingTab lazy-loads CommercialBillingPanel behind local Suspense and keeps usage reads free of shared-auth probe reuse", () => {
  expect(source).not.toContain('import CommercialBillingPanel from "../../../components/billing/CommercialBillingPanel.tsx"');
  expect(source).toContain('const CommercialBillingPanel = lazy(');
  expect(source).toContain('() => import("../../../components/billing/CommercialBillingPanel.tsx")');
  expect(source).toContain('() => ensurePageMessages("commercial-billing")');
  expect(source).toContain('<Suspense fallback={<Skeleton variant="card" count={2} />}>');
  expect(source).toContain("CommercialBillingPanel.preload()");
  // Only listProviderConnections may reuse the recent shared-auth probe in BillingTab.
  const personalUsageCall = source.slice(
    source.indexOf("const loadUsage = async"),
    source.indexOf("async function refreshQuota"),
  );
  expect(personalUsageCall).not.toContain("reuseRecentSharedAuthProbe");
  const cloudUsageRow = cloudUsageSource.slice(
    cloudUsageSource.indexOf("function CloudUsageRow("),
    cloudUsageSource.indexOf("export function cloudConnectionLabel("),
  );
  expect(cloudUsageRow).not.toContain("reuseRecentSharedAuthProbe");
});

test("Wave 9A: BillingTab empty usage state retains calm copy and links to Store", () => {
  const emptyBranch = source.slice(
    source.indexOf("<Match when={usageRows().length === 0}>"),
    source.indexOf("</Match>", source.indexOf("<Match when={usageRows().length === 0}>")),
  );
  expect(emptyBranch).toContain('t("billing.usage.empty")');
  expect(emptyBranch).toContain('href="/new"');
  expect(emptyBranch).toContain('t("apps.browse")');
});
