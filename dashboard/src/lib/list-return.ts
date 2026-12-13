/** User input while data is arriving wins over restoring a previous selection. */
export function onListInteraction(cancel: () => void): () => void {
  const controller = new AbortController();
  for (const event of ["keydown", "pointerdown", "wheel", "touchstart"]) {
    window.addEventListener(event, cancel, { passive: true, capture: true, signal: controller.signal });
  }
  return () => controller.abort();
}

/**
 * Keep the whole item clear of both fixed bars, including the phone safe area.
 * Capture positions relative to the viewport so changes to Grid columns,
 * filters and heading height do not move Back to another item.
 */
export function restoreListFocus(target: HTMLElement, savedTop?: number, item = target) {
  const shell = target.closest(".app-shell");
  const header = shell?.querySelector(".topbar")?.getBoundingClientRect();
  const tabs = shell?.querySelector(".mobile-tabs")?.getBoundingClientRect();
  const toolbar = target.closest(".ap-page")?.querySelector<HTMLElement>("[data-list-toolbar]");
  const min = (header?.bottom ?? 0) + (toolbar?.offsetHeight ?? 0) + 8;
  const bottom = (tabs?.height ? tabs.top : window.innerHeight) - 8;
  const rect = item.getBoundingClientRect();
  const top = Math.max(min, Math.min(savedTop ?? rect.top, bottom - rect.height));
  target.focus({ preventScroll: true });
  if (Math.abs(rect.top - top) >= 1) {
    window.scrollBy({ top: rect.top - top, behavior: "instant" });
  }
}
