/**
 * Pure zero-UI Takosumi Capsule Store (TCS) listing identity helpers.
 * Kept separate from `tcs-client.ts` and `tcs-listing-source.ts` so routes
 * that only validate optional Store handoffs (such as plain Git URL installs
 * on `/new?git=…`) never pull `store-catalogue`.
 */

import type { TcsListingSource } from "./tcs-client.ts";

const CONTROL = /\p{Cc}/u;

export function canonicalTcsGitUrl(raw: string): string | undefined {
  if (CONTROL.test(raw)) return undefined;
  const value = raw.trim();
  if (
    !value ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }
    const pathname = parsed.pathname
      .replace(/\/+$/u, "")
      .replace(/\.git$/iu, "");
    if (!pathname || pathname === "/") return undefined;
    parsed.pathname = pathname;
    return parsed.toString().replace(/\/$/u, "");
  } catch {
    return undefined;
  }
}

export function splitTcsListingId(
  id: string,
): { readonly scope: string; readonly slug: string } | undefined {
  const segments = id.split("/");
  if (
    segments.length !== 2 ||
    segments.some(
      (part) => !/^[A-Za-z0-9_@.-]+$/u.test(part) || part === "." || part === "..",
    )
  ) {
    return undefined;
  }
  return { scope: segments[0]!, slug: segments[1]! };
}

export function tcsListingPath(id: string): string | undefined {
  const parsed = splitTcsListingId(id);
  if (!parsed) return undefined;
  return `/${encodeURIComponent(parsed.scope)}/${encodeURIComponent(parsed.slug)}`;
}

/** Normalized identity tuple used for cross-server de-duplication. */
export function tcsListingIdentity(source: TcsListingSource): string {
  const identity = typeof source.url === "string"
    ? canonicalTcsGitUrl(source.url)
    : undefined;
  if (!identity) throw new Error("invalid canonical TCS listing source");
  return identity;
}
