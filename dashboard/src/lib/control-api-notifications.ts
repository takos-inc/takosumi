/**
 * Control-plane workspace activity feed and notification acknowledgement APIs.
 *
 * Kept separate from `control-api-core.ts` so routes that do not touch
 * notification feeds never download activity/acknowledge fetchers.
 */

import { controlFetch } from "./control-transport.ts";
import { BASE, query, type ActivityEvent } from "./control-api-core.ts";

export async function listActivity(
  workspaceId: string,
  limit?: number,
  opts: { readonly signal?: AbortSignal } = {},
): Promise<readonly ActivityEvent[]> {
  const body = await controlFetch<{ events?: readonly ActivityEvent[] }>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/activity${query({ limit })}`,
    { signal: opts.signal },
  );
  return body.events ?? [];
}

/** Persist the signed-in account's notification acknowledgement watermark on the server. */
export async function acknowledgeNotificationsOnServer(
  acknowledgedAt?: string,
): Promise<{ readonly acknowledgedAt: string }> {
  return await controlFetch(`${BASE}/dashboard/notifications/acknowledge`, {
    method: "POST",
    body: acknowledgedAt ? { acknowledgedAt } : {},
  });
}
