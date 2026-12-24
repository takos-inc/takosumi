import { randomUuid } from "../../../lib/random-uuid.ts";

export const CONNECTION_LIST_RETURN_STATE_KEY = "takosumiConnectionListReturn";
const MAX_ENTRIES = 6;
const MAX_AGE_MS = 15 * 60_000;

interface ConnectionListReturn {
  readonly workspaceId: string | undefined;
  readonly connectionId: string;
  readonly capsuleId: string;
  readonly rowTop: number;
  readonly linkTop: number;
  readonly search?: string;
}

const entries = new Map<string, ConnectionListReturn & {
  readonly sessionIsCurrent: () => boolean;
  readonly expiresAt: number;
}>();

/** Only the link and local search the person actually followed are restored.
 * Never re-open unrelated connections or retain credentials/provider responses. */
export function rememberConnectionListReturn(
  input: ConnectionListReturn,
  sessionIsCurrent: () => boolean,
): string {
  const id = randomUuid();
  if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
  entries.set(id, { ...input, sessionIsCurrent, expiresAt: Date.now() + MAX_AGE_MS });
  return id;
}

/** The history entry contains an opaque key, meaningful only in this document. */
export function readConnectionListReturn(state: unknown, workspaceId: string | undefined) {
  if (!state || typeof state !== "object" || !(CONNECTION_LIST_RETURN_STATE_KEY in state)) return;
  const id = state[CONNECTION_LIST_RETURN_STATE_KEY];
  if (typeof id !== "string") return;
  const entry = entries.get(id);
  if (!entry) return;
  if (entry.expiresAt <= Date.now() || !entry.sessionIsCurrent() || entry.workspaceId !== workspaceId) {
    entries.delete(id);
    return;
  }
  return entry;
}
