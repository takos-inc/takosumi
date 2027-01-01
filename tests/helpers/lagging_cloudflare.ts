import type { ProductionRequest } from "../../scripts/lib/production-worker-provider.ts";

/** After each write, the first read of every path still shows the earlier state
 * or misses, as a provider does for a few seconds. */
export function lagging<T extends { readonly request: ProductionRequest }>(runtime: T): T {
  const seen = new Map<string, unknown>();
  let stale = new Set<string>();
  return { ...runtime, request: async (method, path, body) => {
    if (method === "GET" && stale.delete(path)) {
      if (seen.has(path)) return structuredClone(seen.get(path));
      throw new Error("provider read timed out");
    }
    const value = await runtime.request(method, path, body);
    if (method === "GET") seen.set(path, structuredClone(value));
    else if (!path.includes("/changeset")) stale = new Set(seen.keys());
    return value;
  } };
}
