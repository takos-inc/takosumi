import { createResource, createSignal, For, Show, onMount } from "solid-js";
import { Button, Select } from "../../../components/ui/index.ts";
import { t } from "../../../i18n/index.ts";
import { readyOrUndefined } from "../../../lib/resource-read.ts";
import { createRunnerPreference } from "../../../lib/runner-preference.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { currentSessionCheck, type SessionRecord } from "../lib/session.ts";

export default function RunnerSettings(props: { readonly session: SessionRecord }) {
  const preference = createRunnerPreference(() => ({
    subject: props.session.subject, accountId: props.session.primaryAccountId ?? props.session.subject,
    workspaceId: currentWorkspaceId(),
  }));
  const [expanded, setExpanded] = createSignal(window.location.hash === "#runner-settings");
  const [failed, setFailed] = createSignal(false);
  const [runners, { refetch }] = createResource(
    () => expanded() && preference.key(),
    async (key) => {
      const sameSession = currentSessionCheck();
      const isCurrent = () => sameSession() && preference.key() === key;
      const workspace = currentWorkspaceId();
      const { listInstallRunnerProfiles } = await import("../../../lib/control-api-install-profiles.ts");
      if (!isCurrent()) return [];
      return await listInstallRunnerProfiles(workspace || undefined, { isCurrent });
    },
  );
  const options = () => readyOrUndefined(runners) ?? [];
  const missing = () => preference.value() === null ||
    Boolean(preference.value() && !options().some((item) => item.id === preference.value()));
  let panel!: HTMLDetailsElement;
  onMount(() => { if (expanded()) panel.scrollIntoView({ block: "center" }); });
  return (
    <details id="runner-settings" class="tg-settings-section" ref={panel}
      open={expanded()} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary class="tg-settings-heading">{t("account.runner.title")}</summary>
      <p class="tg-settings-note">{t("account.runner.hint")}</p>
      <label class="tg-settings-row tg-settings-row-wrap">
        <span class="tg-settings-label">{t("account.runner.label")}</span>
        <Select class="tg-settings-select" aria-label={t("account.runner.label")}
          disabled={runners.loading} value={preference.value() ?? "!"}
          onChange={(event) => {
            const next = event.currentTarget.value;
            const saved = (next === "" || options().some((item) => item.id === next)) && preference.save(next);
            setFailed(!saved);
            if (!saved) event.currentTarget.value = preference.value() ?? "!";
          }}>
          <option value="" selected={preference.value() === ""}>{t("account.runner.default")}</option>
          <Show when={missing()}>
            <option value={preference.value() ?? "!"} disabled selected>{t("account.runner.missing")}</option>
          </Show>
          <For each={options()}>{(choice) => (
            <option value={choice.id} selected={preference.value() === choice.id}>
              {choice.connectionName
                ? t("account.runner.connection", { name: choice.connectionName, ref: choice.id.slice(-8) })
                : choice.id}
            </option>
          )}</For>
        </Select>
      </label>
      <Show when={runners.error || (!runners.loading && missing())}>
        <p class="tg-settings-note" role="alert">{t("account.runner.missing")}</p>
        <Button type="button" variant="secondary" size="sm" onClick={() => void refetch()}>{t("common.retry")}</Button>
      </Show>
      <Show when={failed()}><p class="tg-settings-note" role="alert">{t("account.runner.failed")}</p></Show>
    </details>
  );
}
