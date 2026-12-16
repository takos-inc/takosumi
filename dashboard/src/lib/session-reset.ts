/**
 * Zero-dependency session reset listener registry.
 *
 * Allows public-route caches such as `platform-contributions.ts` to clear on
 * session resets without statically importing `session.ts` or
 * `control-session-bridge.ts`.
 */
const resetListeners = new Set<() => void>();

/** Subscribe a cache to be cleared when the dashboard session resets. */
export function registerSessionReset(fn: () => void): () => void {
  resetListeners.add(fn);
  return () => {
    resetListeners.delete(fn);
  };
}

/** Run every registered session reset listener. */
export function runSessionResetListeners(): void {
  for (const reset of [...resetListeners]) {
    reset();
  }
}
