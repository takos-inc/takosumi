import type { TcsLocale } from "../../lib/tcs-aggregate.ts";
import { readableProviderSourceLabel } from "../../lib/provider-labels.ts";
import { TCS_BADGE_LABELS, TCS_CATEGORY_LABELS } from "../../lib/tcs-labels.ts";

function localized(
  value: { readonly ja: string; readonly en: string } | undefined,
  locale: TcsLocale,
): string | undefined {
  if (!value) return undefined;
  return locale === "ja" ? value.ja : value.en;
}

function readableToken(value: string): string {
  const cleaned = value.trim().replace(/[_-]+/g, " ");
  if (!cleaned) return value;
  return cleaned
    .split(/\s+/)
    .map((part) =>
      /^[a-z]/.test(part) ? part[0]!.toUpperCase() + part.slice(1) : part,
    )
    .join(" ");
}

export function tcsCategoryLabel(value: string, locale: TcsLocale): string {
  return (
    localized(
      TCS_CATEGORY_LABELS[value] ?? TCS_CATEGORY_LABELS[value.trim().toLowerCase()],
      locale,
    ) ?? readableToken(value)
  );
}

export function tcsProviderLabel(value: string): string {
  return readableProviderSourceLabel(value);
}

export function tcsBadgeLabel(value: string, locale: TcsLocale): string {
  return (
    localized(TCS_BADGE_LABELS[value.trim().toLowerCase()], locale) ?? readableToken(value)
  );
}
