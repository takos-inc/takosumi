/**
 * Which installed apps use each connection, for the 接続 page.
 *
 * Derived from the caller's owner apps and each app's ProviderBinding set
 * (`GET /api/v1/capsules/:id/provider-bindings`). The control plane keeps
 * binding sets per app and has no owner-wide binding index, so this is a
 * bounded client fan-out: reads run a few at a time, and an app whose bindings
 * cannot be read makes the result incomplete rather than silently "unused".
 * Legacy workspace app listing is used only when `/api/v1/apps` is absent.
 */
import {
  type AccessibleApp,
  type Capsule,
  listAccessibleApps,
  listCapsules,
} from "./control-api-core.ts";
import { getCapsuleProviderBindingSet } from "./control-api-apps-read.ts";
import { locale, t } from "../i18n/index.ts";
import { readableAppTitle } from "./workspace-labels.ts";

export interface ConnectionUsageReadOptions {
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
  /** A return-link target is read first within the same bounded fan-out. */
  readonly priority?: {
    readonly capsuleId: string;
    readonly connectionId: string;
    readonly onVerified: (app: ConnectionAppRef) => void;
  };
}

export interface ConnectionAppRef {
  readonly capsuleId: string;
  readonly name: string;
}

export interface ConnectionUsage {
  /** connectionId → apps whose bindings name that connection. */
  readonly appsByConnection: ReadonlyMap<string, readonly ConnectionAppRef[]>;
  /** True when some app's bindings could not be read (or were not read). */
  readonly incomplete: boolean;
}

/** At most this many binding reads run at once. */
export const CONNECTION_USAGE_CONCURRENCY = 4;
/** Apps beyond this many are not inspected; the result says it is incomplete. */
export const CONNECTION_USAGE_APP_LIMIT = 200;

type Deps = {
  readonly listAccessibleApps?: (
    signal?: AbortSignal,
    owner?: { readonly cache?: "no-store"; readonly isCurrent?: () => boolean },
  ) => ReturnType<typeof listAccessibleApps>;
  readonly listCapsules: (workspaceId: string) => Promise<readonly Capsule[]>;
  readonly getBindingSet: (
    capsuleId: string,
    options?: Pick<ConnectionUsageReadOptions, "signal" | "isCurrent"> & { readonly cache?: "no-store" },
  ) => ReturnType<typeof getCapsuleProviderBindingSet>;
};

const DEFAULT_DEPS: Deps = {
  listAccessibleApps,
  listCapsules: (workspaceId) =>
    listCapsules(workspaceId, { includeDestroyed: false }),
  getBindingSet: getCapsuleProviderBindingSet,
};

function appTitle(
  id: string,
  name: string | undefined,
  displayName: string | { readonly ja?: string; readonly en?: string } | undefined,
): string | undefined {
  const language = locale();
  const localized = typeof displayName === "string"
    ? displayName
    : displayName?.[language] || displayName?.ja || displayName?.en;
  return readableAppTitle(localized, id) ?? readableAppTitle(name, id);
}

interface CandidateAppRef extends ConnectionAppRef {
  readonly disambiguator?: string;
}

function uniqueAppNames(apps: readonly CandidateAppRef[]): ConnectionAppRef[] {
  const byName = new Map<string, CandidateAppRef[]>();
  for (const app of apps) {
    const group = byName.get(app.name) ?? [];
    group.push(app);
    byName.set(app.name, group);
  }
  const uniqueNames = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length === 1) continue;
    const disambiguators = group.map((app) => app.disambiguator);
    const distinctHumanNames = disambiguators.every((name): name is string => Boolean(name)) &&
      new Set(disambiguators).size === group.length;
    const sorted = [...group].sort((a, b) => a.capsuleId.localeCompare(b.capsuleId));
    sorted.forEach((app, index) => {
      uniqueNames.set(
        app.capsuleId,
        distinctHumanNames
          ? `${app.name} · ${app.disambiguator}`
          : `${app.name} (${index + 1})`,
      );
    });
  }
  // Preserve the API's source order so the bounded first page covers the same
  // owner apps as before; only labels are derived from the stable IDs above.
  return apps.map((app) => ({
    capsuleId: app.capsuleId,
    name: uniqueNames.get(app.capsuleId) ?? app.name,
  }));
}

export async function loadConnectionUsage(
  workspaceId?: string,
  deps: Deps = DEFAULT_DEPS,
  options: ConnectionUsageReadOptions = {},
): Promise<ConnectionUsage> {
  const requestOptions = {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.isCurrent ? { isCurrent: options.isCurrent } : {}),
  };
  if (options.isCurrent && !options.isCurrent()) {
    return { appsByConnection: new Map(), incomplete: true };
  }
  const accessibleApps = deps.listAccessibleApps
    ? await deps.listAccessibleApps(options.signal, { cache: "no-store", ...requestOptions })
    : undefined;
  if (options.isCurrent && !options.isCurrent()) {
    return { appsByConnection: new Map(), incomplete: true };
  }
  let capsules: readonly Capsule[];
  let ownerApps: readonly ConnectionAppRef[];
  if (accessibleApps === undefined) {
    // A missing apps route is safe to bridge only if a known legacy workspace
    // is available. Without one, usage is unknown rather than empty.
    if (!workspaceId) return { appsByConnection: new Map(), incomplete: true };
    capsules = (await deps.listCapsules(workspaceId)).filter(
      (capsule) => capsule.status !== "destroyed",
    );
    ownerApps = uniqueAppNames(capsules.map((capsule) => ({
      capsuleId: capsule.id,
      name: appTitle(capsule.id, capsule.name, capsule.displayName) ??
        readableAppTitle(capsule.slug, capsule.id) ?? t("conn.apps.unnamed"),
      disambiguator: readableAppTitle(capsule.name, capsule.id) ??
        readableAppTitle(capsule.slug, capsule.id),
    })));
  } else {
    // Members do not receive the owner's connection inventory; never include
    // their apps in the connection-impact read either.
    ownerApps = uniqueAppNames(accessibleApps
      .filter((app) => app.role === "owner")
      .map(accessibleAppRef));
  }
  const firstPage = ownerApps.slice(0, CONNECTION_USAGE_APP_LIMIT);
  const priorityApp = options.priority && ownerApps.find(
    (app) => app.capsuleId === options.priority!.capsuleId,
  );
  const inspected = priorityApp
    ? [priorityApp, ...firstPage.filter((app) => app.capsuleId !== priorityApp.capsuleId)].slice(
      0,
      CONNECTION_USAGE_APP_LIMIT,
    )
    : firstPage;
  let incomplete = inspected.length < ownerApps.length;
  const apps = new Map<string, ConnectionAppRef[]>();
  let next = 0;
  const worker = async () => {
    while (next < inspected.length) {
      const app = inspected[next++]!;
      try {
        const set = await deps.getBindingSet(app.capsuleId, { cache: "no-store", ...requestOptions });
        if (options.isCurrent && !options.isCurrent()) return;
        const seen = new Set<string>();
        const bindings = set?.bindings ?? [];
        for (const binding of bindings) {
          if (!binding.connectionId || seen.has(binding.connectionId)) continue;
          seen.add(binding.connectionId);
          const list = apps.get(binding.connectionId) ?? [];
          list.push(app);
          apps.set(binding.connectionId, list);
        }
        if (options.priority && priorityApp?.capsuleId === app.capsuleId &&
          bindings.some((binding) => binding.connectionId === options.priority!.connectionId)) {
          options.priority.onVerified(app);
        }
      } catch {
        incomplete = true;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(CONNECTION_USAGE_CONCURRENCY, inspected.length) },
      worker,
    ),
  );
  for (const list of apps.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }
  return { appsByConnection: apps, incomplete };
}

function accessibleAppRef(app: AccessibleApp): CandidateAppRef {
  return {
    capsuleId: app.capsuleId,
    name: appTitle(app.capsuleId, app.name, app.displayName) ?? t("conn.apps.unnamed"),
    disambiguator: readableAppTitle(app.name, app.capsuleId),
  };
}
