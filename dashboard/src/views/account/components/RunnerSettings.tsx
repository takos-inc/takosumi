import { createEffect, createResource, createSignal, For, Show, onMount } from "solid-js";
import type { RunnerHostOption, RunnerRegistration } from "takosumi-contract";
import type { InstallRunnerSettings } from "../../../lib/control-api-install-profiles.ts";
import { Button, Select } from "../../../components/ui/index.ts";
import { t } from "../../../i18n/index.ts";
import { readyOrUndefined } from "../../../lib/resource-read.ts";
import { createRunnerPreference } from "../../../lib/runner-preference.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { readRunnerRegistrations, registerRunnerDestination, removeRunnerDestination } from "../../../lib/control-api-runner-registrations.ts";
import { currentSessionCheck, type SessionRecord } from "../lib/session.ts";

export default function RunnerSettings(props: { readonly session: SessionRecord }) {
  const preference = createRunnerPreference(() => ({
    subject: props.session.subject, accountId: props.session.primaryAccountId ?? props.session.subject,
    workspaceId: currentWorkspaceId(),
  }));
  const [expanded, setExpanded] = createSignal(window.location.hash === "#runner-settings");
  const [failed, setFailed] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [enrolling, setEnrolling] = createSignal<string | null>(null);
  const [enrollmentFailed, setEnrollmentFailed] = createSignal(false);
  const [acceptedOptionId, setAcceptedOptionId] = createSignal<string | null>(null);
  createEffect(() => {
    preference.key();
    setAcceptedOptionId(null);
    setEnrollmentFailed(false);
  });
  const [enrollments, { refetch: refetchEnrollments }] = createResource(
    () => expanded() && preference.key(),
    async (key) => {
      const sameSession = currentSessionCheck();
      const isCurrent = () => sameSession() && preference.key() === key;
      if (!isCurrent()) return { options: [], registrations: [] } as const;
      return readRunnerRegistrations(currentWorkspaceId() || undefined, { isCurrent });
    },
  );
  const [runners, { refetch, mutate }] = createResource(
    () => expanded() && preference.key(),
    async (key): Promise<InstallRunnerSettings> => {
      const sameSession = currentSessionCheck();
      const isCurrent = () => sameSession() && preference.key() === key;
      const workspace = currentWorkspaceId();
      const { readInstallRunnerSettings } = await import("../../../lib/control-api-install-profiles.ts");
      if (!isCurrent()) return { profiles: [] } as const;
      return await readInstallRunnerSettings(workspace || undefined, { isCurrent });
    },
  );
  const catalog = () => readyOrUndefined(runners);
  const enrollmentCatalog = () => readyOrUndefined(enrollments);
  const availableOptions = () => (enrollmentCatalog()?.options ?? []).filter((option) =>
    !enrollmentCatalog()?.registrations.some((registration) =>
      registration.connectionId === option.connectionId &&
      registration.hostOptionId === option.hostOptionId));
  const optionKey = (option: RunnerHostOption) =>
    `${option.hostOptionId}\0${option.connectionId}\0${option.expectedConnectionRevision}`;
  const options = () => catalog()?.profiles ?? [];
  const selected = () => {
    const remote = catalog()?.preference;
    return remote?.revision ? remote.runnerProfileId ?? "" : preference.value();
  };
  const active = () => options().find((item) => item.id === selected());
  const destination = () => active()?.image?.standardProfileId ?? selected();
  const destinations = () => options().filter((item) => !item.image || item.image.standardProfileId === item.id);
  const variants = () => options().filter((item) => item.image && item.image.standardProfileId === destination())
    .sort((a, b) => Number(b.id === destination()) - Number(a.id === destination()));
  const noDefault = () => catalog()?.defaultRunnerAvailable === false;
  const noDestinations = () => noDefault() && destinations().length === 0;
  const needsChoice = () => noDefault() && selected() === "" && destinations().length > 0;
  const missing = () => selected() === null ||
    Boolean(selected() && !options().some((item) => item.id === selected()));
  const enroll = async (option: RunnerHostOption) => {
    if (enrolling() || acceptedOptionId() !== optionKey(option)) return;
    const key = preference.key();
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && key === preference.key();
    setEnrollmentFailed(false);
    setEnrolling(option.hostOptionId);
    try {
      await registerRunnerDestination({
        connectionId: option.connectionId,
        hostOptionId: option.hostOptionId,
        expectedConnectionRevision: option.expectedConnectionRevision,
        ...(currentWorkspaceId() ? { workspaceId: currentWorkspaceId() } : {}),
        acceptedCustomerComputeCost: true,
      }, { isCurrent });
      if (!isCurrent()) return;
      setAcceptedOptionId(null);
      await Promise.all([refetchEnrollments(), refetch()]);
    } catch { if (isCurrent()) setEnrollmentFailed(true); }
    finally { setEnrolling(null); }
  };
  const unenroll = async (registration: RunnerRegistration) => {
    if (enrolling()) return;
    const key = preference.key();
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && key === preference.key();
    setEnrollmentFailed(false);
    setEnrolling(registration.id);
    try {
      await removeRunnerDestination(registration.id, registration.revision, { isCurrent });
      if (!isCurrent()) return;
      await Promise.all([refetchEnrollments(), refetch()]);
    } catch { if (isCurrent()) setEnrollmentFailed(true); }
    finally { setEnrolling(null); }
  };
  const save = async (next: string, clear = false) => {
    const settings = catalog();
    if (!settings || saving() || (!next && noDefault() && !clear) || (next && !settings.profiles.some((item) => item.id === next))) return;
    const key = preference.key();
    const session = currentSessionCheck();
    const isCurrent = () => session() && key === preference.key() && catalog() === settings;
    setFailed(false);
    if (!settings.preference || !settings.save) {
      setFailed(!preference.save(next));
      return;
    }
    setSaving(true);
    try {
      const saved = await settings.save(next || null, settings.preference.revision, { isCurrent });
      if (!isCurrent()) return;
      // A synchronized setting supersedes this browser's legacy override.
      preference.synchronized(saved.revision);
      mutate({ ...settings, preference: saved });
    } catch {
      if (isCurrent()) {
        setFailed(true);
        await Promise.resolve(refetch()).catch(() => undefined);
      }
    } finally {
      setSaving(false);
    }
  };
  let panel!: HTMLDetailsElement;
  onMount(() => { if (expanded()) panel.scrollIntoView({ block: "center" }); });
  return (
    <details id="runner-settings" class="tg-settings-section" ref={panel}
      open={expanded()} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary class="tg-settings-heading">{t("account.runner.title")}</summary>
      <p class="tg-settings-note">{t("account.runner.destinations")}</p>
      <p class="tg-settings-note">{t(catalog()?.preference ? "account.runner.synced" : "account.runner.hint")}</p>
      <label class="tg-settings-row tg-settings-row-wrap">
        <span class="tg-settings-label">{t("account.runner.label")}</span>
        <Select class="tg-settings-select" aria-label={t("account.runner.label")}
          disabled={!catalog() || saving() || noDestinations()} value={destination() ?? "!"}
          onChange={(event) => {
            const next = event.currentTarget.value;
            event.currentTarget.value = destination() ?? "!";
            void save(next);
          }}>
          <option value="" disabled={noDefault()} selected={selected() === ""}>
            {t(needsChoice() ? "account.runner.select" : noDefault() ? "account.runner.defaultUnavailable" : "account.runner.default")}
          </option>
          <Show when={missing()}>
            <option value={selected() ?? "!"} disabled selected>{t("account.runner.missing")}</option>
          </Show>
          <For each={destinations()}>{(choice) => (
            <option value={choice.id} selected={destination() === choice.id}>
              {choice.connectionName
                ? choice.operatorCompute && !choice.image
                  ? t("account.runner.paidHost", { name: choice.connectionName })
                  : t("account.runner.connection", { name: choice.connectionName, ref: choice.id.slice(-8) })
                : choice.id}
            </option>
          )}</For>
        </Select>
      </label>
      <p class="tg-settings-note">{t(active()?.connectionName && !active()?.operatorCompute
        ? "account.runner.externalCosts" : "account.runner.costs")}</p>
      <Show when={noDefault() && selected() && !missing()}>
        <Button type="button" variant="secondary" size="sm" disabled={saving()}
          onClick={() => void save("", true)}>{t("account.runner.clear")}</Button>
      </Show>
      <Show when={needsChoice()}>
        <p class="tg-settings-note">{t("account.runner.choose")}</p>
      </Show>
      <Show when={noDestinations()}>
        <a class="tg-settings-link" href="/connections">{t("account.runner.checkConnections")}</a>
      </Show>
      <section class="tg-settings-section" aria-label={t("account.runner.registerTitle")}>
        <h3 class="tg-settings-heading">{t("account.runner.registerTitle")}</h3>
        <p class="tg-settings-note">{t("account.runner.registerHint")}</p>
        <Show when={enrollments.error}>
          <p class="tg-settings-note" role="alert">{t("account.runner.registrationUnavailable")}</p>
          <Button type="button" variant="secondary" size="sm" onClick={() => void refetchEnrollments()}>{t("common.retry")}</Button>
        </Show>
        <Show when={enrollmentCatalog() && !enrollments.error}>
          <Show when={availableOptions().length > 0} fallback={
            <Show when={(enrollmentCatalog()?.registrations.length ?? 0) === 0}>
              <p class="tg-settings-note">{t(currentWorkspaceId()
                ? "account.runner.noApprovedOptions" : "account.runner.chooseWorkspace")}</p>
            </Show>
          }>
            <For each={availableOptions()}>{(option) => (
              <div class="tg-settings-row tg-settings-row-wrap">
                <span>{option.destinationLabel} · {option.connectionName}</span>
                <label>
                  <input type="checkbox" checked={acceptedOptionId() === optionKey(option)}
                    onChange={(event) => setAcceptedOptionId(event.currentTarget.checked
                      ? optionKey(option) : null)} />
                  <span>{t("account.runner.acceptExternalCost")}</span>
                </label>
                <Button type="button" variant="secondary" size="sm"
                  disabled={acceptedOptionId() !== optionKey(option) || Boolean(enrolling())}
                  onClick={() => void enroll(option)}>{t("account.runner.register")}</Button>
              </div>
            )}</For>
          </Show>
          <For each={enrollmentCatalog()?.registrations ?? []}>{(registration) => (
            <div class="tg-settings-row tg-settings-row-wrap">
              <span>{registration.destinationLabel} · {t(registration.status === "active"
                ? "account.runner.registered" : "account.runner.registrationInactive")}</span>
              <Button type="button" variant="secondary" size="sm" disabled={Boolean(enrolling())}
                onClick={() => void unenroll(registration)}>{t("account.runner.removeRegistration")}</Button>
            </div>
          )}</For>
        </Show>
        <Show when={enrollmentFailed()}>
          <p class="tg-settings-note" role="alert">{t("account.runner.registrationFailed")}</p>
        </Show>
      </section>
      <Show when={active()?.image}>
        <details class="tg-settings-section" data-testid="runner-image-settings">
          <summary class="tg-settings-heading">{t("account.runner.advanced")}</summary>
          <label class="tg-settings-row tg-settings-row-wrap">
            <span class="tg-settings-label">{t("account.runner.image")}</span>
            <Select class="tg-settings-select" aria-label={t("account.runner.image")}
              disabled={saving() || variants().length < 2} value={selected() ?? ""}
              onChange={(event) => {
                const next = event.currentTarget.value;
                event.currentTarget.value = selected() ?? "";
                if (variants().some((item) => item.id === next)) void save(next);
              }}>
              <For each={variants()}>{(choice) => (
                <option value={choice.id} selected={selected() === choice.id}>
                  {choice.id === destination() ? t("account.runner.standard") : choice.image!.label}
                  {" · "}{choice.image!.digest.slice(7, 19)}
                </option>
              )}</For>
            </Select>
          </label>
          <p class="tg-settings-note">{t("account.runner.reviewed")}</p>
          <code style={{ "overflow-wrap": "anywhere" }}>{active()?.image?.digest}</code>
        </details>
      </Show>
      <Show when={catalog()?.preference?.revision === 0 && selected() && !missing()}>
        <Button type="button" variant="secondary" size="sm" disabled={saving()}
          onClick={() => void save(selected()!)}>{t("account.runner.sync")}</Button>
      </Show>
      <Show when={runners.error || (!runners.loading && (missing() || noDestinations()))}>
        <p class="tg-settings-note" role="alert">{t(noDestinations() ? "account.runner.none"
          : "account.runner.missing")}</p>
        <Button type="button" variant="secondary" size="sm" onClick={() => void refetch()}>{t("common.retry")}</Button>
      </Show>
      <Show when={failed()}><p class="tg-settings-note" role="alert">{t("account.runner.failed")}</p></Show>
    </details>
  );
}
