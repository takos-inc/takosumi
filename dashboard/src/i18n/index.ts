/** Synchronous i18n entry used by Bun tests, SSR, and embedded consumers. */
import { en } from "./en.ts";
import { ja } from "./ja.ts";
import {
  applyLocale,
  locale,
  type Locale,
  type MessageKey,
} from "./runtime.ts";

export type { Locale, MessageKey };
export { locale };

const DICTS = { ja, en } satisfies Record<Locale, Record<MessageKey, string>>;
applyLocale(locale(), DICTS[locale()], false);

export function initializeI18n(): Promise<boolean> {
  return Promise.resolve(true);
}

/** The synchronous entry already has every route's messages. */
export function ensurePageMessages(): Promise<void> {
  return Promise.resolve();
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
