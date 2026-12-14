/**
 * Service id → current name for the selected Workspace, for screens whose
 * records carry only the opaque Capsule id (history, hosted resources,
 * Interface recovery). Deleted services are included because those records
 * outlive them. A failed read yields an empty map: callers fall back to the
 * unnamed wording or the id, never to an error.
 */
import { type Accessor, createMemo, createResource } from "solid-js";
import { listAccessibleApps } from "./control-api.ts";
import { listCapsulesCached } from "./capsule-list.ts";
import { readableAppTitle } from "./workspace-labels.ts";
import { readyOrUndefined } from "./resource-read.ts";

interface NamedService {
  readonly id: string;
  readonly name?: string;
  readonly displayName?: string | { readonly ja?: string; readonly en?: string };
}

export function localizedServiceNames(services: readonly NamedService[], lang: "ja" | "en") {
  const byTitle = new Map<string, NamedService[]>();
  for (const service of services) {
    if (typeof service.id !== "string" || !service.id) continue;
    const display = service.displayName;
    const title = readableAppTitle(typeof display === "string" ? display : display?.[lang], service.id)
      ?? readableAppTitle(service.name, service.id);
    if (!title) continue;
    const group = byTitle.get(title);
    if (group) group.push(service);
    else byTitle.set(title, [service]);
  }
  const names = new Map<string, string>();
  for (const [title, rows] of byTitle) {
    if (rows.length === 1) {
      names.set(rows[0]!.id, title);
      continue;
    }
    // Distinguish duplicate display names without grouping usage by name.
    // Numbering is for this list only and independent of usage/page order.
    const distinct = new Set(rows.map(row => readableAppTitle(row.name, row.id))).size === rows.length;
    rows.sort((a, b) => a.id.localeCompare(b.id));
    rows.forEach(({ id, name }, index) => {
      const suffix = distinct && readableAppTitle(name, id);
      names.set(id, suffix && suffix !== title ? `${title} · ${suffix}` : `${title} (${index + 1})`);
    });
  }
  return names;
}

export function createServiceNames(
  workspaceId: () => string | null | undefined,
  displayLocale?: () => "ja" | "en",
): Accessor<ReadonlyMap<string, string>> & { readonly loading: Accessor<boolean> } {
  const [services] = createResource(
    () => ({ workspaceId: workspaceId() || undefined }),
    async (key) => {
      const apps = await listAccessibleApps();
      if (apps !== undefined) return apps.map((app) => ({ id: app.capsuleId, name: app.name, displayName: app.displayName }));
      return key.workspaceId ? await listCapsulesCached(key.workspaceId, { includeDestroyed: true }) : [];
    },
  );
  const names = createMemo(() => {
    const rows = readyOrUndefined(services) ?? [];
    const lang = displayLocale?.();
    return lang ? localizedServiceNames(rows, lang) : new Map(rows.map(row => [row.id, row.name]));
  });
  return Object.assign(names, { loading: () => services.loading });
}
