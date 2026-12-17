import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { test } from "bun:test";
import { FEATURED_APPS } from "../../website/src/content/apps.ts";

const ROOT = new URL("../../", import.meta.url);

const REQUIRED_PUBLIC_DOCS = [
  "docs/index.md",
  "docs/getting-started/quickstart.md",
  "docs/concepts/index.md",
  "docs/concepts/sources.md",
  "docs/concepts/run-model.md",
  "docs/concepts/state-and-outputs.md",
  "docs/concepts/credentials.md",
  "docs/concepts/resources.md",
  "docs/concepts/interfaces.md",
  "docs/concepts/usage-and-billing.md",
  "docs/concepts/self-host.md",
  "docs/concepts/boundaries.md",
  "docs/reference/api.md",
  "docs/reference/cli.md",
  "docs/reference/takoform-host.md",
  "docs/reference/configuration.md",
  "docs/reference/operator-control-mcp.md",
  "docs/reference/app-handoff.md",
  "docs/reference/glossary.md",
  "app-docs/index.md",
  "app-docs/resources.md",
  "app-docs/endpoints.md",
  "app-docs/pricing.md",
  "app-docs/legacy-pricing.md",
  "app-docs/prepaid.md",
  "app-docs/support.md",
  "app-docs/sla.md",
] as const;

const REQUIRED_INTERNAL_DOCS = [
  "docs/internal/README.md",
  "docs/internal/product-goal.md",
  "docs/internal/final-plan.md",
  "docs/internal/core-spec.md",
  "docs/internal/core-conformance.md",
] as const;

const RETIRED_DOC_PATHS = [
  docPath("accounts"),
  docPath("ki" + "nds"),
  docPath("operator"),
  docPath("reference", "cata" + "log.md"),
  docPath("reference", "ki" + "nd-bindings.md"),
  docPath("reference", "ki" + "nd-packages.md"),
  docPath("reference", "build-spec.md"),
  docPath("reference", "platform-services.md"),
  docPath("reference", "takosumi-v1.md"),
  docPath("reference", "spec-boundaries.md"),
  docPath("reference", "public-spec-source-" + "map.md"),
  docPath("reference", "model.md"),
  docPath("reference", "deploy-control-api.md"),
  docPath("reference", "operator-execution-boundaries.md"),
  docPath("reference", "operator.md"),
  docPath("en", "reference", "model.md"),
  docPath("en", "reference", "deploy-control-api.md"),
  docPath("en", "reference", "operator-execution-boundaries.md"),
  docPath("en", "reference", "operator.md"),
] as const;

const RETIRED_DOC_TERMS: readonly (string | RegExp)[] = [
  "App" + "Spec",
  // The retired `.takosumi/` in-repo metadata convention (trailing slash keeps
  // legitimate hostnames like app.takosumi.com out of this check).
  "." + "takosumi/",
  "takosumi-" + "plugins",
  "official " + "catalog",
  "kind " + "descriptor",
  "backend " + "plugin",
  "Deno" + "-first",
  "dn" + "t",
];

const SOURCE_DOCS_WITH_PUBLIC_SURFACE_WORDING = [
  "README.md",
  "CONVENTIONS.md",
  "contract/README.md",
  "core/README.md",
  "website/src/routes/index.tsx",
  "website/src/components/Hero.tsx",
  "website/src/components/AppWorkbench.tsx",
  "website/src/components/Footer.tsx",
  "website/src/content/apps.ts",
  "tests/proofs/opentofu-output-proof.ts",
  "package.json",
] as const;

const RETIRED_SOURCE_DOC_TERMS: readonly (string | RegExp)[] = [
  "npm install @takosjp/takosumi",
  "@takosjp/takosumi/contract",
  "@takosjp/takosumi/deploy-control",
  "@takosjp/takosumi/cli",
  "@takosjp/takosumi/server",
  "https://www.npmjs.com/package/@takosjp/takosumi",
  "takosumi install",
  "opentofu:deployment-output-proof",
  "opentofu-deployment-output-proof",
  "takosumi.opentofu-deployment-output-proof",
  "opentofu:output-" + "snapshot-proof",
  "opentofu-output-" + "snapshot-proof",
  "takosumi.opentofu-output-" + "snapshot-proof",
  "/v1/installations/{installationId}/deployment-outputs",
  "public package surface",
  "deploy-control plane has no public routes",
  /\bCapsule path\b/,
];

const FINAL_PUBLIC_CONCEPTS = [
  "Workspace",
  "Project",
  "Capsule",
  "ProviderConnection",
  "CredentialRecipe",
  "ProviderBinding",
  "Run",
  "StateVersion",
  "Output",
  "AuditEvent",
] as const;

test("Takosumi public docs are rebuilt around the current public surface", async () => {
  for (const path of REQUIRED_PUBLIC_DOCS) {
    const entry = await stat(new URL(path, ROOT));
    assert.equal(entry.isFile(), true, `missing ${path}`);
  }

  for (const path of RETIRED_DOC_PATHS) {
    await assert.rejects(
      () => stat(new URL(path, ROOT)),
      `retired docs path must not exist: ${path}`,
    );
  }

  const docs = await readPublicDocs();
  for (const term of RETIRED_DOC_TERMS) {
    const hit =
      typeof term === "string" ? docs.includes(term) : term.test(docs);
    assert.equal(hit, false, `retired docs term: ${term}`);
  }

  assert.match(
    docs,
    /OpenTofu control plane|OpenTofu\/Terraform control plane/,
  );
  assert.match(docs, /plain OpenTofu(?:\s*\/\s*Terraform)? (?:module|source)/);
  assert.doesNotMatch(docs, /compatibility_profiles|compatibilityProfiles/);
  assert.match(docs, /ordinary provider|通常の provider|通常の OpenTofu provider/);
  assert.match(docs, /provider control plane|provider graph/);
  assert.match(docs, /second resource ledger|別の resource ledger/);
  assert.doesNotMatch(docs, /Compatibility API framework/);
  assert.doesNotMatch(docs, /Resource Shape API/);
  for (const concept of FINAL_PUBLIC_CONCEPTS) {
    assert.match(docs, new RegExp(`\\b${concept}\\b`), `missing ${concept}`);
  }
});

test("hosted Takosumi docs keep lifecycle provider-owned", async () => {
  const doc = await readText(new URL("app-docs/resources.md", ROOT));
  assert.match(doc, /required_providers/);
  assert.match(doc, /provider (?:control plane|graph)/);
  assert.match(doc, /authenticated[\s\S]{0,120}catalog/i);
  assert.doesNotMatch(doc, /takosumi\.edge_worker|takosumi:edge_worker/);
  assert.doesNotMatch(doc, /TargetPool|NativeResource|ResolutionLock/);
});

test("hosted Takosumi availability stays catalog-driven and separate from Form maturity", async () => {
  const index = await readText(new URL("app-docs/index.md", ROOT));
  const pricing = await readText(new URL("app-docs/pricing.md", ROOT));
  const resources = await readText(new URL("app-docs/resources.md", ROOT));
  const endpoints = await readText(new URL("app-docs/endpoints.md", ROOT));

  assert.match(index, /Takosumi is free\. No card is required/);
  assert.match(index, /one Takoserver\s+subscription at \$2 per organization/);
  assert.match(index, /not yet available for purchase or live billing/);
  assert.doesNotMatch(index, /Pre-GA/);
  assert.match(index, /Form maturity/);
  assert.match(index, /authenticated Takosumi catalog/);
  assert.match(index, /`available`/);
  assert.doesNotMatch(index, /seven\s+Stable|eight offerings/);
  assert.doesNotMatch(index, /\|\s*(?:Stable|Preview)\s*\|/);

  assert.match(pricing, /\$2 monthly base fee per organization/);
  assert.match(pricing, /\$0\.01 per work minute/);
  assert.match(pricing, /Takosumi is free\. No card is required/);
  assert.match(pricing, /store OpenTofu state and use your own Runner/);
  assert.match(pricing, /Takoserver subscription to use the official Runner/);
  assert.match(pricing, /\$1\.00 in Runner usage, or \$3\.00 with the base fee/);
  assert.doesNotMatch(pricing, /\$0\.03 per GB per 30 days|management is paid/);
  assert.match(pricing, /\$0\.50 per million/);
  assert.match(pricing, /\$0\.03 per million CPU ms/);
  assert.match(pricing, /unsettled usage reaches \$10/);
  assert.match(pricing, /round down to whole cents once at the monthly close/);
  assert.match(pricing, /your Takoserver subscription has ended by then/);
  assert.match(pricing, /equal to the minimum is charged/);
  assert.match(pricing, /\$5\.40 including the next month/);
  assert.doesNotMatch(pricing, /\$0\.075|three times|free-tier-only/);
  assert.doesNotMatch(pricing, /app\.takos\.jp/);
  assert.match(resources, /hard-coded resource list/);
  assert.match(resources, /unpublished candidate is\s+never marked available/);
  assert.match(endpoints, /data paths?, not creation APIs?|not an object lifecycle API/);
  assert.doesNotMatch(endpoints, /\/compat\/s3\/v1/);
  assert.doesNotMatch(endpoints, /\/api\/v1\/ai/);
  assert.doesNotMatch(endpoints, /Resource Shape|TargetPool|NativeResource/);
});

test("historical prepaid and Free terms stay separate from new USD pricing", async () => {
  for (const entry of ["index", "pricing"]) {
    const page = await readText(new URL(`app-docs/${entry}.md`, ROOT));
    assert.match(page, /\]\(\.\/prepaid\.md\)/);
  }
  const prepaid = await readText(new URL("app-docs/prepaid.md", ROOT));
  assert.match(prepaid, /one monthly\s+base fee/i);
  assert.match(prepaid, /no free Runner quota/i);
  assert.match(prepaid, /approve the order/i);
  assert.match(prepaid, /adding money leaves the limit unchanged/i);
  assert.doesNotMatch(prepaid, /\$1\.50|\$0\.075|free-tier-only/);
  const legacy = await readText(new URL("app-docs/legacy-pricing.md", ROOT));
  assert.match(legacy, /earlier offers/);
  assert.match(legacy, /\$1\.50/);
  assert.match(legacy, /\$0\.075/);
  assert.match(legacy, /not a\s+price list for new subscriptions/);
});

test("Form package operations require exact Host Support facts, not retired admission authority", async () => {
  const runbook = await readText(
    new URL("docs/operations/form-package-installation.md", ROOT),
  );
  assert.match(runbook, /superseded/);
  assert.match(runbook, /(?:does not|no longer) host(?:s)? a Form Registry/);
  assert.match(runbook, /Takosumi hosted service or another external\s+Host/);
  assert.match(runbook, /exact `FormRef` and `packageDigest`/);
  assert.doesNotMatch(runbook, /exact `FormActivation` with principal audience/);
});

test("self-hosted Takos keeps Takosumi control-plane services outside the product worker", async () => {
  const paths = [
    "AGENTS.md",
    "README.md",
    "CHANGELOG.md",
    "DEPLOY.md",
    "deploy/README.md",
    "deploy/accounts-cloudflare/README.md",
  ] as const;
  const docs = (
    await Promise.all(paths.map((path) => readText(new URL(path, ROOT))))
  ).join("\n");

  for (const stale of [
    /platform worker or (?:a )?self-hosted Takos worker/i,
    /inside the takos product worker/i,
    /Takos product surface composes Takosumi accounts/i,
    /consumed by both targets/i,
  ]) {
    assert.doesNotMatch(docs, stale);
  }

  assert.match(
    docs,
    /does not\s+embed Accounts, deploy-control, the Dashboard, or the runner/,
  );
});

test("Takosumi standalone package does not proxy hosted GA automation", async () => {
  const packageJson = JSON.parse(
    await readText(new URL("package.json", ROOT)),
  ) as { scripts?: Record<string, string> };
  const scripts = packageJson.scripts ?? {};
  assert.deepEqual(
    Object.keys(scripts).filter((name) => name.startsWith("ga:")),
    [],
  );
  const readme = await readText(new URL("README.md", ROOT));
  assert.doesNotMatch(readme, /bun run ga:/);
  assert.match(readme, /standalone OSS clone/);
});

test("Takosumi internal authority docs stay outside the public docs surface", async () => {
  for (const path of REQUIRED_INTERNAL_DOCS) {
    const entry = await stat(new URL(path, ROOT));
    assert.equal(entry.isFile(), true, `missing ${path}`);
  }

  const vitepressConfig = await readText(
    new URL("docs/.vitepress/config.ts", ROOT),
  );
  assert.match(vitepressConfig, /srcExclude/);
  assert.match(vitepressConfig, /"internal\/\*\*\/\*\.md"/);
  assert.match(vitepressConfig, /"operations\/\*\*\/\*\.md"/);

  const internalReadme = await readText(
    new URL("docs/internal/README.md", ROOT),
  );
  assert.match(internalReadme, /excluded from the published/);
  assert.match(internalReadme, /Product Goal/);
  assert.match(internalReadme, /current OSS contract/);

  const productGoal = await readText(
    new URL("docs/internal/product-goal.md", ROOT),
  );
  assert.match(productGoal, /active product destination and definition of done/);
  assert.match(productGoal, /not a\s+contract[\s\S]*roadmap\/backlog/);
  assert.match(productGoal, /current public Takoform contract/);
  assert.match(productGoal, /source candidate[\s\S]*isolated staging/);
  assert.match(productGoal, /Production[\s\S]*immutable published identity/);
  assert.match(productGoal, /self-host[\s\S]*hosted Cloud/);
  assert.match(productGoal, /Core Spec/);
  assert.match(productGoal, /Cloud GA smoke/);
  assert.doesNotMatch(productGoal, /Final Plan.*current|authoritative.*roadmap/i);

  const historicalFormEvidence = await readText(
    new URL("docs/internal/form-lifecycle-and-host-evidence.md", ROOT),
  );
  assert.match(historicalFormEvidence, /superseded historical evidence note/);
  assert.match(historicalFormEvidence, /does not define a current OSS Form Host/);
  assert.doesNotMatch(historicalFormEvidence, /Takosumi owns one host lifecycle/);

  const finalPlan = await readText(
    new URL("docs/internal/final-plan.md", ROOT),
  );
  assert.match(finalPlan, /historical planning record|superseded/);
  assert.match(finalPlan, /present Takosumi OSS contract is \[Core Spec\]/);
  assert.match(finalPlan, /legacy edge is unconditionally absent/);
  assert.doesNotMatch(finalPlan, /authoritative Takosumi product direction/);
  assert.doesNotMatch(finalPlan, /## 11\.|## 14\./);
});

test("source docs keep current source-module and modulePath vocabulary", async () => {
  const docs = (
    await Promise.all(
      SOURCE_DOCS_WITH_PUBLIC_SURFACE_WORDING.map((path) =>
        readText(new URL(path, ROOT)),
      ),
    )
  ).join("\n");

  for (const term of RETIRED_SOURCE_DOC_TERMS) {
    const hit =
      typeof term === "string" ? docs.includes(term) : term.test(docs);
    assert.equal(hit, false, `retired source-doc term: ${term}`);
  }

  assert.match(docs, /takosumi-contract/);
  assert.match(docs, /module path/);
});

test("website starts with app selection and keeps Git installation an explicit handoff", async () => {
  assert.deepEqual(FEATURED_APPS.map((app) => app.id), ["edge-starter", "yurucommu", "takos", "office"]);
  const expected = new Map([
    ["edge-starter", ["https://github.com/takos-inc/takosumi-store.git", "examples/edge-starter"]],
    ["takos", ["https://github.com/takos-inc/takos.git", "deploy/opentofu/cloudflare"]],
    ["yurucommu", ["https://github.com/takos-inc/yurucommu.git", "deploy/takoform-edge-v1"]],
    ["office", ["https://github.com/takos-inc/takos-office.git", "."]],
  ]);
  for (const app of FEATURED_APPS) {
    const url = new URL(app.install);
    assert.equal(url.origin, "https://app.takosumi.com");
    assert.equal(url.pathname, "/install");
    assert.deepEqual([...url.searchParams.keys()].sort(), ["git", "name", "path", "ref"]);
    assert.deepEqual(
      [url.searchParams.get("git"), url.searchParams.get("path")],
      expected.get(app.id),
    );
    assert.ok(url.searchParams.get("ref"), `missing pinned ref for ${app.id}`);
    assert.notEqual(app.site, "https://office.takos.jp/");
    if (app.id === "edge-starter") {
      assert.equal(app.hostedReady, true);
      assert.equal(url.searchParams.get("ref"), "v0.1.15");
      assert.match(app.prerequisite, /Takoform v1.*takos-inc\/edge 1\.0\.1/u);
    } else if (app.id === "yurucommu") {
      assert.equal(app.hostedReady, true);
      assert.equal(url.searchParams.get("ref"), "v2.5.4");
      assert.equal(app.cloudflareModule, "deploy/cloudflare");
      assert.match(app.prerequisite, /Takoform v1.*takos-inc\/edge 1\.0\.1.*takos-inc\/takoform 1\.0\.1/u);
    } else {
      assert.equal(app.hostedReady, false);
    }
    if (app.id !== "yurucommu") assert.equal(app.cloudflareModule, undefined);
    assert.equal(url.searchParams.get("name"), app.name === "Takos" ? "takos" : app.name);
  }
});

test("core spec names the final OSS model and excludes operator-provided capacity", async () => {
  const coreSpec = await readText(new URL("docs/internal/core-spec.md", ROOT));

  for (const concept of FINAL_PUBLIC_CONCEPTS) {
    assert.match(
      coreSpec,
      new RegExp(`\\b${concept}\\b`),
      `missing ${concept}`,
    );
  }
  assert.match(coreSpec, /Provider Connection/);
  assert.match(coreSpec, /CredentialRecipe/);
  assert.match(coreSpec, /ProviderBinding/);
  assert.match(coreSpec, /StateVersion storage and locking/);
  assert.match(coreSpec, /Protocol-specific data paths may be composed/);
  assert.match(coreSpec, /not a second deployment lifecycle/);
  assert.doesNotMatch(coreSpec, /Compatibility API framework is core/);
  assert.match(coreSpec, /invoice \/ payment integration/);
  assert.match(coreSpec, /rated billing and payment enforcement/);
  assert.match(coreSpec, /operator-provided deployment target capacity/);
  assert.match(coreSpec, /official Takosumi native resource internals/);
  assert.match(coreSpec, /official SLA \/ support \/ abuse tooling/);
  assert.match(coreSpec, /one supported\s+Git\/OpenTofu\/Terraform deployment flow/);
  assert.match(coreSpec, /any runner-installable OpenTofu\/Terraform\s+provider/);
  assert.match(coreSpec, /Takoform defines an optional portable Host API/);
  assert.match(coreSpec, /Each publisher owns its exact Form definitions/);
  assert.match(
    coreSpec,
    /Each Provider implementation owns its source\s+address, resource mappings, and software releases/,
  );
  assert.match(coreSpec, /ordinary external\s+Providers alongside other Providers/);
  assert.doesNotMatch(coreSpec, /Takoform is an ordinary external provider/);
  assert.match(coreSpec, /does not host a Form Registry/);
  assert.match(coreSpec, /Takoserver or another independent Host\/operator/);
  assert.match(coreSpec, /Takosumi Hosted or another retail operator; not OSS Core/);
  assert.doesNotMatch(coreSpec, /Takosumi hosted service or another external Host/);
  assert.match(coreSpec, /old `Resource Shape`.*HTTP families are retired/s);
  assert.match(coreSpec, /unconditional `404`/);
  assert.doesNotMatch(coreSpec, /Final Plan.*current direction|Final Plan.*authoritative/);
});

test("core conformance records receipt-fenced post_apply recovery without making runtime safety safe", async () => {
  const conformance = await readText(
    new URL("docs/internal/core-conformance.md", ROOT),
  );
  const coreSpec = (await readText(new URL("docs/internal/core-spec.md", ROOT))).replace(
    /\s+/g,
    " ",
  );
  const installConfigPatches = (
    await readText(new URL("docs/operations/install-config-patches.md", ROOT))
  ).replace(/\s+/g, " ");
  const api = (await readText(new URL("docs/reference/api.md", ROOT))).replace(
    /\s+/g,
    " ",
  );
  const rows = conformance
    .split("\n")
    .filter((line) => line.startsWith("| Failed post_apply recovery "));
  assert.equal(
    rows.length,
    1,
    "core conformance must have one current failed post_apply recovery row",
  );
  const row = rows[0]!.replace(/\s+/g, " ");

  assert.match(
    row,
    /provider-applied `StateVersion`\/`Output` remain committed/,
  );
  assert.match(row, /`runtimeSafety` remains `unknown`/);
  assert.match(
    row,
    /only a fresh running `Plan`\/`Apply` whose base exactly equals the Capsule current `StateVersion` may receive credentials/,
  );
  assert.match(row, /decisive failed `create`\/`update` ApplyRun/);
  assert.match(
    row,
    /exactly one ordered `apply\.completed` → `apply\.failed` receipt/,
  );
  assert.match(row, /Capsule status `error`/);
  assert.match(
    row,
    /present provenance-matching `StateVersion`\/`Output` rows with exact generation and ownership/,
  );
  assert.match(row, /`providerDispatched=true`/);
  assert.match(row, /`providerApplySucceeded=true`/);
  assert.match(row, /terminal `post_apply` lifecycle failure/);
  assert.match(
    row,
    /receipt-fenced InstallConfig re-adoption that changes only the pointer\/timestamp\/epoch/,
  );
  assert.match(
    row,
    /preserving error status, state, output, generation, and unknown runtime safety/,
  );
  assert.match(
    row,
    /Missing or drifted receipt\/Run\/StateVersion\/Output/,
  );
  assert.match(row, /`providerApplySucceeded=false` persisted partial state/);
  assert.match(
    row,
    /destroy\/restore, a newer safety candidate, queued\/running Apply, or a current unconsumed Plan fail closed/,
  );
  assert.match(row, /recovery does not make `runtimeSafety` `safe`/);
  assert.doesNotMatch(
    row,
    /`runtimeSafety` (?:becomes|is|turns) `safe`/,
    "post_apply recovery must not claim runtime safety is safe",
  );

  for (const evidence of [
    "run_credential_context unit",
    "platform extension",
    "Vault issuance",
    "Capsule Run producer",
    "tests/core/domains/deploy-control/run_credential_context_test.ts",
    "tests/deploy/platform/run_credential_extension_test.ts",
    "tests/core/adapters/vault/run_issuance_test.ts",
    "tests/core/domains/deploy-control/capsule_run_test.ts",
    "tests/core/domains/deploy-control/install_config_rebind_test.ts",
    "tests/accounts/service/src/control-routes_real-operations_e2e_test.ts",
    "memory/PostgreSQL/D1 exact receipt success",
    "private guard/receipt recovery",
  ]) {
    assert.ok(row.includes(evidence), `missing post_apply recovery evidence: ${evidence}`);
  }

  assert.match(
    api,
    /GET `authorityGuard`[\s\S]*?failed ApplyRun, StateVersion, and Output[\s\S]*?full-row digest[\s\S]*?domain-separated evidence digest/,
  );
  assert.match(
    api,
    /never\s+exposed in public Capsule, InstallConfig, or HTTP responses/,
  );
  assert.match(
    api,
    /latest decisive candidate[\s\S]*?exact Run \/ StateVersion \/ Output rows[\s\S]*?whole current\/target\s+InstallConfig JSON[\s\S]*?whole Capsule JSON/,
  );
  assert.match(
    api,
    /Success updates only `installConfigId`, `updatedAt`, and\s+`epoch \+ 1`/,
  );
  assert.match(
    api,
    /preserving `status=error`, state\/output pointers, generation, and\s+`runtimeSafety=unknown`/,
  );
  assert.match(
    api,
    /Old Plans\s+are rejected under the new epoch[\s\S]*?fresh Plan[\s\S]*?successful Apply return the Capsule to `active` \/ `safe`/,
  );

  for (const [label, doc] of [
    ["core spec", coreSpec],
    ["install-config patch runbook", installConfigPatches],
  ] as const) {
    assert.match(
      doc,
      /normally.*?runtimeSafety.*?(?:safe|absent).*?(?:unsafe|ambiguous).*?(?:block|fail closed)/i,
      `${label} must preserve the normal safe/absent fail-closed rule`,
    );
    assert.match(
      doc,
      /sole.*?receipt.?fenced.*?runtimeSafety.*?unknown|runtimeSafety.*?unknown.*?sole.*?receipt.?fenced/i,
      `${label} must describe the sole unknown-safety receipt-fenced exception`,
    );
    assert.match(
      doc,
      /failed (?:create|`create`)\s*\/?(?:update|`update`).*?Apply.*?exactly one ordered.*?apply\.completed.*?(?:→|->).*?apply\.failed/i,
      `${label} must require one ordered completed/failed Apply receipt`,
    );
    assert.match(
      doc,
      /providerDispatched=true.*?providerApplySucceeded=true.*?terminal.*?post_apply/i,
      `${label} must require provider success and terminal post_apply failure`,
    );
    assert.match(
      doc,
      /exact.*?(?:current )?StateVersion.*?Output.*?(?:generation|provenance)/i,
      `${label} must fence the exact current StateVersion/Output generation and provenance`,
    );
    assert.match(
      doc,
      /same.*?(?:CAS|atomic).*?(?:latest|decisive).*?Run.*?StateVersion.*?Output.*?(?:current\/target|current and target).*?InstallConfig.*?Capsule.*?(?:epoch|execution authority)/i,
      `${label} must require the same-CAS latest-row/config/Capsule/epoch fence`,
    );
    assert.match(
      doc,
      /changes only.*?(?:InstallConfig )?(?:pointer|installConfigId).*?(?:updatedAt|timestamp).*?(?:epoch)/i,
      `${label} must state pointer-only rebind changes`,
    );
    for (const preserved of [
      /status\s*=?\s*`?error`?/i,
      /runtimeSafety\s*=?\s*`?unknown`?/i,
      /state\/output pointers?/i,
      /generation/i,
      /remain(?:s)? unchanged|preserv(?:e|es|ing)/i,
    ]) {
      assert.match(doc, preserved, `${label} must preserve ${preserved}`);
    }
    assert.match(
      doc,
      /fresh.*?(?:reviewed )?Plan.*?Apply.*?(?:only|just).*?(?:success|successful).*?(?:active|safe)/i,
      `${label} must require a fresh reviewed Plan/Apply for active/safe recovery`,
    );
    assert.match(
      doc,
      /(?:missing|drifted).*?(?:partial|provider).*?(?:destroy|restore).*?(?:newer|in.?flight|queued|running).*?(?:unconsumed|current).*?Plan.*?409/i,
      `${label} must list the fail-closed 409 negative matrix`,
    );
    assert.match(
      doc,
      /(?:opaque|value.?free).*?(?:evidence|receipt).*?(?:public|response).*?(?:not|never|absent)/i,
      `${label} must keep recovery evidence value-free at the public boundary`,
    );
  }
});

test("Service Form migration docs keep portable identity separate from the old Resource wire", async () => {
  const coreSpec = await readText(new URL("docs/internal/core-spec.md", ROOT));
  const conformance = await readText(
    new URL("docs/internal/core-conformance.md", ROOT),
  );

  for (const doc of [coreSpec]) {
    assert.match(doc, /forms\.takoform\.com\/v1alpha1/);
    assert.match(doc, /0\.0\.0-legacy\.1/);
    assert.match(doc, /packageDigest/);
    assert.match(doc, /historical package evidence alone/i);
  }

  assert.match(coreSpec, /"packageDigest": "sha256:<exact-package-digest>"/);
  assert.match(
    coreSpec,
    /old Resource wire-to-FormRef mapping remains\s+migration data/,
  );
  assert.match(
    await readText(new URL("docs/operations/exact-formref-migration.md", ROOT)),
    /old Resource wire-to-FormRef mapping remains\s+migration data/,
  );
  assert.match(conformance, /Takoform owns portable Form definitions/);
  assert.match(conformance, /No first-party provider source, release, custody, or public mirror lane exists/);
});

test("current docs keep retired Resource HTTP surfaces absent and externalize Form hosting", async () => {
  const paths = [
    "docs/internal/core-spec.md",
    "docs/reference/configuration.md",
    "docs/operations/form-host-support.md",
    "docs/operations/form-package-installation.md",
    "docs/operations/exact-formref-migration.md",
    "docs/operations/platform-worker-deploy.md",
  ] as const;
  const docs = await Promise.all(
    paths.map(async (path) => ({ path, text: await readText(new URL(path, ROOT)) })),
  );
  const combined = docs.map(({ text }) => text).join("\n");

  assert.doesNotMatch(combined, /TAKOSUMI_LEGACY_RESOURCE_DRAIN_ENABLED=1/);
  assert.match(combined, /unconditionally retired.*`404`/s);
  assert.match(combined, /discovery[^\n]*(?:unavailable|remain unavailable|retired)/i);
  assert.match(combined, /writes[^\n]*(?:unavailable|remain unavailable|disabled|retired)/i);
  assert.match(combined, /Takoserver or another independent Host\/operator/);
  assert.match(combined, /Takosumi Hosted or another retail operator; not OSS Core/);
  assert.match(combined, /ordinary external\s+provider/i);

  const config = docs.find(({ path }) => path === "docs/reference/configuration.md")?.text ?? "";
  assert.doesNotMatch(config, /TAKOSUMI_RESOURCE_SHAPES.*\/v1\/resources.*(?:出す|enable|publish)/is);
  const runbook = docs.find(({ path }) => path === "docs/operations/form-package-installation.md")?.text ?? "";
  assert.doesNotMatch(runbook, /POST\s+\/internal\/v1\/form-packages\/install/);
  assert.doesNotMatch(runbook, /production.*FormActivation.*reviewed/i);
});

test("activation-digest docs keep PostgreSQL and D1 promotion order separate", async () => {
  const paths = [
    "docs/internal/core-spec.md",
    "docs/internal/core-conformance.md",
    "docs/reference/api.md",
    "docs/operations/secret-rotation.md",
    "docs/operations/install-config-patches.md",
  ] as const;

  for (const path of paths) {
    const normalized = (await readText(new URL(path, ROOT))).replace(/\s+/g, " ");

    assert.match(
      normalized,
      /PostgreSQL.*?(?:migration )?043.*?(?:migration )?044.*?(?:before promoting the feature Worker|before the feature Worker promotion|feature Worker.{0,40}(?:promot|promotion|昇格))/i,
      `${path} must order PostgreSQL 043 then 044 before the feature Worker`,
    );
    assert.match(
      normalized,
      /provider runtime-binding.*?read-only.*?(?:has no registration authority|no registration authority|registration authority を持ちません).*?Takosumi-owned generic Accounts capability implementation.*?(?:owns final(?:-| )Apply activation|final-Apply activation を所有)/i,
      `${path} must keep provider runtime binding read-only and Takosumi-owned generic activation authoritative`,
    );
    assert.match(
      normalized,
      /Cloudflare D1.*?exact-v3.*?feature bridge.*?owner-private backup and status evidence.*?bounded pre-ledger backfill.*?atomic v4 apply.*?read-only verify.*?observation.*?exact-v4-only Worker/i,
      `${path} must document the D1 bridge, migration, and promotion order`,
    );
    assert.match(
      normalized,
      /(?:v3-only Worker must never remain live after v4|v4 commit 後に v3-only Worker を live に残してはならず).*?bridge.*?(?:rollback floor|compatible rollback floor)/i,
      `${path} must keep the bridge as the D1 rollback floor`,
    );
    assert.doesNotMatch(
      normalized,
      /(?:predeploy|pre-deploy).*?(?:Cloudflare D1|D1) (?:migration )?v4.*?(?:before|prior to).*?(?:promot|feature Worker)/i,
      `${path} must not predeploy D1 v4 before its feature bridge`,
    );
    assert.doesNotMatch(
      normalized,
      /(?:Cloudflare D1|D1) (?:migration )?v4.*?both lanes are predeployed.*?(?:Worker|promotion)/i,
      `${path} must not claim that PostgreSQL and D1 share a predeploy order`,
    );
  }

  const accountsReadme = (
    await readText(new URL("deploy/accounts-cloudflare/README.md", ROOT))
  ).replace(/\s+/g, " ");
  assert.match(
    accountsReadme,
    /ordinary Worker bridge accepts exact checksummed v4 or v5/i,
    "the current ordinary Accounts bridge must preserve exact v4/v5 compatibility",
  );
  assert.match(
    accountsReadme,
    /shared-account profile requires exact v5.*?predeployed/i,
    "the shared profile must require protected v5 before writes",
  );
  assert.match(
    accountsReadme,
    /compatible bridge.*?shared profile off.*?before.*?protected v5 migration/i,
    "the v4/v5 bridge must precede the separately reviewed v5 migration",
  );
  assert.doesNotMatch(
    accountsReadme,
    /this current exact-v4-only/i,
    "the old v4-only artifact must not be described as the current bridge",
  );
  assert.doesNotMatch(
    accountsReadme,
    /current feature bridge.*?exact legacy v3.*?exact checksummed v4/i,
    "the retired bridge must not be described as the current Worker",
  );
});

test("workspace packages stay private source modules", async () => {
  for (const path of [
    "package.json",
    "accounts/contract/package.json",
    "accounts/service/package.json",
    "cli/package.json",
    "deploy/node-postgres/package.json",
  ]) {
    const manifest = JSON.parse(await readText(new URL(path, ROOT))) as {
      readonly private?: boolean;
    };
    assert.equal(manifest.private, true, `${path} must be private`);
  }
});

test("hosted Takosumi publishes the reviewed SLA and support boundary", async () => {
  const sla = await readText(new URL("app-docs/sla.md", ROOT));
  const support = await readText(new URL("app-docs/support.md", ROOT));
  const config = await readText(new URL("app-docs/.vitepress/config.ts", ROOT));

  assert.match(sla, /AS-IS/);
  assert.match(sla, /99\.9%/);
  assert.doesNotMatch(sla, /99\.5%/);
  assert.match(sla, /status\.takosumi\.com/);
  assert.match(sla, /48/);
  assert.doesNotMatch(sla, /\b(?:Lite|Plus|Pro)\b/);
  assert.match(sla, /does not create a monetary refund/);

  assert.match(support, /support@takos\.jp/);
  assert.match(support, /status\.takosumi\.com/);
  assert.match(support, /Do not send API keys/);

  for (const route of ["/support", "/sla"]) {
    assert.match(config, new RegExp(`link: "${route}"`));
  }
});

test("public pricing presents the adopted new policy separately from OSS quota policy", async () => {
  const pricing = [
    await readText(new URL("website/src/content/pricing.ts", ROOT)),
    await readText(new URL("website/src/components/Pricing.tsx", ROOT)),
    await readText(new URL("website/src/styles/pricing.css", ROOT)),
  ].join("\n");
  assert.match(pricing, /月 \$2 \/ 組織 \+ 従量/);
  assert.match(pricing, /\$0\.01\/分/);
  assert.match(pricing, /Takosumi は無料で、カード登録は不要/);
  assert.match(pricing, /外部サービスへの接続、OpenTofu の状態（State）の保存、自前の Runner/);
  assert.match(pricing, /Takoserver の基本料と Runner の利用料/);
  assert.match(pricing, /閲覧・エクスポート・削除/);
  assert.doesNotMatch(pricing, /\$0\.03\/GB・30日|管理データの保存料|\$3\.03/);
  assert.match(pricing, /\$0\.50/);
  assert.match(pricing, /\$10/);
  assert.match(pricing, /提供準備中/);
  assert.match(pricing, /1セント未満の端数を月に1回/);
  assert.match(pricing, /最低決済額を下回る場合/);
  assert.match(pricing, /最初に基本料 \$2/);
  assert.match(pricing, /公式 Runner で5分の作業を20回.*\$1\.00/);
  assert.match(pricing, /合計.*\$3\.00/);
  const landing = await readText(new URL("website/src/routes/index.tsx", ROOT));
  assert.match(landing, /公式 Runner を使うには Takoserver の契約が必要/);
  assert.doesNotMatch(landing, /公式の管理は月/);
  assert.match(pricing, /\$5\.40/);
  assert.match(pricing, /自分の Cloudflare/);
  assert.match(pricing, /import "~\/styles\/pricing\.css"/);
  assert.match(pricing, /pricing-layout/);
  const terms = await readText(new URL("website/src/routes/legal.tsx", ROOT));
  assert.match(terms, /未精算の従量料金が \$10/);
  assert.match(terms, /最低決済額/);
  assert.match(terms, /Takosumi はカード登録不要で無料/);
  assert.match(terms, /Takosumi is free without a card/);
  assert.doesNotMatch(terms, /管理データ保存は \$0\.03|state \$0\.03 per GB/);
  assert.match(terms, /round down to whole cents/);
  assert.doesNotMatch(terms, /見積もりの確認は任意です/);
  assert.doesNotMatch(pricing, /\$1\.50|無料枠ローンチ/);
  assert.doesNotMatch(pricing, /月額固定費なし|\$0\.25/);
  assert.doesNotMatch(pricing, /Lite\s*\/\s*Plus\s*\/\s*Pro/);
  assert.doesNotMatch(pricing, /subscription \+ usage/);

  const readiness = await readText(
    new URL("cli/src/cli-platform-readiness-constants.ts", ROOT),
  );
  assert.match(readiness, /"quota-policy"/);
  assert.match(readiness, /quotaPolicyRef/);
  assert.doesNotMatch(readiness, /"quota-plan"/);
  assert.doesNotMatch(readiness, /\bplanId\b/);
  assert.doesNotMatch(readiness, /\bquotaPlanRef\b/);

  const readinessFixtures = await readText(
    new URL("tests/cli/src/main_test.ts", ROOT),
  );
  assert.doesNotMatch(readinessFixtures, /platform-capsule-lite/);
  assert.doesNotMatch(readinessFixtures, /policy:\/\/[^"\s]*lite/);
});

test("repository manifest remains hints and Host requests over scanned OpenTofu modules", async () => {
  const contract = await readText(
    new URL("contract/repository-manifest.ts", ROOT),
  );
  assert.match(contract, /"takosumi\.com\/v1"/);
  assert.match(contract, /"Repository"/);
  assert.match(contract, /readonly install: RepositoryManifestInstall/);
  assert.doesNotMatch(contract, /TAKOSUMI_INSTALL_UX_SCHEMA_VERSION/);
  assert.equal(
    await Bun.file(new URL("contract/install-ux.ts", ROOT)).exists(),
    false,
  );
  const sourceContract = await readText(new URL("contract/sources.ts", ROOT));
  assert.match(
    sourceContract,
    /readonly repositoryManifest\?: RepositoryManifestSnapshot/,
  );
  assert.doesNotMatch(sourceContract, /RepositoryInstallUxSnapshot/);
  const sourceSync = await readText(new URL("runner/lib/source_sync.ts", ROOT));
  assert.match(sourceSync, /source_repository_manifest/);
  assert.doesNotMatch(sourceSync, /source_repository_install_ux/);
  const openapi = await readText(new URL("core/api/openapi.ts", ROOT));
  const sourceSnapshotSchema = openapi.slice(
    openapi.indexOf("    SourceSnapshot: {"),
    openapi.indexOf("    SourceSyncRun: {"),
  );
  assert.match(sourceSnapshotSchema, /repositoryManifest:/);
  assert.doesNotMatch(sourceSnapshotSchema, /repositoryInstallUx:/);
  assert.match(openapi, /SourceSnapshotInstallModulesResponse:/);
  assert.match(openapi, /status: \{ const: "ready" \}/);
  assert.match(openapi, /status: \{ const: "invalid" \}/);
  assert.match(openapi, /scopePath:/);
  assert.match(openapi, /providerPackages:/);
  assert.match(openapi, /rootProviderRequirements:/);
  assert.doesNotMatch(openapi, /required: \["path", "providerRequirements"\]/);
  assert.doesNotMatch(openapi, /manifestDigest/);

  const doc = await readText(new URL("docs/reference/repository-manifest.md", ROOT));
  assert.match(doc, /takosumi\.com\/v2\.3/);
  assert.match(doc, /OpenTofu/);
  assert.match(doc, /InstallConfig/);
  assert.match(doc, /\$schema/);
});

async function readPublicDocs(): Promise<string> {
  const chunks: string[] = [];
  for (const root of [new URL("docs/", ROOT), new URL("app-docs/", ROOT)]) {
    for await (const file of walk(root)) {
      if (!file.pathname.endsWith(".md")) continue;
      if (file.pathname.includes("/docs/internal/")) continue;
      if (file.pathname.includes("/docs/operations/")) continue;
      chunks.push(await readText(file));
    }
  }
  return chunks.join("\n");
}

async function* walk(dir: URL): AsyncGenerator<URL> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
    if (entry.name === "node_modules" || entry.name === ".vitepress") continue;
    if (entry.isDirectory()) {
      yield* walk(child);
    } else if (entry.isFile()) {
      yield child;
    }
  }
}

async function readText(path: URL): Promise<string> {
  return await readFile(path, "utf8");
}

function docPath(...segments: readonly string[]): string {
  return ["docs", ...segments].join("/");
}
