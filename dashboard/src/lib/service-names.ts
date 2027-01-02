import { batch, createMemo, createSignal } from "solid-js";
import { listAccessibleAppsPage, type AccessibleApp } from "./control-api.ts";
import { listCapsulesCached } from "./capsule-list.ts";
import { readableAppTitle } from "./workspace-labels.ts";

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

/** The name of each app under the address of its screens. */
export function appNamesByHostname(apps: readonly AccessibleApp[], lang: "ja" | "en"): ReadonlyMap<string, string> {
  const names = localizedServiceNames(apps.map(({ capsuleId: id, name, displayName }) => ({ id, name, displayName })), lang);
  const byHostname = new Map<string, string>();
  for (const { capsuleId, screens } of apps) {
    const name = names.get(capsuleId);
    for (const { url } of screens ?? []) {
      if (name && URL.canParse(url)) byHostname.set(new URL(url).hostname, name);
    }
  }
  return byHostname;
}

// Match the bounded account page traversal used by listAccessibleApps.
const MAX_NAME_PAGES = 100;

type NameRead = {
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly temporary: (error: unknown) => boolean;
};

/**
 * Use account pages only to label the history already on screen. Retain the
 * next cursor for Load more, never turn this partial list into app inventory.
 */
export function createServiceNames(
  workspaceId: () => string | null | undefined,
  displayLocale: () => "ja" | "en",
) {
  const [rows, setRows] = createSignal<readonly NamedService[]>([]);
  const [phase, setPhase] = createSignal<"idle" | "loading" | "failed" | "retrying" | "done">("idle");
  const names = createMemo(() => localizedServiceNames(rows(), displayLocale()));
  const indexed = new Map<string, NamedService>();
  const wanted = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let generation = 0;
  const loading = () => phase() === "loading" || phase() === "retrying";
  const retryable = () => phase() === "failed" || phase() === "retrying";
  const publish = () => setRows(Array.from(wanted).flatMap(id => indexed.get(id) ?? []));
  const missing = () => Array.from(wanted).some(id => !indexed.has(id));

  function clear() {
    generation++;
    cursor = undefined;
    indexed.clear();
    wanted.clear();
    cursors.clear();
    batch(() => { setRows([]); setPhase("idle"); });
  }

  async function include(ids: readonly string[], scope: NameRead, retry = false) {
    if (scope.signal.aborted || !scope.isCurrent()) return;
    const key = { workspaceId: workspaceId() || undefined };
    const readGeneration = generation;
    const current = () => generation === readGeneration && !scope.signal.aborted &&
      scope.isCurrent() && key.workspaceId === (workspaceId() || undefined);
    const size = wanted.size;
    for (const id of ids) if (id) wanted.add(id);
    if (wanted.size !== size) publish();
    if (loading() || phase() === "done" || (retryable() && !retry) || !missing()) return;
    const previousPhase = phase();
    let settled = false;
    setPhase(retry ? "retrying" : "loading");
    try {
      while (current() && missing()) {
        // A different screen may have populated the shared list before
        // access changed. Keep each page and explicit retry in this view.
        const page = await listAccessibleAppsPage(cursor, scope.signal, "", { isCurrent: current });
        if (!current()) return;
        if (!page) {
          // Only an absent account route can fall back to the legacy list.
          const legacy = key.workspaceId
            ? await listCapsulesCached(key.workspaceId, { includeDestroyed: true })
            : [];
          if (!current()) return;
          for (const { id, name, displayName } of legacy) indexed.set(id, { id, name, displayName });
          settled = true;
          batch(() => { publish(); setPhase("done"); });
          return;
        }

        for (const { capsuleId: id, name, displayName } of page.apps) indexed.set(id, { id, name, displayName });
        cursor = page.nextCursor;
        publish();
        if (!cursor || cursors.has(cursor) || cursors.size + 1 >= MAX_NAME_PAGES) {
          settled = true;
          setPhase("done");
          return;
        }
        cursors.add(cursor);
      }
      if (current()) {
        settled = true;
        setPhase("idle");
      }
    } catch (error) {
      if (!current()) return;
      if (scope.temporary(error)) {
        // Leave known rows visible. Retry resumes the same unread cursor.
        settled = true;
        setPhase("failed");
      } else {
        settled = true;
        batch(() => { clear(); setPhase("done"); });
      }
    } finally {
      if (!settled && generation === readGeneration) {
        setPhase(previousPhase === "failed" ? "failed" : "idle");
      }
    }
  }
  return { names, include, clear, loading, retryable };
}
