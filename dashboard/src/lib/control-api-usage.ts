/**
 * Control-plane personal & workspace billing/usage read APIs.
 *
 * Kept separate from `control-api-core.ts` so Home, Store, Connections,
 * Notifications, Apps, and Runs never download usage/billing fetchers.
 */

import { controlFetch } from "./control-transport.ts";
import {
  BASE,
  query,
  type UsageEventsPage,
  type WorkspaceBilling,
} from "./control-api-core.ts";

export async function getWorkspaceBilling(
  workspaceId: string,
): Promise<WorkspaceBilling> {
  const body = await controlFetch<{ billing: WorkspaceBilling }>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/billing`,
  );
  return body.billing;
}

export async function listWorkspaceUsagePage(
  workspaceId: string,
  options: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<UsageEventsPage> {
  const body = await controlFetch<UsageEventsPage>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/usage${query({
      cursor: options.cursor,
      limit: options.limit,
    })}`,
    { signal: options.signal, identifyReadTransportFailure: !!options.cursor },
  );
  return {
    usageEvents: body.usageEvents ?? [],
    ...(typeof body.nextCursor === "string" && body.nextCursor !== ""
      ? { nextCursor: body.nextCursor }
      : {}),
    ...(body.runQuota ? { runQuota: body.runQuota } : {}),
  };
}

export async function listPersonalUsagePage(
  workspaceId?: string,
  options: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly order?: "created_desc";
    readonly signal?: AbortSignal;
    readonly reuseRecentSharedAuthProbe?: boolean;
  } = {},
): Promise<UsageEventsPage> {
  // Kept as a positional compatibility argument for existing views only.
  void workspaceId;
  const body = await controlFetch<UsageEventsPage>(
    `${BASE}/usage${query({ cursor: options.cursor, limit: options.limit, order: options.order })}`,
    {
      signal: options.signal,
      identifyReadTransportFailure: !!options.cursor,
      ...(options.reuseRecentSharedAuthProbe
        ? { reuseRecentSharedAuthProbe: true }
        : {}),
    },
  );
  return {
    usageEvents: body.usageEvents ?? [],
    ...(body.appliedOrder === "created_desc"
      ? { appliedOrder: body.appliedOrder }
      : {}),
    ...(body.nextCursor ? { nextCursor: body.nextCursor } : {}),
    ...(body.runQuota ? { runQuota: body.runQuota } : {}),
  };
}
