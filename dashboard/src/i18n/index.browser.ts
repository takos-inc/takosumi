/** Standalone browser loader; shared translation/formatting lives in runtime. */
import {
  applyLocale,
  setLocaleLoadState,
  locale,
  type Dictionary,
  type Locale,
  type LauncherDictionary,
  type MessageKey,
} from "./runtime.ts";
import { APP_ENTRY_PATH } from "../lib/shell-entry.ts";

export type { Locale, MessageKey };
export { locale };

const dictionaries = new Map<Locale, Dictionary>();
const dictionaryLoads = new Map<Locale, Promise<Dictionary>>();
const initialLocale = locale();
let pendingChange: {
  readonly next: Locale;
  readonly done: Promise<boolean>;
  readonly finish: (applied: boolean) => void;
} | undefined;

// Keep preloads scoped to one language. Combining conditional imports in a
// single expression can make the bundler request both locales' dependencies.
const fullLoaders = {
  ja: () => import("./ja.ts").then((module) => module.ja),
  en: () => import("./en.ts").then((module) => module.en),
};
const launcherLoaders = {
  ja: () => import("./home/ja.ts").then((module) => module.jaHome),
  en: () => import("./home/en.ts").then((module) => module.enHome),
};

function loadDictionary(next: Locale): Promise<Dictionary> {
  const loaded = dictionaries.get(next);
  if (loaded) return Promise.resolve(loaded);
  const pending = dictionaryLoads.get(next);
  if (pending) return pending;
  const request = fullLoaders[next]();
  dictionaryLoads.set(next, request);
  void request.then((dictionary) => {
    dictionaries.set(next, dictionary);
    if (dictionaryLoads.get(next) === request) dictionaryLoads.delete(next);
  }, () => {
    if (dictionaryLoads.get(next) === request) dictionaryLoads.delete(next);
  });
  return request;
}

// App entry can mount its access checks with shell copy. Only the
// management view awaits the full dictionary, in parallel with those reads.
const launcherEntry = typeof window !== "undefined" && (window.location.pathname === "/" ||
  (window.location.pathname === "/new" && !window.location.search) || APP_ENTRY_PATH.test(window.location.pathname));
let fullMessagesApplied = false;
// A slow former language must not hold up a route once the chosen language
// is ready. Resolve this once, when the first full dictionary is installed.
let signalFullMessages!: () => void;
const firstFullMessages = new Promise<void>((resolve) => { signalFullMessages = resolve; });
function applyFullMessages(next: Locale, dictionary: Dictionary, persist: boolean): void {
  fullMessagesApplied = true;
  applyLocale(next, dictionary, persist);
  signalFullMessages();
}
function loadEntryMessages(next: Locale): Promise<LauncherDictionary> {
  if (!launcherEntry) return loadDictionary(next);
  return launcherLoaders[next]();
}
const initialDictionaryLoad = loadEntryMessages(initialLocale);

/** Load in parallel with the first destination chunk, before it renders.
 * A concurrent language switch owns its own full dictionary. */
export async function ensurePageMessages(): Promise<void> {
  if (fullMessagesApplied) return;
  const current = locale();
  try {
    await Promise.race([
      firstFullMessages,
      loadDictionary(current).then((dictionary) => {
        if (!fullMessagesApplied && locale() === current) applyFullMessages(current, dictionary, false);
      }),
    ]);
  } catch (error) {
    // The original import can fail before the visitor's new selection
    // finishes. Don't send a recoverable failure to stale-chunk recovery,
    // which would reload the entire document and discard that selection.
    while (!fullMessagesApplied && pendingChange) await pendingChange.done;
    if (!fullMessagesApplied) throw error;
  }
}

function applyEntryMessages(next: Locale, dictionary: LauncherDictionary): void {
  const full = dictionaries.get(next);
  if (full) applyFullMessages(next, full, false);
  else applyLocale(next, dictionary, false);
}

/** Resolve the selected dictionary before mounting translated UI. */
export async function initializeI18n(): Promise<boolean> {
  try {
    const dictionary = await initialDictionaryLoad;
    if (locale() === initialLocale) applyEntryMessages(initialLocale, dictionary);
    return true;
  } catch {
    const fallback: Locale = initialLocale === "ja" ? "en" : "ja";
    try {
      const dictionary = await loadEntryMessages(fallback);
      if (locale() === initialLocale) applyEntryMessages(fallback, dictionary);
      return true;
    } catch {
      return false;
    }
  }
}

/** Commit a locale only after its dictionary loads; ignore stale requests. */
export function setLocale(next: Locale): Promise<boolean> {
  if (pendingChange?.next === next) return pendingChange.done;
  pendingChange?.finish(false);
  pendingChange = undefined;
  if (next === locale()) {
    // Selecting the current language cancels an older pending change without
    // downloading the rest of the dashboard for a Home-only visit.
    setLocaleLoadState("idle");
    return Promise.resolve(true);
  }
  const loaded = dictionaries.get(next);
  if (loaded) {
    applyFullMessages(next, loaded, true);
    setLocaleLoadState("idle");
    return Promise.resolve(true);
  }
  let finish!: (applied: boolean) => void;
  const done = new Promise<boolean>((resolve) => { finish = resolve; });
  const request = { next, done, finish };
  pendingChange = request;
  setLocaleLoadState("loading");
  void loadDictionary(next).then((dictionary) => {
    if (pendingChange !== request) return;
    pendingChange = undefined;
    applyFullMessages(next, dictionary, true);
    setLocaleLoadState("idle");
    finish(true);
  }, () => {
    if (pendingChange !== request) return;
    pendingChange = undefined;
    setLocaleLoadState("failed");
    finish(false);
  });
  return done;
}

export {
  localeLoadState,
  t,
  setDocumentTitle,
  intlLocale,
  formatDateTime,
  formatEpochDateTime,
  formatDate,
  relativeTime,
} from "./runtime.ts";
