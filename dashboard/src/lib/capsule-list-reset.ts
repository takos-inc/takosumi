/**
 * Zero-dependency cache-clear bridge for `capsule-list.ts`.
 *
 * Allows routes such as `AppManagePage.tsx` to synchronously invalidate any
 * already-loaded workspace capsule list cache without statically importing
 * `capsule-list.ts` or fetching its chunk when it was never loaded.
 */
const clearListeners = new Set<(workspaceId?: string) => void>();

/** Register `clearCapsuleListCache` once when `capsule-list.ts` loads. */
export function registerCapsuleListCacheClear(
  fn: (workspaceId?: string) => void,
): () => void {
  clearListeners.add(fn);
  return () => {
    clearListeners.delete(fn);
  };
}

/** Synchronously clear every loaded capsule-list cache for `workspaceId` (or all). */
export function clearLoadedCapsuleListCache(workspaceId?: string): void {
  for (const clear of [...clearListeners]) {
    clear(workspaceId);
  }
}
