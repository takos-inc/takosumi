/** Deployed Cloudflare Workers global fetch enforces public IP egress. */
import type { GitHttpsProbe } from "../../core/adapters/vault/driver_ports.ts";

export function createCloudflareWorkerGitHttpsProbe(
  fetcher: typeof fetch = fetch,
): GitHttpsProbe {
  return async ({ url, authorization, signal }) => {
    const response = await fetcher(url.href, {
      method: "GET",
      headers: {
        authorization,
        "user-agent": "git/2.40 takosumi-vault-verify",
      },
      redirect: "manual",
      signal,
    });
    try {
      // Production composition uses the platform global fetch, not a binding.
      if (response.redirected ||
        (response.status >= 300 && response.status < 400) ||
        new URL(response.url).origin !== url.origin) {
        throw new Error("Git HTTPS probe redirect refused");
      }
      return response.status;
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  };
}

export const cloudflareWorkerGitHttpsProbe = createCloudflareWorkerGitHttpsProbe();
