/** Standalone browser loader; shared translation/formatting lives in runtime. */
import {
  applyLocale,
  locale,
  type Dictionary,
  type Locale,
  type MessageKey,
} from "./runtime.ts";

export type { Locale, MessageKey };
export { locale };

const dictionaries = new Map<Locale, Dictionary>();
const dictionaryLoads = new Map<Locale, Promise<Dictionary>>();
const initialLocale = locale();
let localeChange = 0;

function loadDictionary(next: Locale): Promise<Dictionary> {
  const loaded = dictionaries.get(next);
  if (loaded) return Promise.resolve(loaded);
  const pending = dictionaryLoads.get(next);
  if (pending) return pending;
  const request = next === "ja"
    ? import("./ja.ts").then((module) => module.ja)
    : import("./en.ts").then((module) => module.en);
  dictionaryLoads.set(next, request);
  void request.then((dictionary) => {
    dictionaries.set(next, dictionary);
    if (dictionaryLoads.get(next) === request) dictionaryLoads.delete(next);
  }, () => {
    if (dictionaryLoads.get(next) === request) dictionaryLoads.delete(next);
  });
  return request;
}

const initialDictionaryLoad = loadDictionary(initialLocale);

/** Resolve the selected dictionary before mounting translated UI. */
export async function initializeI18n(): Promise<boolean> {
  try {
    const dictionary = await initialDictionaryLoad;
    if (locale() === initialLocale) applyLocale(initialLocale, dictionary, false);
    return true;
  } catch {
    const fallback: Locale = initialLocale === "ja" ? "en" : "ja";
    try {
      const dictionary = await loadDictionary(fallback);
      if (locale() === initialLocale) applyLocale(fallback, dictionary, false);
      return true;
    } catch {
      return false;
    }
  }
}

/** Commit a locale only after its dictionary loads; ignore stale requests. */
export function setLocale(next: Locale): Promise<boolean> {
  const requestId = ++localeChange;
  const loaded = dictionaries.get(next);
  if (loaded) {
    applyLocale(next, loaded, true);
    return Promise.resolve(true);
  }
  return loadDictionary(next).then((dictionary) => {
    if (requestId !== localeChange) return false;
    applyLocale(next, dictionary, true);
    return true;
  }).catch(() => false);
}

export {
  t,
  setDocumentTitle,
  intlLocale,
  formatDateTime,
  formatEpochDateTime,
  formatDate,
  relativeTime,
} from "./runtime.ts";
