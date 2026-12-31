import { ChevronDown } from "lucide-solid";
import { batch, createEffect, createMemo, createResource, createSignal, For, Show, on, onCleanup, onMount } from "solid-js";
import type { RunnerHostOption, RunnerRegistration } from "takosumi-contract";
import type { InstallRunnerSettings } from "../../../lib/control-api-install-profiles.ts";
import { appOwnershipAvailable, listWorkspacePage, type Workspace } from "../../../lib/control-api-core.ts";
import { Button, Select } from "../../../components/ui/index.ts";
import { t } from "../../../i18n/index.ts";
import { readyOrUndefined, settledOrUndefined } from "../../../lib/resource-read.ts";
import { createRunnerPreference } from "../../../lib/runner-preference.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { workspaceName } from "../../../lib/workspace-labels.ts";
import { readRunnerRegistrations, registerRunnerDestination, removeRunnerDestination } from "../../../lib/control-api-runner-registrations.ts";
import { currentSessionCheck, type SessionRecord } from "../lib/session.ts";
import { billingReadOnly } from "../lib/billing-display.ts";
import { ControlApiError } from "../../../lib/control-api-error.ts";
import { runnerSettingsWorkspaceId } from "./runner-workspace-selection.ts";
import { registrationMatchesScope, registrationsForScope } from "./runner-registration-scope.ts";
import { runnerRegistrationDisplayLabel, runnerSettingsReadMatchesScope, shortRunnerReference } from "./runner-settings-helpers.ts";
import "./RunnerSettings.css";

type RegistrationChange = { add: RunnerHostOption } | { remove: RunnerRegistration };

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
  const [accountOwnership, { refetch: refetchOwnership }] = createResource(workspaceSource, async (key) => {
    const sameSession = currentSessionCheck();
    const value = await appOwnershipAvailable(undefined, { probeOnly: true });
    return { key, value: sameSession() && workspaceSource() === key && value };
  });
  const accountOwned = () => {
    const read = readyOrUndefined(accountOwnership);
    return Boolean(read && read.key === workspaceSource() && read.value === true);
  };
  // Browsing Workspace registrations must leave a confirmed personal
  // preference alone. A legacy Workspace response still follows the picker.
  const [personalScope, setPersonalScope] = createSignal<{ owner: string; key: string }>();
  createEffect(on(workspaceSource, () => setPersonalScope(undefined), { defer: true }));
  const runnerScopeKey = createMemo(() => {
    // The collapsed row reads the saved destination without enumerating
    // registrations or loading Workspaces. Changing it requires the full list.
    if (!expanded()) return JSON.stringify(["summary", identity(), currentWorkspaceId()]);
    const personal = personalScope();
    if (personal?.owner === identity() && accountOwned()) return personal.key;
    return workspaceId() || accountOwned() ? JSON.stringify([identity(), workspaceId() || null]) : undefined;
  });
  const [failed, setFailed] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [enrolling, setEnrolling] = createSignal<string | null>(null);
  const [uncertainChange, setUncertainChange] = createSignal<RegistrationChange>();
  const [runners, { refetch, mutate }] = createResource(
    runnerScopeKey,
    async (key): Promise<{ readonly key: string; readonly value: InstallRunnerSettings }> => {
      const summaryOnly = !expanded();
      const selectedWorkspace = workspaceId();
      const accountScope = personalScope()?.owner === identity() && personalScope()?.key === key && accountOwned();
      const sameSession = currentSessionCheck();
      // A confirmed account preference is independent of the registration
      // editor's Workspace picker. Keep fresh authorization reads scoped to
      // this request, but do not replace its catalog with an empty result when
      // the picker changes during a refetch.
      const isCurrent = () => sameSession() && runnerSettingsReadMatchesScope(
        key, runnerScopeKey(), selectedWorkspace, workspaceId(), accountScope,
      );
      const { readInstallRunnerSettings } = await import("../../../lib/control-api-install-profiles.ts");
      if (!isCurrent()) return { key: "", value: { profiles: [] } };
      const value = await readInstallRunnerSettings(selectedWorkspace || undefined, { isCurrent },
        summaryOnly ? "account-summary" : "all");
      if (accountScope && value.registrationWorkspaceId) throw new Error("Runner settings scope changed");
      if (value.registrationWorkspaceId && value.registrationWorkspaceId !== selectedWorkspace)
        throw new Error("Runner settings scope changed");
      if (isCurrent() && !summaryOnly) {
        setPersonalScope(value.preference && !value.registrationWorkspaceId
          ? { owner: identity(), key } : undefined);
      }
      return { key, value };
    },
  );
  const catalog = () => {
    const read = settledOrUndefined(runners);
    return read && read.key === runnerScopeKey() ? read.value : undefined;
  };
  // Only the registration editor reads offers. Opening settings or
  // changing the default destination does not request either catalog.
  const [registrationsOpen, setRegistrationsOpen] = createSignal(false);
  const [workspaceMode, setWorkspaceMode] = createSignal(false);
  createEffect(on(workspaceSource, () => {
    setRegistrationsOpen(false);
    setWorkspaceMode(false);
    setWorkspaceChoice("");
  }, { defer: true }));
  // Refreshing the preference after an enrollment must not briefly change
  // which scope the user is editing or issue a second catalog request.
  let confirmedRegistrationScope: { readonly key: string; readonly scope: "account" | "workspace" } | undefined;
  const registrationScope = createMemo(() => {
    if (accountOwnership.state !== "ready") return;
    if (!accountOwned()) return "workspace";
    const key = runnerScopeKey();
    const read = settledOrUndefined(runners);
    if (read && read.key === key) {
      const scope = read.value.registrationWorkspaceId ? "workspace" : "account";
      confirmedRegistrationScope = { key, scope };
      return scope;
    }
    // A failed preference refresh does not erase the registration editor's
    // last proven scope. Mutations below remain disabled until a fresh read.
    const confirmed = confirmedRegistrationScope;
    return runners.error && confirmed && confirmed.key === key ? confirmed.scope : undefined;
  });
  const personalAvailable = () => registrationScope() === "account";
  const personal = () => personalAvailable() && !workspaceMode();
  const registrationTarget = createMemo(() => {
    if (!expanded() || !registrationsOpen() || !registrationScope()) return;
    const scope = personal() ? undefined : workspaceId();
    if (scope === "") return;
    return { owner: identity(), workspaceId: scope };
  }, undefined, { equals: (left, right) => left?.owner === right?.owner &&
    left?.workspaceId === right?.workspaceId });
  const [enrollments, { refetch: refetchEnrollments }] = createResource(
    registrationTarget,
    async (target) => {
      const sameSession = currentSessionCheck();
      const isCurrent = () => sameSession() && target === registrationTarget();
      const value = await readRunnerRegistrations(target.workspaceId, { isCurrent });
      if (target.workspaceId && value.registrations.some((registration) =>
        !registrationMatchesScope(registration, target.workspaceId))) {
        throw new Error("Runner registration scope changed");
      }
      return { target, value };
    },
  );
  const enrollmentCatalog = () => {
    const read = readyOrUndefined(enrollments);
    return read && read.target === registrationTarget() ? read.value : undefined;
  };
  const registrations = createMemo(() => {
    const data = enrollmentCatalog();
    return data ? registrationsForScope(data, registrationTarget()?.workspaceId) : [];
  });
  const registrationLabel = (registration: RunnerRegistration) =>
    runnerRegistrationDisplayLabel(registration, registrations(), enrollmentCatalog()?.options);
  const availableOptions = createMemo(() => (enrollmentCatalog()?.options ?? []).filter((option) =>
    !registrations().some((registration) => registration.connectionId === option.connectionId &&
      registration.hostOptionId === option.hostOptionId)));
  const optionLabel = (option: RunnerHostOption) => {
    const name = connectionLabel(option);
    return availableOptions().some((row) => row !== option && connectionLabel(row) === name)
      ? `${name} · ${option.connectionId} · ${option.hostOptionId}` : name;
  };
  // A choice is valid only for the reviewed object in this exact read. A
  // change of account, scope, dialog state or catalog discards cost consent.
  const [acceptedOption, setAcceptedOption] = createSignal<RunnerHostOption | null>(null);
  const [consentBlocked, setConsentBlocked] = createSignal(false);
  const canRegister = () => !consentBlocked() && !billingReadOnly();
  createEffect(on(enrollmentCatalog, () => setAcceptedOption(null)));
  createEffect(() => { if (runners.error) setAcceptedOption(null); });
  createEffect(on(registrationTarget, () => setUncertainChange(undefined)));
  const enrollmentFailed = () => {
    const change = uncertainChange();
    if (!change || !enrollmentCatalog() || enrolling()) return false;
    // After a lost acknowledgment, a fresh scoped catalog is authoritative.
    // Only the reviewed connection, option and image can resolve an add.
    if ("remove" in change) return registrations().some(row => row.id === change.remove.id);
    return !registrations().some(row => row.status === "active" &&
      row.connectionId === change.add.connectionId && row.hostOptionId === change.add.hostOptionId &&
      row.imageDigest === change.add.standardImageDigest);
  };
  // Keep the install screen's browser preference scope for account-owned
  // settings. Legacy Workspace preferences use the server-resolved scope.
  const preference = createRunnerPreference(() => ({
    subject: props.session.subject, accountId: props.session.primaryAccountId ?? props.session.subject,
    workspaceId: catalog()?.registrationWorkspaceId ?? currentWorkspaceId(),
  }));
  const options = () => catalog()?.profiles ?? [];
  const selected = () => {
    const remote = catalog()?.preference;
    return remote?.revision ? remote.runnerProfileId ?? "" : preference.value();
  };
  const active = () => options().find((item) => item.id === selected());
  const destination = () => active()?.image?.standardProfileId ?? selected();
  const destinations = () => options().filter((item) => !item.image || item.image.standardProfileId === item.id);
  const destinationName = (choice: InstallRunnerSettings["profiles"][number]) =>
    choice.connectionName && choice.operatorCompute && !choice.image
      ? t("account.runner.paidHost", { name: choice.connectionName })
      : choice.connectionName || choice.id;
  const destinationLabel = (choice: InstallRunnerSettings["profiles"][number]) => {
    const name = destinationName(choice);
    const ids = destinations().filter((other) => destinationName(other) === name).map((item) => item.id);
    return ids.length > 1 ? t("account.runner.connection", { name, ref: shortRunnerReference(choice.id, ids) }) : name;
  };
  const variants = () => options().filter((item) => item.image && item.image.standardProfileId === destination())
    .sort((a, b) => Number(b.id === destination()) - Number(a.id === destination()));
  const noDefault = () => catalog()?.defaultRunnerAvailable === false;
  const noDestinations = () => noDefault() && destinations().length === 0;
  const needsChoice = () => noDefault() && selected() === "" && destinations().length > 0;
  const missing = () => selected() === null ||
    Boolean(selected() && !options().some((item) => item.id === selected()));
  const showDefaultOption = () => !noDefault() || !selected() || missing();
  const workspaceLabel = (workspace: Workspace) => {
    const name = workspaceName(workspace);
    return workspaces().filter((row) => workspaceName(row) === name).length > 1
      ? `${name} · ${workspace.id}` : name;
  };
  const workspaceDisplay = (id: string) => {
    const row = workspaces().find((workspace) => workspace.id === id);
    return row ? workspaceLabel(row) : t("account.runner.workspaceUnavailable");
  };
  createEffect(on(runnerScopeKey, () => setFailed(false), { defer: true }));
  const changeRegistration = async (item: RegistrationChange) => {
    const target = registrationTarget();
    if (!target || saving() || enrolling() || runners.loading || runners.error || !enrollmentCatalog()) return;
    const { workspaceId: workspace } = target;
    if ("add" in item) {
      if (acceptedOption() !== item.add || !availableOptions().includes(item.add)) return;
      if (!canRegister()) {
        setAcceptedOption(null);
        setConsentBlocked(true);
        return;
      }
    } else if (!registrations().includes(item.remove) || !registrationMatchesScope(item.remove, workspace)) return;
    const sameSession = currentSessionCheck();
    const isCurrent = () => sameSession() && registrationTarget() === target;
    if (!isCurrent()) return;
    setUncertainChange(undefined);
    setAcceptedOption(null);
    setEnrolling("add" in item ? item.add.hostOptionId : item.remove.id);
    try {
      if ("add" in item) {
        const option = item.add;
        const saved = await registerRunnerDestination({
          connectionId: option.connectionId,
          hostOptionId: option.hostOptionId,
          expectedConnectionRevision: option.expectedConnectionRevision,
          ...(workspace ? { workspaceId: workspace } : {}),
          acceptedCustomerComputeCost: true,
        }, { isCurrent });
        if (!registrationMatchesScope(saved, workspace)) throw new Error("Runner registration scope changed");
      } else {
        await removeRunnerDestination(item.remove.id, item.remove.revision, { isCurrent });
      }
    } catch (cause) {
      if (isCurrent()) {
        if ("add" in item && cause instanceof ControlApiError && cause.code === "execution_read_only")
          setConsentBlocked(true);
        else setUncertainChange(item);
      }
    } finally {
      try {
        // Even a lost response may follow a committed change. Never replay
        // the write. The editor requires a new, successful scoped read.
        if (isCurrent()) {
          await Promise.allSettled([
            refetchEnrollments(),
            ...(workspace && personalAvailable() ? [] : [refetch()]),
          ]);
        }
      } finally {
        setEnrolling(null);
      }
    }
  };
  const save = async (next: string, clear = false) => {
    const settings = catalog();
    const key = runnerScopeKey();
    const preferenceKey = preference.key();
    const serverAccountScope = Boolean(settings?.preference && !settings.registrationWorkspaceId);
    if (!key || !settings || saving() || enrolling() || runners.loading || runners.error ||
      (!next && noDefault() && !clear) ||
      (next && !settings.profiles.some((item) => item.id === next))) return;
    const session = currentSessionCheck();
    const isCurrent = () => session() && key === runnerScopeKey() && catalog() === settings &&
      (serverAccountScope || preferenceKey === preference.key());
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
      if (preference.key() === preferenceKey) preference.synchronized(saved.revision);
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
  const summaryName = () => {
    const current = catalog();
    if (!current) return undefined;
    const profile = active();
    if (profile) return destinationLabel(destinations().find((item) => item.id === destination()) ?? profile);
    // A browser-only override may not be in a selected-only server reply.
    if (selected()) return current.preference?.revision ? t("account.runner.registrationInactive") : undefined;
    if (selected() === null) return undefined;
    return noDefault() ? t("account.runner.unset") : t("account.runner.default");
  };
  let panel!: HTMLDetailsElement;
  onMount(() => {
    if (expanded()) panel.scrollIntoView({ block: "center" });
    let away = false;
    const left = () => {
      away = true;
      setAcceptedOption(null);
    };
    const returned = (persisted = false) => {
      if (!away && !persisted) return;
      away = false;
      if (saving() || enrolling()) return;
      void Promise.resolve(refetch()).catch(() => undefined);
      if (expanded() && registrationsOpen()) void Promise.resolve(refetchEnrollments()).catch(() => undefined);
    };
    const visibility = () => document.hidden ? left() : returned();
    const pageshow = (event: PageTransitionEvent) => returned(event.persisted);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", left);
    window.addEventListener("pageshow", pageshow);
    onCleanup(() => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", left);
      window.removeEventListener("pageshow", pageshow);
    });
  });
  return (
    <details id="runner-settings" class="tg-settings-section" ref={panel}
      open={expanded()} onToggle={(event) => batch(() => {
        setExpanded(event.currentTarget.open);
        if (!event.currentTarget.open) {
          setRegistrationsOpen(false);
          setWorkspaceMode(false);
          setWorkspaceChoice("");
        }
      })}>
      <summary class="runner-summary" onClick={(event) => {
        if (saving() || enrolling()) event.preventDefault();
      }}>
        <span>{t("account.runner.title")}</span>
        <span class="runner-summary-change">
          <Show when={!expanded()}>
            <Show when={summaryName()}>{name => <bdi title={name()}>{name()}</bdi>}</Show>
            <span>{t("account.runner.change")}</span>
          </Show>
          <ChevronDown size={16} aria-hidden="true" />
        </span>
      </summary>
      <div class="runner-body">
        <label class="runner-field runner-settings-primary">
          <span>{t("account.runner.label")}</span>
          <Select class="tg-settings-select" aria-label={t("account.runner.label")} aria-describedby="runner-settings-scope"
            title={summaryName()}
            disabled={!catalog() || runners.loading || saving() || Boolean(enrolling()) || noDestinations()} value={destination() ?? "!"}
            onChange={(event) => {
              const next = event.currentTarget.value;
              event.currentTarget.value = destination() ?? "!";
              void save(next);
            }}>
            <Show when={showDefaultOption()}>
              <option value="" disabled={noDefault()} selected={!catalog() || selected() === ""}>
                {t(!catalog() ? (runners.loading || workspaceList.loading || accountOwnership.loading
                  ? "common.loading" : "account.runner.select") :
                  needsChoice() ? "account.runner.select" : noDefault() ? "account.runner.defaultUnavailable" : "account.runner.default")}
              </option>
            </Show>
            <Show when={catalog() && missing()}>
              <option value={selected() ?? "!"} disabled selected>{t("account.runner.missing")}</option>
            </Show>
            <For each={destinations()}>{(choice) => (
              <option value={choice.id} selected={destination() === choice.id} title={destinationLabel(choice)}>
                {destinationLabel(choice)}
              </option>
            )}</For>
          </Select>
        </label>
        <Show when={catalog()?.registrationWorkspaceId}>
          {(id) => <p class="tg-settings-note" data-testid="runner-default-workspace">
            {t("account.runner.workspaceLabel")} · {workspaceDisplay(id())}
          </p>}
        </Show>
        <span id="runner-settings-scope" class="sr-only">{t("account.runner.scope")}</span>
        <Show when={catalog() && !missing() && !noDestinations()}>
          <div class="runner-caption">
            <p class="tg-settings-note">{t(needsChoice() ? "account.runner.choose"
              : !active() ? "account.runner.freeManagement"
              : active()?.operatorCompute ? "account.runner.costs"
              : active()?.connectionName ? "account.runner.externalCosts" : "account.runner.otherCosts")}</p>
            <Show when={!catalog()?.preference}>
              <p class="tg-settings-note">{t("account.runner.hint")}</p>
            </Show>
          </div>
        </Show>
        <Show when={noDestinations()}>
          <a class="runner-inline-action" href="/connections">{t("account.runner.deploymentConnections")}</a>
        </Show>
        <Show when={runners.error || (!runners.loading && (missing() || noDestinations()))}>
          <p class="tg-settings-note" role="alert">{t(runners.error ? "account.runner.loadFailed" : noDestinations() ? "account.runner.none"
            : "account.runner.missing")}</p>
          <Button type="button" variant="secondary" size="sm" disabled={saving() || Boolean(enrolling())}
            onClick={() => void refetch()}>{t("common.retry")}</Button>
        </Show>
        <Show when={failed()}><p class="tg-settings-note" role="alert">{t("account.runner.failed")}</p></Show>
        <div class="runner-actions">
          <Show when={noDefault() && selected() && !missing()}>
            <button class="runner-inline-action" type="button" disabled={runners.loading || saving() || Boolean(enrolling())}
              aria-label={t("account.runner.clear")} onClick={() => void save("", true)}>{t("account.runner.clearShort")}</button>
          </Show>
          <Show when={catalog()?.preference?.revision === 0 && selected() && !missing()}>
            <button type="button" class="runner-inline-action" disabled={runners.loading || saving() || Boolean(enrolling())}
              onClick={() => void save(selected()!)}>{t("account.runner.sync")}</button>
          </Show>
        </div>
        <button type="button" class="runner-settings-action" data-testid="runner-registration-toggle"
          aria-expanded={registrationsOpen()} aria-controls="runner-registration-panel"
          aria-describedby="runner-destinations-hint"
          disabled={runners.loading || Boolean(enrolling()) || saving()}
          onClick={() => batch(() => {
            if (registrationsOpen()) {
              setRegistrationsOpen(false);
              setWorkspaceMode(false);
              setWorkspaceChoice("");
            } else setRegistrationsOpen(true);
          })}>
          <span>{t("account.runner.registerTitle")}</span><ChevronDown size={16} aria-hidden="true" />
        </button>
        <span id="runner-destinations-hint" class="sr-only">{t("account.runner.destinations")}</span>
        <div id="runner-registration-panel" hidden={!registrationsOpen()}>
          <Show when={registrationsOpen()}>
            <Show when={workspaceList.error || accountOwnership.error}>
              <p class="tg-settings-note" role="alert">{t("account.runner.workspaceUnavailable")}</p>
              <Button type="button" variant="secondary" size="sm"
                disabled={saving() || Boolean(enrolling())}
                onClick={() => void (accountOwnership.error ? refetchOwnership() : refetchWorkspaces())}>
                {t("common.retry")}
              </Button>
            </Show>
            <Show when={workspaces().length > 0}>
              <label class="runner-field">
                <span>{t("account.runner.scopeLabel")}</span>
                <Select class="tg-settings-select" aria-label={t("account.runner.workspaceLabel")}
                  title={personal() ? t("account.runner.personal") : workspaceId() ? workspaceDisplay(workspaceId()) : undefined}
                  value={personal() ? "" : workspaceId()} disabled={saving() || Boolean(enrolling()) ||
                    accountOwnership.loading || (accountOwned() && !catalog())}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    if (next === "" && personalAvailable()) {
                      setWorkspaceMode(false);
                    } else if (workspaces().some((row) => row.id === next)) {
                      batch(() => { setWorkspaceChoice(next); setWorkspaceMode(true); });
                    } else event.currentTarget.value = personal() ? "" : workspaceId();
                  }}>
                  <option value="" disabled={!personalAvailable() && Boolean(workspaceId())}
                    selected={personal() || !workspaceId()}>
                    {t(personalAvailable() ? "account.runner.personal" : "account.runner.chooseWorkspace")}
                  </option>
                  <For each={workspaces()}>{(workspace) =>
                    <option value={workspace.id} selected={!personal() && workspace.id === workspaceId()}>
                      {workspaceLabel(workspace)}
                    </option>}</For>
                </Select>
              </label>
            </Show>
            <Show when={!personalAvailable() && workspaceList.state === "ready" &&
              workspaces().length === 0 && !runners.loading && !accountOwnership.loading}>
              <p class="tg-settings-note" role="status">{t("account.runner.workspaceNone")}</p>
            </Show>
            <Show when={registrationTarget()}>
              <section class="runner-registration-list" aria-label={t(personal()
                ? "account.runner.personalTitle" : "account.runner.workspaceOnlyTitle")}>
                <Show when={!personal() || (canRegister() && availableOptions().length > 0) || registrations().length > 0}>
                  <p class="tg-settings-note">{t(personal()
                    ? "account.runner.personalHint" : "account.runner.workspaceOnlyHint")}</p>
                </Show>
                <Show when={enrollments.loading}>
                  <p role="status" class="tg-settings-note">{t("common.loading")}</p>
                </Show>
                <Show when={enrollments.error}>
                  <p class="tg-settings-note" role="alert">{t("account.runner.registrationUnavailable")}</p>
                  <Button type="button" variant="secondary" size="sm"
                    disabled={saving() || Boolean(enrolling())}
                    onClick={() => void refetchEnrollments()}>{t("common.retry")}</Button>
                </Show>
                <Show when={enrollmentCatalog() && !enrollments.error}>
                  <Show when={!availableOptions().length && !registrations().length}>
                    <p class="tg-settings-note" role="status">{t(personal()
                      ? "account.runner.personalUnavailable" : "account.runner.noApprovedOptions")}</p>
                    <a class="runner-inline-action" href="/connections">{t("account.runner.deploymentConnections")}</a>
                  </Show>
                  <For each={registrations()}>{(registration) => (
                    <div class="runner-registration">
                      <span>{registrationLabel(registration)} · {t(registration.status === "active"
                        ? "account.runner.registered" : "account.runner.registrationInactive")}</span>
                      <button type="button" class="runner-inline-action" disabled={!catalog() || runners.loading || Boolean(enrolling()) || saving()}
                        aria-label={`${t("account.runner.removeRegistration")} · ${registrationLabel(registration)}`}
                        onClick={() => void changeRegistration({ remove: registration })}>{t("account.runner.removeRegistration")}</button>
                    </div>
                  )}</For>
                  <Show when={registrations().some(row => row.status !== "active")}>
                    <p class="tg-settings-note" role="status">{t("account.runner.inactiveConnection")}</p>
                    <a class="runner-inline-action" href="/connections">{t("account.runner.checkConnections")}</a>
                  </Show>
                  <Show when={availableOptions().length > 0 && !canRegister()}>
                    <p class="tg-settings-note" role="status">{t("common.executionReadOnly")}</p>
                  </Show>
                  <For each={canRegister() ? availableOptions() : []}>{(option) => (
                    <div class="runner-offer" role="group" aria-label={optionLabel(option)}>
                      <strong>{optionLabel(option)}</strong>
                      <label>
                        <input type="checkbox" disabled={!catalog() || runners.loading || Boolean(enrolling()) || saving()} checked={acceptedOption() === option}
                          onChange={(event) => setAcceptedOption(event.currentTarget.checked ? option : null)} />
                        <span>{t("account.runner.acceptExternalCost")}</span>
                      </label>
                      <Button type="button" variant="secondary" size="sm"
                        disabled={acceptedOption() !== option || !catalog() || runners.loading || Boolean(enrolling()) || saving()}
                        onClick={() => void changeRegistration({ add: option })}>{t("account.runner.register")}</Button>
                    </div>
                  )}</For>
                </Show>
                <Show when={enrollmentFailed() && !enrollments.error && !enrollments.loading}>
                  <p class="tg-settings-note" role="alert">{t("account.runner.registrationFailed")}</p>
                </Show>
              </section>
            </Show>
          </Show>
        </div>
        <Show when={active()?.image}>
          <details class="tg-settings-section runner-image-settings" data-testid="runner-image-settings">
            <summary class="tg-settings-heading">{t("account.runner.advanced")}</summary>
            <label class="tg-settings-row tg-settings-row-wrap">
              <span class="tg-settings-label">{t("account.runner.image")}</span>
              <Select class="tg-settings-select" aria-label={t("account.runner.image")}
                disabled={saving() || Boolean(enrolling()) || variants().length < 2} value={selected() ?? ""}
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
      </div>
    </details>
  );
}
