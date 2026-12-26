import {
  canonicalProviderSource,
  isOpenTofuBuiltinProviderSource,
  sameProviderSource,
} from "takosumi-contract/provider-env-rules";

export const providerKeyword = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const address = /^([a-z0-9.-]+)(?::(\d{1,5}))?\/([a-z0-9_-]+)\/([a-z0-9_-]+)$/;

// Only package coordinates, never a URL to be fetched by the browser.
export function providerAddress(input: string): string | undefined {
  const raw = input.trim();
  if (raw.length > 400 || /[^a-zA-Z0-9._:/-]/.test(raw)) return;
  const source = canonicalProviderSource(raw);
  const parts = address.exec(source);
  if (!parts || isOpenTofuBuiltinProviderSource(source)) return;
  const [, host, port, namespace, name] = parts;
  if (port && (Number(port) < 1 || Number(port) > 65535)) return;
  if (!host || host.length > 253 || host.split(".").some(
    (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
  )) return;
  if (!namespace || !name || !providerKeyword.test(namespace) || !providerKeyword.test(name)) return;
  return source;
}

/** A restricted catalog still permits an exact, install-required source. */
export function genericProviderSourceAllowed(
  source: string | undefined,
  allowedProviders: readonly string[] | undefined,
): boolean {
  if (!source) return allowedProviders === undefined || allowedProviders.includes("*");
  const address = providerAddress(source);
  if (!address) return false;
  return allowedProviders === undefined || allowedProviders.includes("*") ||
    allowedProviders.some((allowed) => sameProviderSource(address, allowed));
}

export async function searchOpenTofuProviders(
  input: string,
  signal: AbortSignal,
  request: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<string[]> {
  const query = input.trim();
  if (!providerKeyword.test(query)) throw new TypeError("Invalid provider keyword");
  const url = new URL("https://api.opentofu.org/registry/docs/search");
  url.searchParams.set("q", query);
  const response = await request(url, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new Error("Registry unavailable");
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new Error("Invalid registry result");
  const sources = new Set<string>();
  for (const row of rows) {
    if (row?.type !== "provider" || typeof row.addr !== "string") continue;
    if (row.addr.split("/").length !== 2) continue;
    const source = providerAddress(row.addr);
    if (source) sources.add(source);
    if (sources.size === 10) break;
  }
  return [...sources];
}
