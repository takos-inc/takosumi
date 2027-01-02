import type { D1Database } from "../../core/adapters/storage/d1.ts";
import type { CredentialRecipeHostComposition } from "takosumi-contract/credential-recipe-host";

export type { CredentialRecipeHostComposition } from "takosumi-contract/credential-recipe-host";
export type { D1Database, D1PreparedStatement, D1Result } from "../../core/adapters/storage/d1.ts";

export interface CloudflareWorkerEnv extends Record<string, unknown> {
  readonly TAKOSUMI_CONTROL_DB: D1Database;
  /**
   * `predeployed` disables request-time schema DDL and requires the complete
   * current migration ledger through a strict read-only check. OSS/self-host
   * defaults to `bootstrap`; hosted compositions must set this only after
   * running their reviewed predeploy gate.
   */
  readonly TAKOSUMI_CONTROL_D1_SCHEMA_MODE?: "bootstrap" | "predeployed";
  /**
   * Accounts-plane token store used only by the unified platform composition.
   * API-only/service-lane workers omit it, leaving Interface oauth2 delivery
   * fail-closed as NotReady.
   */
  readonly TAKOSUMI_ACCOUNTS_DB?: import("@takosjp/takosumi-accounts-service").D1Database;
  /**
   * Hosted compositions set `predeployed` after the reviewed Accounts
   * migration lane. Every Accounts store created by this Worker then assumes
   * the schema exists and performs no request-time DDL.
   */
  readonly TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE?: import("@takosjp/takosumi-accounts-service").D1AccountsSchemaMode;
  /** Bare operator origin used as the exact Interface OAuth resource base. */
  readonly TAKOSUMI_ACCOUNTS_ISSUER?: string;
  /** External OIDC issuer origin for direct RP mode (no env.HOSTED required). */
  readonly TAKOSUMI_SHARED_AUTH_ISSUER?: string;
  readonly TAKOSUMI_SHARED_AUTH_CLIENT_ID?: string;
  readonly TAKOSUMI_SHARED_AUTH_CLIENT_SECRET?: string;
  readonly TAKOSUMI_SHARED_AUTH_CLIENT_AUTH_METHOD?: string;
  readonly TAKOSUMI_SHARED_AUTH_SESSION_SECRET?: string;
  readonly TAKOSUMI_CAPSULE_OWNER_SUBJECT?: import("../../deploy/shared/runtime-composition/accounts_oidc_client_registration.ts").CapsuleOwnerSubjectPort;
  /** Private issuer entrypoint; never carries a signing key into this Worker. */
  readonly TAKOSUMI_FEDERATED_ASSERTION_ISSUER?: import("../../deploy/accounts-cloudflare/src/accounts-federated-assertion.ts").HostedFederatedAssertionPort;
  /** Explicit rollback switch for the Phase 3 legacy Workspace mutation freeze. */
  readonly TAKOSUMI_ACCOUNTS_WORKSPACE_MUTATIONS_FROZEN?: string;
  /** ISO date or HTTP-date announced as `Sunset` on legacy Workspace routes. */
  readonly TAKOSUMI_LEGACY_WORKSPACE_SUNSET?: string;
  /**
   * Host key for the private runtime-binding derivation. When a composition
   * materializes a Capsule's `runtimeBindingMaterialization` profile through
   * its own runtime-binding lane, the run-scoped provider input lane derives
   * the same bytes from this key so the two can never disagree.
   */
  readonly TAKOSUMI_RUNTIME_BINDING_DERIVATION_KEY?: string;
  readonly R2_ARTIFACTS: R2Bucket;
  /**
   * Source-archive bucket (`takosumi-source`). The OpenTofu runner DO persists
   * the deterministic source archive produced by a `source_sync` run here, under
   * the agreed key layout
   * `workspaces/{workspaceId}/sources/{sourceId}/snapshots/{snapshotId}/source.tar.zst`.
   * Separate from `R2_ARTIFACTS` (plan/run artifacts) so source bytes have their own
   * lifecycle. The binding is wired by the service lane; this type is additive.
   */
  readonly R2_SOURCE?: R2Bucket;
  /** OpenTofu state bucket (`takosumi-state`). Used from M2. */
  readonly R2_STATE?: R2Bucket;
  /** Optional private host custody for declared immutable state-version bytes. */
  readonly TAKOSUMI_ARTIFACT_STORAGE_USAGE?: import("./artifact-storage-usage.ts").ArtifactStorageUsagePort;
  /** Optional complete physical-store profile. Mutually exclusive with the
   * historical immutable-state subset; requires a qualified owner inventory. */
  readonly TAKOSUMI_STORED_SERVICE_USAGE?: import("./stored-service-usage.ts").StoredServiceUsagePort;
  readonly TAKOSUMI_STORED_OBJECT_OWNERS?: import("./stored-service-usage.ts").StoredObjectOwnerPort;
  /** Optional private reservation service paired with the complete store profile. */
  readonly TAKOSUMI_RUNNER_STORAGE_RESERVATIONS?: import("./stored-service-usage.ts").RunnerStorageReservations;
  /** Backup/export bucket (`takosumi-backups`, core-spec.md §26 / §33). */
  /**
   * Required, not optional: `checkPlatformBindings` calls it required and a
   * composition without it cannot take the backup its own recovery path
   * assumes. It used to be optional here while readiness demanded it, so the
   * type said one thing and `/readyz` said another.
   */
  readonly R2_BACKUPS: R2Bucket;
  readonly COORDINATION: DurableObjectNamespace;
  /**
   * Per-run Durable Object that is the sole GA execution authority. The create
   * path schedules it directly; the object drives controller dispatch, retries,
   * and terminal failure handling.
   */
  readonly RUN_OWNER?: DurableObjectNamespace;
  readonly RUNNER?: DurableObjectNamespace;
  /** Operator control-plane bearer for deploy-control routes mounted by hosts. */
  readonly TAKOSUMI_DEPLOY_CONTROL_TOKEN?: string;
  /**
   * Immutable release digests used to prove terminal OpenTofu mutations. These
   * are intentionally plain Worker vars rather than a mutable version id or a
   * label; the composing release tool injects them from its sealed entry bytes
   * and pinned runner image. A partial set is invalid and fails closed.
   */
  readonly TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST?: string;
  readonly TAKOSUMI_RUNNER_ARTIFACT_DIGEST?: string;
  readonly TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST?: string;
  /** Dedicated HMAC secret for generic, route-scoped run credentials. */
  readonly TAKOSUMI_RUN_CREDENTIAL_TOKEN_SECRET?: string;
  /** Private, operator-selected direct-method billing RPC service (Seam B). */
  readonly TAKOSUMI_BILLING?: import("takosumi-contract/billing").BillingRpcService;
  /**
   * Exact `1` requires the complete billing port even when a Workspace disables
   * OSS showback. Omission retains the self-host no-op default. Operator-only
   * composition; this is never a persisted Workspace billing mode.
   */
  readonly TAKOSUMI_BILLING_REQUIRED?: string;
  /** Operator-only staging restriction for observed Runner billing. */
  readonly TAKOSUMI_STAGING_RUNNER_WORKSPACE_ID?: string;
  /** Host-only container observations. Requires a predeployed v81 Control D1. */
  readonly TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS?: string;
  /** In-process host factory; cannot be used alongside TAKOSUMI_BILLING RPC. */
  readonly TAKOSUMI_BILLING_EXTENSION_FACTORY?: import("takosumi-contract/billing").BillingExtensionFactory;
  /**
   * Host-code projector for recoverable runtime routing/activation state.
   * Canonical Interface and Binding rows remain authority.
   */
  readonly TAKOSUMI_INTERFACE_PROJECTION_SINK?: import("takosumi-contract/interfaces").InterfaceProjectionSink;
  /**
   * Enables the optional, versioned operator-control MCP adapter at the
   * platform worker's `/mcp/operator-control/v1` route. The route is absent
   * unless this exact flag is `1`; authorization still requires a current
   * Principal `mcp.invoke` InterfaceBinding and invocation-time OAuth token.
   */
  readonly TAKOSUMI_OPERATOR_CONTROL_MCP_ENABLED?: string;
  /** Optional host-code proof for custom Interface OAuth2 resources. */
  readonly TAKOSUMI_INTERFACE_OAUTH2_RESOURCE_AUTHORIZER?: import("../../core/domains/interfaces/mod.ts").InterfaceOAuth2ResourceAuthorizer;
  /** Optional Cloudflare Rate Limiting bindings for upstream OAuth and deploy-control write endpoints. */
  readonly TAKOSUMI_UPSTREAM_OAUTH_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  readonly TAKOSUMI_CONTROL_WRITE_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
  readonly TAKOSUMI_ENVIRONMENT?: string;
  /**
   * Explicit hosted-staging policy opt-in for OpenTofu local-exec
   * provisioners. The composing Worker ignores this outside staging; it is
   * code-owned execution policy, not repository or public-config authority.
   */
  readonly TAKOSUMI_STAGING_ALLOW_LOCAL_EXEC?: string;
  /**
   * Runner performance knobs forwarded to the OpenTofu runner container. These
   * are non-secret operational settings: the plugin cache stores provider
   * binaries only. Keepalive is a legacy activity-expiry grace; every completed
   * non-indeterminate Run explicitly destroys its Run-scoped container.
   */
  readonly TAKOSUMI_RUNNER_KEEPALIVE_SECONDS?: string;
  readonly TAKOSUMI_RUNNER_CAPACITY_RETRY_ATTEMPTS?: string;
  readonly TAKOSUMI_RUNNER_CAPACITY_RETRY_BASE_MS?: string;
  readonly TAKOSUMI_OPENTOFU_PLUGIN_CACHE_DIR?: string;
  readonly TAKOSUMI_SOURCE_ARCHIVE_ZSTD_LEVEL?: string;
  readonly TAKOSUMI_PLAN_JSON_ARTIFACT_MAX_BYTES?: string;
  /**
   * Maximum auto-sync Sources a scheduled cron tick may enqueue. This is an
   * operator load-shedding knob for runner-backed source_sync runs.
   */
  readonly TAKOSUMI_SCHEDULED_SOURCE_POLL_BATCH?: string;
  /** Set to 0 to disable automatic Source archive retirement. */
  readonly TAKOSUMI_SOURCE_RETIREMENT_SWEEP_ENABLED?: string;
  /**
   * Local/private probe ingress opt-in for the `/internal/v1/*` HTTP seam.
   * Production edge deployments omit this so generic internal APIs stay 404.
   */
  readonly TAKOSUMI_EXPOSE_INTERNAL_EDGE?: string;
  readonly LOCAL_SUBSTRATE_TEST_BED?: string;
  readonly TAKOSUMI_LOCAL_OPENTOFU_RUNNER_URL?: string;
  /**
   * Operator-curated execution profiles. The built-in value is the
   * provider-neutral `opentofu-default`; extra ids represent execution
   * capabilities, not provider brands.
   */
  readonly TAKOSUMI_ENABLED_RUNNER_PROFILES?: string;
  /**
   * Host-code contribution for additional RunnerProfiles and their executor
   * adapters. This is a runtime object supplied by a composing Worker, not a
   * JSON/text var, provider catalog, or OpenTofu Output. The stock composition
   * contributes only the provider-neutral `opentofu-default` profile.
   */
  readonly TAKOSUMI_RUNNER_HOST_COMPOSITION?: RunnerHostComposition;
  /** Code-only registrations or operator-pinned JSON descriptor. The hosted RunOwner supplies its own durable receipt storage. */
  readonly TAKOSUMI_CUSTOMER_RUNNERS?: string | readonly import("./customer_runner_registration.ts").OwnerRunnerRegistration[];
  /**
   * Additive, code-only Credential Recipe contribution supplied by a trusted
   * composing Worker. This runtime object may contain driver functions and is
   * therefore never decoded from JSON/text vars, database rows, or Outputs.
   */
  readonly TAKOSUMI_CREDENTIAL_RECIPE_HOST_COMPOSITION?: CredentialRecipeHostComposition;
  /**
   * Complete host-code InstallConfig composition. The stock hosted worker
   * supplies no application profiles; an empty array is the normal default.
   * This runtime object is not a JSON/text var, Store listing, repository
   * manifest, or OpenTofu Output.
   */
  readonly TAKOSUMI_INSTALL_CONFIG_COMPOSITION?: readonly import("takosumi-contract/install-configs").InstallConfig[];
  /** Optional closed nonsecret {endpoint,prefix,maxBytes}; absence keeps the machine route off. */
  readonly TAKOSUMI_PRIVATE_RUN_FILES?: string;
  /** Immutable host-code projection of that descriptor, never a request or slot declaration. */
  readonly TAKOSUMI_PRIVATE_RUN_FILES_COMPOSITION?: import("./worker_service.ts").WorkerPrivateRunFilesComposition;
  /**
   * Optional default profile for generic Capsule plans when the public request
   * does not pass runnerProfileId. Must be one of the enabled runner profiles;
   * omitted uses `opentofu-default`.
   */
  readonly TAKOSUMI_DEFAULT_RUNNER_PROFILE_ID?: string;
  /**
   * Maximum time the request path waits for the runner-backed Capsule
   * compatibility source-file extraction. Compatibility checks are still
   * recorded as Runs by the control plane; this prevents a stuck runner DO from
   * holding `/api/v1/deploy` or dashboard compatibility requests open for
   * minutes before the caller receives an actionable failure.
   */
  readonly TAKOSUMI_COMPATIBILITY_CHECK_TIMEOUT_MS?: string;
  /**
   * Optional operator/Cloud release activation webhook. The URL may be a plain
   * Worker var; the token must be configured as a secret binding. This generic
   * bridge does not implement provider-specific publication in the OSS worker.
   */
  readonly TAKOSUMI_RELEASE_ACTIVATOR_URL?: string;
  readonly TAKOSUMI_RELEASE_ACTIVATOR_TOKEN?: string;
  /**
   * Non-secret R2 bucket name that stores source snapshots for this operator
   * environment. Release activation runs outside the Worker binding context, so
   * the webhook payload carries this as a bucket hint for the operator
   * materializer.
   */
  readonly TAKOSUMI_RELEASE_SOURCE_BUCKET?: string;
  readonly TAKOSUMI_PRODUCTION_HARDENING_GATE?: string;
  /**
   * Host-code hardening definitions composed with the generic OSS baseline.
   * This is a runtime object, not a text var or evidence source.
   */
  readonly TAKOSUMI_PLATFORM_HARDENING_CONTRIBUTIONS?: readonly import("takosumi-contract").PlatformHardeningContribution[];
  /**
   * Non-secret JSON gate bundle emitted by the production-hardening evidence
   * validator. Check-specific private documents stay outside the Worker.
   */
  readonly TAKOSUMI_PLATFORM_HARDENING_EVIDENCE?: string;
  /**
   * Operator-only operational capabilities advertised through
   * `/api/v1/capabilities`. CSV/whitespace list, JSON string array, or `all`.
   * This is for DB-backed config / CLI / API / runbook operations, not an
   * operator admin UI switch.
   */
  readonly TAKOSUMI_OPERATOR_CAPABILITIES?: string;
  /**
   * Cloud/Operator-only switch that lets verified operator-scoped managed
   * Provider Connections back Workspace OpenTofu runs. OSS/self-host default is
   * off unless the operator deliberately sets this.
   */
  readonly TAKOSUMI_ALLOW_OPERATOR_BACKED_PROVIDER_ENVS?: string;
  /**
   * `enabled` allocates an app-owned Source's new archives under its Capsule's
   * `apps/` root (TASK-0118 P9.1-f). Turn it on only once the configured Runner
   * image accepts `apps/` archive keys; absent or `disabled` keeps the Workspace
   * layout.
   */
  readonly TAKOSUMI_APP_SOURCE_ARCHIVE_ROOTS?: string;
  /**
   * Optional JSON array of operator-curated Takoform v1 Host presets exposed to
   * the Direct Login UI (`[{ id, label, labels?, endpoint }]`).
   */
  readonly TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS?: string;
  /**
   * Optional ADR 0043 standalone account origin for thin read-only account
   * handoff links (no billing HTML proxying or client-certificate mTLS).
   */
  readonly TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN?: string;
  /** Operator-reviewed HTTPS origin for payment setup. Never taken from a browser command. */
  readonly TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN?: string;
  /**
   * Private, explicit Takoserver Control RPC: account billing for the current
   * browser RP session, and the proof that an app's owner holds its address.
   */
  readonly TAKOSUMI_WEB_BILLING?: import("./takoserver_app_address.ts").TakoserverAppAddress & {
    webBilling(input: {
      v: 1;
      subject: string;
      sid: string;
      command: import("../../deploy/platform/web-billing.ts").WebBillingCommand;
    }): Promise<Response>;
  };
  /** Dedicated AES-GCM/HKDF state secret for Takoform v1 Direct Login flows. */
  readonly TAKOSUMI_TAKOFORM_V1_LOGIN_STATE_SECRET?: string;
  /**
   * When set to `"required"`, every Runner invocation executes on an ephemeral
   * user-billed Takoform `Container/2.0.0/` Resource (never Cloudflare Containers).
   */
  readonly TAKOSUMI_TAKOFORM_RUNNER_MODE?: string;
  /** Digest-pinned public OCI Runner image (`<registry>/<repo>@sha256:<64-hex>`). */
  readonly TAKOSUMI_TAKOFORM_RUNNER_IMAGE?: string;
  /** Private transport to the operator's execution Host. Never a user-selected URL. */
  readonly TAKOSUMI_EXECUTION_HOST?: { fetch(request: Request): Promise<Response> };
  /**
   * Optional comma/whitespace-separated provider allowlist ceiling enforced
   * across compatibility checks, policy evaluation, and Runner execution.
   * Unset keeps OSS self-host unrestricted.
   */
  readonly TAKOSUMI_ALLOWED_PROVIDERS?: string;
  /**
   * Set to `1` (or `true`) to require mirror-only provider installation in the
   * Runner across all plans, applies, destroys, and compatibility checks.
   */
  readonly TAKOSUMI_PROVIDER_MIRROR_ONLY?: string;
  /**
   * Set to `1` (or `true`) to enforce a deployment-wide hard ceiling forbidding
   * `local-exec` provisioners and `external` data sources across workspace
   * policy mutations, compatibility checks, and OpenTofu plan/apply execution.
   */
  readonly TAKOSUMI_FORBID_LOCAL_EXEC?: string;
  /** Optional operator-configured free-tier container Run quotas (unset = unlimited). */
  readonly TAKOSUMI_RUN_QUOTA_MAX_CONCURRENT?: string;
  readonly TAKOSUMI_RUN_QUOTA_MAX_PER_DAY?: string;
  readonly TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH?: string;
  readonly TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS?: string;
  readonly TAKOSUMI_RUN_QUOTA_EFFECTIVE_AT?: string;
  /** Optional free-tier abuse guard caps (unset = disabled/unlimited). */
  readonly TAKOSUMI_FREE_DISABLE_AUTO_SYNC?: string;
  readonly TAKOSUMI_DISABLE_SOURCE_BUILD?: string;
  readonly TAKOSUMI_FREE_MAX_CAPSULES?: string;
  readonly TAKOSUMI_FREE_MAX_SOURCES?: string;
  readonly TAKOSUMI_FREE_MAX_CONNECTIONS?: string;
  /** Optional operator legal/support metadata advertised via `/api/v1/capabilities`. */
  readonly TAKOSUMI_OPERATOR_NAME?: string;
  readonly TAKOSUMI_SUPPORT_EMAIL?: string;
  readonly TAKOSUMI_SUPPORT_URL?: string;
  /** Optional GitHub Provider Connection OAuth helper configuration. */
  readonly TAKOSUMI_GITHUB_OAUTH_CLIENT_ID?: string;
  readonly TAKOSUMI_GITHUB_OAUTH_CLIENT_SECRET?: string;
  readonly TAKOSUMI_GITHUB_OAUTH_REDIRECT_URI?: string;
  readonly TAKOSUMI_GITHUB_OAUTH_AUTHORIZATION_URL?: string;
  readonly TAKOSUMI_GITHUB_OAUTH_TOKEN_URL?: string;
  readonly TAKOSUMI_GITHUB_OAUTH_SCOPES?: string;
  /**
   * Optional comma-separated Apple `<TEAMID>.<bundle.id>` app identifiers
   * served at `/.well-known/apple-app-site-association` for `/install` Universal Links.
   */
  readonly TAKOSUMI_APPLE_APP_IDS?: string;
  /**
   * Optional JSON array of `{ packageName, sha256CertFingerprints }` entries
   * served at `/.well-known/assetlinks.json` for Android App Links.
   */
  readonly TAKOSUMI_ANDROID_APP_LINKS?: string;
}

/**
 * Open execution extension point owned by the operator's composition root.
 * Profile ids still have to be enabled explicitly through
 * `TAKOSUMI_ENABLED_RUNNER_PROFILES`; executor registry membership is the only
 * dispatch authority for a profile's `executorId`.
 */
export interface RunnerHostComposition {
  /** Trusted host code. Only a matching, enabled, immutable profile may launch. */
  readonly connectionRunners?: readonly Omit<import("./d1_connection_runner.ts").D1RunnerRegistration, "profile">[];
  readonly profiles: readonly import("@takosumi/internal/deploy-control-api").RunnerProfile[];
  readonly executors?: import("../../core/domains/deploy-control/mod.ts").OpenTofuRunnerExecutorRegistry;
  /**
   * Immutable release identities for newly terminal runner mutations. This is
   * host code, not a text/JSON setting; omitting it deliberately makes the
   * execution path fail closed rather than minting an identity from labels or
   * a mutable Worker version.
   */
  readonly executionEvidenceAuthority?: Pick<
    import("@takosumi/internal/deploy-control-api").RunExecutionAuthority,
    "controllerArtifact" | "runnerArtifact" | "executorArtifact"
  >;
}

export type OpenTofuRunAction =
  | "plan"
  | "apply"
  | "destroy"
  | "source_sync"
  | "compatibility_check"
  | "backup"
  | "restore";

export interface R2Bucket {
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null,
    options?: R2PutOptions,
  ): Promise<R2Object | null>;
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<R2Object | null>;
  list(options?: R2ListOptions): Promise<R2Objects>;
  delete(key: string): Promise<void>;
}

export interface R2PutOptions {
  /** R2 validates the streamed object against this SHA-256 checksum. */
  readonly sha256?: ArrayBuffer | string;
  readonly httpMetadata?: {
    readonly contentType?: string;
  };
  readonly customMetadata?: Record<string, string>;
  /** Cloudflare R2 conditional write fence. A failed condition returns null. */
  readonly onlyIf?: {
    readonly etagMatches?: string;
    readonly etagDoesNotMatch?: string;
    readonly uploadedBefore?: Date;
    readonly uploadedAfter?: Date;
  };
}

export interface R2ListOptions {
  readonly prefix?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly delimiter?: string;
  readonly startAfter?: string;
  readonly include?: readonly ("httpMetadata" | "customMetadata")[];
}

export interface R2Objects {
  readonly objects: readonly R2Object[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

export interface R2Object {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  /** Native unique upload identity; mandatory for the optional complete custody profile. */
  readonly version?: string;
  readonly uploaded: Date;
  readonly httpMetadata?: {
    readonly contentType?: string;
  };
  readonly customMetadata?: Record<string, string>;
}

export interface R2ObjectBody extends R2Object {
  /** Native R2 stream; older minimal adapters may expose only arrayBuffer. */
  readonly body?: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}

export interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}
