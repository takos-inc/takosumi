/** Shared locale signal, translation, formatting, and persistence behavior. */
import { batch, createSignal } from "solid-js";
import { bootMessages } from "./boot.ts";
import type { ja as JaDictionary } from "./ja.ts";
import type { jaHome } from "./home/ja.ts";
import { dashboardProductName } from "../lib/runtime-capabilities.ts";

export type Locale = "ja" | "en";
export type MessageKey = keyof typeof JaDictionary;
export type Dictionary = Readonly<Record<MessageKey, string>>;
export type PartialDictionary = Partial<Record<MessageKey, string>>;
export type PageMessageScope =
  | "public"
  | "home"
  | "account"
  | "billing"
  | "commercial-billing"
  | "notifications"
  | "connections"
  | "errors"
  | "run-errors"
  | "error-copy"
  | "app"
  | "app-overview"
  | "app-manage"
  | "app-phone"
  | "runs"
  | "run-review"
  | "install"
  | "install-execution"
  | "full";

const STORAGE_KEY = "tg_lang";

function detectLocale(): Locale {
  try {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored === "ja" || stored === "en") return stored;
    }
  } catch { /* Storage may be unavailable in embedded/private contexts. */ }
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.language === "string" &&
    navigator.language.toLowerCase().startsWith("ja")
  ) {
    return "ja";
  }
  return "en";
}

const [locale, setLocaleSignal] = createSignal<Locale>(detectLocale());
export type LauncherDictionary = Pick<Dictionary, keyof typeof jaHome>;
const [currentDictionary, setCurrentDictionary] = createSignal<Partial<Dictionary>>(bootMessages[locale()]);
export { locale };
export const [localeLoadState, setLocaleLoadState] = createSignal<"idle" | "loading" | "failed">("idle");

if (typeof document !== "undefined") document.documentElement.lang = locale();

/** Install a loaded dictionary and optionally save the visitor's preference. */
export function applyLocale(
  next: Locale,
  dictionary: Dictionary | LauncherDictionary | PartialDictionary,
  persist: boolean,
): void {
  batch(() => {
    setCurrentDictionary(dictionary);
    setLocaleSignal(next);
  });
  if (typeof document !== "undefined") document.documentElement.lang = next;
  if (persist) {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, next);
    } catch { /* Keep the in-memory locale when storage is unavailable. */ }
  }
}

/** Translate a key with optional `{param}` interpolation. */
export function t(
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  const raw = currentDictionary()?.[key] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

/** Set the document title in the canonical "<page> | product" pattern. */
export function setDocumentTitle(page: string): void {
  if (typeof document !== "undefined") {
    document.title = `${page} | ${dashboardProductName()}`;
  }
}

// --- timestamps --------------------------------------------------------------

const INTL_LOCALE: Record<Locale, string> = { ja: "ja-JP", en: "en-US" };

/** BCP-47 tag for the active locale — the single Intl mapping for view-local
 * formatters (adding a locale must not require hunting per-view copies). */
export function intlLocale(): string {
  return INTL_LOCALE[locale()];
}

// One synchronous render of a history or activity list can format the
// same two shapes hundreds of times. Share the formatters, never any row
// data. Drop them after the batch so a later render sees a new system zone.
let dateFormats: { language: string; date?: Intl.DateTimeFormat; timestamp?: Intl.DateTimeFormat } | undefined;

function dateFormat(kind: "date" | "timestamp"): Intl.DateTimeFormat {
  const language = intlLocale();
  if (!dateFormats) queueMicrotask(() => { dateFormats = undefined; });
  if (dateFormats?.language !== language) dateFormats = { language };
  return dateFormats[kind] ??= new Intl.DateTimeFormat(language, {
    dateStyle: "medium",
    ...(kind === "timestamp" ? { timeStyle: "short" } : {}),
  });
}

/** Absolute date+time for the active locale; falls back to the raw value. */
export function formatDateTime(iso: string | undefined): string {
  if (!iso) return "-";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  return dateFormat("timestamp").format(time);
}

/**
 * `formatDateTime` for epoch milliseconds. `new Date(ms).toISOString()` throws
 * a RangeError for an out-of-range value, so an unexpected server number reads
 * as "-" instead of crashing the screen.
 */
export function formatEpochDateTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "-";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "-";
  return formatDateTime(date.toISOString());
}

/** Date only (for feeds / history rows older than a week). */
export function formatDate(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  return dateFormat("date").format(time);
}

/** Relative time ("たった今" / "5m ago"), date once it is over a week old. */
export function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const diffSec = Math.round((Date.now() - then) / 1000);
  if (diffSec < 45) return t("common.justNow");
  if (diffSec < 3600)
    return t("common.minutesAgo", { n: Math.round(diffSec / 60) });
  if (diffSec < 86400)
    return t("common.hoursAgo", { n: Math.round(diffSec / 3600) });
  if (diffSec < 86400 * 7)
    return t("common.daysAgo", { n: Math.round(diffSec / 86400) });
  return formatDate(iso);
}
