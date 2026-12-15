import type { MessageKey } from "../../i18n/index.ts";

/** `https://github.com/o/r.git` → `github.com/o/r`, for the provenance line. */
export function repositoryLabel(url: string): string {
  return url.trim().replace(/^https:\/\//u, "").replace(/\.git$/u, "")
    .replace(/\/+$/u, "");
}

/** A ref as a person reads it: a full commit shortened, `HEAD` hidden. */
export function versionLabel(ref: string | undefined): string | undefined {
  const value = ref?.trim();
  if (!value || value === "HEAD") return undefined;
  return /^[0-9a-f]{40}$/iu.test(value) ? value.slice(0, 7) : value;
}

/** Human-readable version label for Store vs direct Git install screens. */
export function versionSummaryLabel(
  ref: string | undefined,
  fromStore: boolean,
  translate: (key: MessageKey) => string,
): string {
  const trimmed = ref?.trim() ?? "";
  if (!trimmed) {
    return translate(fromStore ? "installStore.latest" : "installStore.defaultBranch");
  }
  if (trimmed === "HEAD" && fromStore) {
    return translate("installStore.developmentPreview");
  }
  return versionLabel(trimmed) ?? translate("installStore.defaultBranch");
}
