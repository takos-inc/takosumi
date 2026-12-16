import type { AppOlderHistory } from "../../lib/app-page-details.ts";
import type { CapsuleRunPage } from "../../lib/control-api-runs.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { registerAppHistoryClear } from "./app-history-reset.ts";

interface HistoryReturn {
  readonly appId: string;
  readonly owner: string;
  readonly runId: string;
  readonly viewTop: number;
  readonly first: CapsuleRunPage;
  readonly older?: AppOlderHistory;
  /** Pages after the bounded cached prefix; replay only to the saved Run. */
  readonly olderReplayPageCount?: number;
}

const MAX_ENTRIES = 6;
/** Never resume more pages than a short, bounded portion of prior user browsing. */
const MAX_HISTORY_RETURN_REPLAY_PAGES = 8;
const MAX_APP_HISTORY_RETURN_ROWS = 100;

export type BrowsedHistory = AppOlderHistory & {
  readonly retained: AppOlderHistory;
  readonly overflowPages: number;
};

/** Only complete, contiguous pages fit in the return record. Once full,
 * keep its resume cursor and count subsequent pages, never their rows. */
export function appendAppHistory(
  current: BrowsedHistory | undefined,
  cursor: string,
  page: CapsuleRunPage,
): BrowsedHistory {
  const previous = current?.nextCursor === cursor ? current : undefined;
  const next = {
    startCursor: previous?.startCursor ?? cursor,
    runs: [...(previous?.runs ?? []), ...page.runs],
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
  if (next.runs.length <= MAX_APP_HISTORY_RETURN_ROWS) {
    return { ...next, retained: next, overflowPages: 0 };
  }
  return {
    ...next,
    retained: previous?.retained ?? { startCursor: cursor, runs: [], nextCursor: cursor },
    overflowPages: Math.min((previous?.overflowPages ?? 0) + 1, MAX_HISTORY_RETURN_REPLAY_PAGES),
  };
}

const MAX_AGE_MS = 15 * 60_000;
const entries = new Map<string, HistoryReturn & {
  readonly sessionIsCurrent: () => boolean;
  readonly expiresAt: number;
}>();

export function historyReturnKey(state: unknown): string | undefined {
  if (!state || typeof state !== "object" || !("takosumiAppHistory" in state)) return undefined;
  return typeof state.takosumiAppHistory === "string" ? state.takosumiAppHistory : undefined;
}

/** Browser history carries only a document-local token, never any Run data. */
export function rememberAppHistory(state: unknown, entry: HistoryReturn): string {
  const id = historyReturnKey(state) ?? randomUuid();
  entries.delete(id);
  if (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest) entries.delete(oldest);
  }
  const older = entry.older && entry.older.runs.length <= MAX_APP_HISTORY_RETURN_ROWS ? entry.older : undefined;
  entries.set(id, { ...entry, older, sessionIsCurrent: currentSessionCheck(), expiresAt: Date.now() + MAX_AGE_MS });
  return id;
}

export function readAppHistoryReturn(state: unknown) {
  const id = historyReturnKey(state);
  const entry = id ? entries.get(id) : undefined;
  if (id && entry && (entry.expiresAt <= Date.now() || !entry.sessionIsCurrent())) {
    entries.delete(id);
    return undefined;
  }
  return entry;
}

export function forgetAppHistory(appId: string) {
  for (const [id, entry] of entries) {
    if (entry.appId === appId) entries.delete(id);
  }
}

registerAppHistoryClear(forgetAppHistory);

export function forgetAppHistoryReturn(state: unknown, runId: string) {
  const id = historyReturnKey(state);
  if (id && entries.get(id)?.runId === runId) entries.delete(id);
}

/** A fresh authorized page must still lead directly into the saved page. */
export function historyReturnOlder(first: CapsuleRunPage, entry: HistoryReturn): AppOlderHistory | undefined {
  if (!first.nextCursor || !entry.older || entry.older.startCursor !== entry.first.nextCursor) return undefined;
  const boundary = first.runs.at(-1)?.id;
  return boundary && boundary === entry.first.runs.at(-1)?.id
    ? { ...entry.older, startCursor: first.nextCursor }
    : undefined;
}
