import type { InstallRunnerSettings } from "../../lib/control-api-install-profiles.ts";

/** A synchronized choice must not silently replace the browser's explicit Runner. */
export function runnerSelectionMatches(id: string, settings: InstallRunnerSettings | undefined): boolean {
  return Boolean(settings?.profiles.some(item => item.id === id) &&
    (!settings.preference?.revision || settings.preference.runnerProfileId === id));
}

// Presentation only. Never infer a specific host, eligibility or a charge
// from a module path, publisher text or the last segment of a provider name.
export function installDestination(providers: readonly string[]): "cloudflare" | "host" | undefined {
  if (!providers.length) return undefined;
  const sources = providers.map((source) => source.replace(/^registry\.(?:opentofu\.org|terraform\.io)\//u, ""));
  if (sources.every((source) => source === "cloudflare/cloudflare")) return "cloudflare";
  if (sources.every((source) => source === "takos-inc/edge" || source === "takos-inc/takoform")) return "host";
  return undefined;
}
