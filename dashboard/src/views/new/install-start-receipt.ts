import type { CreateGitInstallAttemptRequest } from "takosumi-contract";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isImmutableSourceRevision } from "../../lib/control-api.ts";

export interface ResolvedStoreVersion {
  readonly tag: string;
  readonly commit: string;
}

interface InstallStartReceipt {
  readonly key: string;
  readonly latest?: ResolvedStoreVersion;
}

type InstallReceiptScope = readonly [principalId: string, accountId: string, workspaceId: string | undefined];

function receiptKey(intent: readonly unknown[], kind = "install-start"): string {
  const input = new TextEncoder().encode(JSON.stringify(intent));
  // Self-hosted HTTP sites can use sessionStorage without having crypto.subtle.
  return `takosumi.${kind}:${bytesToHex(sha256(input))}`;
}

interface StoreInstallReceipt {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly requestDigest: string;
}

const STORE_INSTALL_RECEIPT_LIMIT = 4;
const STORE_INSTALL_KEY_RE = /^takosumi\.store-install:[a-f0-9]{64}$/u;

/** An exact listing/source locator for attempts made with any explicit ref. */
export function storeInstallReceiptIndexKey(
  scope: InstallReceiptScope,
  listing: { readonly base: string; readonly listingId: string },
  source: { readonly url: string; readonly modulePath: string },
): string {
  return receiptKey([scope, listing.base, listing.listingId, source.url, source.modulePath], "store-install-index");
}

export function readStoreInstallReceiptKeys(indexKey: string): readonly string[] {
  try {
    const values: unknown = JSON.parse(window.localStorage.getItem(indexKey) ?? "[]");
    if (!Array.isArray(values)) return [];
    return values.slice(0, STORE_INSTALL_RECEIPT_LIMIT).filter((key): key is string =>
      typeof key === "string" && STORE_INSTALL_KEY_RE.test(key));
  } catch {
    return [];
  }
}

/** Key locators by exact Store selection without persisting Git details or inputs. */
export function storeInstallReceiptKey(
  scope: InstallReceiptScope,
  listing: { readonly base: string; readonly listingId: string },
  source: { readonly url: string; readonly modulePath: string; readonly ref: string },
): string {
  return receiptKey([scope, listing.base, listing.listingId, source.url, source.modulePath, source.ref], "store-install");
}

export function readStoreInstallReceipts(key: string): readonly StoreInstallReceipt[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const values = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    return values.slice(0, STORE_INSTALL_RECEIPT_LIMIT).flatMap((saved) =>
      typeof saved?.attemptId === "string" && /^gip_[a-f0-9]{16}$/u.test(saved.attemptId) &&
        typeof saved.workspaceId === "string" && typeof saved.requestDigest === "string" && saved.requestDigest
        ? [{ attemptId: saved.attemptId, workspaceId: saved.workspaceId, requestDigest: saved.requestDigest }]
        : []);
  } catch {
    // Storage is optional. The install URL can still reopen the attempt.
    return [];
  }
}

export function retainStoreInstallReceipt(key: string, receipt: StoreInstallReceipt, indexKey?: string): void {
  try {
    const saved = readStoreInstallReceipts(key);
    if (saved.length < STORE_INSTALL_RECEIPT_LIMIT && !saved.some(({ attemptId }) => attemptId === receipt.attemptId)) {
      window.localStorage.setItem(key, JSON.stringify([receipt, ...saved]));
    }
    if (indexKey) {
      const keys = readStoreInstallReceiptKeys(indexKey).filter((entry) => entry !== key);
      window.localStorage.setItem(indexKey, JSON.stringify([key, ...keys].slice(0, STORE_INSTALL_RECEIPT_LIMIT)));
    }
  } catch {
    // The URL still records the attempt id.
  }
}

export function releaseStoreInstallReceipt(key: string, receipt: StoreInstallReceipt, indexKey?: string): void {
  try {
    const saved = readStoreInstallReceipts(key);
    const retained = saved.filter(({ attemptId, workspaceId, requestDigest }) =>
      attemptId !== receipt.attemptId || workspaceId !== receipt.workspaceId || requestDigest !== receipt.requestDigest);
    if (retained.length === saved.length) return;
    if (retained.length === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(retained));
    if (indexKey && retained.length === 0) {
      const keys = readStoreInstallReceiptKeys(indexKey).filter((entry) => entry !== key);
      if (keys.length === 0) window.localStorage.removeItem(indexKey);
      else window.localStorage.setItem(indexKey, JSON.stringify(keys));
    }
  } catch {
    // The next read will still refuse a terminal attempt.
  }
}

/** The receipt matches an exact intent without storing the Git URL or input. */
export function installStartReceiptKey(
  scope: InstallReceiptScope,
  fromStore: boolean,
  request: CreateGitInstallAttemptRequest,
): string {
  return receiptKey([scope, fromStore, request]);
}

export function installRestartReceiptKey(
  scope: InstallReceiptScope,
  discardedAttemptId: string,
  request: CreateGitInstallAttemptRequest,
): string {
  return receiptKey([scope, discardedAttemptId, request]);
}

export function readInstallStartReceipt(storageKey: string): InstallStartReceipt | undefined {
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return;
    const { key, latest } = JSON.parse(raw);
    if (typeof key !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(key)) return;
    if (latest === undefined) return { key };
    if (typeof latest?.tag !== "string" || !latest.tag || typeof latest.commit !== "string" ||
      !isImmutableSourceRevision(latest.commit)) return;
    return { key, latest: { tag: latest.tag, commit: latest.commit } };
  } catch {
    // Missing or unavailable browser storage does not prevent first install.
  }
}

export function retainInstallStartReceipt(storageKey: string, receipt: InstallStartReceipt): void {
  try {
    window.sessionStorage.setItem(storageKey, JSON.stringify(receipt));
  } catch {
    // Keep the live page's fallback key.
  }
}

export function releaseInstallStartReceipt(storageKey: string, key: string): void {
  if (readInstallStartReceipt(storageKey)?.key !== key) return;
  try {
    window.sessionStorage.removeItem(storageKey);
  } catch {
    // The browser may revoke access after the receipt was read.
  }
}
