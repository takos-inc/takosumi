import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import { verifiedCloudflareAccountId } from "../../../providers/cloudflare/connection-verification.ts";
import type { ProviderConnection } from "./control-api-core.ts";

/** An offer is advisory. The server compares the selection to the applied Plan. */
export function isUninstallReplacementReady(
  connection: ProviderConnection,
  now = Date.now(),
): boolean {
  return (
    connection.scope !== "operator" &&
    connection.status === "verified" &&
    (connection.expiresAt === undefined ||
      Date.parse(connection.expiresAt) > now) &&
    (!sameProviderSource(connection.providerSource, "cloudflare/cloudflare") ||
      verifiedCloudflareAccountId(connection) !== undefined)
  );
}
