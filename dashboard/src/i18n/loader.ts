/** Incremental per-route i18n slice loader shared by the browser entry and tests. */
import { APP_ENTRY_PATH } from "../lib/shell-entry.ts";
import { bootMessages } from "./boot.ts";
import type {
  Locale,
  PageMessageScope,
  PartialDictionary,
} from "./runtime.ts";

export type MessageSlice =
  | "public"
  | "home"
  | "account"
  | "usage"
  | "commercial-billing"
  | "notifications"
  | "connections"
  | "connection-usage"
  | "run-errors"
  | "error-copy"
  | "runs"
  | "run-review"
  | "app-overview"
  | "app-manage"
  | "app-phone"
  | "install";

export const ALL_MESSAGE_SLICES: readonly MessageSlice[] = [
  "public",
  "home",
  "account",
  "usage",
  "commercial-billing",
  "notifications",
  "connections",
  "connection-usage",
  "run-errors",
  "error-copy",
  "runs",
  "run-review",
  "app-overview",
  "app-manage",
  "app-phone",
  "install",
];

const HOME_RUN_ERRORS: readonly MessageSlice[] = ["home", "run-errors"];
const HOME_ERRORS: readonly MessageSlice[] = ["home", "run-errors", "error-copy"];
const HOME_APP_OVERVIEW: readonly MessageSlice[] = ["home", "app-overview"];

export const SCOPE_SLICES: Readonly<
  Record<PageMessageScope, readonly MessageSlice[]>
> = {
  public: ["public"],
  home: ["home"],
  account: ["home", "account"],
  billing: ["home", "account", "usage", "connection-usage"],
  "commercial-billing": ["home", "account", "usage", "commercial-billing", "connection-usage"],
  notifications: ["home", "notifications", "run-errors"],
  connections: ["home", "connections", "connection-usage"],
  errors: HOME_ERRORS,
  "run-errors": HOME_RUN_ERRORS,
  "error-copy": HOME_ERRORS,
  app: HOME_APP_OVERVIEW,
  "app-overview": HOME_APP_OVERVIEW,
  "app-manage": [
    "home",
    "app-overview",
    "app-manage",
    "run-errors",
    "error-copy",
  ],
  "app-phone": ["home", "app-phone"],
  runs: ["home", "runs", "run-errors"],
  "run-review": ["home", "run-review"],
  install: ["home", "install"],
  "install-execution": [
    "home",
    "connections",
    "app-overview",
    "install",
    "run-errors",
    "error-copy",
  ],
  full: ALL_MESSAGE_SLICES,
};

function normalizePathname(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
}

/** Choose the smallest initial dictionary scope needed to mount the cold route. */
export function resolveInitialScope(
  pathname: string,
  search = "",
): PageMessageScope {
  const normalized = normalizePathname(pathname);
  const lower = normalized.toLowerCase();
  if (lower === "/") return "home";
  if (lower === "/new") return search ? "install" : "home";
  if (APP_ENTRY_PATH.test(normalized)) return "home";
  if (lower === "/connections" || lower === "/account/connections") {
    return "connections";
  }
  if (lower === "/account/usage" || lower === "/account/billing") {
    return "billing";
  }
  if (lower === "/account" || /^\/account\/[^/]+$/u.test(lower)) {
    return "account";
  }
  if (lower === "/notifications") return "notifications";
  if (/^\/(?:runs|run-groups)\/[^/]+$/u.test(lower)) return "runs";
  return "public";
}

/** Infer a scope for legacy zero-argument `ensurePageMessages()` callers. */
export function resolveImplicitScope(pathname: string): PageMessageScope {
  const normalized = normalizePathname(pathname);
  const lower = normalized.toLowerCase();
  if (APP_ENTRY_PATH.test(normalized)) return "app";
  if (lower === "/new" || lower === "/install" || lower === "/store") {
    return "install";
  }
  if (lower === "/account/usage" || lower === "/account/billing") {
    return "billing";
  }
  return "full";
}

export type SliceLoaders = Readonly<
  Record<
    Locale,
    Readonly<Record<MessageSlice, () => Promise<PartialDictionary>>>
  >
>;

export interface I18nLoaderOptions {
  readonly loaders: SliceLoaders;
  readonly getLocale: () => Locale;
  readonly applyLocale: (
    next: Locale,
    dictionary: PartialDictionary,
    persist: boolean,
  ) => void;
  readonly setLocaleLoadState: (state: "idle" | "loading" | "failed") => void;
  readonly getLocation?: () => Pick<Location, "pathname" | "search"> | undefined;
}

export interface BrowserI18nLoader {
  readonly initializeI18n: () => Promise<boolean>;
  readonly ensurePageMessages: (scope?: PageMessageScope) => Promise<void>;
  readonly withPageMessageScope: <T>(scope: PageMessageScope, run: () => T) => T;
  readonly setPageMessageLocation: (
    getter: () => Pick<Location, "pathname" | "search"> | undefined,
  ) => () => void;
  readonly setLocale: (next: Locale) => Promise<boolean>;
}

export function createI18nLoader(options: I18nLoaderOptions): BrowserI18nLoader {
  const {
    loaders,
    getLocale,
    applyLocale,
    setLocaleLoadState,
    getLocation,
  } = options;

  const sliceCache: Record<Locale, Map<MessageSlice, PartialDictionary>> = {
    ja: new Map(),
    en: new Map(),
  };
  const sliceLoads: Record<
    Locale,
    Map<MessageSlice, Promise<PartialDictionary>>
  > = {
    ja: new Map(),
    en: new Map(),
  };

  const initialLocale = getLocale();
  const initialLocation = getLocation?.();
  const initialScope: PageMessageScope = initialLocation
    ? resolveInitialScope(initialLocation.pathname, initialLocation.search)
    : "full";
  const initialSlices = SCOPE_SLICES[initialScope];
  const requiredSlices = new Set<MessageSlice>(initialSlices);

  let appliedLocale: Locale | undefined;
  let appliedSlices = new Set<MessageSlice>();
  let implicitScope: PageMessageScope | undefined;
  let routeLocation:
    | (() => Pick<Location, "pathname" | "search"> | undefined)
    | undefined;
  let pendingChange:
    | {
        readonly next: Locale;
        readonly done: Promise<boolean>;
        readonly finish: (applied: boolean) => void;
      }
    | undefined;

  const waiters = new Set<() => void>();
  function notifyWaiters(): void {
    for (const notify of [...waiters]) notify();
  }

  function loadSlice(
    target: Locale,
    slice: MessageSlice,
  ): Promise<PartialDictionary> {
    const loaded = sliceCache[target].get(slice);
    if (loaded) return Promise.resolve(loaded);
    const pending = sliceLoads[target].get(slice);
    if (pending) return pending;
    const request = loaders[target][slice]();
    sliceLoads[target].set(slice, request);
    void request.then(
      (dictionary) => {
        sliceCache[target].set(slice, dictionary);
        if (sliceLoads[target].get(slice) === request) {
          sliceLoads[target].delete(slice);
        }
      },
      () => {
        if (sliceLoads[target].get(slice) === request) {
          sliceLoads[target].delete(slice);
        }
      },
    );
    return request;
  }

  function isSatisfied(slices: readonly MessageSlice[]): boolean {
    if (appliedLocale !== getLocale()) return false;
    return slices.every((slice) => appliedSlices.has(slice));
  }

  function commitSlicesForLocale(target: Locale, persist: boolean): void {
    const ready = new Set<MessageSlice>();
    const merged: PartialDictionary = { ...bootMessages[target] };
    for (const slice of ALL_MESSAGE_SLICES) {
      if (!requiredSlices.has(slice)) continue;
      const dictionary = sliceCache[target].get(slice);
      if (!dictionary) continue;
      Object.assign(merged, dictionary);
      ready.add(slice);
    }
    appliedLocale = target;
    appliedSlices = ready;
    applyLocale(target, merged, persist);
    notifyWaiters();
  }

  function waitUntilSatisfied(slices: readonly MessageSlice[]): {
    readonly promise: Promise<void>;
    readonly cancel: () => void;
  } {
    let check!: () => void;
    const promise = new Promise<void>((resolve) => {
      check = () => {
        if (!isSatisfied(slices)) return;
        waiters.delete(check);
        resolve();
      };
      waiters.add(check);
    });
    return {
      promise,
      cancel: () => {
        waiters.delete(check);
      },
    };
  }

  async function loadRequiredSlices(
    target: Locale,
    isStillCurrent: () => boolean,
  ): Promise<boolean> {
    while (isStillCurrent()) {
      const missing = [...requiredSlices].filter(
        (slice) => !sliceCache[target].has(slice),
      );
      if (missing.length === 0) return true;
      await Promise.all(missing.map((slice) => loadSlice(target, slice)));
    }
    return false;
  }

  // Kick off the initial route's dictionary slices immediately in parallel with
  // discovery and session preloads. Attach a no-op rejection listener so an
  // early failure before `initializeI18n()` awaits never emits an unhandled
  // rejection.
  const initialLoad = Promise.all(
    initialSlices.map((slice) => loadSlice(initialLocale, slice)),
  );
  void initialLoad.catch(() => {});

  async function initializeI18n(): Promise<boolean> {
    try {
      await initialLoad;
      if (getLocale() === initialLocale) {
        commitSlicesForLocale(initialLocale, false);
      }
      return true;
    } catch {
      const fallback: Locale = initialLocale === "ja" ? "en" : "ja";
      try {
        await Promise.all(
          initialSlices.map((slice) => loadSlice(fallback, slice)),
        );
        if (getLocale() === initialLocale) {
          commitSlicesForLocale(fallback, false);
        }
        return true;
      } catch {
        return false;
      }
    }
  }

  function withPageMessageScope<T>(scope: PageMessageScope, run: () => T): T {
    const previous = implicitScope;
    implicitScope = scope;
    try {
      return run();
    } finally {
      implicitScope = previous;
    }
  }

  function setPageMessageLocation(
    getter: () => Pick<Location, "pathname" | "search"> | undefined,
  ): () => void {
    routeLocation = getter;
    return () => {
      if (routeLocation === getter) routeLocation = undefined;
    };
  }

  async function ensurePageMessages(scope?: PageMessageScope): Promise<void> {
    const loc = routeLocation?.() ?? getLocation?.();
    const resolvedScope: PageMessageScope =
      scope ??
      implicitScope ??
      (loc ? resolveImplicitScope(loc.pathname) : "full");
    const slices = SCOPE_SLICES[resolvedScope];
    for (const slice of slices) requiredSlices.add(slice);
    if (isSatisfied(slices)) return;

    while (!isSatisfied(slices)) {
      const current = getLocale();
      const missing = slices.filter((slice) => !sliceCache[current].has(slice));
      if (missing.length === 0) {
        commitSlicesForLocale(current, false);
        return;
      }
      const waiter = waitUntilSatisfied(slices);
      try {
        await Promise.race([
          waiter.promise,
          Promise.all(missing.map((slice) => loadSlice(current, slice))).then(
            () => {
              if (getLocale() === current) {
                commitSlicesForLocale(current, false);
              }
            },
          ),
        ]);
      } catch (error) {
        // The original locale's import can fail before the visitor's new
        // selection finishes. Wait for the pending language switch instead of
        // rejecting into stale-chunk recovery and discarding their choice.
        while (!isSatisfied(slices) && pendingChange) {
          await pendingChange.done;
        }
        if (isSatisfied(slices)) return;
        if (getLocale() !== current) continue;
        throw error;
      } finally {
        waiter.cancel();
      }
    }
  }

  function setLocale(next: Locale): Promise<boolean> {
    if (pendingChange?.next === next) return pendingChange.done;
    pendingChange?.finish(false);
    pendingChange = undefined;
    if (next === getLocale()) {
      // Selecting the current language cancels an older pending change without
      // downloading any additional slices.
      setLocaleLoadState("idle");
      return Promise.resolve(true);
    }
    if ([...requiredSlices].every((slice) => sliceCache[next].has(slice))) {
      commitSlicesForLocale(next, true);
      setLocaleLoadState("idle");
      return Promise.resolve(true);
    }
    let finish!: (applied: boolean) => void;
    const done = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const request = { next, done, finish };
    pendingChange = request;
    setLocaleLoadState("loading");
    void loadRequiredSlices(next, () => pendingChange === request).then(
      (stillCurrent) => {
        if (!stillCurrent || pendingChange !== request) return;
        pendingChange = undefined;
        commitSlicesForLocale(next, true);
        setLocaleLoadState("idle");
        finish(true);
      },
      () => {
        if (pendingChange !== request) return;
        pendingChange = undefined;
        setLocaleLoadState("failed");
        finish(false);
      },
    );
    return done;
  }

  return {
    initializeI18n,
    ensurePageMessages,
    withPageMessageScope,
    setPageMessageLocation,
    setLocale,
  };
}
