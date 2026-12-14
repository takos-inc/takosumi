import { useIsRouting } from "@solidjs/router";
import { createEffect, onCleanup } from "solid-js";

const USAGE_SETTLE_MS = 180;

/** Schedule each row's optional read at most once. A direct request or
 * retry does not go through this queue. Each caller owns its scope checks. */
export function createVisibleUsageObserver() {
  const navigating = useIsRouting();
  const waiting = new Map<Element, () => void>();
  const nearby = new Set<Element>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const schedule = () => {
    clearTimeout(timer);
    if (disposed || !nearby.size || document.hidden || navigating()) return;
    timer = setTimeout(() => {
      if (disposed || document.hidden || navigating()) return;
      for (const element of nearby) {
        const read = waiting.get(element);
        observer?.unobserve(element);
        waiting.delete(element);
        if (element.isConnected) read?.();
      }
      nearby.clear();
    }, USAGE_SETTLE_MS);
  };
  const observer = typeof IntersectionObserver === "undefined" ? undefined
    : new IntersectionObserver((entries) => {
      if (disposed) return;
      for (const entry of entries) {
        if (!waiting.has(entry.target)) continue;
        if (entry.isIntersecting) nearby.add(entry.target);
        else nearby.delete(entry.target);
      }
      schedule();
    }, { rootMargin: "80px 0px" });
  if (typeof document !== "undefined") {
    createEffect(() => {
      if (navigating()) clearTimeout(timer);
      else schedule();
    });
    document.addEventListener("visibilitychange", schedule);
    onCleanup(() => {
      disposed = true;
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener("visibilitychange", schedule);
    });
  }
  return (element: Element, read: () => void) => {
    waiting.set(element, read);
    if (observer) observer.observe(element);
    else {
      nearby.add(element);
      schedule();
    }
    onCleanup(() => {
      observer?.unobserve(element);
      waiting.delete(element);
      nearby.delete(element);
    });
  };
}
