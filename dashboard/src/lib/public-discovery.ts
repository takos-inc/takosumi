// The optional standalone hint and the normal startup path must perform
// exactly the same read. The application still owns validation and retries.
export const PUBLIC_DISCOVERY_PATH = "/.well-known/takosumi?include=capabilities";
export const DISCOVERY_TIMEOUT_MS = 10_000;
export const DISCOVERY_OPTIONS = {
  headers: { accept: "application/json" },
  credentials: "same-origin",
} as const;

type DiscoveryHint = HTMLScriptElement & {
  takosumiDiscovery?: { signal: AbortSignal; response: Promise<Response> };
};

export function takeDiscoveryHint(fetchImpl: typeof fetch, origin: string) {
  if (typeof window === "undefined" || typeof document === "undefined" ||
      fetchImpl !== window.fetch || origin !== window.location.origin) return;
  const hint = document.head.querySelector<DiscoveryHint>("script[data-takosumi-discovery]");
  if (!hint) return;
  // If the main bundle arrived first, disarm the late hint. If the hint won,
  // transfer the original deadline and response exactly once, including errors.
  hint.removeAttribute("data-takosumi-discovery");
  const pending = hint.takosumiDiscovery;
  delete hint.takosumiDiscovery;
  return pending;
}
