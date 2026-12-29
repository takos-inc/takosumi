import { createEffect, createMemo, createResource, createSignal, For, Show, on, onMount } from "solid-js";
import type { RunnerHostOption, RunnerRegistration } from "takosumi-contract";
import type { InstallRunnerSettings } from "../../../lib/control-api-install-profiles.ts";
import { appOwnershipAvailable, listWorkspacePage, type Workspace } from "../../../lib/control-api-core.ts";
import { Button, Select } from "../../../components/ui/index.ts";
import { t } from "../../../i18n/index.ts";
import { readyOrUndefined } from "../../../lib/resource-read.ts";
import { createRunnerPreference } from "../../../lib/runner-preference.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { workspaceName } from "../../../lib/workspace-labels.ts";
import { readRunnerRegistrations, registerRunnerDestination, removeRunnerDestination } from "../../../lib/control-api-runner-registrations.ts";
import { currentSessionCheck, type SessionRecord } from "../lib/session.ts";
import { runnerSettingsWorkspaceId } from "./runner-workspace-selection.ts";
import { registrationMatchesScope, registrationsForScope } from "./runner-registration-scope.ts";
import "./RunnerSettings.css";

function connectionLabel(option: RunnerHostOption): string {
  const destination = option.destinationLabel.trim();
  const connection = option.connectionName.trim();
  return destination === connection ? destination : `${destination} · ${connection}`;
}

async function availableWorkspaces(isCurrent: () => boolean): Promise<readonly Workspace[]> {
  const rows: Workspace[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 20 && isCurrent(); pageNumber += 1) {
    const page = await listWorkspacePage({ cursor }, { isCurrent });
    if (!isCurrent()) return [];
    if (!Array.isArray(page.workspaces)) throw new Error("Invalid Workspace list");
    rows.push(...page.workspaces.filter((row) => !row.archivedAt));
    if (!page.nextCursor) {
      if (page.truncated) throw new Error("Incomplete Workspace list");
      return rows;
    }
    if (seen.has(page.nextCursor)) throw new Error("Repeated Workspace cursor");
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  if (!isCurrent()) return [];
  throw new Error("Workspace list exceeds the safe page limit");
}

export default function RunnerSettings(props: { readonly session: SessionRecord }) {
  const [expanded, setExpanded] = createSignal(window.location.hash === "#runner-settings");
  const identity = createMemo(() => JSON.stringify([props.session.subject,
    props.session.primaryAccountId ?? props.session.subject]));
  const [workspaceChoice, setWorkspaceChoice] = createSignal("");
  createEffect(on(identity, () => setWorkspaceChoice(""), { defer: true }));
  const workspaceSource = () => expanded() ? identity() : undefined;
  const [workspaceList, { refetch: refetchWorkspaces }] = createResource(workspaceSource, async (key) => {
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && workspaceSource() === key;
    return { key, rows: await availableWorkspaces(isCurrent) };
  });
  const workspaces = () => {
    const list = readyOrUndefined(workspaceList);
    return list && list.key === workspaceSource() ? list.rows : [];
  };
  const workspaceId = () => runnerSettingsWorkspaceId(workspaces(), workspaceChoice(),
    currentWorkspaceId(), props.session.subject);
  const [accountOwnership] = createResource(workspaceSource, async (key) => {
    const sameSession = currentSessionCheck();
    const value = await appOwnershipAvailable(undefined, { probeOnly: true });
    return { key, value: sameSession() && workspaceSource() === key && value };
  });
  const accountOwned = () => {
    const read = readyOrUndefined(accountOwnership);
    return Boolean(read && read.key === workspaceSource() && read.value === true);
  };
  const registrationScopeKey = createMemo(() => expanded() && workspaceId()
    ? JSON.stringify([identity(), workspaceId()]) : undefined);
  // Browsing Workspace registrations must leave a confirmed personal
  // preference alone. A legacy Workspace response still follows the picker.
  const [personalScope, setPersonalScope] = createSignal<{ owner: string; key: string }>();
  createEffect(on(workspaceSource, () => setPersonalScope(undefined), { defer: true }));
  const runnerScopeKey = createMemo(() => {
    if (!expanded()) return undefined;
    const personal = personalScope();
    if (personal?.owner === identity() && accountOwned()) return personal.key;
    return workspaceId() || accountOwned() ? JSON.stringify([identity(), workspaceId() || null]) : undefined;
  });
  const [failed, setFailed] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [enrolling, setEnrolling] = createSignal<string | null>(null);
  const [enrollmentFailed, setEnrollmentFailed] = createSignal(false);
  // Only the exact option the user reviewed can be submitted. A reload
  // supplies new objects even when the host and connection IDs are unchanged.
  const [acceptedOption, setAcceptedOption] = createSignal<RunnerHostOption | null>(null);
  createEffect(() => {
    registrationScopeKey();
    setAcceptedOption(null);
    setEnrollmentFailed(false);
  });
  const [enrollments, { refetch: refetchEnrollments }] = createResource(
    registrationScopeKey,
    async (key) => {
      const selectedWorkspace = workspaceId();
      const sameSession = currentSessionCheck();
      const isCurrent = () => sameSession() && registrationScopeKey() === key && workspaceId() === selectedWorkspace;
      if (!isCurrent()) return { key, value: { options: [], registrations: [] } as const };
      const value = await readRunnerRegistrations(selectedWorkspace, { isCurrent });
      if (value.registrations.some((registration) =>
        !registrationMatchesScope(registration, selectedWorkspace))) throw new Error("Runner registration scope changed");
      return { key, value };
    },
  );
  const [runners, { refetch, mutate }] = createResource(
    runnerScopeKey,
    async (key): Promise<{ readonly key: string; readonly value: InstallRunnerSettings }> => {
      const selectedWorkspace = workspaceId();
      const sameSession = currentSessionCheck();
      const isCurrent = () => sameSession() && runnerScopeKey() === key && workspaceId() === selectedWorkspace;
      const { readInstallRunnerSettings } = await import("../../../lib/control-api-install-profiles.ts");
      if (!isCurrent()) return { key, value: { profiles: [] } };
      const value = await readInstallRunnerSettings(selectedWorkspace || undefined, { isCurrent });
      if (value.registrationWorkspaceId && value.registrationWorkspaceId !== selectedWorkspace)
        throw new Error("Runner settings scope changed");
      if (isCurrent()) {
        setPersonalScope(value.preference && !value.registrationWorkspaceId
          ? { owner: identity(), key } : undefined);
      }
      return { key, value };
    },
  );
  const catalog = () => {
    const read = readyOrUndefined(runners);
    return read && read.key === runnerScopeKey() ? read.value : undefined;
  };
  const personalRegistrationKey = createMemo(() => expanded() && accountOwned() && catalog() &&
    catalog()?.registrationWorkspaceId === undefined ? identity() : undefined);
  const [personalEnrollments, { refetch: refetchPersonalEnrollments }] = createResource(
    personalRegistrationKey,
    async (key) => {
      const sameSession = currentSessionCheck();
      const isCurrent = () => sameSession() && personalRegistrationKey() === key;
      const value = await readRunnerRegistrations(undefined, { isCurrent });
      return { key, value };
    },
  );
  const [acceptedPersonalOption, setAcceptedPersonalOption] = createSignal<RunnerHostOption | null>(null);
  const [personalEnrollmentFailed, setPersonalEnrollmentFailed] = createSignal(false);
  createEffect(() => {
    personalRegistrationKey();
    setAcceptedPersonalOption(null);
    setPersonalEnrollmentFailed(false);
  });
  // Keep the install screen's browser preference scope for account-owned
  // settings. Legacy Workspace preferences use the server-resolved scope.
  const preference = createRunnerPreference(() => ({
    subject: props.session.subject, accountId: props.session.primaryAccountId ?? props.session.subject,
    workspaceId: catalog()?.registrationWorkspaceId ?? currentWorkspaceId(),
  }));
  const enrollmentCatalog = () => {
    const read = readyOrUndefined(enrollments);
    return read && read.key === registrationScopeKey() ? read.value : undefined;
  };
  const personalCatalog = () => {
    const read = readyOrUndefined(personalEnrollments);
    return read && read.key === personalRegistrationKey() ? read.value : undefined;
  };
  const personalRegistrations = () => personalCatalog()
    ? registrationsForScope(personalCatalog()!) : [];
  const personalOptions = () => (personalCatalog()?.options ?? []).filter((option) =>
    !personalRegistrations().some((registration) =>
      registration.connectionId === option.connectionId &&
      registration.hostOptionId === option.hostOptionId));
  const workspaceOnlyRegistrations = () => personalCatalog()?.registrations.some((row) =>
    row.workspaceId !== undefined) === true;
  const availableOptions = () => (enrollmentCatalog()?.options ?? []).filter((option) =>
    !enrollmentCatalog()?.registrations.some((registration) =>
      registration.connectionId === option.connectionId &&
      registration.hostOptionId === option.hostOptionId));
  const optionLabel = (option: RunnerHostOption) => {
    const name = connectionLabel(option);
    return availableOptions().some((row) => row !== option && connectionLabel(row) === name)
      ? `${name} · ${option.connectionId} · ${option.hostOptionId}` : name;
  };
  const personalOptionLabel = (option: RunnerHostOption) => {
    const name = connectionLabel(option);
    return personalOptions().some((row) => row !== option && connectionLabel(row) === name)
      ? `${name} · ${option.connectionId} · ${option.hostOptionId}` : name;
  };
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
  const workspaceLabel = (workspace: Workspace) => {
    const name = workspaceName(workspace);
    return workspaces().filter((row) => workspaceName(row) === name).length > 1
      ? `${name} · ${workspace.id}` : name;
  };
  const enroll = async (option: RunnerHostOption) => {
    const selectedWorkspace = workspaceId();
    const key = registrationScopeKey();
    if (!selectedWorkspace || !key || enrolling() || acceptedOption() !== option ||
      !availableOptions().includes(option)) return;
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && key === registrationScopeKey() && workspaceId() === selectedWorkspace;
    setEnrollmentFailed(false);
    setEnrolling(option.hostOptionId);
    try {
      const saved = await registerRunnerDestination({
        connectionId: option.connectionId,
        hostOptionId: option.hostOptionId,
        expectedConnectionRevision: option.expectedConnectionRevision,
        workspaceId: selectedWorkspace,
        acceptedCustomerComputeCost: true,
      }, { isCurrent });
      if (!registrationMatchesScope(saved, selectedWorkspace)) throw new Error("Runner registration scope changed");
      if (!isCurrent()) return;
      setAcceptedOption(null);
      await Promise.all([refetchEnrollments(), refetch()]);
    } catch { if (isCurrent()) setEnrollmentFailed(true); }
    finally { setEnrolling(null); }
  };
  const enrollPersonal = async (option: RunnerHostOption) => {
    const key = personalRegistrationKey();
    if (!key || enrolling() || acceptedPersonalOption() !== option ||
      !personalOptions().includes(option)) return;
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && personalRegistrationKey() === key;
    setPersonalEnrollmentFailed(false);
    setEnrolling(option.hostOptionId);
    try {
      const saved = await registerRunnerDestination({
        connectionId: option.connectionId,
        hostOptionId: option.hostOptionId,
        expectedConnectionRevision: option.expectedConnectionRevision,
        acceptedCustomerComputeCost: true,
      }, { isCurrent });
      if (!registrationMatchesScope(saved)) throw new Error("Runner registration scope changed");
      if (!isCurrent()) return;
      setAcceptedPersonalOption(null);
      await Promise.all([refetchPersonalEnrollments(), refetch()]);
    } catch { if (isCurrent()) setPersonalEnrollmentFailed(true); }
    finally { setEnrolling(null); }
  };
  const unenrollPersonal = async (registration: RunnerRegistration) => {
    const key = personalRegistrationKey();
    if (!key || enrolling() || !registrationMatchesScope(registration) ||
      !personalRegistrations().includes(registration)) return;
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && personalRegistrationKey() === key;
    setPersonalEnrollmentFailed(false);
    setEnrolling(registration.id);
    try {
      await removeRunnerDestination(registration.id, registration.revision, { isCurrent });
      if (!isCurrent()) return;
      await Promise.all([refetchPersonalEnrollments(), refetch()]);
    } catch { if (isCurrent()) setPersonalEnrollmentFailed(true); }
    finally { setEnrolling(null); }
  };
  const unenroll = async (registration: RunnerRegistration) => {
    const selectedWorkspace = workspaceId();
    const key = registrationScopeKey();
    if (!selectedWorkspace || !key || enrolling() ||
      !enrollmentCatalog()?.registrations.includes(registration) ||
      !registrationMatchesScope(registration, selectedWorkspace)) return;
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && key === registrationScopeKey() && workspaceId() === selectedWorkspace;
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
    const key = runnerScopeKey();
    const preferenceKey = preference.key();
    if (!key || !settings || saving() || (!next && noDefault() && !clear) ||
      (next && !settings.profiles.some((item) => item.id === next))) return;
    const session = currentSessionCheck();
    const isCurrent = () => session() && key === runnerScopeKey() && preferenceKey === preference.key() && catalog() === settings;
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
      mutate({ key, value: { ...settings, preference: saved } });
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
      <p class="tg-settings-note">{t("account.runner.scope")} <Show when={catalog()}>
        {t(catalog()?.preference ? "account.runner.synced" : "account.runner.hint")}
      </Show></p>
      <label class="tg-settings-row tg-settings-row-wrap runner-settings-primary">
        <span class="tg-settings-label">{t("account.runner.label")}</span>
        <Select class="tg-settings-select" aria-label={t("account.runner.label")}
          disabled={!catalog() || saving() || noDestinations()} value={destination() ?? "!"}
          onChange={(event) => {
            const next = event.currentTarget.value;
            event.currentTarget.value = destination() ?? "!";
            void save(next);
          }}>
          <option value="" disabled={noDefault()} selected={!catalog() || selected() === ""}>
            {t(!catalog() ? (runners.loading || workspaceList.loading || accountOwnership.loading
              ? "common.loading" : "account.runner.select") :
              needsChoice() ? "account.runner.select" : noDefault() ? "account.runner.defaultUnavailable" : "account.runner.default")}
          </option>
          <Show when={catalog() && missing()}>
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
      <Show when={catalog() && !missing()}>
        <p class="tg-settings-note">{t(!active() ? "account.runner.freeManagement"
          : active()?.operatorCompute ? "account.runner.costs"
          : active()?.connectionName ? "account.runner.externalCosts" : "account.runner.otherCosts")}</p>
      </Show>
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
      <Show when={personalRegistrationKey()}>
        <section class="tg-settings-section" aria-label={t("account.runner.personalTitle")}>
          <h3 class="tg-settings-heading">{t("account.runner.personalTitle")}</h3>
          <Show when={personalOptions().length > 0}>
            <p class="tg-settings-note">{t("account.runner.destinations")}</p>
          </Show>
          <Show when={personalEnrollments.error}>
            <p class="tg-settings-note" role="alert">{t("account.runner.registrationUnavailable")}</p>
            <Button type="button" variant="secondary" size="sm"
              onClick={() => void refetchPersonalEnrollments()}>{t("common.retry")}</Button>
          </Show>
          <Show when={personalCatalog() && !personalEnrollments.error}>
            <Show when={personalOptions().length === 0 &&
              !personalRegistrations().some((registration) => registration.status === "active")}>
              <p class="tg-settings-note" role="status">{t("account.runner.personalUnavailable")}</p>
              <a class="tg-settings-link" href="/connections">{t("account.runner.checkConnections")}</a>
            </Show>
            <For each={personalOptions()}>{(option) => (
              <div class="tg-settings-row tg-settings-row-wrap" role="group" aria-label={personalOptionLabel(option)}>
                <span class="tg-settings-label">{personalOptionLabel(option)}</span>
                <label>
                  <input type="checkbox" disabled={Boolean(enrolling())} checked={acceptedPersonalOption() === option}
                    onChange={(event) => setAcceptedPersonalOption(event.currentTarget.checked ? option : null)} />
                  <span>{t("account.runner.acceptExternalCost")}</span>
                </label>
                <Button type="button" variant="secondary" size="sm"
                  disabled={acceptedPersonalOption() !== option || Boolean(enrolling())}
                  onClick={() => void enrollPersonal(option)}>{t("account.runner.register")}</Button>
              </div>
            )}</For>
            <For each={personalRegistrations()}>{(registration) => (
              <div class="tg-settings-row tg-settings-row-wrap">
                <span class="tg-settings-label">{registration.destinationLabel} · {t(registration.status === "active"
                  ? "account.runner.registered" : "account.runner.registrationInactive")}</span>
                <Button type="button" variant="secondary" size="sm" disabled={Boolean(enrolling())}
                  onClick={() => void unenrollPersonal(registration)}>{t("account.runner.removeRegistration")}</Button>
              </div>
            )}</For>
            <Show when={personalRegistrations().some((row) => row.status !== "active")}>
              <p class="tg-settings-note" role="status">{t("account.runner.inactiveConnection")}</p>
              <a class="tg-settings-link" href="/connections">{t("account.runner.checkConnections")}</a>
            </Show>
            <Show when={workspaceOnlyRegistrations() && personalOptions().length > 0}>
              <p class="tg-settings-note">{t("account.runner.workspaceRegistrationsNotPersonal")}</p>
            </Show>
          </Show>
          <Show when={personalEnrollmentFailed()}>
            <p class="tg-settings-note" role="alert">{t("account.runner.registrationFailed")}</p>
          </Show>
        </section>
      </Show>
      <section class="tg-settings-section" aria-label={t(personalRegistrationKey()
        ? "account.runner.workspaceOnlyTitle" : "account.runner.registerTitle")}>
        <h3 class="tg-settings-heading">{t(personalRegistrationKey()
          ? "account.runner.workspaceOnlyTitle" : "account.runner.registerTitle")}</h3>
        <p class="tg-settings-note">{t(personalRegistrationKey()
          ? "account.runner.workspaceOnlyHint" : "account.runner.registerHint")}</p>
        <Show when={workspaceList.error}>
          <p class="tg-settings-note" role="alert">{t("account.runner.workspaceUnavailable")}</p>
          <Button type="button" variant="secondary" size="sm" onClick={() => void refetchWorkspaces()}>{t("common.retry")}</Button>
        </Show>
        <Show when={!workspaceList.error && workspaceList.state === "ready" && workspaces().length === 0}>
          <p class="tg-settings-note" role="status">{t("account.runner.workspaceNone")}</p>
        </Show>
        <Show when={workspaces().length > 0}>
          <label class="tg-settings-row tg-settings-row-wrap">
            <span class="tg-settings-label">{t("account.runner.workspaceLabel")}</span>
            <Select class="tg-settings-select" aria-label={t("account.runner.workspaceLabel")}
              value={workspaceId()} disabled={saving() || Boolean(enrolling())}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (workspaces().some((row) => row.id === next)) setWorkspaceChoice(next);
                else event.currentTarget.value = workspaceId();
              }}>
              <option value="" disabled={Boolean(workspaceId())}>{t("account.runner.chooseWorkspace")}</option>
              <For each={workspaces()}>{(workspace) =>
                <option value={workspace.id}>{workspaceLabel(workspace)}</option>}</For>
            </Select>
          </label>
          <Show when={personalRegistrationKey() && !workspaceId()}>
            <p class="tg-settings-note">{t("account.runner.workspaceChoicePersonalHint")}</p>
          </Show>
        </Show>
        <Show when={enrollments.error}>
          <p class="tg-settings-note" role="alert">{t("account.runner.registrationUnavailable")}</p>
          <Button type="button" variant="secondary" size="sm" onClick={() => void refetchEnrollments()}>{t("common.retry")}</Button>
        </Show>
        <Show when={enrollmentCatalog() && !enrollments.error}>
          <Show when={availableOptions().length > 0} fallback={
            <Show when={(enrollmentCatalog()?.registrations.length ?? 0) === 0}>
              <p class="tg-settings-note">{t(workspaceId()
                ? "account.runner.noApprovedOptions" : "account.runner.chooseWorkspace")}</p>
              <Show when={workspaceId()}>
                <a class="tg-settings-link" href="/connections">{t("account.runner.checkConnections")}</a>
              </Show>
            </Show>
          }>
            <For each={availableOptions()}>{(option) => (
              <div class="tg-settings-row tg-settings-row-wrap" role="group" aria-label={optionLabel(option)}>
                <span class="tg-settings-label">{optionLabel(option)}</span>
                <label>
                  <input type="checkbox" disabled={Boolean(enrolling())} checked={acceptedOption() === option}
                    onChange={(event) => setAcceptedOption(event.currentTarget.checked ? option : null)} />
                  <span>{t("account.runner.acceptExternalCost")}</span>
                </label>
                <Button type="button" variant="secondary" size="sm"
                  disabled={acceptedOption() !== option || Boolean(enrolling())}
                  onClick={() => void enroll(option)}>{t("account.runner.register")}</Button>
              </div>
            )}</For>
          </Show>
          <For each={enrollmentCatalog()?.registrations ?? []}>{(registration) => (
            <div class="tg-settings-row tg-settings-row-wrap">
              <span class="tg-settings-label">{registration.destinationLabel} · {t(registration.status === "active"
                ? "account.runner.registered" : "account.runner.registrationInactive")}</span>
              <Button type="button" variant="secondary" size="sm" disabled={Boolean(enrolling())}
                onClick={() => void unenroll(registration)}>{t("account.runner.removeRegistration")}</Button>
            </div>
          )}</For>
          <Show when={enrollmentCatalog()?.registrations.some((row) => row.status !== "active")}>
            <p class="tg-settings-note" role="status">{t("account.runner.inactiveConnection")}</p>
            <a class="tg-settings-link" href="/connections">{t("account.runner.checkConnections")}</a>
          </Show>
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
