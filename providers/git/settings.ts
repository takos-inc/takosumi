import type { ConnectionScopeHints } from "takosumi-contract/connections";
import { assertHostNotBlocked } from "takosumi-contract/reference/host-blocklist";
import { isIpv4Literal, parseIpv6 } from "takosumi-contract/reference/ip-classification";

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
 * Normalized `host[:port]` a Git source credential is bound to, parsed from an
 * public HTTPS URL. The HTTPS askpass script answers ANY host's credential prompt,
 * so a connection may only ever be minted for the host it declares: without
 * that binding a Source pointed at an attacker-controlled host would make the
 * runner hand the stored PAT to that host.
 */
export function gitHostScope(url: string | undefined): string | undefined {
  return publicGitHttpsRepositoryUrl(url)?.host.toLowerCase();
}

/** Exact public repository URL accepted before a credential-bearing probe. */
export function publicGitHttpsRepositoryUrl(url: string | undefined): URL | undefined {
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (!trimmed || trimmed.length > 2048 || /[\s\0-\x1f\x7f\\]/u.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
    parsed.search || parsed.hash || parsed.pathname === "/" ||
    !parsed.hostname.includes(".") || parsed.hostname.endsWith(".") ||
    isIpv4Literal(parsed.hostname) || parseIpv6(parsed.hostname.replace(/^\[|\]$/gu, "")) !== null ||
    /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|corp|home|svc|cluster\.local|home\.arpa)$/u.test(parsed.hostname)) return undefined;
  try { assertHostNotBlocked(parsed.hostname, "Git repository host"); }
  catch { return undefined; }
  return parsed;
}

function stringSetting(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}
