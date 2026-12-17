import { OfflineRouteError } from "./offline.ts";

// Keep recovery tied to the failed import and a link Vite actually inserted.
// Never turn a module error message into a request target.
const failedModuleUrls = new WeakMap<Error, string>();

export function failedRouteModule(error: unknown): string | undefined {
  return error instanceof Error ? failedModuleUrls.get(error) : undefined;
}

function preloadUrl(node: Element): string | undefined {
  if (!(node instanceof HTMLLinkElement) || node.rel !== "modulepreload" ||
    !node.href.startsWith(location.origin + "/assets/")) return;
  const url = new URL(node.href);
  if (!url.search && !url.hash && /^\/assets\/[\w.-]+-[\w-]{8}\.js$/u.test(url.pathname)) return url.href;
}

// The initial shell, session code and destination import in parallel. WebKit
// can retain every missed preload across a reload, even if only the shell's
// error reached the boundary. Keep the group private to those three imports.
interface EntryModules {
  readonly page: string;
  readonly failed: Set<string>;
  readonly available: Set<string>;
  readonly settled: Promise<void>[];
}
const entryErrors = new WeakMap<Error, EntryModules>();
let startingEntry: EntryModules | undefined;

export function createEntryPreloader() {
  const entry: EntryModules = {
    page: location.href, failed: new Set(), available: new Set(), settled: [],
  };
  return <T>(load: () => Promise<T>): Promise<T> => {
    const head = document.head;
    const before = head.lastElementChild;
    const previous = startingEntry;
    let result: Promise<T>;
    try {
      startingEntry = entry;
      result = load();
    } finally {
      startingEntry = previous;
    }
    for (let node = before ? before.nextElementSibling : head.firstElementChild; node; node = node.nextElementSibling) {
      const url = preloadUrl(node);
      if (!url) continue;
      const link = node;
      entry.settled.push(new Promise<void>(resolve => {
        const finish = (event: Event) => {
          link.removeEventListener("load", finish);
          link.removeEventListener("error", finish);
          if (event.type === "error") entry.failed.add(url);
          else entry.available.add(url);
          resolve();
        };
        link.addEventListener("load", finish);
        link.addEventListener("error", finish);
      }));
    }
    entry.settled.push(result.then(() => {}, error => {
      if (error instanceof Error) entryErrors.set(error, entry);
    }));
    return result;
  };
}

export function failedEntryModules(error: unknown): EntryModules | undefined {
  const entry = error instanceof Error ? entryErrors.get(error) : undefined;
  return entry?.page === location.href ? entry : undefined;
}

export async function entryFailures(entry: EntryModules): Promise<Set<string>> {
  // On a failure only, let sibling imports and late preload events settle.
  // A hung optional chunk must not indefinitely block the recovery action.
  let timer: number | undefined;
  // The destination can start after the session or shell has settled.
  // Observe links added in that handoff, including events after rejection.
  const settle = async () => {
    for (const event of entry.settled) await event;
  };
  await Promise.race([
    settle(),
    new Promise<void>(resolve => { timer = window.setTimeout(resolve, 200); }),
  ]);
  window.clearTimeout(timer);
  // The optional generated hint may have finished before the entry ran.
  for (const link of document.head.querySelectorAll<HTMLLinkElement & { takosumiFailedHint?: string }>(
    'link[rel="modulepreload"]',
  )) {
    if (!link.takosumiFailedHint || link.getAttribute("href") !== link.takosumiFailedHint) continue;
    const url = preloadUrl(link);
    if (url) entry.failed.add(url);
  }
  return entry.failed;
}

// Vite inserts a route's styles synchronously and waits for all of them
// before importing its JS. It remembers those URLs even when the request
// failed. Keep failures with the lazy route so that a later visit cannot
// skip a missing stylesheet and render the page without it.
export function routeModule<T>(load: () => Promise<T>, prepare?: () => Promise<void>): () => Promise<T> {
  let missing: HTMLLinkElement[] = [];
  let loading: Promise<T> | undefined;
  let failure: Error;
  // A speculative load can fail before the component mounts. A later import
  // may reuse the browser's rejection without inserting another link.
  let failedModule: string | undefined;
  // Solid can call the loader again after a rejected speculative preload,
  // producing a distinct Error for the same failed route.
  let entry: EntryModules | undefined;

  async function restore() {
    if (navigator.onLine === false) throw failure;
    const results = await Promise.all(missing.map(replaceStylesheet));
    missing = results.filter((link): link is HTMLLinkElement => link !== null);
    if (missing.length) throw failure;
    return load();
  }

  async function loadWithStyles() {
    if (typeof document === "undefined") return load();
    if (missing.length) return restore();

    const head = document.head;
    const before = head.lastElementChild;
    const result = load();
    entry ??= startingEntry;
    if (head.lastElementChild === before && !failedModule && !entry) return result;

    // Observe the links created by this import before Vite settles its preload.
    const failed: HTMLLinkElement[] = [];
    const modulePreloads: string[] = [];
    let notifyFailure: (() => void) | undefined;
    const listeners = new AbortController();
    for (let node = before ? before.nextElementSibling : head.firstElementChild; node; node = node.nextElementSibling) {
      if (!(node instanceof HTMLLinkElement)) continue;
      const url = preloadUrl(node);
      if (url) {
        modulePreloads.push(url);
        node.addEventListener("error", () => {
          failedModule ??= url;
          notifyFailure?.();
        }, { capture: true, once: true, signal: listeners.signal });
      }
      if (!isRouteStyle(node)) continue;
      const link = node;
      link.addEventListener("error", () => failed.push(link), { capture: true, once: true, signal: listeners.signal });
    }
    try {
      const module = await result;
      entry = undefined;
      failedModule = undefined;
      return module;
    } catch (error) {
      if (error instanceof Error) {
        // An import can reject before its modulepreload error event fires.
        // Match only a complete native message to one of this load's trusted
        // links. Never parse a URL from the error or guess a dependency.
        failedModule ??= modulePreloads.find(href =>
          error.message === `Failed to fetch dynamically imported module: ${href}` ||
          error.message === `error loading dynamically imported module: ${href}`
        );
        // WebKit omits the URL. Allow a late notification for this load
        // only, without delaying successful imports or guessing an asset.
        if (!failedModule && modulePreloads.length && error.message === "Importing a module script failed.") {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 200);
            notifyFailure = () => {
              window.clearTimeout(timer);
              resolve();
            };
          });
        }
        if (entry) entryErrors.set(error, entry);
        if (failedModule) failedModuleUrls.set(error, failedModule);
      }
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
  }

  return () => {
    // Solid's lazy component reuses a successful import. On a first visit,
    // don't poison the browser's module cache with an offline import of
    // either the screen or its dictionary. The shell can retry both in place.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return Promise.reject(new OfflineRouteError());
    }
    // A dictionary failure can reject a speculative preload while its CSS is
    // still being replaced. A second mount must wait for the same styled view.
    // Keep each caller's preparation independent, and allow a later retry.
    const view = loading ??= loadWithStyles().finally(() => { loading = undefined; });
    return prepare ? Promise.all([view, prepare()]).then(([module]) => module) : view;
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
