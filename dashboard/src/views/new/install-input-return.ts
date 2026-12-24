import type { GitInstallPlanResponse } from "takosumi-contract";
import type { VariableDrafts } from "./install-attempt.ts";

type Owner = { readonly principalId: string; readonly accountId: string };

/** One pending, unsent form in this authenticated tab. No name, version,
 * connection or permission to proceed travels with the public text. */
export interface InstallInputReturn {
  readonly scope: string;
  readonly drafts: VariableDrafts;
  readonly until: number;
  readonly isCurrent: () => boolean;
}

function pendingScope(owner: Owner, response: GitInstallPlanResponse, now: number) {
  const { installPlan: plan, userAction: sheet } = response;
  if (!owner.principalId || !owner.accountId || plan.createdBy !== owner.principalId ||
    !plan.id || !plan.requestDigest || !plan.sourceSnapshotId || !plan.installModulePath ||
    plan.mode !== "attempt" || plan.operation !== "install" || !Number.isSafeInteger(plan.generation) || plan.generation < 0 ||
    plan.phase !== "awaiting_input" || plan.awaitingInput !== "inputs" || plan.diagnostic ||
    !plan.expiresAt || !(Date.parse(plan.expiresAt) > now) || plan.capsuleId || plan.planRunId ||
    response.invalidated || response.backgroundInstall || response.reviewSummary ||
    sheet.kind !== "provide_inputs" || sheet.resubmitVariables !== undefined ||
    sheet.modulePath !== plan.installModulePath) return;
  return JSON.stringify([
    owner.accountId, plan.createdBy, plan.workspaceId, plan.id, plan.generation, plan.requestDigest,
    plan.sourceSnapshotId, plan.installModulePath, plan.expiresAt, sheet.name.current,
    sheet.connections.map(c => [c.provider, c.moduleLocalName, c.childAlias, c.selectedConnectionId]),
    sheet.interfaces.map(i => [i.requirementKey, i.choice]),
    sheet.variables.map(v => [v.name, v.type, v.required, v.sensitive, v.userEditable, v.format,
      v.derivedDefault, v.publicEndpoint !== undefined]),
  ]);
}

export function rememberInstallInputs(
  owner: Owner, response: GitInstallPlanResponse, drafts: VariableDrafts,
  isCurrent: () => boolean, now = Date.now(),
): InstallInputReturn | undefined {
  const sheet = response.userAction;
  if (sheet.kind !== "provide_inputs" || !isCurrent()) return;
  const scope = pendingScope(owner, response, now);
  if (!scope) return;
  const values = Object.create(null) as Record<string, { value: string; touched: true }>;
  let size = 0;
  const seen = new Set<string>();
  for (const field of sheet.variables) {
    if (seen.has(field.name)) return;
    seen.add(field.name);
    if (field.userEditable !== true || field.sensitive !== false || field.publicEndpoint !== undefined ||
      field.derivedDefault !== undefined || field.format !== undefined || !["string", "number", "boolean"].includes(field.type)) continue;
    const draft = drafts[field.name];
    if (!draft?.touched || draft.publicEndpoint || draft.connectionSetting) continue;
    size += draft.value.length;
    if (size > 16_384) return;
    values[field.name] = { value: draft.value, touched: true };
  }
  if (Object.keys(values).length) return { scope, drafts: values, until: now + 10 * 60_000, isCurrent };
}

/** Called only after the ordinary owner check on a fresh read of the attempt. */
export function returnedInstallInputs(
  saved: InstallInputReturn | undefined, owner: Owner, response: GitInstallPlanResponse, now = Date.now(),
): VariableDrafts | undefined {
  if (saved && saved.until > now && saved.isCurrent() && saved.scope === pendingScope(owner, response, now)) {
    return saved.drafts;
  }
}

/** Drop the single in-tab copy even when Back is never pressed. The explicit
 * expiry check above still applies when the browser suspends timers. */
export function holdInstallInputs(pending: InstallInputReturn) {
  let held: InstallInputReturn | undefined = pending;
  const expiry = setTimeout(() => { held = undefined; }, Math.max(0, pending.until - Date.now()));
  return () => {
    clearTimeout(expiry);
    const value = held;
    held = undefined;
    return value;
  };
}
