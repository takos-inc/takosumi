import type { ConnectionScopeHints } from "takosumi-contract/connections";
import { isIpv4Literal, parseIpv6 } from "takosumi-contract/reference/ip-classification";
import {
  assertHostNotBlocked,
  BlockedHostError,
} from "takosumi-contract/reference/host-blocklist";

const MAX_REPOSITORY_URL_LENGTH = 2048;

/** Provider-owned, non-secret settings for Git source credential drivers. */
export interface GitProviderSettings {
  readonly repositoryUrl?: string;
  readonly username?: string;
  readonly knownHostsEntry?: string;
}

export function gitProviderSettings(
  scopeHints: ConnectionScopeHints | undefined,
): GitProviderSettings {
  const settings = scopeHints?.providerSettings;
  return {
    ...(stringSetting(settings?.repositoryUrl)
      ? { repositoryUrl: stringSetting(settings?.repositoryUrl) }
      : {}),
    ...(stringSetting(settings?.username)
      ? { username: stringSetting(settings?.username) }
      : {}),
    ...(stringSetting(settings?.knownHostsEntry)
      ? { knownHostsEntry: stringSetting(settings?.knownHostsEntry) }
      : {}),
  };
}

/**
 * Validates and parses a public HTTPS Git repository URL against the canonical
 * SSRF policy: `https:` only, no whitespace/control characters/backslashes, no
 * embedded userinfo/query/fragment, FQDN public host only, and blocked-host
 * rejection via {@link assertHostNotBlocked}.
 */
export function parsePublicHttpsGitRepositoryUrl(
  url: string | undefined,
): URL | undefined {
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REPOSITORY_URL_LENGTH ||
    /[\u0000-\u001f\u007f\s\\?#]/u.test(trimmed)
  ) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    parsed.pathname === "/"
  ) {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host.length === 0 ||
    host.endsWith(".") ||
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    isIpv4Literal(host) || parseIpv6(host.replace(/^\[|\]$/gu, "")) !== null ||
    /(?:^|\.)(?:localdomain|intranet|lan|corp|home|svc)$/u.test(host)
  ) {
    return undefined;
  }
  try {
    assertHostNotBlocked(host, "Git repository URL host");
  } catch (error) {
    if (error instanceof BlockedHostError) return undefined;
    throw error;
  }
  return parsed;
}

/**
 * Normalized `host[:port]` a Git source credential is bound to, parsed from a
 * validated public HTTPS URL. The HTTPS askpass script answers ANY host's
 * credential prompt, so a connection may only ever be minted for the host it
 * declares: without that binding a Source pointed at an attacker-controlled
 * host would make the runner hand the stored PAT to that host.
 */
export function gitHostScope(url: string | undefined): string | undefined {
  return parsePublicHttpsGitRepositoryUrl(url)?.host.toLowerCase();
}

export const publicGitHttpsRepositoryUrl = parsePublicHttpsGitRepositoryUrl;

function stringSetting(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}
