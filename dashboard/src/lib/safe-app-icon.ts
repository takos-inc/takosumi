/**
 * Credential-free HTTPS validation for installed-app icon URLs.
 *
 * Delegates credential query-parameter detection to `contract/safe-link.ts`
 * via `"takosumi-contract"` so there is one authoritative denylist while
 * keeping `control-api-core.ts` free of runtime `takosumi-contract` imports.
 */
import { hasCredentialQueryParams } from "takosumi-contract";

export function safeInstalledAppIcon(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      !hasCredentialQueryParams(url.searchParams) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
