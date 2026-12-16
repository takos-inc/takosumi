/**
 * Zero-dependency cache-clear bridge for `app-history-return.ts`.
 *
 * Allows `app-management-reads.ts` to synchronously clear any saved history
 * return record on read refusal (401/403/404) without statically pulling
 * `app-history-return.ts` onto cold `/apps/:id` Overview loads.
 */
const clearListeners = new Set<(appId: string) => void>();

/** Register `forgetAppHistory` once when `app-history-return.ts` loads. */
export function registerAppHistoryClear(fn: (appId: string) => void): () => void {
  clearListeners.add(fn);
  return () => {
    clearListeners.delete(fn);
  };
}

/** Synchronously clear saved history return records for `appId` if loaded. */
export function forgetLoadedAppHistory(appId: string): void {
  for (const clear of [...clearListeners]) {
    clear(appId);
  }
}
