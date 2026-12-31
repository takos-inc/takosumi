/** A short lived, source-only way back from Account or external payment setup.
 * The destination is constructed from the install link parser, never from a
 * caller-supplied URL. No credentials, app variables or approval are retained. */
import { installReturnContext, installReturnPathFromPrefill, installReturnPathFromReturnParam } from "./install-return-context.ts";
import type { InstallPrefill, StoreReturn } from "./install-link.ts";
import { installAttemptId, withInstallAttempt } from "../views/new/install-attempt-url.ts";

const KEY = "takosumi.installBillingReturn.v1";
const TTL_MS = 30 * 60_000;
const validWorkspace = (value: unknown): value is string =>
  typeof value === "string" && value !== "." && value !== ".." && (value === "" || /^[A-Za-z0-9_.:-]{1,128}$/u.test(value));

type Owner = { readonly subject: string; readonly accountId: string; readonly workspaceId: string };
type Source = Pick<InstallPrefill, "git"> &
  Partial<Pick<InstallPrefill, "ref" | "sourcePath" | "path" | "name">> &
  { readonly store?: StoreReturn };
type Save = Owner & { readonly source: Source; readonly attemptId?: string };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Explicit account/compute payment refusals; a generic failed Plan is not enough. */
export function officialInstallBillingRefusal(code: string | undefined): boolean {
  return code === "payment_required" || code === "runner_payment_method_required" ||
    code === "runner_spending_limit_reached" ||
    code === "plan_billing_subscription_required" ||
    code === "plan_billing_monthly_spending_limit" ||
    code === "plan_billing_payment_method_required" ||
    code === "plan_billing_payment_required";
}

function targetStore(storage?: Store): Store | undefined {
  if (storage) return storage;
  try { return typeof sessionStorage === "undefined" ? undefined : sessionStorage; }
  catch { return undefined; }
}

function canonicalPath(source: Source, attemptId?: string): string | undefined {
  const sourcePath = installReturnPathFromPrefill(source);
  if (!sourcePath || installReturnPathFromReturnParam(sourcePath) !== sourcePath) return;
  if (!attemptId) return sourcePath;
  if (installAttemptId(`?installPlan=${encodeURIComponent(attemptId)}`) !== attemptId) return;
  const url = new URL(sourcePath, "https://takosumi.invalid");
  return `${url.pathname}${withInstallAttempt(url.search, attemptId)}`;
}

export function installBillingReturnCandidate(source: Source, attemptId?: string): boolean {
  return canonicalPath(source, attemptId) !== undefined;
}

/** Existing attempt pages can recover their validated public source from /new. */
export function installBillingReturnFromLocation(location: { readonly pathname: string; readonly search: string }):
  { readonly source: Source; readonly attemptId?: string } | undefined {
  if (location.pathname !== "/new") return;
  const params = new URLSearchParams(location.search);
  const attempts = params.getAll("installPlan");
  if (attempts.length > 1 || (attempts.length === 1 && installAttemptId(location.search) !== attempts[0])) return;
  params.delete("installPlan");
  const context = installReturnContext(`/new?${params}`);
  if (!context) return;
  const source = {
    git: context.git, ref: context.ref, sourcePath: context.sourcePath,
    path: context.path, name: context.name, store: context.store,
  };
  if (!canonicalPath(source, attempts[0])) return;
  return { source, ...(attempts.length ? { attemptId: attempts[0] } : {}) };
}

function recordedPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("/new?") || value.length > 8192) return;
  const url = new URL(value, "https://takosumi.invalid");
  if (url.origin !== "https://takosumi.invalid" || url.hash) return;
  const params = new URLSearchParams(url.search);
  const attempts = params.getAll("installPlan");
  if (attempts.length > 1 || (attempts.length === 1 && installAttemptId(url.search) !== attempts[0])) return;
  params.delete("installPlan");
  const base = `${url.pathname}?${params}`;
  if (installReturnPathFromReturnParam(base) !== base) return;
  return attempts.length ? `${base}&installPlan=${attempts[0]}` : base;
}

/** Save only on the explicit billing link click, scoped to this authenticated tab. */
export function saveInstallBillingReturn(value: Save, storage?: Store, now = Date.now()): boolean {
  const store = targetStore(storage);
  const path = canonicalPath(value.source, value.attemptId);
  if (!store || !value.subject || !value.accountId || !validWorkspace(value.workspaceId) || !path) return false;
  try {
    store.setItem(KEY, JSON.stringify({
      subject: value.subject, accountId: value.accountId, workspaceId: value.workspaceId,
      path, until: now + TTL_MS,
    }));
    return true;
  } catch { return false; }
}

/** This is a navigation hint for one person. A different active Workspace
 * needs an explicit switch and a new access check before opening the source. */
export function installBillingReturnTarget(
  owner: Pick<Owner, "subject" | "accountId">, storage?: Store, now = Date.now(),
): { readonly workspaceId: string; readonly path: string } | undefined {
  const store = targetStore(storage);
  if (!store || !owner.subject || !owner.accountId) return;
  try {
    const raw = store.getItem(KEY);
    if (!raw) return;
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return;
    const record = saved as Record<string, unknown>;
    if (record.subject !== owner.subject || record.accountId !== owner.accountId ||
      !validWorkspace(record.workspaceId) ||
      typeof record.until !== "number" ||
      record.until <= now || record.until > now + TTL_MS) return;
    const path = recordedPath(record.path);
    if (path) return { path, workspaceId: record.workspaceId };
  } catch { return; }
}

export function clearInstallBillingReturn(storage?: Store): void {
  try { targetStore(storage)?.removeItem(KEY); } catch { /* optional browser storage */ }
}
