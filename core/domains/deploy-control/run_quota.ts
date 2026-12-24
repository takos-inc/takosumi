/**
 * Operator-configured free-tier container Run quotas and resource caps.
 *
 * All limits are strictly opt-in via environment variables so self-hosted OSS
 * deployments remain unrestricted by default. When configured, quotas are
 * enforced across all container-spawning Run creation paths (Plan, Apply,
 * Destroy, DriftCheck, SourceSync, CompatibilityCheck, Backup, Restore) and
 * across resource creation paths (Capsules, Sources, Connections), using
 * D1-safe bounded queries over the existing control tables (no schema
 * migrations required).
 */
import {
  AUTO_SYNC_DISABLED_REASON,
  OpenTofuControllerError,
  RunQuotaExceededError,
  SOURCE_BUILD_DISABLED_REASON,
} from "./errors.ts";

export const RUN_QUOTA_MAX_CONCURRENT_ENV = "TAKOSUMI_RUN_QUOTA_MAX_CONCURRENT";
export const RUN_QUOTA_MAX_PER_DAY_ENV = "TAKOSUMI_RUN_QUOTA_MAX_PER_DAY";
export const RUN_QUOTA_MAX_PER_MONTH_ENV = "TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH";
export const RUN_QUOTA_MAX_DURATION_MS_ENV =
  "TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS";
export const RUN_QUOTA_EFFECTIVE_AT_ENV = "TAKOSUMI_RUN_QUOTA_EFFECTIVE_AT";
export const FREE_DISABLE_AUTO_SYNC_ENV = "TAKOSUMI_FREE_DISABLE_AUTO_SYNC";
export const DISABLE_SOURCE_BUILD_ENV = "TAKOSUMI_DISABLE_SOURCE_BUILD";
export const FREE_MAX_CAPSULES_ENV = "TAKOSUMI_FREE_MAX_CAPSULES";
export const FREE_MAX_SOURCES_ENV = "TAKOSUMI_FREE_MAX_SOURCES";
export const FREE_MAX_CONNECTIONS_ENV = "TAKOSUMI_FREE_MAX_CONNECTIONS";

export const ROLLING_DAY_MS = 24 * 60 * 60 * 1000;
export const ROLLING_MONTH_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Verified platform-fault terminal failure codes that are exempted from user
 * rolling daily/monthly run quotas (`maxPerDay` / `maxPerMonth`) and used to
 * suppress first-failure noise on background sweeps.
 */
export const PLATFORM_FAULT_RUN_ERROR_CODES = [
  "runner_infrastructure_retry_exhausted",
  "capacity_exhausted",
  "container_unavailable",
  "substrate_reset",
  "credential_service_unavailable",
] as const;

const PLATFORM_FAULT_RUN_ERROR_CODE_SET: ReadonlySet<string> = new Set(
  PLATFORM_FAULT_RUN_ERROR_CODES,
);

export function isPlatformFaultRunErrorCode(
  code: string | undefined,
): boolean {
  return typeof code === "string" && PLATFORM_FAULT_RUN_ERROR_CODE_SET.has(code);
}

export interface OperatorRunQuotaConfig {
  readonly maxConcurrent?: number;
  readonly maxPerDay?: number;
  readonly maxPerMonth?: number;
  readonly maxDurationMs?: number;
  readonly effectiveAtMs?: number;
  readonly disableAutoSync?: boolean;
  readonly disableSourceBuild?: boolean;
  readonly maxCapsules?: number;
  readonly maxSources?: number;
  readonly maxConnections?: number;
}

export interface RunQuotaCountWindow {
  readonly daySinceMs: number;
  readonly monthSinceMs: number;
  /** Optional timing for the personal readout only. Admissions need counts alone. */
  readonly includeRollingEstimate?: true;
}

export interface RunQuotaUsageCounts {
  readonly active: number;
  readonly lastDay: number;
  readonly lastMonth: number;
  /** Internal only. A negative minimum means the window contains another or unknown actor. */
  readonly oldestDayMs?: number;
  readonly oldestMonthMs?: number;
}

export interface FreeTierResourceCounts {
  readonly capsules: number;
  /** Concurrent untouched unapplied drafts (`pending`, no state, zero apply/destroy/restore runs). */
  readonly untouchedDraftCapsules?: number;
  readonly sources: number;
  readonly connections: number;
}

/** Bounded concurrent cap on untouched unapplied draft Capsules per free-tier owner. */
export function freeTierUntouchedDraftCapsuleCap(maxCapsules: number): number {
  return Math.max(10, maxCapsules * 3);
}

export interface RunQuotaStatusScope {
  readonly workspaceId?: string;
  readonly accountId?: string;
  readonly includeRollingEstimate?: boolean;
}

export interface RunQuotaUsageSummary {
  /** Account-only estimate for one rolling slot, never an admission decision. */
  readonly rollingSlotEstimateAt?: string;
  readonly active: number;
  readonly maxConcurrent?: number;
  readonly usedToday: number;
  readonly maxPerDay?: number;
  readonly usedMonth: number;
  readonly maxPerMonth?: number;
  readonly maxDurationMs?: number;
  readonly disableAutoSync?: boolean;
  readonly resources?: {
    readonly capsules: number;
    readonly maxCapsules?: number;
    readonly sources: number;
    readonly maxSources?: number;
    readonly connections: number;
    readonly maxConnections?: number;
  };
}

export interface RunQuotaStoreReader {
  countWorkspaceRunQuotaUsage?(
    workspaceId: string,
    windows: RunQuotaCountWindow,
  ): Promise<RunQuotaUsageCounts>;
  countAccountRunQuotaUsage?(
    accountId: string,
    windows: RunQuotaCountWindow,
  ): Promise<RunQuotaUsageCounts>;
  countFreeTierResources?(input: {
    readonly workspaceId?: string;
    readonly ownerAccountId?: string;
  }): Promise<FreeTierResourceCounts>;
}

/**
 * Parses operator-configured free-tier Run quotas and abuse caps from env.
 * Returns `undefined` when none are set. Throws `TypeError` on malformed
 * non-empty values so operator config typos fail closed at boot.
 */
export function runQuotaConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): OperatorRunQuotaConfig | undefined {
  const maxConcurrent = parseOptionalPositiveInt(
    env[RUN_QUOTA_MAX_CONCURRENT_ENV],
    RUN_QUOTA_MAX_CONCURRENT_ENV,
  );
  const maxPerDay = parseOptionalPositiveInt(
    env[RUN_QUOTA_MAX_PER_DAY_ENV],
    RUN_QUOTA_MAX_PER_DAY_ENV,
  );
  const maxPerMonth = parseOptionalPositiveInt(
    env[RUN_QUOTA_MAX_PER_MONTH_ENV],
    RUN_QUOTA_MAX_PER_MONTH_ENV,
  );
  const maxDurationMs = parseOptionalPositiveInt(
    env[RUN_QUOTA_MAX_DURATION_MS_ENV],
    RUN_QUOTA_MAX_DURATION_MS_ENV,
  );
  const effectiveAtMs = parseOptionalTimestampMs(
    env[RUN_QUOTA_EFFECTIVE_AT_ENV],
    RUN_QUOTA_EFFECTIVE_AT_ENV,
  );
  const disableAutoSync = parseOptionalBooleanFlag(
    env[FREE_DISABLE_AUTO_SYNC_ENV],
    FREE_DISABLE_AUTO_SYNC_ENV,
  );
  const disableSourceBuild = parseOptionalBooleanFlag(
    env[DISABLE_SOURCE_BUILD_ENV],
    DISABLE_SOURCE_BUILD_ENV,
  );
  const maxCapsules = parseOptionalPositiveInt(
    env[FREE_MAX_CAPSULES_ENV],
    FREE_MAX_CAPSULES_ENV,
  );
  const maxSources = parseOptionalPositiveInt(
    env[FREE_MAX_SOURCES_ENV],
    FREE_MAX_SOURCES_ENV,
  );
  const maxConnections = parseOptionalPositiveInt(
    env[FREE_MAX_CONNECTIONS_ENV],
    FREE_MAX_CONNECTIONS_ENV,
  );
  const config: OperatorRunQuotaConfig = {
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    ...(maxPerDay !== undefined ? { maxPerDay } : {}),
    ...(maxPerMonth !== undefined ? { maxPerMonth } : {}),
    ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
    ...(effectiveAtMs !== undefined ? { effectiveAtMs } : {}),
    ...(disableAutoSync === true ? { disableAutoSync: true } : {}),
    ...(disableSourceBuild === true ? { disableSourceBuild: true } : {}),
    ...(maxCapsules !== undefined ? { maxCapsules } : {}),
    ...(maxSources !== undefined ? { maxSources } : {}),
    ...(maxConnections !== undefined ? { maxConnections } : {}),
  };
  return Object.keys(config).length > 0 ? config : undefined;
}

export function hasRunCountQuota(
  config: OperatorRunQuotaConfig | undefined,
): boolean {
  return (
    config !== undefined &&
    (config.maxConcurrent !== undefined ||
      config.maxPerDay !== undefined ||
      config.maxPerMonth !== undefined)
  );
}

export function hasResourceQuota(
  config: OperatorRunQuotaConfig | undefined,
): boolean {
  return (
    config !== undefined &&
    (config.maxCapsules !== undefined ||
      config.maxSources !== undefined ||
      config.maxConnections !== undefined)
  );
}

export function clampRunDeadline(
  deadlineAt: number | undefined,
  nowMs: number,
  maxDurationMs: number | undefined,
): number | undefined {
  if (maxDurationMs === undefined) return deadlineAt;
  const quotaDeadline = nowMs + maxDurationMs;
  return deadlineAt === undefined
    ? quotaDeadline
    : Math.min(deadlineAt, quotaDeadline);
}

export function runQuotaCountWindow(
  nowMs: number,
  config: OperatorRunQuotaConfig | undefined,
): RunQuotaCountWindow {
  const floor = config?.effectiveAtMs;
  const rawDay = nowMs - ROLLING_DAY_MS;
  const rawMonth = nowMs - ROLLING_MONTH_MS;
  return {
    daySinceMs: floor !== undefined ? Math.max(rawDay, floor) : rawDay,
    monthSinceMs: floor !== undefined ? Math.max(rawMonth, floor) : rawMonth,
  };
}

export interface EnforceRunQuotaOptions {
  /**
   * When true, enforce only `maxConcurrent` and bypass rolling daily/monthly
   * limits (`maxPerDay` / `maxPerMonth`), so users who exhausted their run cap
   * can still tear down (`destroy`) existing resources cleanly.
   */
  readonly concurrentOnly?: boolean;
}

export async function enforceWorkspaceRunQuota(
  store: RunQuotaStoreReader,
  workspaceId: string,
  config: OperatorRunQuotaConfig | undefined,
  nowMs = Date.now(),
  options?: EnforceRunQuotaOptions,
): Promise<void> {
  if (!hasRunCountQuota(config)) return;
  if (options?.concurrentOnly && config?.maxConcurrent === undefined) return;
  if (!store.countWorkspaceRunQuotaUsage) return;
  const counts = await store.countWorkspaceRunQuotaUsage(
    workspaceId,
    runQuotaCountWindow(nowMs, config),
  );
  assertRunQuotaCountsWithinLimit(counts, config!, options);
}

export async function enforceAccountRunQuota(
  store: RunQuotaStoreReader,
  accountId: string,
  config: OperatorRunQuotaConfig | undefined,
  nowMs = Date.now(),
  options?: EnforceRunQuotaOptions,
): Promise<void> {
  if (!hasRunCountQuota(config)) return;
  if (options?.concurrentOnly && config?.maxConcurrent === undefined) return;
  if (!store.countAccountRunQuotaUsage) return;
  const counts = await store.countAccountRunQuotaUsage(
    accountId,
    runQuotaCountWindow(nowMs, config),
  );
  assertRunQuotaCountsWithinLimit(counts, config!, options);
}

export function assertRunQuotaCountsWithinLimit(
  counts: RunQuotaUsageCounts,
  config: OperatorRunQuotaConfig,
  options?: EnforceRunQuotaOptions,
): void {
  if (
    config.maxConcurrent !== undefined &&
    counts.active >= config.maxConcurrent
  ) {
    throw new RunQuotaExceededError(
      "run_quota_concurrency_exceeded",
      `Concurrent run limit reached (${counts.active}/${config.maxConcurrent}). Wait for the active run to finish before starting another.`,
      {
        limit: config.maxConcurrent,
        current: counts.active,
        window: "concurrent",
        retryAfterSeconds: 15,
      },
    );
  }
  if (options?.concurrentOnly) return;
  if (config.maxPerDay !== undefined && counts.lastDay >= config.maxPerDay) {
    throw new RunQuotaExceededError(
      "run_quota_daily_exceeded",
      `Daily run limit reached (${counts.lastDay}/${config.maxPerDay} in the last 24 hours).`,
      {
        limit: config.maxPerDay,
        current: counts.lastDay,
        window: "day",
        retryAfterSeconds: 3600,
      },
    );
  }
  if (
    config.maxPerMonth !== undefined &&
    counts.lastMonth >= config.maxPerMonth
  ) {
    throw new RunQuotaExceededError(
      "run_quota_monthly_exceeded",
      `Monthly run limit reached (${counts.lastMonth}/${config.maxPerMonth} in the last 30 days).`,
      {
        limit: config.maxPerMonth,
        current: counts.lastMonth,
        window: "month",
        retryAfterSeconds: 86400,
      },
    );
  }
}

export interface EnforceFreeTierResourceQuotaOptions {
  /**
   * When false, enforce ONLY `counts.capsules < maxCapsules` and skip the
   * untouched-draft concurrency cap (used when promoting an existing draft via
   * `createApplyRun` so applying a draft at `untouchedDraftCapsules === draftLimit`
   * is never falsely blocked). Defaults to `true`.
   */
  readonly checkUntouchedDraftCap?: boolean;
}

export async function enforceFreeTierResourceQuota(
  store: RunQuotaStoreReader,
  resource: "capsules" | "sources" | "connections",
  scope: { readonly workspaceId?: string; readonly ownerAccountId?: string },
  config: OperatorRunQuotaConfig | undefined,
  options?: EnforceFreeTierResourceQuotaOptions,
): Promise<void> {
  if (!config || !store.countFreeTierResources) return;
  const limit =
    resource === "capsules"
      ? config.maxCapsules
      : resource === "sources"
        ? config.maxSources
        : config.maxConnections;
  if (limit === undefined) return;
  const counts = await store.countFreeTierResources(scope);
  const current = counts[resource];
  if (current < limit) {
    if (
      resource === "capsules" &&
      options?.checkUntouchedDraftCap !== false &&
      counts.untouchedDraftCapsules !== undefined
    ) {
      const draftLimit = freeTierUntouchedDraftCapsuleCap(limit);
      if (counts.untouchedDraftCapsules >= draftLimit) {
        throw new RunQuotaExceededError(
          "free_quota_capsules_exceeded",
          `Free-tier pending draft app limit reached (${counts.untouchedDraftCapsules}/${draftLimit}). Finish or discard an existing draft app before creating another.`,
          {
            limit: draftLimit,
            current: counts.untouchedDraftCapsules,
            resource: "capsules",
            scope: "drafts",
          },
        );
      }
    }
    return;
  }
  const code =
    resource === "capsules"
      ? "free_quota_capsules_exceeded"
      : resource === "sources"
        ? "free_quota_sources_exceeded"
        : "free_quota_connections_exceeded";
  const label =
    resource === "capsules"
      ? "app"
      : resource === "sources"
        ? "source"
        : "provider connection";
  throw new RunQuotaExceededError(
    code,
    `Free-tier ${label} limit reached (${current}/${limit}). Remove an existing ${label} before adding another.`,
    { limit, current, resource },
  );
}

export function assertAutoSyncAllowed(
  config: OperatorRunQuotaConfig | undefined,
): void {
  if (config?.disableAutoSync === true) {
    throw new OpenTofuControllerError(
      "permission_denied",
      "Automatic source polling is disabled on this deployment.",
      { reason: AUTO_SYNC_DISABLED_REASON },
    );
  }
}

export function assertSourceBuildAllowed(
  config: OperatorRunQuotaConfig | undefined,
): void {
  if (config?.disableSourceBuild === true) {
    throw new OpenTofuControllerError(
      "permission_denied",
      "Repository sourceBuild execution is disabled on this deployment.",
      { reason: SOURCE_BUILD_DISABLED_REASON },
    );
  }
}

// Only a window exactly at its limit will have room after its oldest
// counted run leaves. An over-limit window needs more than that one run.
// Never substitute a partial usage history or a member's timestamp.
function rollingSlotEstimate(
  counts: RunQuotaUsageCounts,
  config: OperatorRunQuotaConfig,
  windows: RunQuotaCountWindow,
  nowMs: number,
): string | undefined {
  if (config.maxConcurrent !== undefined && counts.active >= config.maxConcurrent) return undefined;
  let cutoff: number | undefined;
  for (const [used, limit, oldest, since, duration] of [
    [counts.lastDay, config.maxPerDay, counts.oldestDayMs, windows.daySinceMs, ROLLING_DAY_MS],
    [counts.lastMonth, config.maxPerMonth, counts.oldestMonthMs, windows.monthSinceMs, ROLLING_MONTH_MS],
  ] as const) {
    if (limit === undefined) continue;
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit <= 0) return undefined;
    if (used < limit) continue;
    if (used > limit || oldest === undefined || !Number.isSafeInteger(oldest) ||
        oldest <= 0 || oldest < since || oldest > nowMs) return undefined;
    cutoff = Math.max(cutoff ?? 0, oldest + duration);
  }
  if (cutoff === undefined) return undefined;
  // Quota windows include the cutoff millisecond. Show the first whole
  // minute strictly after every full window has freed a slot.
  const minute = new Date((Math.floor(cutoff / 60_000) + 1) * 60_000);
  return Number.isFinite(minute.getTime()) ? minute.toISOString() : undefined;
}

export async function readRunQuotaUsageSummary(
  store: RunQuotaStoreReader,
  scope: RunQuotaStatusScope,
  config: OperatorRunQuotaConfig | undefined,
  nowMs = Date.now(),
): Promise<RunQuotaUsageSummary | undefined> {
  if (!config) return undefined;
  const windows = runQuotaCountWindow(nowMs, config);
  let counts: RunQuotaUsageCounts = { active: 0, lastDay: 0, lastMonth: 0 };
  let rollingSlotEstimateAt: string | undefined;
  if (scope.workspaceId && store.countWorkspaceRunQuotaUsage) {
    counts = await store.countWorkspaceRunQuotaUsage(scope.workspaceId, windows);
  } else if (scope.accountId && store.countAccountRunQuotaUsage) {
    const estimate = scope.workspaceId === undefined && scope.includeRollingEstimate === true &&
      (config.maxPerDay !== undefined || config.maxPerMonth !== undefined);
    counts = await store.countAccountRunQuotaUsage(
      scope.accountId,
      estimate ? { ...windows, includeRollingEstimate: true } : windows,
    );
    if (estimate) rollingSlotEstimateAt = rollingSlotEstimate(counts, config, windows, nowMs);
  }
  let resources: RunQuotaUsageSummary["resources"];
  if (hasResourceQuota(config) && store.countFreeTierResources) {
    const resourceCounts = await store.countFreeTierResources({
      ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
      ...(scope.accountId ? { ownerAccountId: scope.accountId } : {}),
    });
    resources = {
      capsules: resourceCounts.capsules,
      ...(config.maxCapsules !== undefined
        ? { maxCapsules: config.maxCapsules }
        : {}),
      sources: resourceCounts.sources,
      ...(config.maxSources !== undefined
        ? { maxSources: config.maxSources }
        : {}),
      connections: resourceCounts.connections,
      ...(config.maxConnections !== undefined
        ? { maxConnections: config.maxConnections }
        : {}),
    };
  }
  return {
    active: counts.active,
    ...(config.maxConcurrent !== undefined
      ? { maxConcurrent: config.maxConcurrent }
      : {}),
    ...(rollingSlotEstimateAt ? { rollingSlotEstimateAt } : {}),
    usedToday: counts.lastDay,
    ...(config.maxPerDay !== undefined ? { maxPerDay: config.maxPerDay } : {}),
    usedMonth: counts.lastMonth,
    ...(config.maxPerMonth !== undefined
      ? { maxPerMonth: config.maxPerMonth }
      : {}),
    ...(config.maxDurationMs !== undefined
      ? { maxDurationMs: config.maxDurationMs }
      : {}),
    ...(config.disableAutoSync === true ? { disableAutoSync: true } : {}),
    ...(resources ? { resources } : {}),
  };
}

/**
 * Parses a Run's stored `created_at` column (which may be epoch-ms digits for
 * Plan/Apply/Restore runs or an ISO-8601 string for SourceSync/Backup/Compat
 * runs) into epoch milliseconds.
 */
export function parseRunCreatedAtMs(raw: string | number | undefined): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (/^\d+$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : 0;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseOptionalPositiveInt(
  raw: string | undefined,
  envName: string,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    throw new TypeError(`${envName} must be a positive integer`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${envName} must be a positive integer`);
  }
  return value;
}

function parseOptionalBooleanFlag(
  raw: string | undefined,
  envName: string,
): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new TypeError(`${envName} must be 1, 0, true, or false`);
}

function parseOptionalTimestampMs(
  raw: string | undefined,
  envName: string,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(trimmed)) {
    throw new TypeError(`${envName} must be an ISO-8601 UTC/offset timestamp`);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new TypeError(`${envName} must be a valid ISO-8601 timestamp`);
  }
  return parsed;
}
