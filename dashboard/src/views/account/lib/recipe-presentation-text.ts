/**
 * Pure localization helper for service-owned CredentialRecipe presentation text.
 *
 * Extracted from `connections.ts` so cold `/connections` list rendering never
 * pulls the full recipe setup form builder or `takosumi-contract/provider-env-rules`.
 */
import type { CredentialRecipePresentationText } from "takosumi-contract";

function nonEmpty(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

/** Localize service-owned presentation text without interpreting its meaning. */
export function credentialRecipePresentationText(
  value: CredentialRecipePresentationText | undefined,
  locale: string,
): string | undefined {
  if (typeof value === "string") return nonEmpty(value);
  if (!value) return undefined;
  const language = locale.toLowerCase().split("-")[0];
  return (
    nonEmpty(value[locale]) ??
    (language ? nonEmpty(value[language]) : undefined) ??
    nonEmpty(value.en) ??
    Object.values(value).map(nonEmpty).find(Boolean)
  );
}
