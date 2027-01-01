#!/usr/bin/env bun

// takosumi の唯一の deploy entrypoint です。
//
// 共通の obligation と trigger は takos-control の
// `engineering.policy.json` → `deploy` が正本です。この repo は複数の surface を
// 持つので、surface 名を引数で選びます。
//
//   bun run deploy -- takosumi-website
//   bun run deploy -- takosumi-platform-staging plan ...
//   bun run deploy -- takosumi-platform-staging-code apply --config <absolute>
//   bun run deploy -- takosumi-platform-staging-code resume --config <absolute> --version <uuid> --tag <tag> --predecessor <uuid>
//   bun run deploy -- takosumi-platform-staging-code confirm --config <absolute> --version <uuid> --tag <tag> --entry-digest <sha256:hex>
//   bun run deploy -- takosumi-platform-staging-federated-assertion plan --config <absolute> --predecessor <uuid> --issuer-version <uuid>
//   bun run deploy -- takosumi-platform-staging-federated-assertion apply --config <absolute> --predecessor <uuid> --issuer-version <uuid> --entry-digest <sha256:hex> --dashboard-digest <sha256:hex>
//   bun run deploy -- takosumi-platform-staging-execution-host plan --config <absolute> --previous-config <absolute> --predecessor <uuid> --control-version <uuid> --runner-image <ghcr-digest-ref>
//   bun run deploy -- takosumi-platform-staging-execution-host apply --config <absolute> --previous-config <absolute> --predecessor <uuid> --control-version <uuid> --runner-image <ghcr-digest-ref> --entry-digest <sha256:hex> --dashboard-digest <sha256:hex> --reviewer operator:<name>
//   bun run deploy -- takosumi-platform-staging-execution-host rotate-plan --config <absolute> --previous-config <absolute> --predecessor <uuid> --control-version <uuid> --compute-version <uuid> --runner-image <new-ghcr-digest-ref>
//   bun run deploy -- takosumi-platform-staging-execution-host rotate-apply --config <absolute> --previous-config <absolute> --predecessor <uuid> --control-version <uuid> --compute-version <uuid> --runner-image <new-ghcr-digest-ref> --entry-digest <sha256:hex> --dashboard-digest <sha256:hex> --reviewer operator:<name>
//   bun run deploy -- takosumi-platform-staging-web-billing plan --config <absolute> --previous-config <absolute> --predecessor <uuid> --control-version <uuid> --checkout-origin <https-origin>
//   bun run deploy -- takosumi-platform-staging-web-billing apply --config <absolute> --previous-config <absolute> --predecessor <uuid> --control-version <uuid> --checkout-origin <https-origin> --entry-digest <sha256:hex> --dashboard-digest <sha256:hex> --reviewer agent:<id>
//   bun run deploy -- takosumi-platform-staging-topology plan --config <absolute> --predecessor <uuid> --issuer-version <uuid>
//   bun run deploy -- takosumi-platform-staging-topology apply --config <absolute> --predecessor <uuid> --issuer-version <uuid> --confirmation <sha256:hex> --reviewer operator:<name>
//   To reconcile a known staging upload, supply --resume-version <uuid> --resume-tag <tag> to both topology plan and apply.
//   bun run deploy -- takosumi-platform-staging-state-export-review <plan|apply> --config <absolute> --previous-config <absolute> --predecessor <uuid> --issuer-version <uuid> --dashboard-digest <sha256> [--confirmation <sha256> --reviewer <reviewer>]
//   Registration adds the inert v10 namespace through one direct deployment. Enable and disable are separate reviewed changes.
//   bun run deploy -- takosumi-platform apply --config <absolute> --predecessor <uuid> [--confirm <sha256:hex>]
//   bun run deploy -- takosumi-platform open --version <uuid> [--confirm <text>]
//   bun run deploy -- takosumi-platform close [--confirm <text>]
//   bun run deploy -- takosumi-platform rollback --version <uuid> --predecessor <uuid> [--confirm <sha256:hex>]
//   bun run deploy -- takosumi-platform-staging restore ...
//   bun run deploy -- takosumi-runner-image build ...
//   bun run deploy -- takosumi-runner-image reconcile ...
//   bun run deploy -- takosumi-runner-image verify ...
//
// `--contract` は副作用なしで、この repo が publish できる surface と、それぞれの
// trigger・義務の果たし方を印字します。takos-control の
// `scripts/check-deploy-contract.mjs` がそれを probe し、負う義務すべてに答えが
// あること、宣言した script/tool/env が実在することを確認します。
//
// `--lineage-selftest <corpusDir> <class>` は takos-control の lineage corpus に
// 対して、この repo が実際の deploy で使う lineage 関数そのものを走らせ、case ごと
// の verdict を一つの JSON document で印字します。副作用はありません。
//
// OSS platform worker の self-host deploy は利用者/operator自身のauthorityです。
// 公式 Takosumi も同じ OSS entry を operator-private config で実行します。

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

import {
  isDeployLineageClass,
  requireCleanPushedSource,
  runLineageSelfTest,
} from "./lib/deploy-lineage.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const WEBSITE = {
  surface: "takosumi-website",
  project: "takosumi-website",
  productionBranch: "main",
  outputDir: "website/.output/public",
  site: "https://takosumi.com",
  build: ["bash", "website/build.sh"],
};

const PLATFORM_STAGING = {
  surface: "takosumi-platform-staging",
  environment: "staging",
  target: "cloudflare-worker:takosumi-staging",
};

const PLATFORM_STAGING_CODE = {
  surface: "takosumi-platform-staging-code",
  environment: "staging",
  target: "cloudflare-worker:takosumi-staging",
};

const PLATFORM_STAGING_TOPOLOGY = {
  surface: "takosumi-platform-staging-topology",
  environment: "staging",
  target: "cloudflare-worker:takosumi-staging",
};

const PLATFORM_STAGING_STATE_EXPORT_REVIEW = {
  surface: "takosumi-platform-staging-state-export-review",
  environment: "staging",
  target: "cloudflare-worker:takosumi-staging",
};

const CUSTOMER_CONTAINER = "takosumi-customer-container-staging";
const CUSTOMER_ATTACH = "takosumi-platform-staging-customer-runner";
const INSTALL_LIMITS = "takosumi-platform-staging-install-limits";
const NEXT_ACCOUNT = "takosumi-platform-staging-next-account";
const CAPSULE_OWNER_SUBJECT = "takosumi-platform-staging-capsule-owner-subject";
const FEDERATED_ASSERTION_ISSUER = "takosumi-platform-staging-federated-assertion";
const EXECUTION_HOST = "takosumi-platform-staging-execution-host";
const WEB_BILLING = "takosumi-platform-staging-web-billing";
const RUNNER_BILLING = "takosumi-platform-staging-runner-billing";
const RUNNER_READER = "takosumi-platform-staging-runner-reader";
const NEXT_HANDLERS = "takosumi-platform-staging-next-handlers";
const WORKSPACE_DIRECTORY = "takosumi-platform-staging-workspace-directory";

const PLATFORM_STAGING_LOGIN_ADMISSION = {
  surface: "takosumi-platform-staging-login-admission",
  environment: "staging",
  target: "cloudflare-worker:takosumi-staging",
};

const PLATFORM_STAGING_API_KEYS = {
  surface: "takosumi-platform-staging-api-keys",
  environment: "staging",
  target: "cloudflare-worker:takosumi-staging",
};

const PLATFORM_STAGING_HOSTED_AUTH_MAINTENANCE = {
  surface: "takosumi-platform-staging-hosted-auth-maintenance",
  environment: "staging",
  target: "cloudflare-worker:takosumi-staging",
};

const CONTROL_SCHEMA_SURFACES = [
  {
    surface: "takosumi-control-d1-schema-staging",
    environment: "staging",
    target: "cloudflare-d1:TAKOSUMI_CONTROL_D1_STAGING_DATABASE_ID",
  },
];

// Temporary owner-only production lane. Keep this separate from the generic
// schema surface: its fixed v66 -> v69 admission and retained-fence contract
// must never become a reusable production migration switch.
const CONTROL_SCHEMA_PRODUCTION_V66_V69 = {
  surface: "takosumi-control-d1-schema-production-v66-v69",
  environment: "production",
  target: "cloudflare-d1:TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID",
};

// Distinct fixed current-schema transition; v66->v69 remains unchanged.
const CONTROL_SCHEMA_PRODUCTION_V66_V75 = {
  surface: "takosumi-control-d1-schema-production-v66-v75",
  environment: "production",
  target: "cloudflare-d1:TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID",
};

// TASK-0118 rollout transition from the v75 head the previous lane leaves.
// It runs only after the v71-v79-compatible platform Worker serves.
const CONTROL_SCHEMA_PRODUCTION_V75_V79 = {
  surface: "takosumi-control-d1-schema-production-v75-v79",
  environment: "production",
  target: "cloudflare-d1:TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID",
};

// TASK-0150 launch transition from the v79 head the previous lane leaves.
// It runs only after every Worker with a public path or cron accepts v79 through v85.
const CONTROL_SCHEMA_PRODUCTION_V79_V85 = {
  surface: "takosumi-control-d1-schema-production-v79-v85",
  environment: "production",
  target: "cloudflare-d1:TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID",
};

const CONTRACT_PACKAGE = {
  surface: "takosumi-contract-package",
  target: "npm:@takosjp/takosumi-contract",
};

// The runner image surface's DECLARATION only. Its implementation is imported
// lazily, in the branch that runs it: importing it here would hand every other
// surface — including the npm package publish — the capabilities of a
// Cloudflare container release it never uses.
const { RUNNER_IMAGE_RELEASE_CONTRACT_SURFACE } = await import(
  "./runner-image-release-contract.ts"
);
const { OSS_GITHUB_RELEASE_CONTRACT_SURFACE } = await import("./oss-github-release-contract.ts");
const { AUTH_STAGING_RELEASE_SURFACES } = await import(
  "./auth-staging-release-contract.ts"
);
const { AUTH_PRODUCTION_RELEASE_SURFACE } = await import(
  "./auth-production-release.ts"
);
const { WEB_PRODUCTION_RELEASE_SURFACE } = await import(
  "./web-production-release.ts"
);

const platformContract = ({ surface, target, environment }) => ({
  surface,
  target,
  triggers: ["irreversible", "authority", "published-identity"],
  obligations: {
    provenance:
      `plan refuses a realized config that names a source path at all and reads the exact repository and commit identity from its sibling source pin, refuses to run from any checkout that is not that pinned repository and commit, independently validates matching published runner build history from that same owning Git remote and one unique runtime-input Plan proof for the configured immutable image without requiring its source commit to equal the Worker commit, then binds the proof and canonical domain-separated Worker source-authority digest into the confirmed plan together with the exact external realized ${environment} config digest, a twice-reproduced complete physical dashboard asset tree, an immutable Git source snapshot, the exact Wrangler dry-run output tree, metadata-only secret names, the exact 100 percent predecessor Version, and the exact healthy predecessor Container application identity and immutable image; ready evidence repeats the readable Worker pin and digest, while execute and restore recheck their external sealed closures and copy them with stable no-follow reads into fresh single-link upload custody`,
    "post-conditions":
      "execute parses exactly one emitted Worker Version UUID, requires only that UUID at 100 percent, reads that immutable tagged Version back with the exact required bindings and fetch handler, proves the public root and Takosumi discovery document serve it, and requires exact Container list/detail identity with matching version/image or a repeatedly verified native completed-rollout current-to-target bridge, configured immutable effective image, no active rollout, and zero unhealthy instances; authenticated Hosted extension E2E is a separate required composition check",
    reversal:
      "the recorded plan names the exact source repository and commit plus their canonical authority digest, so the tree it was built from is re-materialized with `materialize-source`; restore is a separate explicit code/image operation against the exact plan confirmation, using the sealed predecessor image and Worker Version with exact identity and health readback; the forward image proof does not attest predecessor runtime-input behavior and its build evidence cannot be reused for that claim; restore does not restore databases or prove Control schema compatibility, so the predecessor is usable only with separate appropriate compatibility evidence and while its database contract remains valid; after a schema cutoff retain the schema-owner fence and repair forward instead; deleted Durable Object storage also cannot be restored by code rollback",
    "failure-handling":
      "plan-derived external fsynced unknown checkpoints are durable immediately before forward upload and each restore stage and are shared by alternate evidence paths; malformed or torn checkpoints are post-touch ambiguity; bounded redacted provider diagnostics record pre-mutation, post-mutation-unknown, or post-mutation-readback failure; execute never uploads after any forward checkpoint, and bounded lost-ack recovery requires one unique post-plan tagged Version or remains incomplete",
    "pre-mutation-proof":
      `plan requires the configured immutable runner image to have matching runtime-input Plan proof in validated private build evidence before dashboard build, dry-run, or provider access; it then reads Cloudflare's metadata-only secret-name list, exact serving Version, and exact healthy Container list/detail state, reproduces the environment-aware dashboard build twice, and runs Wrangler dry-run with immediate Container rollout plus strict conflict checks for both the reviewed forward config and an image-only predecessor projection; the private plan seals the runner proof and every physical asset and dry-run output path, size, and digest with config, immutable source, secret-name-set, and predecessor identities`,
    "independent-review":
      "execute requires the exact plan confirmation and a named operator reviewer distinct from the source bytes",
    "no-overwrite":
      "Wrangler uploads the fresh custody copy of the exact sealed dry-run entry with --no-bundle and mints one new immutable Worker Version under a nonce-bound plan-unique recovery tag; custody is re-sealed before and after upload, and the owner binds its emitted UUID to exact 100 percent status and immutable Version readback before ready evidence",
  },
});

const CONTRACT = {
  kind: "takos.deploy-contract@v2",
  surfaces: [
    {
      surface: PLATFORM_STAGING_STATE_EXPORT_REVIEW.surface,
      target: PLATFORM_STAGING_STATE_EXPORT_REVIEW.target,
      lineage: "integration",
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance: "Both plans and writes require the already deployed source, prior config and reproducible Worker and dashboard bytes.",
        "pre-mutation-proof": "Check the exact serving predecessor, newest upload, issuer grant handler, secret names, routes, trigger and immutable bindings. Register only the v10 SQLite review namespace, limiter and export target with access off. Later transitions can only change the opt-in.",
        "independent-review": "Apply requires a reviewer and the matching plan confirmation for this action, predecessor and source.",
        "post-conditions": "Verify the single direct deployment, class migration, identities, unchanged secrets, public responses and issuer. Registration keeps export disabled.",
        reversal: "Disable export through a separately reviewed change on the same v10 class. Retain the namespace, existing data and migration history.",
        "failure-handling": "An unknown outcome requires deployment and class readback before forward repair. Never repeat a write automatically.",
      },
    },
    {
      surface: PLATFORM_STAGING_TOPOLOGY.surface,
      target: PLATFORM_STAGING_TOPOLOGY.target,
      lineage: "integration",
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance: "requires a clean pushed staging source matching the private source pin, exact existing 100-percent predecessor and Auth issuer Version, a twice checked dry-run entry digest, Dashboard asset digest, current binding and secret-name closure, and a reviewed confirmation bound to those values",
        "pre-mutation-proof": "reads the exact predecessor Version and v9 migration tag, live topology, D1, Durable Object namespace and R2 identities, staging login allowlist, and already provisioned external OIDC RP secrets; refuses any missing or changed identity before upload",
        "independent-review": "requires a named operator reviewer and the exact plan confirmation for removal of HOSTED, billing Service and local Container, while retaining staging data, routes, schedules and login restriction",
        "post-conditions": "checks the immutable uploaded Version, sole 100-percent serving Version, exact D1/DO/R2 identities and allowlist, one Auth ownerSubject Service, no Container or legacy billing/throttles, unchanged non-versioned topology, and public discovery and login start",
        reversal: "records the exact predecessor Version for a separately reviewed historical restore only while its data and Auth contracts remain compatible; never rewrites D1, DO or R2 state",
        "failure-handling": "an ambiguous upload or activation prints incomplete with known Version and tag; no automatic retry or rollback, and provider history must be reconciled before a new attempt",
      },
    },
    {
      surface: CUSTOMER_CONTAINER,
      target: "cloudflare-worker:takosumi-customer-container-staging",
      lineage: "integration",
      triggers: ["irreversible", "authority"],
      requiresScripts: ["deploy"],
      requiresTools: ["bun", "wrangler"],
      requiresEnv: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "TAKOSUMI_CONTAINER_WRANGLER"],
      obligations: {
        provenance: "Use the operator-only staging profile, pinned image and exact private Worker bundles from a clean reviewed commit. Pin every update to its predecessor Version and candidate digest.",
        "pre-mutation-proof": "For first create prove staging D1, connection, account, image and Worker absence. For code refresh prove both existing private Workers and unchanged runtime. Account opt-in also proves the oldest non-archived personal Workspace is active with current owner membership and v84 schema. An image rotation requires an idle pair, unused replacement profiles and a matching standard Web and Compute image.",
        "independent-review": "Review the private binding graph and plan confirmation before first create, code refresh, the legacy-to-account-pin transition or an image rotation.",
        "post-conditions": "Read back the only active Version, private routes, runtime image and namespace. Code refresh preserves all bindings; account opt-in changes only the authority pin from one Workspace object to its exact ordered pair. Image rotation changes the authority pair before the host digest and matching image. No deployment approves a task.",
        reversal: "First Container and SQLite namespace are durable. An update may return to the prior immutable Version after reviewing registrations and state; never silently discard the account option or reactivate prior image approvals.",
        "failure-handling": "Do not replay an ambiguous create or update. Reconcile private inventory and Version history before continuing.",
      },
    },
    {
      surface: CUSTOMER_ATTACH,
      target: PLATFORM_STAGING.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "Use the same reviewed private Cloudflare profile, staging predecessor and exact Asset and Worker digests.",
        "independent-review": "Review both private Worker versions, their account and image pins and the staging attachment or paired image rotation.",
        "post-conditions": "Verify the only active version and the exact private service and profiles. A rotation replaces both profile IDs and their enabled entries together. No execution preference or registration is transferred.",
        reversal: "Restore only an unadopted initial attachment. Reconcile a partial rotation against both private Worker versions before proceeding.",
        "failure-handling": "Reject mismatched pins and unexpected changes. Inspect an incomplete publication before retrying.",
      },
    },
    {
      surface: "takosumi-runner-next-staging",
      target: "cloudflare-worker:takosumi-runner-next-staging",
      lineage: "rehearsal",
      triggers: [],
      requiresScripts: ["deploy"],
      requiresTools: ["bun", "wrangler"],
      requiresEnv: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
      obligations: {
        provenance: "Pin the isolated RPC bundle by dry-run SHA-256. Use existing Wrangler login or CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for the account hosting the matching isolated preview.",
        "post-conditions": "Read back a single active Worker version, dedicated D1 database and billing requirement. Check private RPC from Hosted with a synthetic unpaid account.",
        reversal: "Restore the previous Worker version from provider history. On first install disconnect the Hosted binding. Preserve the isolated D1 ledger.",
        "failure-handling": "Do not retry a failed create or upload until the exact Worker and database state have been inspected.",
      },
    },
    {
      surface: "takosumi-runner-next-schema",
      target: "cloudflare-d1:takosumi-runner-next-staging",
      lineage: "rehearsal",
      triggers: ["irreversible", "authority"],
      requiresScripts: ["deploy"],
      requiresTools: ["bun", "wrangler"],
      requiresEnv: [],
      obligations: {
        provenance: "Build the v81 SQL from the owner migration catalog and pin its SHA-256 and the reviewed serving Worker version.",
        "pre-mutation-proof": "Check isolated Hosted binding, unique dedicated D1, compatible Worker, exact v80 ledger and both closed synthetic runs before import.",
        "independent-review": "Review the additive file, isolated target checks and v80/v81 Worker compatibility independently before apply.",
        "post-conditions": "Verify v81 history, table definition, unchanged runs and Hosted replay without launches.",
        reversal: "Keep v81 and the compatible Worker. Repair forward, never delete measurements or restore a v80-only Worker.",
        "failure-handling": "After an import attempt inspect remote state before any further action. Never retry on acknowledgement loss.",
      },
    },
    {
      surface: "takosumi-runner-next-owner",
      target: "cloudflare-durable-object:takosumi-runner-next-staging/RehearsalRunOwner",
      lineage: "rehearsal",
      triggers: ["irreversible", "authority"],
      requiresScripts: ["deploy"],
      requiresTools: ["bun", "wrangler"],
      requiresEnv: [],
      obligations: {
        provenance: "Pin the dry-run bundle digest, one exact active Worker version, and the fixed SQLite class addition.",
        "pre-mutation-proof": "Verify the existing isolated Hosted service binding, unique D1, v81 catalog and closed unpaid fixture before registration.",
        "independent-review": "Review the isolated fixed Plan, private actions and additive class registration before applying.",
        "post-conditions": "Check the single serving version, private bindings, waiting alarm and one Plan start across approval replay.",
        reversal: "Keep D1 and the registered class. Disable preview access and repair forward without deleting the namespace.",
        "failure-handling": "Read back provider history and bindings after any upload ambiguity. Do not repeat registration.",
      },
    },
    {
      surface: PLATFORM_STAGING_HOSTED_AUTH_MAINTENANCE.surface,
      target: PLATFORM_STAGING_HOSTED_AUTH_MAINTENANCE.target,
      lineage: "integration",
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance: "pins the clean selected source and exact entry and Dashboard digests of the serving Platform predecessor, and permits only adding the Hosted auth maintenance flag",
        "pre-mutation-proof": "requires one 100-percent serving Platform predecessor and the approved 100-percent serving Hosted Version, exact artifact bytes, an existing five-minute schedule, unchanged bindings, runtime settings, routes, secrets and healthy Runner, and no intervening Version for secret inheritance",
        "independent-review": "requires operator review of the single-flag configuration delta, exact predecessor and Hosted pins, and isolated revocation proof before invocation",
        "post-conditions": "reads back one serving Platform Version at 100 percent with the exact new binding and retained authority, checks the approved Hosted Version again, and verifies the existing anonymous root and discovery; scheduled revocation is verified separately",
        reversal: "returning to the preceding product Version stops future scheduled revocations; issuer revocations already made cannot be reversed",
        "failure-handling": "refuses drift or malformed readback and reports incomplete publication after a possible mutation; never retries upload or activation",
      },
    },
    {
      surface: PLATFORM_STAGING_API_KEYS.surface,
      target: PLATFORM_STAGING_API_KEYS.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pins both approved writer Versions and the predecessor entry and dashboard digests; permits exactly the shared staging API-key switch",
        "independent-review": "requires independent review of the single-variable transition and the two deployed Accounts D1 writers before invocation",
        "post-conditions": "requires the exact issuer Version at readiness and verifies the updated immutable product Version and unchanged bindings, settings, secret names and Runner with the existing anonymous smoke",
        reversal: "the preceding product Version disables API-key admission while retaining the repaired writer",
        "failure-handling": "refuses a changed Version or artifact without activation; reports an incomplete publication without retrying any mutation",
      },
    },
    {
      surface: INSTALL_LIMITS,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pin the serving staging Version, its Worker and dashboard digests, and the clean source",
        "independent-review": "review either staging apps 5 to 25 and sources 10 to 50, or apply-daily-runs for 30 to 60 with monthly 200, concurrency 1 and timeout 600000 ms unchanged, or remove-run-counts removing only daily 60 and monthly 200 while retaining concurrency 1 and timeout 600000 ms, apply-tls-provider adding only registry.opentofu.org/hashicorp/tls, or use-native-providers replacing the pinned staging OCI digest and removing only the former provider ceiling with a reviewed --previous-config",
        "post-conditions": "verify the sole serving Version, exact bindings and Runner pin, unchanged routes, discovery and login start",
        reversal: "restore the preceding Worker Version and private configuration, retaining all existing apps and sources",
        "failure-handling": "refuse drift or an intervening upload and inspect provider history after any uncertain write without retrying",
      },
    },
    {
      surface: NEXT_ACCOUNT,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pins the existing staging and Hosted Versions, entry module and dashboard digests",
        "independent-review": "review the single Workspace Account contribution, private receiver and separately pinned checkout origin or explicit Workspace Host preset against its approved receiver",
        "post-conditions": "read back the sole Account link and retain the current authentication, data, Runner and core discovery",
        reversal: "restore the preceding staging Worker Version to undo the selected Account link, checkout origin or Host preset change",
        "failure-handling": "reject drift and do not repeat uploads or promotions on ambiguous responses",
      },
    },
    {
      surface: CAPSULE_OWNER_SUBJECT,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pin serving Platform and Auth Versions, clean source, Worker entry and dashboard digests",
        "independent-review": "review the private CapsuleOwnerSubject binding and the Auth ownerSubject RPC",
        "post-conditions": "verify only the staging Auth service binding was added and the pinned issuer still serves all traffic",
        reversal: "restore the preceding staging Platform Version and config before reverting Auth",
        "failure-handling": "stop on issuer, handler or configuration drift and reconcile serving history before recovery",
      },
    },
    {
      surface: FEDERATED_ASSERTION_ISSUER,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pin the exact already-converted no-container staging predecessor, clean source and dashboard/Worker digests plus the sole 100-percent serving Auth issuer Version",
        "independent-review": "review the one new private TAKOSUMI_FEDERATED_ASSERTION_ISSUER Service Binding and the Auth AccountsFederatedAssertion issueForHostedSession RPC, with no signer JWK copied to Platform",
        "post-conditions": "read the candidate and sole serving Version back with unchanged D1, Durable Object and R2 identities, secret names, routes and nonversioned settings; verify only the one reviewed Service was added and the issuer still serves the pinned Version",
        reversal: "restore the preceding staging Platform Version before removing the Auth entrypoint, after separately checking dependent sessions and schema compatibility",
        "failure-handling": "refuse predecessor, issuer handler, config, secret or artifact drift before upload and never retry ambiguous upload or activation without provider history reconciliation",
      },
    },
    {
      surface: RUNNER_BILLING,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pin the serving platform and Hosted Versions, source, Worker entry, dashboard and one reviewed Workspace",
        "independent-review": "review the Workspace, billing RPC target, observation schema, consent and settlement readiness",
        "post-conditions": "verify the three exact variables and private HostedBillingEntrypoint binding with unchanged code and unrelated settings",
        reversal: "stop new work and reconcile all outstanding approvals and charges before restoring the preceding staging Worker and config",
        "failure-handling": "stop on drift or uncertain mutation and inspect serving history before any recovery",
      },
    },
    {
      surface: EXECUTION_HOST,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pin the exact serving Platform and private Control staging Versions, and for image rotation the Compute staging Version; pin clean source, Worker and dashboard digests, and the reviewed GHCR image digest",
        "independent-review": "review the exact private TakosumiExecutionHost service binding, the prior and next runner image digest, and the operator's named approval",
        "post-conditions": "read the uploaded and sole serving Versions back; preserve every other service, secret name, D1, DO, R2, route and nonversioned setting; for rotation require the pinned Control and Compute Versions still serving",
        reversal: "restore the preceding staging Platform Version and prior config after stopping new execution requests; keep the Control entrypoint until callers are gone",
        "failure-handling": "reject an unreviewed config delta, dependency or predecessor drift before upload; never retry an ambiguous upload or activation without provider history reconciliation",
      },
    },
    {
      surface: WEB_BILLING,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pin the exact serving Platform and Takoserver Control staging Versions, clean source, immutable Worker and dashboard digests, and compare the prior and next realized configs for only the private billing binding and reviewed checkout origin",
        "independent-review": "review the dedicated TakosumiWebBilling RPC, its named staging service target and the exact independent HTTPS checkout origin before invoking the existing staging publication lane",
        "post-conditions": "read uploaded and sole serving Versions back with exact private binding and checkout origin, unchanged execution, secret names, data bindings, routes and other settings; verify the pinned Control entrypoint still serves",
        reversal: "restore the preceding staging Platform Version and config after reconciling any accepted billing actions; keep the Control entrypoint until callers are gone",
        "failure-handling": "refuse a changed predecessor, config, source, artifact or dependency before upload; reconcile provider history after uncertain upload or activation without blind retry",
      },
    },
    {
      surface: RUNNER_READER,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pin the clean staging source and serving predecessor with the existing Runner execution service",
        "independent-review": "review the private read-only projection before connecting the metering service",
        "post-conditions": "verify only PrivateRunnerObservationWorker with fetch and the two reads was added, preserving existing handlers and bindings",
        reversal: "disconnect the metering caller before restoring the preceding Worker Version",
        "failure-handling": "stop on unexpected handlers or ambiguous publication and reconcile provider history before recovery",
      },
    },
    {
      surface: NEXT_HANDLERS,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pins the clean Next source and the exact staging predecessor with Workspace directory",
        "independent-review": "review private Runner execution and State review exports before activation",
        "post-conditions": "verify both exact handler additions and unchanged bindings, data, routes, secrets and Runner",
        reversal: "return to the preceding staging Version before wiring new callers or changing the schema",
        "failure-handling": "stop on drift or ambiguous publication and inspect provider history before recovery",
      },
    },
    {
      surface: WORKSPACE_DIRECTORY,
      target: PLATFORM_STAGING_CODE.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "pins the clean shared staging source and the exact predecessor Version",
        "independent-review": "review the read-only directory and its denial cases before activation",
        "post-conditions": "verify only PrivateWorkspaceBindingWorker with currentWorkspace and fetch was added, retaining all previous handlers, bindings, secrets, routes and Runner",
        reversal: "return to the preceding Worker Version before connecting any caller",
        "failure-handling": "do not activate unexpected handler changes or retry uncertain writes",
      },
    },
    {
      surface: PLATFORM_STAGING_LOGIN_ADMISSION.surface,
      target: PLATFORM_STAGING_LOGIN_ADMISSION.target,
      lineage: "integration",
      triggers: ["authority"],
      obligations: {
        provenance: "uses the existing staging code publication pipeline and exact source pin; permits only adding both distinct operator-selected Hosted login rate-limit namespaces at global60/60s and IP10/60s from a predecessor without either binding",
        "independent-review": "requires independent source and exact two-binding configuration-delta review before the operator invokes this authority transition",
        "post-conditions": "strict full candidate binding/readback, unchanged secret/DB/Runner/topology/settings, and one fresh login-start GET that redirects only to the intended issuer authorization endpoint; no SSO-completion claim",
        reversal: "retains the predecessor immutable Version and the takosumi-platform-staging rollback owner; rollback removes login admission and restores the former fail-closed503 behavior",
        "failure-handling": "every unrelated binding/config/authority drift refuses; normal code-only preservation is unchanged; no upload/activation retry, and a failed post-touch smoke remains incomplete until operator history readback",
      },
    },
    {
      surface: PLATFORM_STAGING_CODE.surface,
      target: PLATFORM_STAGING_CODE.target,
      triggers: [],
      lineage: "integration",
      obligations: {
        provenance:
          "pins the application source to the operator-private source pin, builds the staging dashboard and Worker once through the scoped gate, and checks two sealed dry runs; resume allows only a same-repo descendant that changes deploy runner and test files, and must match the existing Version's exact tag and sealed entry digest",
        "post-conditions":
          "reads the uploaded immutable Version and then requires it alone at 100 percent, exact public version headers and discovery, unchanged secret names, binding identities, Durable Object namespace ids, Container identity/image/version/health, and exact routes, domains, schedules, subdomain, and non-versioned settings",
        reversal:
          "prints the predecessor Version and names takosumi-platform-staging as the historical rollback owner; this routine lane does not invent a second restore mechanism",
        "failure-handling":
          "refuses any pre-upload authority drift; an incomplete result includes the recovery tag, predecessor, sealed artifact digests, acknowledged or verified candidate Version when known, and observed serving Version when read; explicitly resuming a verified Version rechecks the exact healthy predecessor and skips the upload; confirm reads the exact already-serving tagged Version, its configured runtime and public endpoints without building or mutating",
      },
    },
    platformContract(PLATFORM_STAGING),
    WEB_PRODUCTION_RELEASE_SURFACE,
    AUTH_PRODUCTION_RELEASE_SURFACE,
    ...AUTH_STAGING_RELEASE_SURFACES,
    OSS_GITHUB_RELEASE_CONTRACT_SURFACE,
    ...CONTROL_SCHEMA_SURFACES.map(({ surface, target, environment }) => ({
      surface,
      target,
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance:
          "delegates the canonical Control D1 schema CLI; plan derives its schema and migration manifest locally, while mutation verifies the actual clean checkout HEAD, the declared source commit, and the exact confirmed manifest",
        "pre-mutation-proof":
          `the fixed ${environment} selector resolves only that environment's operator-private target; the existing CLI validates the manifest and source before remote mutation, and the operator must retain a backup and rehearse the exact transition before apply`,
        "independent-review":
          "an independent operator review covers the exact additive or destructive migration, rehearsal, target, runtime compatibility cutoff, and forward-repair path before apply or release",
        "post-conditions":
          "apply always retains the maintenance fence and reports the existing CLI's exact structural and ledger verification; after the compatible platform runtime is read back, a separate schema release verifies and releases that exact fence, followed by authenticated Control read/write smoke",
        reversal:
          "schema is forward-only; an applied migration can invalidate the previous runtime even when SQL is additive, so a platform predecessor ID is component history rather than proof of rollback compatibility; retain the fence on failure and repair forward or use a separately approved database recovery, never an automatic down-migration or code restore",
        "failure-handling":
          "preserves the canonical CLI exit code and redacted transcript; source, manifest, environment, schema, and fence mismatches fail closed; apply does not release the fence and this entrypoint never retries a mutation or restores a Worker",
      },
    })),
    {
      surface: CONTROL_SCHEMA_PRODUCTION_V66_V69.surface,
      target: CONTROL_SCHEMA_PRODUCTION_V66_V69.target,
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance:
          "delegates the temporary owner-only v66-to-v69 schema CLI; plan, verify, apply, and release are built from the exact v69 canonical manifest and the existing clean-checkout/source guard",
        "pre-mutation-proof":
          "the production target is fixed and caller environment overrides are refused; before the first fence mutation, apply admits only the exact canonical ledger prefix at v66 or an exact active in-place fence with the canonical prefix at v67, v68, or v69, and never accepts a future ledger or predecessor/export fence",
        "independent-review":
          "an independent owner review covers the limited direct-fenced v66-to-v69 transition, synthetic rehearsal evidence, runtime compatibility cutoff, retained-fence repair path, and the existing exact-fence release checks",
        "post-conditions":
          "apply always retains the exact production in-place fence; after the compatible platform runtime is read back, the separate target-v69 release verifies and releases that exact fence, followed by authenticated Control read/write smoke",
        reversal:
          "schema is forward-only and the retained fence is the recovery boundary; a failure after v67 or v68 is resumed from the same exact source/manifest/fence and repaired forward, never by down-migration or code rollback",
        "failure-handling":
          "read-only source, manifest, target, ledger, environment, and fence mismatches fail closed before fence creation; apply leaves the exact fence active on post-mutation failure, never retries a mutation, and does not invoke a production restore",
      },
    },
    {
      surface: CONTROL_SCHEMA_PRODUCTION_V66_V75.surface,
      target: CONTROL_SCHEMA_PRODUCTION_V66_V75.target,
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance:
          "delegates the temporary owner-only v66-to-v75 schema CLI; plan, verify, apply, and release are built from the exact v75 canonical manifest and the existing clean-checkout/source guard",
        "pre-mutation-proof":
          "the production target is fixed and caller environment overrides are refused; before the first fence mutation, apply refuses queued/running Runs and retained leases, atomically rechecks that boundary in the fence transaction, and admits only the exact canonical ledger prefix at v66 or an exact active in-place fence with the canonical prefix at every canonical head v67 through v75, and never accepts a future ledger or predecessor/export fence",
        "independent-review":
          "an independent owner review covers the limited direct-fenced v66-to-v75 transition, populated fault-forward rehearsal, production index volume and measured index-build margin, retained backup/bookmark and compound-trigger Import API evidence, runtime compatibility cutoff, retained-fence repair path, and the existing exact-fence release checks",
        "post-conditions":
          "apply always retains the exact production in-place fence; after the compatible platform runtime is read back, the separate target-v75 release verifies and releases that exact fence, followed by authenticated Control read/write smoke",
        reversal:
          "schema is forward-only and the retained fence is the recovery boundary; a failure at any partial head v67 through v74 is resumed from the same exact source/manifest/fence and repaired forward, never by down-migration or code rollback",
        "failure-handling":
          "read-only source, manifest, target, ledger, environment, and fence mismatches fail closed before fence creation; apply leaves the exact fence active on post-mutation failure, never retries a mutation, and does not invoke a production restore",
      },
    },
    {
      surface: CONTROL_SCHEMA_PRODUCTION_V75_V79.surface,
      target: CONTROL_SCHEMA_PRODUCTION_V75_V79.target,
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance:
          "delegates the temporary owner-only v75-to-v79 schema CLI; plan, verify, apply, and release are built from the exact v79 canonical manifest and the existing clean-checkout/source guard",
        "pre-mutation-proof":
          "the production target is fixed and caller environment overrides are refused; before the first fence mutation, apply refuses queued/running Runs and retained leases, atomically rechecks that boundary in the fence transaction, and admits only the exact canonical ledger prefix at v75 or an exact active in-place fence with the canonical prefix at every canonical head v76 through v79, and never accepts a future ledger or predecessor/export fence; the serving platform Worker must already accept v71 through v79 because a v75-only Worker fails closed on v76 and later",
        "independent-review":
          "an independent owner review covers the limited direct-fenced v75-to-v79 transition, populated fault-forward rehearsal, production index volume and measured index-build margin for the v79 indexes, retained backup/bookmark evidence, runtime compatibility cutoff, retained-fence repair path, and the existing exact-fence release checks",
        "post-conditions":
          "apply always retains the exact production in-place fence; after the v79-compatible platform runtime and every other Worker bound to the same Control D1 are read back, the separate target-v79 release verifies and releases that exact fence, followed by authenticated Control read/write smoke",
        reversal:
          "schema is forward-only and the retained fence is the recovery boundary; a failure at any partial head v76 through v78 is resumed from the same exact source/manifest/fence and repaired forward, never by down-migration or code rollback to a v75-only Worker",
        "failure-handling":
          "read-only source, manifest, target, ledger, environment, and fence mismatches fail closed before fence creation; apply leaves the exact fence active on post-mutation failure, never retries a mutation, and does not invoke a production restore",
      },
    },
    {
      surface: CONTROL_SCHEMA_PRODUCTION_V79_V85.surface,
      target: CONTROL_SCHEMA_PRODUCTION_V79_V85.target,
      triggers: ["irreversible", "authority"],
      obligations: {
        provenance:
          "delegates the temporary owner-only v79-to-v85 schema CLI; plan, preflight, verify, apply, and release are built from the exact v85 canonical manifest and the existing clean-checkout/source guard",
        "pre-mutation-proof":
          "the production target is fixed and caller environment overrides are refused; the read-only preflight reports the ledger head, the fence, active Runs and the pending migrations; before the first fence mutation, apply refuses queued/running Runs and retained leases, atomically rechecks that boundary in the fence transaction, and admits only the exact canonical ledger prefix at v79 or an exact active in-place fence with the canonical prefix at every canonical head v80 through v85, and never accepts a future ledger or predecessor/export fence; every Worker on this database that has a public path or cron must already accept v79 through v85, because a Worker fails closed on a head it does not know (the 2026-12-25 production Workers stop at v82)",
        "independent-review":
          "an independent owner review covers the limited direct-fenced v79-to-v85 transition, populated fault-forward rehearsal, production index volume and measured index-build margin for the v85 index, retained backup/bookmark evidence, runtime compatibility cutoff, retained-fence repair path, and the existing exact-fence release checks",
        "post-conditions":
          "apply always retains the exact production in-place fence; after the v85-compatible platform runtime and every other Worker bound to the same Control D1 are read back, the separate target-v85 release verifies and releases that exact fence, followed by authenticated Control read/write smoke",
        reversal:
          "schema is forward-only and the retained fence is the recovery boundary; a failure at any partial head v80 through v84 is resumed from the same exact source/manifest/fence and repaired forward, never by down-migration or code rollback to a Worker that cannot read the committed head",
        "failure-handling":
          "read-only source, manifest, target, ledger, environment, and fence mismatches fail closed before fence creation; apply leaves the exact fence active on post-mutation failure, never retries a mutation, reports a write without a confirmed answer as unknown instead of failed, and does not invoke a production restore",
      },
    },
    RUNNER_IMAGE_RELEASE_CONTRACT_SURFACE,
    {
      surface: WEBSITE.surface,
      target: `cloudflare-pages:${WEBSITE.project}`,
      covers: ["website/wrangler.toml"],
      outputDir: WEBSITE.outputDir,
      // takosumi.com は landing + VitePress docs を重ねた prerendered な公開
      // バイト列だけです。durable state も server handler も target 側
      // credential も持たず、消費者が pin する identity も発行しません。
      triggers: [],
      lineage: "production-routine",
      obligations: {
        provenance: `requires the production-routine lineage class — a clean worktree on main, at or an ancestor of a freshly fetched origin/main — then builds ${WEBSITE.outputDir} with \`${WEBSITE.build.join(" ")}\` from that worktree, which is what validates these bytes since the landing and the VitePress docs both have to compile, scans the output for credential material, and records the commit and the index.html sha256. It deliberately does not run the repository-wide gate: the control-plane and runner suites cannot fail because of a documentation page, and gating a typo fix on them blocks publishing for reasons unrelated to what is being published.`,
        "post-conditions": `fetches the immutable deployment URL and ${WEBSITE.site}/ and requires both to serve the exact index.html digest just built, then requires ${WEBSITE.site}/docs/ to return 200`,
        reversal: `the previous production deployment id is read and printed before publishing; restore it with \`wrangler pages deployment list --project-name ${WEBSITE.project}\` and a rollback to that id`,
        "failure-handling":
          "prints the provider's own stdout and stderr, names whether the failure was before or after publication, and on a readback mismatch exits non-zero naming the previous deployment instead of retrying",
      },
    },
    {
      surface: CONTRACT_PACKAGE.surface,
      target: CONTRACT_PACKAGE.target,
      covers: ["contract", "scripts/contract-package-release.ts"],
      triggers: ["published-identity"],
      lineage: "published-identity",
      requiresScripts: ["check"],
      requiresTools: ["git", "bun", "npm"],
      obligations: {
        provenance:
          "refuses a dirty or unpushed worktree, requires the package-scoped lightweight tag takosumi-contract-v<version> on the exact pushed source commit, runs the complete owner gate, packs once, records npm sha512 integrity, scans the tarball inventory, and installs those exact bytes into a fresh typechecked consumer before publication",
        "post-conditions":
          "reads the exact version and integrity back from npm, installs that registry identity into a fresh consumer, typechecks it, and executes public discovery, OIDC, and Interface imports",
        reversal:
          "npm package identities are immutable and cannot be rolled back in place; consumers can pin the previous version and a bad release is repaired only with a new patch version",
        "failure-handling":
          "distinguishes a failure before publication from an indeterminate attempted mutation, never retries blindly, and requires exact registry-integrity reconciliation before resuming",
        "no-overwrite":
          "publishes only an absent version; an existing identity is accepted solely when its registry integrity exactly matches the one prepared tarball",
      },
    },
  ],
};

if (process.argv.includes("--contract")) {
  await new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(CONTRACT, null, 2)}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  process.exit(0);
}

// Control's lineage corpus: run the function that guards the real deploy over
// seven materialized git states and print one verdict document. Side-effect
// free, and it reads nothing but the checkouts it is handed.
if (process.argv[2] === "--lineage-selftest") {
  const corpusRoot = process.argv[3];
  const lineageClass = process.argv[4];
  if (!corpusRoot || !lineageClass || !isDeployLineageClass(lineageClass)) {
    process.stderr.write(
      "usage: bun run deploy -- --lineage-selftest <corpusDir> <lineage-class>\n",
    );
    process.exit(1);
  }
  const { requiredContractReleaseTag } = await import(
    "./contract-package-release.ts"
  );
  const contractVersion = JSON.parse(
    readFileSync(join(repo, "contract/package.json"), "utf8"),
  ).version;
  process.stdout.write(
    `${JSON.stringify(
      await runLineageSelfTest(corpusRoot, lineageClass, {
        // The package publication identity used by this historical corpus. No corpus
        // checkout carries it, which is why every case is refused for the
        // published-identity class — exactly what that class owes.
        tag:
          lineageClass === "published-identity"
            ? requiredContractReleaseTag(contractVersion)
            : null,
      }),
      null,
      2,
    )}\n`,
  );
  process.exit(0);
}

const requested = process.argv[2];
const known = CONTRACT.surfaces.map((entry) => entry.surface);
if (!requested || !known.includes(requested)) {
  process.stderr.write(
    `usage: bun run deploy -- <surface>\nknown surfaces: ${known.join(", ")}\n`,
  );
  process.exit(1);
}

const selected = requested;
if (selected === CUSTOMER_CONTAINER) {
  const { runCustomerStaging } = await import("./customer-container-staging.ts");
  await runCustomerStaging(process.argv.slice(3));
  process.exit(0);
}
if (selected === CUSTOMER_ATTACH && process.argv[3] === "restore") {
  const { restoreCustomerStaging } = await import("./customer-container-staging.ts");
  await restoreCustomerStaging(process.argv.slice(4));
  process.exit(0);
}
if (selected === CUSTOMER_ATTACH) {
  const { runPlatformCustomerRunnerActivation } = await import("./platform-worker-release.ts");
  await runPlatformCustomerRunnerActivation(process.argv.slice(3));
  process.exit(0);
}
if (selected === "takosumi-runner-next-staging" || selected === "takosumi-runner-next-schema" || selected === "takosumi-runner-next-owner") {
  const { deployRunnerRehearsal } = await import("./next-runner-staging.ts");
  await deployRunnerRehearsal(process.argv.slice(3), selected === "takosumi-runner-next-schema", selected === "takosumi-runner-next-owner");
  process.exit(0);
}

if (selected === OSS_GITHUB_RELEASE_CONTRACT_SURFACE.surface) {
  const { runOssGitHubRelease } = await import("./oss-github-release.ts");
  process.exit(await runOssGitHubRelease(process.argv.slice(3)));
}

if (selected === AUTH_PRODUCTION_RELEASE_SURFACE.surface) {
  const { runAuthProductionRelease } = await import("./auth-production-release.ts");
  process.exit(await runAuthProductionRelease(process.argv.slice(3)));
}

if (selected === WEB_PRODUCTION_RELEASE_SURFACE.surface) {
  const { runWebProductionRelease } = await import("./web-production-release.ts");
  process.exit(await runWebProductionRelease(process.argv.slice(3)));
}

if (AUTH_STAGING_RELEASE_SURFACES.some((entry) => entry.surface === selected)) {
  const { runAuthStagingRelease, runAuthStagingAccountsSchema } = await import("./auth-staging-release.ts");
  if (selected === "takosumi-accounts-d1-schema-staging") {
    process.exit(await runAuthStagingAccountsSchema(process.argv.slice(3)));
  }
  await runAuthStagingRelease(selected, process.argv.slice(3));
  process.exit(0);
}

function die(message, detail = []) {
  process.stderr.write(`deploy blocked: ${message}\n`);
  for (const line of detail) process.stderr.write(`- ${line}\n`);
  process.exit(1);
}

const controlSchema = CONTROL_SCHEMA_SURFACES.find(
  ({ surface }) => surface === selected,
);
if (selected === CONTROL_SCHEMA_PRODUCTION_V66_V69.surface) {
  const [command, ...args] = process.argv.slice(3);
  if (
    args.some((arg) =>
      arg === "--environment" || arg.startsWith("--environment=")
    )
  ) {
    die("schema environment is fixed by the selected surface");
  }
  if (!["plan", "verify", "apply", "release"].includes(command)) {
    die("production v66-v69 schema command must be plan, verify, apply, or release");
  }
  if (
    args.some(
      (arg) =>
        arg === "--confirm-predecessor-source" ||
        arg === "--confirm-predecessor-manifest" ||
        arg.startsWith("--confirm-predecessor-source=") ||
        arg.startsWith("--confirm-predecessor-manifest=") ||
        arg === "--confirm-fence-source-commit" ||
        arg.startsWith("--confirm-fence-source-commit=")
    )
  ) {
    die("production v66-v69 schema does not accept predecessor or forward-repair confirmation");
  }
  if (command === "apply" && !args.includes("--retain-maintenance-fence")) {
    args.push("--retain-maintenance-fence");
  }
  const { runControlD1SchemaProductionV66V69Cli } = await import(
    "../deploy/platform/control_d1_schema_cli.ts"
  );
  process.exit(await runControlD1SchemaProductionV66V69Cli([
    command,
    "--environment",
    CONTROL_SCHEMA_PRODUCTION_V66_V69.environment,
    ...args,
  ]));
}
if (selected === CONTROL_SCHEMA_PRODUCTION_V66_V75.surface) {
  const [command, ...args] = process.argv.slice(3);
  if (
    args.some((arg) =>
      arg === "--environment" || arg.startsWith("--environment=")
    )
  ) {
    die("schema environment is fixed by the selected surface");
  }
  if (!["plan", "verify", "apply", "release"].includes(command)) {
    die("production v66-v75 schema command must be plan, verify, apply, or release");
  }
  if (
    args.some(
      (arg) =>
        arg === "--confirm-predecessor-source" ||
        arg === "--confirm-predecessor-manifest" ||
        arg.startsWith("--confirm-predecessor-source=") ||
        arg.startsWith("--confirm-predecessor-manifest=") ||
        arg === "--confirm-fence-source-commit" ||
        arg.startsWith("--confirm-fence-source-commit=")
    )
  ) {
    die("production v66-v75 schema does not accept predecessor or forward-repair confirmation");
  }
  if (command === "apply" && !args.includes("--retain-maintenance-fence")) {
    args.push("--retain-maintenance-fence");
  }
  const { runControlD1SchemaProductionV66V75Cli } = await import(
    "../deploy/platform/control_d1_schema_cli.ts"
  );
  process.exit(await runControlD1SchemaProductionV66V75Cli([
    command,
    "--environment",
    CONTROL_SCHEMA_PRODUCTION_V66_V75.environment,
    ...args,
  ]));
}
if (selected === CONTROL_SCHEMA_PRODUCTION_V75_V79.surface) {
  const [command, ...args] = process.argv.slice(3);
  if (
    args.some((arg) =>
      arg === "--environment" || arg.startsWith("--environment=")
    )
  ) {
    die("schema environment is fixed by the selected surface");
  }
  if (!["plan", "verify", "apply", "release"].includes(command)) {
    die("production v75-v79 schema command must be plan, verify, apply, or release");
  }
  if (
    args.some(
      (arg) =>
        arg === "--confirm-predecessor-source" ||
        arg === "--confirm-predecessor-manifest" ||
        arg.startsWith("--confirm-predecessor-source=") ||
        arg.startsWith("--confirm-predecessor-manifest=") ||
        arg === "--confirm-fence-source-commit" ||
        arg.startsWith("--confirm-fence-source-commit=")
    )
  ) {
    die("production v75-v79 schema does not accept predecessor or forward-repair confirmation");
  }
  if (command === "apply" && !args.includes("--retain-maintenance-fence")) {
    args.push("--retain-maintenance-fence");
  }
  const { runControlD1SchemaProductionV75V79Cli } = await import(
    "../deploy/platform/control_d1_schema_cli.ts"
  );
  process.exit(await runControlD1SchemaProductionV75V79Cli([
    command,
    "--environment",
    CONTROL_SCHEMA_PRODUCTION_V75_V79.environment,
    ...args,
  ]));
}
if (selected === CONTROL_SCHEMA_PRODUCTION_V79_V85.surface) {
  const [command, ...args] = process.argv.slice(3);
  if (
    args.some((arg) =>
      arg === "--environment" || arg.startsWith("--environment=")
    )
  ) {
    die("schema environment is fixed by the selected surface");
  }
  if (!["plan", "preflight", "verify", "apply", "release"].includes(command)) {
    die("production v79-v85 schema command must be plan, preflight, verify, apply, or release");
  }
  if (
    args.some(
      (arg) =>
        arg === "--confirm-predecessor-source" ||
        arg === "--confirm-predecessor-manifest" ||
        arg.startsWith("--confirm-predecessor-source=") ||
        arg.startsWith("--confirm-predecessor-manifest=") ||
        arg === "--confirm-fence-source-commit" ||
        arg.startsWith("--confirm-fence-source-commit=")
    )
  ) {
    die("production v79-v85 schema does not accept predecessor or forward-repair confirmation");
  }
  if (command === "apply" && !args.includes("--retain-maintenance-fence")) {
    args.push("--retain-maintenance-fence");
  }
  const { runControlD1SchemaProductionV79V85Cli } = await import(
    "../deploy/platform/control_d1_schema_cli.ts"
  );
  process.exit(await runControlD1SchemaProductionV79V85Cli([
    command,
    "--environment",
    CONTROL_SCHEMA_PRODUCTION_V79_V85.environment,
    ...args,
  ]));
}
if (controlSchema) {
  const [command, ...args] = process.argv.slice(3);
  if (
    args.some((arg) =>
      arg === "--environment" || arg.startsWith("--environment=")
    )
  ) {
    die("schema environment is fixed by the selected surface");
  }
  if (!["plan", "verify", "apply", "release"].includes(command)) {
    die("schema command must be plan, verify, apply, or release");
  }
  if (command === "apply" && !args.includes("--retain-maintenance-fence")) {
    args.push("--retain-maintenance-fence");
  }
  const { runControlD1SchemaCli } = await import(
    "../deploy/platform/control_d1_schema_cli.ts"
  );
  process.exit(await runControlD1SchemaCli([
    command,
    "--environment",
    controlSchema.environment,
    ...args,
  ], process.env, console.log, {
    async verifySharedStagingReader(env) {
      const { verifySharedStagingIssuerReader } = await import("./auth-staging-release.ts");
      await verifySharedStagingIssuerReader(env);
    },
  }));
}

if (selected === INSTALL_LIMITS) {
  const { runPlatformInstallLimitsActivation } = await import("./platform-worker-release.ts");
  await runPlatformInstallLimitsActivation(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === NEXT_ACCOUNT) {
  const { runPlatformNextAccountActivation } = await import("./platform-worker-release.ts");
  await runPlatformNextAccountActivation(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === CAPSULE_OWNER_SUBJECT) {
  const { runPlatformCapsuleOwnerSubjectActivation } = await import("./platform-worker-release.ts");
  await runPlatformCapsuleOwnerSubjectActivation(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === FEDERATED_ASSERTION_ISSUER) {
  const { runPlatformFederatedAssertionActivation } = await import("./platform-worker-release.ts");
  await runPlatformFederatedAssertionActivation(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === EXECUTION_HOST) {
  const { runPlatformExecutionHostActivation } = await import("./platform-worker-release.ts");
  await runPlatformExecutionHostActivation(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === WEB_BILLING) {
  const { runPlatformWebBillingActivation } = await import("./platform-worker-release.ts");
  await runPlatformWebBillingActivation(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === RUNNER_BILLING) {
  const { runPlatformRunnerBillingActivation } = await import("./platform-worker-release.ts");
  await runPlatformRunnerBillingActivation(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === RUNNER_READER) {
  const { runPlatformRunnerReaderRelease } = await import("./platform-worker-release.ts");
  await runPlatformRunnerReaderRelease(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === NEXT_HANDLERS) {
  const { runPlatformNextHandlersRelease } = await import("./platform-worker-release.ts");
  await runPlatformNextHandlersRelease(process.argv.slice(3), "staging");
  process.exit(0);
}

if (selected === WORKSPACE_DIRECTORY) {
  const { runPlatformWorkspaceDirectoryRelease } = await import("./platform-worker-release.ts");
  await runPlatformWorkspaceDirectoryRelease(process.argv.slice(3), "staging");
  process.exit(0);
}

if (
  selected === PLATFORM_STAGING_LOGIN_ADMISSION.surface
) {
  const { runPlatformWorkerLoginAdmissionRelease } = await import("./platform-worker-release.ts");
  await runPlatformWorkerLoginAdmissionRelease(process.argv.slice(3), PLATFORM_STAGING_LOGIN_ADMISSION.environment);
  process.exit(0);
}

if (selected === PLATFORM_STAGING_API_KEYS.surface) {
  const { runPlatformWorkerApiKeyActivation } = await import("./platform-worker-release.ts");
  await runPlatformWorkerApiKeyActivation(process.argv.slice(3), PLATFORM_STAGING_API_KEYS.environment);
  process.exit(0);
}

if (selected === PLATFORM_STAGING_HOSTED_AUTH_MAINTENANCE.surface) {
  const { runPlatformWorkerHostedAuthMaintenanceActivation } = await import("./platform-worker-release.ts");
  await runPlatformWorkerHostedAuthMaintenanceActivation(
    process.argv.slice(3),
    PLATFORM_STAGING_HOSTED_AUTH_MAINTENANCE.environment,
  );
  process.exit(0);
}

if (
  selected === PLATFORM_STAGING_CODE.surface
) {
  const { runPlatformWorkerCodeRelease } =
    await import("./platform-worker-release.ts");
  await runPlatformWorkerCodeRelease(
    process.argv.slice(3),
    PLATFORM_STAGING_CODE.environment,
  );
  process.exit(0);
}

if (selected === PLATFORM_STAGING_TOPOLOGY.surface) {
  const { runPlatformStageTopologyRelease } = await import("./platform-worker-release.ts");
  await runPlatformStageTopologyRelease(process.argv.slice(3));
  process.exit(0);
}

if (selected === PLATFORM_STAGING_STATE_EXPORT_REVIEW.surface) {
  const { runPlatformStateExportReviewRelease } = await import("./platform-worker-release.ts");
  await runPlatformStateExportReviewRelease(process.argv.slice(3));
  process.exit(0);
}

if (selected === PLATFORM_STAGING.surface) {
  const { runPlatformWorkerRelease } =
    await import("./platform-worker-release.ts");
  await runPlatformWorkerRelease(process.argv.slice(3), PLATFORM_STAGING.environment);
  process.exit(0);
}

if (selected === RUNNER_IMAGE_RELEASE_CONTRACT_SURFACE.surface) {
  const runnerImageRelease = await import("./runner-image-release.ts");
  const options = runnerImageRelease.parseRunnerImageReleaseArgs(
    process.argv.slice(3),
  );
  const result = await runnerImageRelease.runRunnerImageRelease(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(0);
}

if (selected === CONTRACT_PACKAGE.surface) {
  const { runContractPackageRelease } = await import("./contract-package-release.ts");
  await runContractPackageRelease(process.argv.slice(3));
  process.exit(0);
}

// Only the website uses the inline publisher. An unhandled surface, plan
// verb or dry-run flag must never fall through to a real Pages upload.
if (selected !== WEBSITE.surface || process.argv.length !== 3) {
  die("the website publisher accepts only takosumi-website with no arguments");
}

function git(...args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function run(command, args) {
  return execFileSync(command, args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function walk(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...walk(path));
    else found.push(path);
  }
  return found;
}

// provenance: 公開バイト列を一つの commit に結び付ける。takosumi.com は
// production-routine class で、clean な worktree だけでは足りない — その commit が
// fetch 済みの origin/main から実際に取得できることまで要求する。以前はここが
// dirty 判定だけで、このマシンにしか存在しない commit を公開できた。
try {
  await requireCleanPushedSource("production-routine", { cwd: repo });
} catch (error) {
  die(error instanceof Error ? error.message : String(error));
}
const commit = git("rev-parse", "HEAD");
const branch = git("rev-parse", "--abbrev-ref", "HEAD");
const subject = git("log", "-1", "--format=%s");
process.stdout.write(`source ${commit} (${branch})\n`);

// The build is the gate for these bytes. The landing and the docs both have to
// compile, and a broken page fails here. The repository-wide `bun run check`
// covers the control plane, the dashboard and the runner — none of which can be
// broken by a documentation change, and all of which would block one.
process.stdout.write(`\n==> ${WEBSITE.build.join(" ")}\n`);
execFileSync(WEBSITE.build[0], WEBSITE.build.slice(1), {
  cwd: repo,
  stdio: "inherit",
});

const outputRoot = resolve(repo, WEBSITE.outputDir);
if (!existsSync(join(outputRoot, "index.html"))) {
  die(`${WEBSITE.outputDir}/index.html is missing after the build`);
}

// 公開されるバイト列に credential 形状のものが混ざっていないことを確認する。
const CREDENTIAL_SHAPES = [
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bsk_live_[0-9A-Za-z]{16,}/u,
  /\bgh[pousr]_[0-9A-Za-z]{30,}/u,
  /\bCLOUDFLARE_API_(?:TOKEN|KEY)\s*[=:]/u,
];
const published = walk(outputRoot);
const leaks = [];
for (const path of published) {
  const name = relative(outputRoot, path);
  if (/(^|\/)\.env(\.|$)|\.pem$|\.p12$|\.pfx$|\.key$/u.test(name)) {
    leaks.push(`${name}: credential-shaped file`);
    continue;
  }
  if (
    /\.(?:png|jpe?g|webp|avif|gif|ico|woff2?|ttf|otf|mp4|pdf|wasm)$/u.test(name)
  )
    continue;
  for (const shape of CREDENTIAL_SHAPES) {
    if (shape.test(readFileSync(path, "utf8")))
      leaks.push(`${name}: matches ${shape}`);
  }
}
if (leaks.length > 0) die("the built site contains credential material", leaks);

const indexDigest = digest(readFileSync(join(outputRoot, "index.html")));
process.stdout.write(
  `\ncandidate ${published.length} files, index.html sha256 ${indexDigest.slice(0, 16)}\n`,
);

// reversal: 戻し先を先に読む。読めなければ publish しない。
let previous = null;
try {
  const listed = run("wrangler", [
    "pages",
    "deployment",
    "list",
    "--project-name",
    WEBSITE.project,
  ]);
  previous =
    listed.match(
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/u,
    )?.[1] ?? null;
} catch (error) {
  die(`cannot read the current deployment list: ${error.message}`);
}
if (!previous) {
  die(
    "no previous production deployment was readable, so there is no revert point",
  );
}
process.stdout.write(`previous production deployment ${previous}\n`);

process.stdout.write(
  `\n==> publishing ${WEBSITE.outputDir} to ${WEBSITE.project}\n`,
);
let output;
try {
  output = run("wrangler", [
    "pages",
    "deploy",
    WEBSITE.outputDir,
    "--project-name",
    WEBSITE.project,
    "--branch",
    WEBSITE.productionBranch,
    "--commit-hash",
    commit,
    "--commit-message",
    subject,
    "--commit-dirty=false",
  ]);
} catch (error) {
  process.stderr.write(`${error.stdout ?? ""}${error.stderr ?? ""}\n`);
  die(
    "publication failed; production may be unchanged or partially updated. " +
      `Reconcile against deployment ${previous} before retrying.`,
  );
}
process.stdout.write(output);

const deploymentUrl = output.match(
  new RegExp(`https://[0-9a-z-]+\\.${WEBSITE.project}\\.pages\\.dev`, "u"),
)?.[0];
if (!deploymentUrl) {
  die(
    "the publication command printed no deployment URL, so the result is indeterminate; " +
      `read the authoritative deployment list before retrying (previous ${previous})`,
  );
}

// post-conditions: 実際に配られているバイト列が、いま build したものであること。
async function servedDigest(url) {
  const response = await fetch(url, {
    headers: { "cache-control": "no-cache" },
    redirect: "follow",
  });
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return digest(Buffer.from(await response.arrayBuffer()));
}

async function waitFor(url, expected, attempts) {
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      last = await servedDigest(url);
      if (last === expected) return true;
    } catch (error) {
      last = `error: ${error.message}`;
    }
    if (attempt < attempts)
      await new Promise((wake) => setTimeout(wake, 3000 * attempt));
  }
  process.stderr.write(`readback mismatch at ${url}: ${last}\n`);
  return false;
}

const immutableOk = await waitFor(deploymentUrl, indexDigest, 5);
const productionOk = await waitFor(`${WEBSITE.site}/`, indexDigest, 8);
// docs/ は別ビルドを重ねた区画なので、landing だけの一致では出ていない。
let docsOk = false;
try {
  docsOk = (await fetch(`${WEBSITE.site}/docs/`, { redirect: "follow" })).ok;
} catch {
  docsOk = false;
}

const result = {
  kind: "takos.deploy-result@v1",
  surface: WEBSITE.surface,
  target: `cloudflare-pages:${WEBSITE.project}`,
  commit,
  branch,
  indexDigest,
  files: published.length,
  deploymentUrl,
  previousDeployment: previous,
  immutableReadback: immutableOk ? "EXPECTED_CANDIDATE" : "MISMATCH",
  productionReadback: productionOk ? "EXPECTED_CANDIDATE" : "MISMATCH",
  docsReachable: docsOk,
  status: immutableOk && productionOk && docsOk ? "PUBLISHED" : "INDETERMINATE",
};
process.stdout.write(`\n${JSON.stringify(result, null, 2)}\n`);

if (result.status !== "PUBLISHED") {
  process.stderr.write(
    `\nthe published deployment ${deploymentUrl} exists but the post-conditions did not hold. ` +
      `Do not retry blindly: compare it against previous deployment ${previous} first.\n`,
  );
  process.exit(1);
}
