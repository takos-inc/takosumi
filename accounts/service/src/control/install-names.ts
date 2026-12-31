import type { InstallConfig } from "takosumi-contract/install-configs";
import { declaredStoreTitle, repositoryExampleTitle } from "takosumi-contract";
import { containsSecretLikeString } from "takosumi-contract/redaction";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";

const GENERATED_NAME = /^app-(?:[0-9a-f]{12}[48][0-9a-f]{3}[89ab][0-9a-f]{15}|[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;

/** `https://github.com/o/my_App.git` → `my-app`; never empty. */
export function repositorySourceName(url: string): string {
  const last = url
    .replace(/[?#].*$/u, "")
    .replace(/\/+$/u, "")
    .replace(/\.git$/u, "")
    .split(/[/:]/u)
    .filter((part) => part.length > 0)
    .at(-1) ?? "";
  const slug = last
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 63)
    .replace(/-$/u, "");
  return slug || "app";
}

/** A DNS-compatible name that does not reveal or depend on the repository. */
export function newInstallName(): string {
  return `app-${crypto.randomUUID().replaceAll("-", "")}`;
}

/** Stable fallback for an explicit or historical name that has been taken. */
export async function alternateInstallName(workspaceId: string, planId: string): Promise<string> {
  const hash = (await stableJsonDigest(["takosumi/install-name", workspaceId, planId])).slice(7, 39);
  // UUIDv8 with the RFC variant and a namespace-bound SHA-256 payload.
  const variant = ((Number.parseInt(hash[16]!, 16) & 3) | 8).toString(16);
  return `app-${hash.slice(0, 12)}8${hash.slice(13, 16)}${variant}${hash.slice(17)}`;
}

/**
 * A launcher title is eligible only after the caller has projected authorized,
 * Resolved launcher Interfaces through the shared Interface display parser.
 * Keep this helper value-only: it never reads an Interface or its private data.
 */
export function uniqueVerifiedLauncherDisplayName(
  titles: readonly (string | undefined)[] | undefined,
): { readonly en: string; readonly ja: string } | undefined {
  const unique = new Set<string>();
  for (const raw of titles ?? []) {
    if (typeof raw !== "string") continue;
    const title = raw.trim();
    if (!title || title.length > 256 || /[\u0000-\u001f\u007f/\\]/u.test(title) ||
      /\b[a-z][a-z0-9+.-]*:\/\//iu.test(title) || containsSecretLikeString(title)) return undefined;
    unique.add(title);
    if (unique.size > 1) return undefined;
  }
  const title = [...unique][0];
  return title ? { en: title, ja: title } : undefined;
}

/** A generated or repository-derived name with no declared title: only the
 * app's own launcher can name it better than its repository. */
export function installNameNeedsLauncherTitle(name: string, config: InstallConfig | undefined): boolean {
  if (declaredStoreTitle(config?.store)) return false;
  const url = config?.sourceSelector?.url;
  return GENERATED_NAME.test(name) || (url !== undefined && name.trim() === repositorySourceName(url));
}

/** Display metadata is independent from the technical name and its uniqueness. */
export function installDisplayName(
  name: string,
  config: InstallConfig | undefined,
  sourceUrl = config?.sourceSelector?.url,
  verifiedLauncherTitles?: readonly (string | undefined)[],
): { readonly en: string; readonly ja: string } | undefined {
  const declared = declaredStoreTitle(config?.store);
  if (declared) return declared;
  const sourceName = sourceUrl ? repositorySourceName(sourceUrl) : undefined;
  const explicitName = name.trim();
  if (explicitName && !GENERATED_NAME.test(explicitName) && explicitName !== sourceName) {
    // The public app's existing `name` field already carries the user's exact
    // choice. Keep it authoritative without duplicating it into displayName.
    return undefined;
  }
  const launcher = uniqueVerifiedLauncherDisplayName(verifiedLauncherTitles);
  if (launcher) return launcher;
  if (GENERATED_NAME.test(name) && sourceUrl) {
    return repositoryExampleTitle(sourceName!, config?.sourceSelector?.path, config?.modulePath) ??
      { en: sourceName!, ja: sourceName! };
  }
  return undefined;
}
