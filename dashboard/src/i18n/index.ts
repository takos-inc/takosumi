/** Synchronous i18n entry used by Bun tests, SSR, and embedded consumers. */
import { en } from "./en.ts";
import { ja } from "./ja.ts";
import {
  applyLocale,
  locale,
  type Locale,
  type MessageKey,
  type PageMessageScope,
} from "./runtime.ts";

export type { Locale, MessageKey, PageMessageScope };
export { locale };

const DICTS = { ja, en } satisfies Record<Locale, Record<MessageKey, string>>;
applyLocale(locale(), DICTS[locale()], false);

export function initializeI18n(): Promise<boolean> {
  return Promise.resolve(true);
}

/** The synchronous entry already has every route's messages. */
export function ensurePageMessages(_scope?: PageMessageScope): Promise<void> {
  return Promise.resolve();
}

/** Synchronous no-op wrapper matching the browser preload scope helper. */
export function withPageMessageScope<T>(_scope: PageMessageScope, run: () => T): T {
  return run();
}

/** Synchronous no-op matching the browser router location hook. */
export function setPageMessageLocation(
  _getter: () => Pick<Location, "pathname" | "search"> | undefined,
): () => void {
  return () => {};
}

export function setLocale(next: Locale): Promise<boolean> {
  applyLocale(next, DICTS[next], true);
  return Promise.resolve(true);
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
