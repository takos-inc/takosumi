/**
 * Settings: the app's values and which connection each provider uses.
 *
 * Changing either does not save anything by itself. "Review" creates one
 * reviewed configuration successor and its Plan; the in-page review shows the
 * exact changes and cost, and only "Allow and apply" applies them. The
 * screen definition (Interface blueprints) belongs to the app's Git
 * repository and is sent back unchanged; provider aliases only tell rows
 * apart when one provider appears more than once.
 */
import "../new/install-connections.css";
import "./app-page-panes.css";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  type JSX,
  lazy,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { useBeforeLeave } from "@solidjs/router";
import { currentSessionCheck } from "../account/lib/session.ts";
import { withAppExecutionReview } from "../../lib/app-execution-review.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { PlugZap, X } from "lucide-solid";
import {
  installExperienceArtifact,
  installExperienceInitialSecret,
  installExperienceOidcClient,
  installExperiencePublicEndpoint,
  installExperienceServiceNameVariable,
} from "takosumi-contract";
import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import {
  Badge,
  Button,
  Checkbox,
  FormField,
  Input,
  Select,
  Spinner,
  Textarea,
} from "../../components/ui/index.ts";
import DeferredSettings from "../../components/DeferredSettings.tsx";
import type {
  InstallConfig,
  ProviderBinding,
  ProviderBindings,
  ProviderConnection,
} from "../../lib/control-api-core.ts";
import {
  createCapsuleConfigurationPlan,
  type AppConnectionChoice,
} from "../../lib/control-api-apps.ts";
import { testConnection } from "../../lib/control-api-connections.ts";
import {
  buildConfigVariablePatch,
  type ConfigVariableRow,
  configRowsFromInstallConfig,
} from "../../lib/capsules-ui.ts";
import {
  isProviderConnectionCandidate,
} from "../../lib/provider-connections.ts";
import { providerConnectionStatusLabel } from "../../lib/labels.ts";
import { providerRowLabels } from "../../lib/app-page-details.ts";
import { isSameAppPaneNavigation } from "../../lib/app-url.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { routeModule } from "../../lib/route-module.ts";
import { locale, t } from "../../i18n/index.ts";

// Inline connection setup is only opened when a user clicks Connect /
// Connect another. Keep its setup catalog and OAuth/token editor out of
// the Settings chunk until requested.
const ConnectionCreateForm = lazy(
  routeModule(() => import("../workspace/connections/ConnectionCreateForm.tsx")),
);

function providerTail(provider: string): string {
  const normalized = provider.toLowerCase().trim();
  return normalized.split("/").at(-1) ?? normalized;
}

function bindingFingerprint(bindings: ProviderBindings): string {
  return JSON.stringify(bindings.map((row) => JSON.stringify([
    row.provider,
    row.moduleLocalName ?? providerTail(row.provider),
    row.childAlias,
    row.rootAlias ?? row.alias,
    row.connectionId,
    row.region,
    row.runCredentialSettings,
  ])).sort());
}

interface SettingsRead {
  readonly config: InstallConfig;
  readonly guard: string;
  readonly bindings: ProviderBindings | undefined;
  readonly bindingFingerprint: string | undefined;
}

function draftConflicts(base: SettingsRead, current: SettingsRead): boolean {
  return base.config.id !== current.config.id || base.guard !== current.guard ||
    (base.bindingFingerprint !== undefined && current.bindingFingerprint !== undefined &&
      base.bindingFingerprint !== current.bindingFingerprint);
}

/** Connections that can serve this provider row. */
function connectionChoices(
  provider: string,
  connections: readonly ProviderConnection[],
  memberChoices?: readonly AppConnectionChoice[],
): readonly Pick<ProviderConnection, "id" | "displayName" | "providerSource">[] {
  if (memberChoices) return memberChoices.filter((connection) => sameProviderSource(provider, connection.providerSource));
  return connections.filter(
    (connection) =>
      isProviderConnectionCandidate(connection) &&
      sameProviderSource(provider, connection.providerSource),
  );
}

/**
 * The reviewed binding set: every row exactly as stored, with only the chosen
 * connection changed. Legacy `alias` becomes `rootAlias`, as the API expects.
 */
function reviewedBindings(
  rows: readonly ProviderBinding[],
  connections: readonly ProviderConnection[],
  memberChoices?: readonly AppConnectionChoice[],
): { readonly bindings: ProviderBindings } | { readonly error: string } {
  const bindings: ProviderBinding[] = [];
  for (const row of rows) {
    if (!connectionChoices(row.provider, connections, memberChoices).some((c) => c.id === row.connectionId)) {
      return { error: t("app.settings.connectionMissing", { provider: providerRowLabels([row])[0]! }) };
    }
    const rootAlias = row.rootAlias ?? row.alias;
    bindings.push({
      provider: row.provider,
      moduleLocalName: row.moduleLocalName ?? providerTail(row.provider),
      ...(row.childAlias ? { childAlias: row.childAlias } : {}),
      ...(rootAlias ? { rootAlias } : {}),
      connectionId: row.connectionId,
      ...(row.region ? { region: row.region } : {}),
      ...(row.runCredentialSettings
        ? { runCredentialSettings: row.runCredentialSettings }
        : {}),
    });
  }
  return { bindings };
}

/** Values the install experience owns (domain, sign-in, artifact). */
function experienceVariableNames(config: InstallConfig | undefined): ReadonlySet<string> {
  const experience = config?.installExperience;
  const endpoint = installExperiencePublicEndpoint(experience);
  const secret = installExperienceInitialSecret(experience);
  const oidc = installExperienceOidcClient(experience);
  const artifact = installExperienceArtifact(experience);
  return new Set(
    [
      installExperienceServiceNameVariable(experience),
      endpoint?.subdomainVariable,
      endpoint?.urlVariable,
      endpoint?.routePatternVariable,
      secret?.variable,
      oidc?.issuerUrlVariable,
      oidc?.accountsUrlVariable,
      oidc?.clientIdVariable,
      oidc?.redirectUriVariable,
      artifact?.urlVariable,
      artifact?.sha256Variable,
    ].filter((name): name is string => Boolean(name)),
  );
}

export default function AppSettingsSection(props: {
  readonly onReloadRiskChange?: (atRisk: boolean) => void;
  readonly onInitialSettled?: () => void;
  readonly capsuleId: string;
  readonly pane?: "settings" | "connections";
  readonly workspaceId?: string;
  readonly member?: boolean;
  readonly accessKnown?: boolean;
  readonly memberConnectionChoices?: readonly AppConnectionChoice[];
  readonly memberChoicesLoading?: boolean;
  readonly memberChoicesFailed?: boolean;
  readonly canCreateConnection?: boolean;
  readonly installConfig: InstallConfig | undefined;
  readonly installConfigLoading: boolean;
  /** The configuration the app runs now; the form must be read from it. */
  readonly capsuleInstallConfigId: string;
  /** Changes when a settings review closes unapplied: the form re-reads what the app runs. */
  readonly seed: number;
  readonly authorityGuard: string | undefined;
  readonly authorityLoading: boolean;
  readonly authorityFailed: boolean;
  readonly bindings: ProviderBindings | undefined;
  readonly bindingsLoading: boolean;
  readonly bindingsFailed: boolean;
  readonly onRetryReads: () => void;
  readonly connections: readonly ProviderConnection[];
  readonly connectionsLoading?: boolean;
  readonly connectionsFailed?: boolean;
  readonly onConnectionsChanged: () => void;
  readonly onReloadDraft?: () => void;
  readonly reviewBusy: boolean;
  /** Another change is under way or waiting for review, so settings wait. */
  readonly changeWaits?: boolean;
  readonly retryUnconfirmed?: boolean;
  readonly onResumeReview?: () => void;
  readonly starting: boolean;
  readonly error?: string;
  readonly notice?: string;
  readonly onReview: (create: (isCurrent: () => boolean) => Promise<string | undefined>) => void;
  readonly review: JSX.Element;
}): JSX.Element {
  const { confirm } = useConfirmDialog();
  let disposed = false;
  let connectionsFieldsetRef: HTMLFieldSetElement | undefined;
  let valuesFieldsetRef: HTMLFieldSetElement | undefined;
  let navigationConfirmation: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    navigationConfirmation?.abort();
  });
  const [rows, setRows] = createSignal<ProviderBinding[]>([]);
  const [bindingsDirty, setBindingsDirty] = createSignal(false);
  const [variableRows, setVariableRows] = createSignal<ConfigVariableRow[]>([]);
  const [composingVariables, setComposingVariables] = createSignal<ReadonlySet<string>>(new Set());
  const cancelAllVariableCompositions = () => setComposingVariables(new Set<string>());
  const [draftBase, setDraftBase] = createSignal<{
    readonly read: SettingsRead;
    readonly seed: number;
  }>();
  const [formError, setFormError] = createSignal<string>();
  const [connecting, setConnecting] = createSignal<number>();
  const [retryingReads, setRetryingReads] = createSignal(false);
  const [retryingUnconfirmed, setRetryingUnconfirmed] = createSignal(false);
  const [connectionMessages, setConnectionMessages] = createSignal<
    Readonly<Record<number, string>>
  >({});
  // Reuse the key only while retrying byte-identical reviewed intent whose
  // outcome is unknown or failed. If the first response is lost after the
  // server commits, the next click observes the canonical successor/Plan
  // instead of minting a second authority. Once the Plan id comes back the
  // key is released: the server would replay that Plan for it.
  let configurationAttempt:
    | {
        readonly requestJson: string;
        readonly idempotencyKey: string;
        readonly guard: string;
        readonly baseConfigId: string;
        readonly ownsDraft: () => boolean;
        readonly create: (isCurrent: () => boolean) => Promise<string | undefined>;
      }
    | undefined;
  const review = props.review;

  const dirty = () =>
    bindingsDirty() ||
    variableRows().some((row) => row.dirty || row.deleted === true || row.resetToDefault);
  // The connection editor owns its unsaved fields and any login in progress.
  // Keep them local. Only tell the parent whether a reload can lose work.
  createEffect(() => props.onReloadRiskChange?.(dirty() || connecting() !== undefined));
  onCleanup(() => props.onReloadRiskChange?.(false));

  // The config, current authority, and bindings arrive in separate reads.
  // Never adopt a refreshing response as the new base of a draft.
  const configCurrent = () =>
    !props.installConfigLoading &&
    props.installConfig !== undefined &&
    props.installConfig.id === props.capsuleInstallConfigId;
  const currentRead = createMemo<SettingsRead | undefined>(() => {
    const config = props.installConfig;
    const guard = props.authorityGuard;
    if (!config || !configCurrent() || !guard || props.authorityLoading || props.authorityFailed) {
      return undefined;
    }
    const bindings = props.bindingsLoading || props.bindingsFailed ? undefined : props.bindings;
    return { config, guard, bindings, bindingFingerprint: bindings && bindingFingerprint(bindings) };
  });
  const conflicts = createMemo(() => {
    const base = draftBase();
    const current = currentRead();
    return Boolean(base && current && dirty() && draftConflicts(base.read, current));
  });
  const loadDraft = (read: SettingsRead, seed: number) => {
    configurationAttempt = undefined;
    setVariableRows([...configRowsFromInstallConfig(read.config, locale())]);
    cancelAllVariableCompositions();
    setRows([...(read.bindings ?? [])]);
    setBindingsDirty(false);
    setConnecting(undefined);
    setRetryingUnconfirmed(false);
    setConnectionMessages({});
    setFormError(undefined);
    setDraftBase({ read, seed });
  };
  // Seed only on the first read, explicit reset, or newly saved configuration.
  // A same-head refetch can produce new objects while a pane is hidden.
  createEffect(on([currentRead, () => props.seed], ([read, seed]) => {
    if (!read) return;
    const base = draftBase();
    if (!base || base.seed !== seed || (!dirty() && draftConflicts(base.read, read))) {
      loadDraft(read, seed);
    } else if (base.read.bindingFingerprint === undefined && read.bindings !== undefined &&
      !draftConflicts(base.read, read)) {
      // The values may be editable before bindings finish their first read.
      setRows([...read.bindings]);
      setDraftBase({ read, seed });
    }
  }));
  const connectionPane = () => props.pane === "connections";
  const ownerConnectionsLoading = () =>
    !props.member && Boolean(props.connectionsLoading);
  const ownerConnectionsFailed = () =>
    !props.member && Boolean(props.connectionsFailed) && !props.connectionsLoading;
  const ownerConnectionsUnavailable = () =>
    ownerConnectionsLoading() || ownerConnectionsFailed();
  const memberConnectionsLoading = () =>
    Boolean(props.member) && Boolean(props.memberChoicesLoading);
  const memberConnectionsFailed = () =>
    Boolean(props.member) && Boolean(props.memberChoicesFailed) && !props.memberChoicesLoading;
  const memberConnectionsUnavailable = () =>
    memberConnectionsLoading() || memberConnectionsFailed();
  const connectionsLoadingState = () =>
    ownerConnectionsLoading() || memberConnectionsLoading();
  const connectionsFailedState = () =>
    ownerConnectionsFailed() || memberConnectionsFailed();
  const connectionsUnavailable = () =>
    ownerConnectionsUnavailable() || memberConnectionsUnavailable();
  const [ownerConnectionsLoaded, setOwnerConnectionsLoaded] = createSignal(false);
  let loadedConnectionsScope: string | undefined;
  createEffect(() => {
    const scope = `${props.capsuleId}\0${props.workspaceId ?? ""}\0${props.member ? "1" : "0"}`;
    if (scope !== loadedConnectionsScope) {
      loadedConnectionsScope = scope;
      setOwnerConnectionsLoaded(false);
    }
    if (props.member) return;
    if (ownerConnectionsFailed()) {
      setOwnerConnectionsLoaded(false);
    } else if (!ownerConnectionsLoading()) {
      setOwnerConnectionsLoaded(true);
    }
  });
  // Keep already-loaded connection controls mounted during background
  // refetchConnections() so closing the inline form does not drop focus to the heading.
  const showConnectionControls = () =>
    !connectionsFailedState() &&
    (!ownerConnectionsLoading() || ownerConnectionsLoaded()) &&
    !memberConnectionsLoading();
  const hasSettingsReadError = () =>
    (!props.installConfigLoading && !configCurrent()) ||
    (!props.authorityLoading && (props.authorityFailed || !props.authorityGuard));
  const readPending = () =>
    props.installConfigLoading ||
    props.authorityLoading ||
    props.bindingsLoading ||
    (connectionsLoadingState() && (connectionPane() || rows().length > 0));
  const showSettingsReadError = () =>
    hasSettingsReadError() ||
    props.bindingsFailed ||
    (rows().length > 0 && connectionsFailedState()) ||
    (retryingReads() && readPending());
  let restoreAfterReadErrorRecovery = false;
  const restorePaneFocusIfLost = () => {
    queueMicrotask(() => {
      if (disposed || typeof document === "undefined") return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const headingId = connectionPane() ? "connections-title" : "settings-title";
      const heading = document.getElementById(headingId);
      const paneControl = connectionPane()
        ? connectionsFieldsetRef?.querySelector<HTMLElement>(":is(select, button):not([disabled])")
        : valuesFieldsetRef?.querySelector<HTMLElement>(":is(input, textarea, select):not([disabled])");
      const target =
        (heading && heading.isConnected && !heading.closest("[hidden]") ? heading : null) ??
        (paneControl && paneControl.isConnected ? paneControl : null) ??
        document.getElementById("settings-title");
      target?.focus({ preventScroll: true });
    });
  };
  let initialSettled = false;
  createEffect(() => {
    if (initialSettled || !props.onInitialSettled) return;
    if (showSettingsReadError() || (Boolean(draftBase()) && !readPending())) {
      initialSettled = true;
      props.onInitialSettled();
    }
  });
  createEffect(() => {
    if (!readPending()) {
      setRetryingReads(false);
      if (showSettingsReadError()) restoreAfterReadErrorRecovery = false;
    }
  });
  createEffect(
    on(showSettingsReadError, (showing, wasShowing) => {
      if (wasShowing && !showing && restoreAfterReadErrorRecovery) {
        restoreAfterReadErrorRecovery = false;
        restorePaneFocusIfLost();
      }
    }),
  );
  createEffect(() => {
    if (!props.starting) setRetryingUnconfirmed(false);
  });
  const retryReads = (button?: HTMLButtonElement) => {
    if (readPending()) return;
    restoreAfterReadErrorRecovery = Boolean(
      typeof document !== "undefined" &&
        button &&
        (document.activeElement === button || document.activeElement === document.body),
    );
    setRetryingReads(true);
    props.onRetryReads();
    queueMicrotask(() => {
      if (!disposed && !readPending()) {
        setRetryingReads(false);
        if (!showSettingsReadError() && restoreAfterReadErrorRecovery) {
          restoreAfterReadErrorRecovery = false;
          restorePaneFocusIfLost();
        }
      }
    });
  };
  useBeforeLeave((event) => {
    if (disposed || event.defaultPrevented) return;
    // Composition text is transient. Drop it before either allowing an
    // in-app pane change or prompting about an independently dirty draft.
    if (composingVariables().size > 0) cancelAllVariableCompositions();
    if (!dirty()) return;
    // Solid supplies a delta for browser Back/Forward. At that point the
    // browser URL is the destination, while event.from is the old route.
    try {
      const current = window.location;
      const destination = typeof event.to === "number"
        ? current
        : new URL(event.to, current.href);
      if (destination.origin === current.origin &&
        isSameAppPaneNavigation(props.capsuleId, event.from, destination)) return;
    } catch {
      // An unparseable destination never exempts a dirty form.
    }
    event.preventDefault();
    const capsuleId = props.capsuleId;
    const sessionIsCurrent = currentSessionCheck();
    navigationConfirmation?.abort();
    const confirmation = new AbortController();
    navigationConfirmation = confirmation;
    void (async () => {
      const proceed = await confirm({
        signal: confirmation.signal,
        title: t("app.settings.leaveConfirm.title"),
        message: t("app.settings.leaveConfirm.body"),
        confirmText: t("app.settings.leaveConfirm.confirm"),
        cancelText: t("common.cancel"),
      });
      if (navigationConfirmation === confirmation) navigationConfirmation = undefined;
      if (proceed && !confirmation.signal.aborted && !disposed &&
        props.capsuleId === capsuleId && sessionIsCurrent()) event.retry(true);
    })();
  });

  // User edits (and only user edits) mark a row dirty, so an untouched row is
  // never written over the module's own default. Editing cancels a reset.
  const editVariable = (id: string, patch: Pick<ConfigVariableRow, "value">) =>
    setVariableRows((prev) =>
      prev.map((row) => row.id !== id || row.value === patch.value
        ? row
        : { ...row, ...patch, dirty: true, resetToDefault: false }),
    );
  // Keep intermediate IME input in the control, not the reviewed draft.
  // The final input event may be absent, duplicated or arrive after leaving.
  const editor: VariableEditor = {
    composing: (id) => composingVariables().has(id),
    start: (id) => setComposingVariables((current) => new Set(current).add(id)),
    cancel: (id) => {
      if (!composingVariables().has(id)) return;
      setComposingVariables((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    },
    finish: (id, value) => {
      if (!composingVariables().has(id)) return;
      editVariable(id, { value });
      editor.cancel(id);
    },
    change: (id, value) => {
      if (!composingVariables().has(id)) editVariable(id, { value });
    },
  };
  // Declared values reset to their default (undoable until reviewed); values
  // the app no longer declares are removed.
  const resetVariable = (id: string) => {
    const currentOther = otherRows();
    const otherIndex = currentOther.findIndex((row) => row.id === id);
    const isRemoval = otherIndex >= 0;
    setVariableRows((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        if (!row.storeField) return { ...row, deleted: true };
        if (row.resetToDefault) {
          return { ...row, resetToDefault: false, dirty: false, value: row.savedValue };
        }
        return {
          ...row,
          value: row.defaultText,
          dirty: false,
          resetToDefault: row.hasExistingValue,
        };
      }),
    );
    if (!isRemoval) return;
    queueMicrotask(() => {
      if (disposed || typeof document === "undefined") return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const remaining = otherRows();
      const nextRow = remaining[Math.min(otherIndex, remaining.length - 1)];
      const fallbackRow = nextRow ?? optionalRows().at(-1) ?? declaredRows().at(-1);
      const target = (fallbackRow ? document.getElementById(configControlId(fallbackRow)) : null) ??
        document.getElementById("settings-title");
      target?.focus({ preventScroll: true });
    });
  };
  const experienceNames = createMemo(() => experienceVariableNames(draftBase()?.read.config));
  const visibleRows = createMemo(() => variableRows().filter((row) => !row.deleted));
  const declaredRows = createMemo(() =>
    visibleRows().filter(
      (row) => row.storeField && (!row.advanced || experienceNames().has(row.name)),
    ),
  );
  const optionalRows = createMemo(() =>
    visibleRows().filter(
      (row) => row.storeField && row.advanced && !experienceNames().has(row.name),
    ),
  );
  const otherRows = createMemo(() => visibleRows().filter((row) => !row.storeField));
  const rowLabels = createMemo(() => providerRowLabels(rows()));
  const hasUnavailableBinding = () => !props.member && showConnectionControls() &&
    rows().some((row) => row.connectionId && !connectionChoices(row.provider, props.connections)
      .some((candidate) => candidate.id === row.connectionId));

  const chooseConnection = (index: number, connectionId: string) => {
    setBindingsDirty(true);
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, connectionId } : row)));
  };
  const setConnectionMessage = (index: number, message?: string) =>
    setConnectionMessages((current) => {
      const next = { ...current };
      if (message) next[index] = message;
      else delete next[index];
      return next;
    });
  const focusConnectionRow = (index: number) => {
    const formId = `app-connect-${index}`;
    queueMicrotask(() => {
      if (disposed || typeof document === "undefined") return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const toggle = document.querySelector<HTMLElement>(`[aria-controls="${formId}"]`);
      if (toggle?.isConnected) {
        toggle.focus({ preventScroll: true });
        return;
      }
      const row = document.querySelectorAll<HTMLElement>('[data-testid="app-connection-row"]')[index];
      const select = row?.querySelector<HTMLElement>("select:not([disabled])");
      (select ?? document.getElementById("connections-title") ?? document.getElementById("settings-title"))
        ?.focus({ preventScroll: true });
    });
  };
  const connectionRowGuard = (index: number) => {
    const { capsuleId, workspaceId, capsuleInstallConfigId } = props;
    const row = rows()[index];
    const sessionIsCurrent = currentSessionCheck();
    return () =>
      !disposed &&
      sessionIsCurrent() &&
      props.capsuleId === capsuleId &&
      props.workspaceId === workspaceId &&
      props.capsuleInstallConfigId === capsuleInstallConfigId &&
      rows()[index] === row;
  };
  const adoptConnection = (
    index: number,
    connectionId: string,
    isCurrent: () => boolean = connectionRowGuard(index),
  ) => {
    if (!isCurrent()) return;
    props.onConnectionsChanged();
    chooseConnection(index, connectionId);
    setConnectionMessage(index);
    setConnecting(undefined);
    focusConnectionRow(index);
  };
  // Typed credentials are tested once after saving, as on the connections
  // screen. OAuth connections arrive verified and skip the test.
  const verifyConnection = async (index: number, connectionId: string) => {
    const isCurrent = connectionRowGuard(index);
    if (!isCurrent()) return;
    try {
      const result = await testConnection(connectionId, { isCurrent });
      if (!isCurrent()) return;
      if (result.status === "verified") {
        adoptConnection(index, connectionId, isCurrent);
        return;
      }
      if (result.status === "unconfirmed") {
        setConnectionMessage(index, t("conn.test.unconfirmed"));
      } else {
        setConnectionMessage(index, t("conn.test.notReady", {
          status: providerConnectionStatusLabel(result.status),
        }));
      }
    } catch (cause) {
      if (!isCurrent()) return;
      setConnectionMessage(index, friendlyError(cause, t).message);
    }
    if (isCurrent()) props.onConnectionsChanged();
  };

  const submit = () => {
    if (composingVariables().size > 0 || props.starting) return;
    setFormError(undefined);
    const read = currentRead();
    if (!read?.bindings || conflicts() || props.accessKnown === false || props.reviewBusy || !dirty()) return;
    if (rows().length > 0 && (ownerConnectionsUnavailable() || (bindingsDirty() && memberConnectionsUnavailable()))) return;
    const { config, guard } = read;
    const bindings = props.member && !bindingsDirty()
      ? { bindings: rows() } : reviewedBindings(rows(), props.connections, props.memberConnectionChoices);
    if ("error" in bindings) {
      setFormError(bindings.error);
      return;
    }
    const patch = buildConfigVariablePatch(variableRows());
    if ("error" in patch) {
      setFormError(patch.error);
      return;
    }
    const request = {
      variablePatch: { set: patch.variableMapping, remove: patch.removeVariables },
      providerBindings: bindings.bindings,
      // The screen definition comes from the app's repository: sent back as is.
      interfaceBlueprints: config.interfaceBlueprints ?? [],
      expected: { authorityGuard: guard },
    };
    const requestJson = JSON.stringify(request);
    const idempotencyKey =
      configurationAttempt?.requestJson === requestJson
        ? configurationAttempt.idempotencyKey
        : randomUuid();
    const capsuleId = props.capsuleId;
    const submittedVariables = variableRows();
    const submittedBindings = rows();
    const ownsDraft = () => props.capsuleId === capsuleId && props.accessKnown !== false &&
      variableRows() === submittedVariables && rows() === submittedBindings;
    const create = async (isCurrent: () => boolean) => {
      const result = await withAppExecutionReview({
        action: "configuration", capsuleId, isCurrent, confirm,
        send: (approvalHeader) => createCapsuleConfigurationPlan(capsuleId, request, idempotencyKey, {
          isCurrent,
          ...(approvalHeader ? { headers: { "X-Takosumi-Execution-Approval": approvalHeader } } : {}),
        }),
      });
      if (!isCurrent() || !result) return undefined;
      // The reviewed successor and its Plan exist now: release the key and
      // mark the form clean, so leaving is not blocked and the next change
      // is a new request rather than a replay of this one.
      if (configurationAttempt?.idempotencyKey === idempotencyKey) configurationAttempt = undefined;
      if (ownsDraft()) {
        setBindingsDirty(false);
        setVariableRows((current) =>
          current
            .filter((row) => !row.deleted)
            .map((row) => ({ ...row, dirty: false, resetToDefault: false })),
        );
      }
      return result.configurationPlan.planRunId;
    };
    configurationAttempt = { requestJson, idempotencyKey, guard, baseConfigId: config.id, ownsDraft, create };
    props.onReview(create);
  };
  const canRetryUnconfirmedReview = () => {
    const attempt = configurationAttempt;
    const current = currentRead();
    // Rebinding to another InstallConfig advances the authority epoch. The
    // old guard can only recover a request the server already recorded.
    return props.retryUnconfirmed && attempt?.ownsDraft() && current &&
      current.config.id !== attempt.baseConfigId && current.guard !== attempt.guard;
  };
  const retryUnconfirmedReview = () => {
    if (props.starting || !canRetryUnconfirmedReview() || !configurationAttempt) return;
    setRetryingUnconfirmed(true);
    props.onReview(configurationAttempt.create);
    queueMicrotask(() => {
      if (!disposed && !props.starting) setRetryingUnconfirmed(false);
    });
  };

  return (
    <>
      {/* Kept as a sibling outside <form class="ap-settings-form"> so inline
          <ConnectionCreateForm> (which owns its own <form class="wc-form">)
          is never nested inside the settings form. */}
      <fieldset
        ref={connectionsFieldsetRef}
        class="ap-settings-fields"
        hidden={!connectionPane()}
        disabled={!connectionPane() || !currentRead()?.bindings || conflicts() || !showConnectionControls()}
        aria-busy={props.starting ? "true" : undefined}
        data-testid="app-connections"
      >
        <Show when={draftBase()?.read.bindings}>
          <Show when={rows().length > 0} fallback={
            <p class="ap-muted">{t("app.settings.connectionsNone")}</p>
          }>
            <Show when={hasUnavailableBinding()} fallback={
              <p class="ap-muted">{t("app.settings.connectionsHint")}</p>
            }>
              <div class="ap-settings-connection-recovery" data-testid="app-connection-recovery-actions">
                <p class="ap-muted">{t("app.settings.savedConnectionUnavailable")}</p>
                <div class="ap-row-actions">
                  <Button type="button" variant="secondary" size="sm" onClick={props.onConnectionsChanged}>
                    {t("app.settings.refreshConnections")}
                  </Button>
                  <Button href="/connections" target="_blank" rel="noopener noreferrer" variant="secondary" size="sm">
                    {t("app.settings.manageConnections")}
                  </Button>
                </div>
              </div>
            </Show>
            <Index each={rows()}>
              {(row, index) => {
                const choices = createMemo(() => connectionChoices(row().provider, props.connections, props.memberConnectionChoices));
                const selected = () => choices().find((c) => c.id === row().connectionId);
                const bound = () => selected() || (props.member && row().connectionId);
                const connectionState = () =>
                  connectionsLoadingState()
                    ? "loading"
                    : connectionsFailedState()
                      ? "error"
                      : bound()
                        ? "connected"
                        : "missing";
                const formId = `app-connect-${index}`;
                return (
                  <article
                    class="iv-connection-row"
                    data-testid="app-connection-row"
                    data-provider-source={row().provider}
                    data-connection-state={connectionState()}
                  >
                    <div class="iv-connection-head">
                      <strong>{rowLabels()[index]}</strong>
                      <Show
                        when={!connectionsUnavailable()}
                        fallback={
                          <Show when={connectionsLoadingState()}>
                            <Badge tone="muted">{t("common.loading")}</Badge>
                          </Show>
                        }
                      >
                        <Badge tone={bound() ? "ok" : "warn"}>
                          {bound() ? t("app.settings.connected") : t("app.settings.notConnected")}
                        </Badge>
                      </Show>
                    </div>
                    <Show when={showConnectionControls()}>
                    <Show when={props.accessKnown !== false && (!props.member || props.memberConnectionChoices !== undefined)} fallback={<p class="ap-muted">{t("app.sharing.ownerConnectionsOnly")}</p>}>
                      <Show when={choices().length > 0} fallback={
                        <Show when={!connectionsUnavailable() && connecting() !== index}>
                          <p class="ap-muted" data-testid="app-connection-empty">
                            {t(props.canCreateConnection === false
                              ? "app.settings.noOwnerChoice"
                              : "app.settings.noCompatibleConnection")}
                          </p>
                        </Show>
                      }>
                        <FormField label={t("app.settings.connectionLabel")}>
                          <Select
                            value={selected()?.id ?? ""}
                            onChange={(event) => chooseConnection(index, event.currentTarget.value)}
                          >
                            <option value="" selected={!selected()}>
                              {t("app.settings.chooseConnection")}
                            </option>
                            <For each={choices()}>
                              {(connection) => (
                                <option value={connection.id} selected={connection.id === row().connectionId}>
                                  {connection.displayName || connection.id}
                                </option>
                              )}
                            </For>
                          </Select>
                        </FormField>
                      </Show>
                    </Show>
                    <Show when={props.canCreateConnection !== false}>
                    <div class="ap-row-actions">
                      <Button
                        type="button"
                        variant={!choices().length && connecting() !== index ? "primary" : "secondary"}
                        size="sm"
                        icon={connecting() === index ? <X size={16} /> : <PlugZap size={16} />}
                        aria-expanded={connecting() === index}
                        aria-controls={formId}
                        onClick={() => setConnecting((current) => (current === index ? undefined : index))}
                      >
                        {connecting() === index
                          ? t("app.settings.closeConnect")
                          : choices().length === 0
                            ? t("app.settings.connect")
                            : t("app.settings.connectAnother")}
                      </Button>
                    </div>
                    </Show>
                    </Show>
                    <Show when={connectionMessages()[index]}>
                      {(message) => <p class="ap-muted" role="alert">{message()}</p>}
                    </Show>
                    <Show when={props.canCreateConnection !== false && connecting() === index}>
                      <div
                        class="iv-inline-connect"
                        id={formId}
                        onKeyDown={(event) => {
                          if (event.key === "Escape" && !event.defaultPrevented && !isImeComposing(event)) {
                            event.preventDefault();
                            event.stopPropagation();
                            setConnecting(undefined);
                            focusConnectionRow(index);
                          }
                        }}
                      >
                        {/* The form reads the setup catalog; suspend here,
                            not the whole page. */}
                        <DeferredSettings open>
                          <ConnectionCreateForm
                            workspaceId={props.workspaceId}
                            initialProviderSource={row().provider}
                            restrictToInitialProvider
                            existingConnections={props.connections}
                            onCreated={(connection) => {
                              // A saved OAuth connection is already verified; a typed one is
                              // tested first (verifyConnection) and adopted only after verification.
                              if (connection.status === "verified") {
                                adoptConnection(index, connection.id, connectionRowGuard(index));
                              }
                            }}
                            verifyConnection={(connectionId) => verifyConnection(index, connectionId)}
                          />
                        </DeferredSettings>
                      </div>
                    </Show>
                  </article>
                );
              }}
            </Index>
          </Show>
        </Show>
      </fieldset>

      <form
        class="ap-settings-form"
        onKeyDown={(event) => {
          // Enter confirms a Japanese conversion before it submits this form.
          if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
        }}
        onSubmit={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          submit();
        }}
      >
        <fieldset
          ref={valuesFieldsetRef}
          class="ap-settings-fields"
          hidden={connectionPane()}
          disabled={connectionPane() || !currentRead() || conflicts()}
          aria-busy={props.starting ? "true" : undefined}
        >
          <Show when={draftBase()}>
            <Show
              when={declaredRows().length + optionalRows().length + otherRows().length > 0}
              fallback={<p class="ap-muted">{t("app.settings.noValues")}</p>}
            >
              <VariableRows rows={declaredRows()} editor={editor} onReset={resetVariable} />
              <Show when={optionalRows().length > 0}>
                <h3>{t("app.settings.optionalTitle")}</h3>
                <VariableRows rows={optionalRows()} editor={editor} onReset={resetVariable} />
              </Show>
              <Show when={otherRows().length > 0}>
                <h3>{t("app.settings.otherTitle")}</h3>
                <p class="ap-muted">{t("app.settings.otherHint")}</p>
                <VariableRows rows={otherRows()} editor={editor} onReset={resetVariable} />
              </Show>
            </Show>
          </Show>
        </fieldset>

        <Show when={formError() ?? props.error}>
          {(message) => <p class="wa-error" role="alert">{message()}</p>}
        </Show>
        <Show when={props.notice}>
          {(message) => <p class="ap-notice" role="status">{message()}</p>}
        </Show>
        <Show when={props.changeWaits}>
          <p class="ap-muted" role="status" data-settings-waits>{t("app.settings.changeWaits")}</p>
        </Show>
        <Show when={showSettingsReadError()}>
          <div class="ap-settings-read-state">
            <Show when={hasSettingsReadError() || (retryingReads() && (!configCurrent() || props.authorityFailed || !props.authorityGuard))}>
              <p class="wa-error" role="alert" data-settings-read-error="config">{t("app.settings.configLoadFailed")}</p>
            </Show>
            <Show when={props.bindingsFailed}>
              <p class="wa-error" role="alert" data-settings-read-error="bindings">{t("app.settings.connectionsLoadFailed")}</p>
            </Show>
            <Show
              when={
                (rows().length > 0 && connectionsFailedState()) ||
                (retryingReads() &&
                  rows().length > 0 &&
                  ((!props.member && Boolean(props.connectionsFailed)) ||
                    (Boolean(props.member) && Boolean(props.memberChoicesFailed))))
              }
            >
              <p class="wa-error" role="alert" data-settings-read-error="connections">{t("conn.list.error")}</p>
            </Show>
            <Button
              type="button"
              variant="secondary"
              busy={readPending()}
              onClick={(event) => retryReads(event.currentTarget)}
            >
              {t("common.retry")}
            </Button>
          </div>
        </Show>
        <Show when={conflicts()}>
          <div class="ap-settings-read-state" data-testid="app-settings-draft-conflict">
            <p class="wa-error" role="alert">{t("app.settings.draftConflict")}</p>
            <Button
              type="button"
              variant="secondary"
              disabled={!currentRead()?.bindings}
              onClick={() => {
                const read = currentRead();
                if (read?.bindings) {
                  loadDraft(read, props.seed);
                  props.onReloadDraft?.();
                  restorePaneFocusIfLost();
                }
              }}
            >
              {t("app.settings.reloadDraft")}
            </Button>
          </div>
        </Show>
        <Show when={readPending() && !showSettingsReadError()}>
          <div class="ap-settings-read-state" role="status">
            <span><Spinner size={18} decorative /> {t("common.loading")}</span>
          </div>
        </Show>
        <div class="ap-row-actions">
          <Show when={props.onResumeReview && currentRead()?.bindings && !dirty() && !props.reviewBusy}>
            <Button type="button" variant="secondary" onClick={props.onResumeReview}>
              {t("app.settings.resumeReview")}
            </Button>
          </Show>
          <Show when={canRetryUnconfirmedReview() || (retryingUnconfirmed() && props.starting)}>
            <Button type="button" variant="secondary" busy={retryingUnconfirmed() && props.starting} onClick={retryUnconfirmedReview}>
              {t("app.review.retry")}
            </Button>
          </Show>
          <Show when={!props.changeWaits && props.accessKnown !== false && currentRead()?.bindings && dirty() && !conflicts()}>
            <Button
              variant="primary"
              type="submit"
              busy={props.starting}
              disabled={(props.reviewBusy && !props.starting) || composingVariables().size > 0 || (rows().length > 0 && (ownerConnectionsUnavailable() || (bindingsDirty() && memberConnectionsUnavailable())))}
            >
              {t("app.settings.review")}
            </Button>
          </Show>
        </div>
      </form>
      {review}
    </>
  );
}

/** True when a declared row shows the module default (nothing will be written). */
function rowPresentsDefault(row: ConfigVariableRow): boolean {
  return row.storeField && !row.dirty && (row.resetToDefault || !row.hasExistingValue);
}

function variableRowHint(row: ConfigVariableRow): string | undefined {
  if (row.resetToDefault) return t("app.config.resetPendingHint");
  if (row.secret && row.hasExistingValue && row.value.trim() === "") {
    return t("app.config.secretHint");
  }
  if (rowPresentsDefault(row)) {
    return row.helper
      ? `${row.helper} (${t("app.config.defaultBadge")})`
      : t("app.config.defaultBadge");
  }
  return row.helper;
}

function configControlId(row: ConfigVariableRow): string {
  return `app-config-${row.id.replace(/[^a-z0-9_-]+/giu, "-")}`;
}

interface VariableEditor {
  composing(id: string): boolean;
  start(id: string): void;
  cancel(id: string): void;
  finish(id: string, value: string): void;
  change(id: string, value: string): void;
}

function VariableRows(props: {
  readonly rows: readonly ConfigVariableRow[];
  readonly onReset: (id: string) => void;
  readonly editor: VariableEditor;
}) {
  // Keep the focused input mounted when editing replaces a row object.
  // Render the field hint below `.ap-variable-row` so `align-items: end`
  // aligns Reset with the input control rather than beneath multi-line hints.
  return (
    <div class="ap-variables">
      <Index each={props.rows}>
        {(row) => {
          const hint = () => variableRowHint(row());
          const hintId = () => (hint() ? `${configControlId(row())}-hint` : undefined);
          return (
            <div class="tg-field">
              <div class="ap-variable-row">
                <FormField
                  label={row().storeField ? row().label : row().name}
                  required={row().required}
                  as={row().type === "boolean" ? "group" : "label"}
                >
                  <ConfigVariableInput row={row()} editor={props.editor} describedBy={hintId()} />
                </FormField>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  aria-label={
                    row().storeField
                      ? row().resetToDefault
                        ? t("app.config.undoResetAria", { name: row().label })
                        : t("app.config.resetAria", { name: row().label })
                      : t("app.config.removeAria", { name: row().name })
                  }
                  onClick={() => props.onReset(row().id)}
                >
                  {row().storeField
                    ? row().resetToDefault
                      ? t("app.config.undoReset")
                      : t("app.config.reset")
                    : t("app.config.remove")}
                </Button>
              </div>
              <Show when={hint()}>
                {(text) => <span class="tg-field-hint" id={hintId()}>{text()}</span>}
              </Show>
            </div>
          );
        }}
      </Index>
    </div>
  );
}

function ConfigVariableInput(props: {
  readonly row: ConfigVariableRow;
  readonly editor: VariableEditor;
  readonly describedBy?: string;
}) {
  let inputElement: HTMLInputElement | HTMLTextAreaElement | undefined;
  createEffect(on(() => props.row.id, (key) => {
    onCleanup(() => props.editor.cancel(key));
  }));
  createEffect(() => {
    const value = props.row.value;
    if (!props.editor.composing(props.row.id) && inputElement && inputElement.value !== value) {
      inputElement.value = value;
    }
  });
  const setValue = (value: string) => props.editor.change(props.row.id, value);
  const compositionStart = () => props.editor.start(props.row.id);
  const compositionEnd = (value: string) => props.editor.finish(props.row.id, value);
  const id = () => configControlId(props.row);
  const name = () => `configValue:${props.row.name || props.row.id}`;
  return (
    <Switch>
      <Match when={props.row.type === "boolean"}>
        <Checkbox
          id={id()}
          name={name()}
          aria-describedby={props.describedBy}
          checked={props.row.value === "true"}
          onChange={(event) => setValue(event.currentTarget.checked ? "true" : "false")}
          label={t("app.config.enabled")}
        />
      </Match>
      <Match when={props.row.type === "json"}>
        <Show
          when={!props.row.secret}
          fallback={
            <Input
              ref={(element) => { inputElement = element; }}
              id={id()}
              name={name()}
              type="password"
              autocomplete="new-password"
              spellcheck={false}
              aria-describedby={props.describedBy}
              value={props.row.value}
              placeholder={props.row.placeholder}
              onInput={(event) => setValue(event.currentTarget.value)}
              onCompositionStart={compositionStart}
              onCompositionEnd={(event) => compositionEnd(event.currentTarget.value)}
            />
          }
        >
          <Textarea
            ref={(element) => { inputElement = element; }}
            id={id()}
            name={name()}
            rows={4}
            autocomplete="off"
            spellcheck={false}
            aria-describedby={props.describedBy}
            value={props.row.value}
            placeholder={props.row.placeholder}
            onInput={(event) => setValue(event.currentTarget.value)}
            onCompositionStart={compositionStart}
            onCompositionEnd={(event) => compositionEnd(event.currentTarget.value)}
          />
        </Show>
      </Match>
      <Match when={props.row.type === "number"}>
        <Input
          ref={(element) => { inputElement = element; }}
          id={id()}
          name={name()}
          type={props.row.secret ? "password" : "text"}
          inputmode="decimal"
          autocomplete={props.row.secret ? "new-password" : "off"}
          spellcheck={false}
          aria-describedby={props.describedBy}
          value={props.row.value}
          placeholder={props.row.placeholder}
          onInput={(event) => setValue(event.currentTarget.value)}
          onCompositionStart={compositionStart}
          onCompositionEnd={(event) => compositionEnd(event.currentTarget.value)}
        />
      </Match>
      <Match when={props.row.type === "string"}>
        <Input
          ref={(element) => { inputElement = element; }}
          id={id()}
          name={name()}
          type={props.row.secret ? "password" : "text"}
          autocomplete={props.row.secret ? "new-password" : "off"}
          aria-describedby={props.describedBy}
          value={props.row.value}
          placeholder={props.row.placeholder}
          onInput={(event) => setValue(event.currentTarget.value)}
          onCompositionStart={compositionStart}
          onCompositionEnd={(event) => compositionEnd(event.currentTarget.value)}
        />
      </Match>
    </Switch>
  );
}
