import { createEffect, createResource, createSignal, Show } from "solid-js";
import { Button } from "../../../components/ui/index.ts";
import { t } from "../../../i18n/index.ts";
import { BASE } from "../../../lib/control-api-core.ts";
import { getWorkspace } from "../../../lib/control-api-apps-read.ts";
import { controlFetch } from "../../../lib/control-transport.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { currentSessionCheck, type SessionRecord } from "../lib/session.ts";

/** Workspace consent changes only command policy on verified customer compute.
 * The execution destination and each paid Run have independent approvals. */
export default function CustomerComputePolicySettings(props: { readonly session: SessionRecord }) {
  const scope = () => ({ workspaceId: currentWorkspaceId(), subject: props.session.subject });
  const [workspace, { refetch }] = createResource(scope, async (key) => {
    if (!key.workspaceId) return undefined;
    const current = currentSessionCheck();
    return await getWorkspace(key.workspaceId, {
      isCurrent: () => current() && scope().workspaceId === key.workspaceId &&
        scope().subject === key.subject,
    });
  });
  const [localExec, setLocalExec] = createSignal(false);
  const [external, setExternal] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const owner = () => workspace()?.ownerUserId === (props.session.primaryAccountId ?? props.session.subject);
  createEffect(() => {
    const consent = workspace()?.policy?.customerComputeCommands;
    setLocalExec(consent?.localExec === true);
    setExternal(consent?.externalDataSource === true);
    setSaved(false);
  });
  const save = async () => {
    const key = scope();
    if (!key.workspaceId || saving() || !workspace() || !owner()) return;
    const current = currentSessionCheck();
    const isCurrent = () => current() && scope().workspaceId === key.workspaceId &&
      scope().subject === key.subject;
    setSaving(true);
    setFailed(false);
    setSaved(false);
    try {
      const latest = await getWorkspace(key.workspaceId, { isCurrent });
      if (!isCurrent()) return;
      await controlFetch(`${BASE}/workspaces/${encodeURIComponent(key.workspaceId)}`, {
        method: "PATCH",
        body: {
          policy: {
            ...(latest.policy ?? {}),
            customerComputeCommands: {
              localExec: localExec(), externalDataSource: external(),
            },
          },
        },
        isCurrent,
      });
      if (!isCurrent()) return;
      await refetch();
      if (isCurrent()) setSaved(true);
    } catch {
      if (isCurrent()) {
        setFailed(true);
        try { await refetch(); } catch { /* Keep the mutation outcome unknown. */ }
      }
    } finally {
      setSaving(false);
    }
  };
  return (
    <Show when={scope().workspaceId}>
      <section class="tg-settings-section" aria-labelledby="customer-compute-policy-heading">
        <h2 id="customer-compute-policy-heading" class="tg-settings-heading">{t("account.customerCompute.title")}</h2>
        <p class="tg-settings-note">{t("account.customerCompute.hint")}</p>
        <Show when={workspace()} fallback={
          workspace.loading
            ? <p class="tg-settings-note" role="status">{t("common.loading")}</p>
            : <div>
                <p class="tg-settings-note" role="alert">{t("account.customerCompute.loadFailed")}</p>
                <Button type="button" onClick={() => { void refetch(); }}>{t("common.retry")}</Button>
              </div>
        }>
          <div class="tg-settings-group">
            <label class="tg-settings-row">
              <span class="tg-settings-label">{t("account.customerCompute.localExec")}</span>
              <input type="checkbox" checked={localExec()} disabled={saving() || !owner()} onChange={(event) => setLocalExec(event.currentTarget.checked)} />
            </label>
            <label class="tg-settings-row">
              <span class="tg-settings-label">{t("account.customerCompute.external")}</span>
              <input type="checkbox" checked={external()} disabled={saving() || !owner()} onChange={(event) => setExternal(event.currentTarget.checked)} />
            </label>
          </div>
          <Show when={!owner()}><p class="tg-settings-note">{t("account.customerCompute.ownerOnly")}</p></Show>
          <Button type="button" disabled={saving() || !owner()} busy={saving()} onClick={save}>{t("account.customerCompute.save")}</Button>
          <Show when={failed()}><p role="alert" class="tg-settings-note">{t("account.customerCompute.saveFailed")}</p></Show>
          <Show when={saved()}><p role="status" class="tg-settings-note">{t("account.customerCompute.saved")}</p></Show>
        </Show>
      </section>
    </Show>
  );
}
