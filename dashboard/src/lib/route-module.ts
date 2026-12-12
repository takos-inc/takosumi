// Vite inserts a route's styles synchronously and waits for all of them
// before importing its JS. It remembers those URLs even when the request
// failed. Keep failures with the lazy route so that a later visit cannot
// skip a missing stylesheet and render the page without it.
export function routeModule<T>(load: () => Promise<T>): () => Promise<T> {
  let missing: HTMLLinkElement[] = [];
  let failure: Error;

  async function restore() {
    if (navigator.onLine === false) throw failure;
    const results = await Promise.all(missing.map(replaceStylesheet));
    missing = results.filter((link): link is HTMLLinkElement => link !== null);
    if (missing.length) throw failure;
    return load();
  }

  return async () => {
    if (typeof document === "undefined") return load();
    if (missing.length) return restore();

    const head = document.head;
    const before = head.lastElementChild;
    const result = load();
    if (head.lastElementChild === before) return result;

    // A failed link may still expose a CSSStyleSheet. Observe actual errors
    // on this import's links, before Vite settles its preload promise.
    const failed: HTMLLinkElement[] = [];
    const listeners = new AbortController();
    for (let node = before ? before.nextElementSibling : head.firstElementChild; node; node = node.nextElementSibling) {
      if (!(node instanceof HTMLLinkElement) || !isRouteStyle(node)) continue;
      const link = node;
      link.addEventListener("error", () => failed.push(link), { capture: true, once: true, signal: listeners.signal });
    }
    try {
      return await result;
    } catch (error) {
      // Only retry a CSS preload, never a module evaluation or a data read.
      // Error text identifies the failure but is never used as a URL.
      if (!(error instanceof Error) || !failed.some(link =>
        error.message === `Unable to preload CSS for ${link.href}` ||
        error.message === `Unable to preload CSS for ${link.getAttribute("href")}`
      )) throw error;
      missing = failed;
      failure = error;
      return restore();
    } finally {
      listeners.abort();
    }
  };
}

function isRouteStyle(link: HTMLLinkElement): boolean {
  return link.parentNode === document.head && link.rel === "stylesheet" &&
    link.href.startsWith(location.origin + "/assets/") && link.href.endsWith(".css");
}

// Preserve stylesheet order. A second failure or a hung request returns
// control to the page boundary. Only a new visit or explicit retry resumes it.
function replaceStylesheet(link: HTMLLinkElement): Promise<HTMLLinkElement | null> {
  if (!isRouteStyle(link)) return Promise.resolve(link);
  return new Promise(resolve => {
    const retry = link.cloneNode(false) as HTMLLinkElement;
    const finish = (loaded: boolean) => {
      window.clearTimeout(timer);
      retry.onload = retry.onerror = null;
      resolve(loaded ? null : retry);
    };
    const timer = window.setTimeout(() => finish(false), 8_000);
    retry.onload = () => finish(true);
    retry.onerror = () => finish(false);
    link.replaceWith(retry);
  });
}
