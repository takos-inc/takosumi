/**
 * Presentation helpers used only by lazy detail panes of the installed-app
 * page (History, Version, Settings, What it created, and the lazy management
 * workspace). Kept separate from `lib/app-page.ts` so cold `/apps/:id`
 * Overview never loads history/inventory/cost/binding formatters.
 */
import type {
  CapsuleCurrentResourceInventory,
  CapsuleUsageSummary,
  ProviderBinding,
  PublicStateVersion,
  Run,
  RunPolicyReason,
  SourceSnapshot,
} from "./control-api.ts";
import { readableProviderSourceLabel } from "./provider-labels.ts";
import { providerName, versionLabel } from "./app-page.ts";

/** `https://github.com/o/r.git` → `github.com/o/r`. */
export function repositoryLabel(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\//u, "")
    .replace(/\.git$/u, "")
    .replace(/\/+$/u, "");
}

/**
 * The review a run calls for: a removal plan reviews an uninstall, a first
 * install's plan reviews the install, any other plan reviews a change.
 */
export function reviewPurposeForRun(
  type: Run["type"],
  applied: boolean,
): "install" | "apply" | "uninstall" {
  if (type === "destroy_plan" || type === "destroy_apply") return "uninstall";
  return applied ? "apply" : "install";
}

function isApplyType(type: Run["type"]): boolean {
  return type === "apply" || type === "destroy_apply";
}

function isPlanType(type: Run["type"]): boolean {
  return type === "plan" || type === "destroy_plan";
}

// --- history ----------------------------------------------------------------------

/** The Run types the app's history is told from, requested from the server. */
export const APP_HISTORY_RUN_TYPES: readonly Run["type"][] = [
  "plan",
  "apply",
  "destroy_plan",
  "destroy_apply",
  "state_recovery",
];

export type AppHistoryKind =
  | "install"
  | "update"
  | "rollback"
  | "version"
  | "settings"
  | "change"
  | "recovered"
  | "uninstall"
  | "apply_failed"
  | "uninstall_failed"
  | "review_failed"
  | "applying"
  | "policy_blocked"
  | "approval_waiting";

export interface AppHistoryEvent {
  readonly key: string;
  readonly kind: AppHistoryKind;
  readonly at: string;
  /** The run to open for the deep dive (failure reason, logs). */
  readonly runId: string;
  /** Version applied by this event, when the snapshot is known. */
  readonly version?: string;
  /** Why a policy blocked this plan or made it wait for an approval. */
  readonly policyReasons?: readonly RunPolicyReason[];
}

/** Older history pages read with "Show more", after the first page. */
export interface AppOlderHistory {
  /** The cursor the first older page was read with. */
  readonly startCursor: string;
  readonly runs: readonly Run[];
  readonly nextCursor?: string;
}

/**
 * The app's Runs from the first history page plus the older pages already
 * read. A refreshed first page keeps the older pages while it still reaches
 * them (same cursor, an overlapping run, or no further page); if new runs
 * pushed it so far that a gap could open, only the first page is kept.
 */
export function mergeAppHistoryPages(
  first: { readonly runs: readonly Run[]; readonly nextCursor?: string } | undefined,
  older: AppOlderHistory | undefined,
): { readonly runs: readonly Run[]; readonly nextCursor?: string } {
  if (!first) return { runs: [] };
  if (!older) return first;
  const firstIds = new Set(first.runs.map((run) => run.id));
  const contiguous = first.nextCursor === undefined ||
    first.nextCursor === older.startCursor ||
    older.runs.some((run) => firstIds.has(run.id));
  if (!contiguous) return first;
  const runs = [...first.runs, ...older.runs.filter((run) => !firstIds.has(run.id))];
  const nextCursor = first.nextCursor === undefined ? undefined : older.nextCursor;
  return nextCursor ? { runs, nextCursor } : { runs };
}

/** The source snapshot an applied run used (its own, or its Plan's). */
function snapshotIdOf(
  run: Run | undefined,
  runsById: ReadonlyMap<string, Run>,
): string | undefined {
  if (!run) return undefined;
  if (run.sourceSnapshotId) return run.sourceSnapshotId;
  const plan = run.planRunId ? runsById.get(run.planRunId) : undefined;
  return plan?.sourceSnapshotId;
}

/**
 * The version each applied StateVersion used, when its run and snapshot are
 * known. A StateVersion without that evidence has no entry.
 */
export function stateVersionLabels(input: {
  readonly stateVersions: readonly PublicStateVersion[];
  readonly runs: readonly Run[];
  readonly snapshots: readonly SourceSnapshot[];
}): ReadonlyMap<string, string> {
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const snapshotsById = new Map(
    input.snapshots.map((snapshot) => [snapshot.id, snapshot]),
  );
  const labels = new Map<string, string>();
  for (const version of input.stateVersions) {
    const snapshotId = snapshotIdOf(runsById.get(version.createdByRunId), runsById);
    const snapshot = snapshotId ? snapshotsById.get(snapshotId) : undefined;
    const label = snapshot
      ? versionLabel(snapshot.ref, snapshot.resolvedCommit)
      : undefined;
    if (label) labels.set(version.id, label);
  }
  return labels;
}

/**
 * This app's history, newest first, told from its own Runs (read page by page
 * from the server, so nothing depends on a Workspace-wide window). Applied
 * changes identify explicit rollbacks from their Plans. Other version and
 * settings changes use the StateVersion each one created and the snapshot it
 * used; when that evidence is not loaded the event only says a change was applied. Failed
 * and running attempts, plans a policy blocked and plans waiting for an
 * approval are listed too. A plan that was simply reviewed is not an event.
 */
export function appRunHistory(input: {
  readonly runs: readonly Run[];
  readonly stateVersions: readonly PublicStateVersion[];
  readonly snapshots: readonly SourceSnapshot[];
  /** The version the current StateVersion runs, from the app view. */
  readonly current?: {
    readonly stateVersionId?: string;
    readonly ref: string;
    readonly commit: string;
  };
}): readonly AppHistoryEvent[] {
  const runsById = new Map(input.runs.map((run) => [run.id, run]));
  const snapshotsById = new Map(
    input.snapshots.map((snapshot) => [snapshot.id, snapshot]),
  );
  const versionsByRun = new Map(
    input.stateVersions.map((version) => [version.createdByRunId, version]),
  );
  const versionsByGeneration = [...input.stateVersions].sort(
    (a, b) => a.generation - b.generation,
  );
  const labelFor = (
    version: PublicStateVersion | undefined,
    snapshotId: string | undefined,
  ): string | undefined => {
    const snapshot = snapshotId ? snapshotsById.get(snapshotId) : undefined;
    if (snapshot) return versionLabel(snapshot.ref, snapshot.resolvedCommit);
    const current = input.current;
    return version && current && version.id === current.stateVersionId
      ? versionLabel(current.ref, current.commit)
      : undefined;
  };
  const appliedKind = (run: Run): { kind: AppHistoryKind; version?: string } => {
    const version = versionsByRun.get(run.id);
    const snapshotId = snapshotIdOf(run, runsById);
    const label = labelFor(version, snapshotId);
    const plan = run.planRunId ? runsById.get(run.planRunId) : undefined;
    const earlier = version
      ? versionsByGeneration.filter((item) => item.generation < version.generation)
      : [];
    // A failed Apply can keep a partial State. Resuming it is planned as a
    // rollback to that State, but returns to no completed version.
    const partial = (item: PublicStateVersion | undefined) =>
      item !== undefined && (item.applyFailed === true || runsById.get(item.createdByRunId)?.status === "failed");
    const last = earlier.at(-1);
    if (plan?.type === "plan" && plan.capsuleId === run.capsuleId &&
      plan.workspaceId === run.workspaceId && plan.origin?.kind === "rollback" &&
      !(plan.origin.stateVersionId === last?.id && partial(last))) {
      return { kind: "rollback", ...(label ? { version: label } : {}) };
    }
    // The first completed Apply is the install, once every earlier State is
    // known to come from a failed one.
    if (version && earlier.length === version.generation - 1 && earlier.every(partial)) {
      return { kind: "install", ...(label ? { version: label } : {}) };
    }
    const previous = earlier.filter((item) => !partial(item)).at(-1);
    const previousSnapshot = previous
      ? snapshotIdOf(runsById.get(previous.createdByRunId), runsById)
      : undefined;
    if (!version || !snapshotId || !previousSnapshot) {
      return { kind: "change", ...(label ? { version: label } : {}) };
    }
    if (snapshotId === previousSnapshot) return { kind: "settings" };
    const before = snapshotsById.get(previousSnapshot);
    const after = snapshotsById.get(snapshotId);
    const kind: AppHistoryKind = before && after && after.fetchedAt < before.fetchedAt
      ? "version"
      : "update";
    return { kind, ...(label ? { version: label } : {}) };
  };

  const events: AppHistoryEvent[] = [];
  for (const run of input.runs) {
    const at = run.finishedAt ?? run.startedAt ?? run.createdAt;
    const base = { key: `run:${run.id}`, at, runId: run.id } as const;
    const reasons = run.policyReasons && run.policyReasons.length > 0
      ? { policyReasons: run.policyReasons }
      : {};
    if (run.type === "state_recovery") {
      if (run.status === "succeeded") events.push({ ...base, kind: "recovered" });
      else if (run.status === "failed") events.push({ ...base, kind: "apply_failed" });
      continue;
    }
    if (isApplyType(run.type)) {
      const removal = run.type === "destroy_apply";
      if (run.status === "succeeded") {
        events.push(removal ? { ...base, kind: "uninstall" } : { ...base, ...appliedKind(run) });
      } else if (run.status === "failed") {
        events.push({ ...base, kind: removal ? "uninstall_failed" : "apply_failed" });
      } else if (run.status === "queued" || run.status === "running") {
        events.push({ ...base, kind: "applying", at: run.startedAt ?? run.createdAt });
      }
      continue;
    }
    if (!isPlanType(run.type)) continue;
    const blocked =
      (run.status === "succeeded" && run.policyStatus !== undefined && run.policyStatus !== "pass") ||
      run.errorCode === "policy_denied";
    if (blocked) events.push({ ...base, kind: "policy_blocked", ...reasons });
    else if (run.status === "waiting_approval") {
      events.push({ ...base, kind: "approval_waiting", at: run.createdAt, ...reasons });
    } else if (run.status === "failed") events.push({ ...base, kind: "review_failed" });
  }
  return events.sort(
    (a, b) => b.at.localeCompare(a.at) || b.key.localeCompare(a.key),
  );
}

// --- what the app created ----------------------------------------------------------

export interface ResourceGroupItem {
  readonly label: string;
  readonly count: number;
}

export interface ResourceGroup {
  /** Provider key the group is about (`cloudflare`, `aws`, …). */
  readonly key: string;
  readonly label: string;
  readonly providerSource?: string;
  readonly items: readonly ResourceGroupItem[];
  readonly total: number;
}

function providerKeyOf(resource: {
  readonly type: string;
  readonly providerSource?: string;
}): string {
  if (resource.providerSource) {
    const tail = resource.providerSource.trim().split("/").filter(Boolean).at(-1);
    if (tail) return tail.toLowerCase();
  }
  const prefix = resource.type.trim().split(".").at(-1)?.split("_")[0];
  return (prefix || resource.type).toLowerCase();
}

/**
 * Readable name for a resource type within its provider:
 * `cloudflare_workers_script` → `Workers Script`. The provider word is the
 * group heading, so it is not repeated on every row.
 */
export function resourceTypeLabel(type: string, providerKey?: string): string {
  const tail = type.trim().split(".").at(-1) ?? type;
  const words = tail.split("_").map((word) => word.trim()).filter(Boolean);
  if (providerKey && words.length > 1 && words[0]!.toLowerCase() === providerKey) {
    words.shift();
  }
  if (words.length === 0) return type;
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** The recorded inventory, grouped by cloud with counts per readable type. */
export function groupInventoryResources(
  resources: readonly { readonly type: string; readonly providerSource?: string }[],
): readonly ResourceGroup[] {
  interface Accumulator {
    providerSource?: string;
    readonly counts: Map<string, number>;
    total: number;
  }
  const groups = new Map<string, Accumulator>();
  for (const resource of resources) {
    const key = providerKeyOf(resource);
    const group: Accumulator = groups.get(key) ?? { counts: new Map(), total: 0 };
    if (!group.providerSource && resource.providerSource) {
      group.providerSource = resource.providerSource;
    }
    const label = resourceTypeLabel(resource.type, key);
    group.counts.set(label, (group.counts.get(label) ?? 0) + 1);
    group.total += 1;
    groups.set(key, group);
  }
  return [...groups.entries()]
    .map(([key, group]) => ({
      key,
      label: readableProviderSourceLabel(group.providerSource ?? key),
      ...(group.providerSource ? { providerSource: group.providerSource } : {}),
      items: [...group.counts.entries()]
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
      total: group.total,
    }))
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
}

/** Recorded inventory resources, or `undefined` when none were recorded. */
export function recordedInventoryResources(
  inventory: CapsuleCurrentResourceInventory | undefined,
): readonly { readonly type: string; readonly providerSource?: string }[] | undefined {
  return inventory?.availability === "recorded" ? inventory.resources : undefined;
}

// --- cost --------------------------------------------------------------------------

/**
 * What the app page can honestly say about this app's running cost. An
 * unknown cost is never shown as free.
 */
export type AppCostState =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "not_recorded" }
  | { readonly kind: "unrated" }
  | {
      readonly kind: "rated";
      readonly usdMicros: number;
      readonly unratedEventCount: number;
    };

export function appCostState(
  summary: CapsuleUsageSummary | undefined,
  status: { readonly loading: boolean; readonly failed: boolean },
): AppCostState {
  if (status.failed) return { kind: "unavailable" };
  if (!summary) return status.loading ? { kind: "loading" } : { kind: "unavailable" };
  if (summary.eventCount === 0) return { kind: "not_recorded" };
  if (summary.ratedEventCount === 0) return { kind: "unrated" };
  return {
    kind: "rated",
    usdMicros: summary.usdMicros,
    unratedEventCount: summary.unratedEventCount,
  };
}

// --- provider connections ------------------------------------------------------------

/**
 * One label per provider row. The child alias only distinguishes rows when the
 * same provider appears more than once; otherwise the provider name is enough.
 */
export function providerRowLabels(
  bindings: readonly Pick<ProviderBinding, "provider" | "childAlias" | "rootAlias" | "alias">[],
): readonly string[] {
  const counts = new Map<string, number>();
  for (const binding of bindings) {
    const key = binding.provider.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return bindings.map((binding) => {
    const name = providerName(binding.provider);
    const repeated = (counts.get(binding.provider.trim().toLowerCase()) ?? 0) > 1;
    const alias = binding.childAlias ?? binding.rootAlias ?? binding.alias;
    return repeated && alias ? `${name} (${alias})` : name;
  });
}
