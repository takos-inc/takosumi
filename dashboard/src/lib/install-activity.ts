import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { INSTALL_ACTIVITY_PREFIX as PREFIX } from "./install-activity-key.ts";

/**
 * Browser-local pointers to install attempts the person explicitly started.
 * The stored values contain only opaque attempt ids and timestamps; all
 * authority and current status comes from the authenticated API read.
 */
export interface InstallActivityOwner {
  readonly principalId: string;
  readonly accountId: string;
  readonly workspaceId?: string;
}

export interface InstallActivityRecord {
  readonly attemptId: string;
  readonly at: number;
}

type StoredAttempt = InstallActivityRecord;

const MAX_ATTEMPTS = 4;
export const INSTALL_ACTIVITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SCOPES = 12;
const ATTEMPT_ID = /^gip_[a-f0-9]{16}$/u;

function scopeKey(owner: InstallActivityOwner): string | undefined {
  if (!owner.principalId || !owner.accountId) return;
  const tuple = [owner.principalId, owner.accountId, owner.workspaceId ?? undefined];
  return PREFIX + bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(tuple))));
}

function storage(): Storage | undefined {
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function readEntries(key: string, now = Date.now()): StoredAttempt[] {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(key) ?? "null");
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    return raw
      .filter((entry): entry is StoredAttempt => {
        if (!entry || typeof entry !== "object") return false;
        const value = entry as Record<string, unknown>;
        return typeof value.attemptId === "string" && ATTEMPT_ID.test(value.attemptId) &&
          typeof value.at === "number" && Number.isSafeInteger(value.at) &&
          value.at <= now && now - value.at < INSTALL_ACTIVITY_TTL_MS;
      })
      .filter((entry) => {
        if (seen.has(entry.attemptId)) return false;
        seen.add(entry.attemptId);
        return true;
      })
      .slice(0, MAX_ATTEMPTS);
  } catch {
    return [];
  }
}

function writeEntries(key: string, entries: readonly StoredAttempt[]): void {
  try {
    if (entries.length === 0) storage()?.removeItem(key);
    else storage()?.setItem(key, JSON.stringify(entries.slice(0, MAX_ATTEMPTS)));
  } catch {
    // The original URL can still show status if the browser refuses storage.
  }
}

function pruneScopes(currentKey: string): void {
  const store = storage();
  if (!store) return;
  try {
    const keys: { key: string; newest: number }[] = [];
    const scopedKeys = Array.from({ length: store.length }, (_, index) => store.key(index))
      .filter((key): key is string => Boolean(key?.startsWith(PREFIX)));
    for (const key of scopedKeys) {
      const entries = readEntries(key);
      if (entries.length === 0) store.removeItem(key);
      else keys.push({ key, newest: Math.max(...entries.map((entry) => entry.at)) });
    }
    keys.sort((a, b) => b.newest - a.newest);
    const keep = new Set(keys.slice(0, MAX_SCOPES - 1).map((entry) => entry.key));
    keep.add(currentKey);
    for (const { key } of keys) if (!keep.has(key)) store.removeItem(key);
  } catch {
    // Quota/security failures must not block a user initiated install.
  }
}

/** Set a pointer at dispatch. It is never evidence that the service accepted the action. */
export function rememberInstallActivity(owner: InstallActivityOwner, attemptId: string): void {
  const key = scopeKey(owner);
  if (!key || !ATTEMPT_ID.test(attemptId)) return;
  const now = Date.now();
  const entries = readEntries(key, now).filter((entry) => entry.attemptId !== attemptId);
  entries.unshift({ attemptId, at: now });
  writeEntries(key, entries);
  pruneScopes(key);
}

export function forgetInstallActivity(owner: InstallActivityOwner, attemptId: string): void {
  const key = scopeKey(owner);
  if (!key || !ATTEMPT_ID.test(attemptId)) return;
  const entries = readEntries(key);
  const remaining = entries.filter((entry) => entry.attemptId !== attemptId);
  if (remaining.length !== entries.length) writeEntries(key, remaining);
}

/** Untrusted local pointers only; callers must verify each id with the server. */
export function readInstallActivityIds(owner: InstallActivityOwner): readonly string[] {
  return readInstallActivityRecords(owner).map((entry) => entry.attemptId);
}

export function readInstallActivityRecords(owner: InstallActivityOwner): readonly InstallActivityRecord[] {
  const key = scopeKey(owner);
  return key ? readEntries(key) : [];
}

/** Other tabs may confirm or finish a job while this page remains open. */
export function onInstallActivityChange(
  owner: InstallActivityOwner,
  listener: () => void,
): () => void {
  const key = scopeKey(owner);
  if (!key || typeof window === "undefined") return () => undefined;
  const crossTab = (event: StorageEvent) => {
    if (event.key === key || event.key === null) listener();
  };
  window.addEventListener("storage", crossTab);
  return () => {
    window.removeEventListener("storage", crossTab);
  };
}
