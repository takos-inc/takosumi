import { createSignal, onCleanup } from "solid-js";

/** An unvisited screen could not start loading. The current document is usable. */
export class OfflineRouteError extends Error {
  override readonly name = "OfflineRouteError";
}

export function createOfflineState() {
  const [offline, setOffline] = createSignal(navigator.onLine === false);
  const update = () => setOffline(navigator.onLine === false);
  // A suspended tab can miss the transition while network settings change.
  const listeners = new AbortController();
  // Also refresh at the first interaction if the browser changed onLine
  // without emitting an event. No polling on a waiting or background page.
  for (const event of ["offline", "online", "focus", "pageshow", "pointerdown", "keydown"]) {
    window.addEventListener(event, update, { signal: listeners.signal });
  }
  document.addEventListener("visibilitychange", update, { signal: listeners.signal });
  onCleanup(() => listeners.abort());
  return offline;
}
