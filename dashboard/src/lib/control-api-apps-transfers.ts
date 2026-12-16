/**
 * Control-plane incoming ownership transfer discovery and acceptance.
 *
 * Kept tiny and free of `takosumi-contract` / management mutations so Home
 * (`/`) never drags settings, uninstall, or rollback APIs.
 */

import {
  controlFetch,
  getControlSessionEpoch,
  throwIfAborted,
  throwIfReadRetired,
  type RequestOpts,
} from "./control-transport.ts";
import {
  BASE,
  ControlApiError,
  fetchAllPages,
  getAppOwnershipEpoch,
  isMissingControlRoute,
  isRecord,
  resetAppOwnershipCache,
  withAppReadScope,
} from "./control-api-core.ts";

export interface AppOwnershipTransfer {
  readonly transferId: string;
  readonly capsuleId: string;
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly state: "pending";
  readonly createdAt?: string;
  readonly expiresAt?: string;
}

export async function acceptAppOwnershipTransfer(
  id: string,
  owner: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<void> {
  await controlFetch(`${BASE}/ownership-transfers/${encodeURIComponent(id)}/accept`, { ...owner, method: "POST" });
  throwIfReadRetired(owner);
  resetAppOwnershipCache();
}

const INCOMING_TRANSFERS_CACHE_MS = 10_000;
let incomingTransfersCache:
  | { readonly value: readonly AppOwnershipTransfer[] | undefined; readonly cachedAt: number }
  | undefined;
let incomingTransfersInflight: Promise<readonly AppOwnershipTransfer[] | undefined> | undefined;
let incomingTransfersSeq = 0;
let incomingTransfersEpoch = -1;

function syncIncomingTransfersEpoch(): number {
  const epoch = getAppOwnershipEpoch();
  if (incomingTransfersEpoch !== epoch) {
    incomingTransfersCache = undefined;
    incomingTransfersInflight = undefined;
    incomingTransfersSeq += 1;
    incomingTransfersEpoch = epoch;
  }
  return epoch;
}

export async function listOwnershipTransfers(
  path: string,
  options: Pick<RequestOpts, "signal" | "isCurrent" | "reuseRecentSharedAuthProbe">,
): Promise<readonly AppOwnershipTransfer[] | undefined> {
  try {
    const transfers = await fetchAllPages<AppOwnershipTransfer>(path, (body) => {
      if (!Array.isArray(body.ownershipTransfers)) {
        throw new ControlApiError(502, "invalid_ownership_transfers_response", "Ownership transfers returned an invalid response.");
      }
      return body.ownershipTransfers.filter((row): row is AppOwnershipTransfer => isRecord(row) && row.state === "pending" &&
        [row.transferId, row.capsuleId, row.fromAccountId, row.toAccountId].every((value) => typeof value === "string" && value.length > 0));
    }, options);
    throwIfReadRetired(options);
    return transfers;
  } catch (error) {
    throwIfReadRetired(options);
    if (isMissingControlRoute(error)) return undefined;
    throw error;
  }
}

export async function listIncomingOwnershipTransfers(
  owner: Pick<RequestOpts, "signal" | "isCurrent" | "cache"> = {},
): Promise<readonly AppOwnershipTransfer[] | undefined> {
  throwIfAborted(owner.signal);
  throwIfReadRetired(owner);
  const epoch = syncIncomingTransfersEpoch();
  const bypass = owner.cache === "no-store";
  if (
    !bypass &&
    incomingTransfersCache &&
    Date.now() - incomingTransfersCache.cachedAt < INCOMING_TRANSFERS_CACHE_MS
  ) {
    return incomingTransfersCache.value;
  }
  if (!bypass && incomingTransfersInflight) {
    return await withAppReadScope(incomingTransfersInflight, owner);
  }
  const transportEpoch = getControlSessionEpoch();
  const requestSeq = ++incomingTransfersSeq;
  const path = `${BASE}/ownership-transfers?state=pending`;
  if (bypass) {
    const transfers = await listOwnershipTransfers(path, owner);
    if (
      epoch === getAppOwnershipEpoch() &&
      transportEpoch === getControlSessionEpoch() &&
      requestSeq === incomingTransfersSeq &&
      !owner.signal?.aborted &&
      (owner.isCurrent?.() ?? true)
    ) {
      incomingTransfersCache = { value: transfers, cachedAt: Date.now() };
    }
    return transfers;
  }
  const request = listOwnershipTransfers(path, {
    reuseRecentSharedAuthProbe: true,
  })
    .then((transfers) => {
      if (
        epoch === getAppOwnershipEpoch() &&
        transportEpoch === getControlSessionEpoch() &&
        requestSeq === incomingTransfersSeq
      ) {
        incomingTransfersCache = { value: transfers, cachedAt: Date.now() };
      }
      return transfers;
    })
    .finally(() => {
      if (incomingTransfersInflight === request) {
        incomingTransfersInflight = undefined;
      }
    });
  incomingTransfersInflight = request;
  return await withAppReadScope(request, owner);
}
