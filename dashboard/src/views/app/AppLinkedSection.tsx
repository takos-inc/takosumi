import "./app-page-panes.css";
import { createEffect, createRenderEffect, createSignal, For, on, onCleanup, Show, untrack } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { CapsuleAppLink, CapsuleAppView } from "takosumi-contract";
import AppFace from "../../components/AppFace.tsx";
import { Button, Select, Spinner } from "../../components/ui/index.ts";
import { locale, t, type MessageKey } from "../../i18n/index.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { decideInterfaceLink, getInterfaceLinkCandidates, revokeInterfaceLink, setInterfaceLink, type InterfaceLinkCandidate } from "../../lib/control-api-apps.ts";
import { useConfirmDialog, type ConfirmDialogOptions } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { interfacePermissionList } from "../../lib/interface-labels.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { AppSection } from "./app-ui.tsx";

const STATE_LABELS: Record<CapsuleAppLink["state"], MessageKey> = {
  unset: "app.links.unset", pending_approval: "app.links.pending_approval",
  active: "app.links.active", declined: "app.links.declined", revoked: "app.links.revoked",
};
const HEALTH_LABELS: Record<Exclude<CapsuleAppLink["health"], "ok">, MessageKey> = {
  reapproval_required: "app.links.reapproval_required",
  provider_not_ready: "app.links.provider_not_ready",
  provider_uninstall_scheduled: "app.links.provider_uninstall_scheduled",
  provider_removed: "app.links.provider_removed",
};

type LinkRequestScope = { readonly isCurrent: () => boolean };
type LinkWriteScope = LinkRequestScope & { readonly beforeDispatch: () => void };

/** Links are the server's pinned relationships, including requirements left for later. */
export default function AppLinkedSection(props: {
  readonly app: CapsuleAppView;
  readonly active: boolean;
  readonly isAppCurrent: () => boolean;
  readonly onChanged: (scope: LinkRequestScope) => Promise<unknown> | void;
}) {
  const { confirm } = useConfirmDialog();
  const owner = new AbortController();
  let pane = new AbortController();
  let candidateAbort: AbortController | undefined;
  const abortCandidates = () => {
    candidateAbort?.abort();
    candidateAbort = undefined;
  };
  onCleanup(() => { abortCandidates(); pane.abort(); owner.abort(); });
  const requestScopes = () => {
    const sessionIsCurrent = currentSessionCheck();
    const signal = pane.signal;
    const app = { isCurrent: () => !owner.signal.aborted && sessionIsCurrent() && props.isAppCurrent() };
    return { app, signal, visible: { isCurrent: () => props.active && !signal.aborted && app.isCurrent() } };
  };
  const [editing, setEditing] = createSignal<string>();
  const [candidates, setCandidates] = createSignal<readonly InterfaceLinkCandidate[]>([]);
  const [candidateError, setCandidateError] = createSignal<string>();
  const [generation, setGeneration] = createSignal(0);
  const [choice, setChoice] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [busyActionKey, setBusyActionKey] = createSignal<string>();
  const busy = () => busyActionKey() !== undefined;
  const [error, setError] = createSignal<string>();
  const chooseTriggers = new Map<string, HTMLElement>();
  let choiceContainer: HTMLDivElement | undefined;
  let confirming = false;
  const restoreChooseFocus = (key: string | undefined) => {
    if (!key || typeof document === "undefined") return;
    const trigger = chooseTriggers.get(key);
    if (!trigger?.isConnected) return;
    queueMicrotask(() => {
      if (!owner.signal.aborted && props.active && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    });
  };
  const restoreLinkFocus = (options?: {
    readonly rowKey?: string;
    readonly listSelector?: string;
    readonly rowIndex?: number;
  }) => {
    if (typeof document === "undefined") return;
    queueMicrotask(() => {
      if (owner.signal.aborted || !props.active) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const section = document.getElementById("links");
      if (options?.rowKey && section) {
        const sameRow = Array.from(
          section.querySelectorAll<HTMLElement>("li[data-link-key]"),
        ).find((el) => el.dataset.linkKey === options.rowKey);
        const rowAction = sameRow?.querySelector<HTMLElement>(
          ".ap-row-actions button:not([disabled]), a[href]",
        );
        if (rowAction?.isConnected) {
          rowAction.focus({ preventScroll: true });
          return;
        }
      }
      if (options?.listSelector && options.rowIndex !== undefined && section) {
        const rows = Array.from(
          section.querySelectorAll<HTMLElement>(options.listSelector),
        );
        const neighbor =
          rows[Math.min(Math.max(options.rowIndex, 0), Math.max(rows.length - 1, 0))];
        const neighborAction = neighbor?.querySelector<HTMLElement>(
          ".ap-row-actions button:not([disabled]), a[href]",
        );
        if (neighborAction?.isConnected) {
          neighborAction.focus({ preventScroll: true });
          return;
        }
      }
      const anyAction = section?.querySelector<HTMLElement>(
        ".ap-row-actions button:not([disabled])",
      );
      if (anyAction?.isConnected) {
        anyAction.focus({ preventScroll: true });
        return;
      }
      (document.getElementById("links-title") ??
        document.getElementById("ap-app-title"))?.focus({ preventScroll: true });
    });
  };
  const cancelChoosing = (options?: { readonly restoreFocus?: boolean }) => {
    const currentKey = editing();
    const shouldRestore =
      options?.restoreFocus === true ||
      (typeof document !== "undefined" &&
        currentKey !== undefined &&
        (document.activeElement === null ||
          document.activeElement === document.body ||
          Boolean(choiceContainer?.contains(document.activeElement))));
    abortCandidates();
    setEditing(undefined);
    setLoading(false);
    setCandidateError(undefined);
    if (shouldRestore) restoreChooseFocus(currentKey);
  };
  createEffect(on(() => props.active, (active) => {
    if (active) {
      pane = new AbortController();
      return;
    }
    abortCandidates();
    pane.abort();
    setEditing(undefined);
    setLoading(false);
    setCandidateError(undefined);
    setError(undefined);
  }, { defer: true }));
  const rowKey = (row: CapsuleAppLink) => `${row.consumerCapsuleId}:${row.requirementKey}`;
  const name = (row: CapsuleAppLink) => row.otherApp?.displayName?.[locale()] || row.otherApp?.name || row.requirementKey;
  const accessibleName = (row: CapsuleAppLink, incoming: boolean, index: number) =>
    `${row.otherApp ? name(row) : t("app.links.title")} · ${t(incoming ? "app.links.usedBy" : "app.links.uses")} ${index + 1}`;
  const startChoosing = async (row: CapsuleAppLink) => {
    if (busy()) return;
    abortCandidates();
    const { visible } = requestScopes();
    if (!visible.isCurrent()) return;
    const attempt = new AbortController();
    candidateAbort = attempt;
    const attemptCurrent = () => !attempt.signal.aborted && visible.isCurrent();
    const consumerCapsuleId = row.consumerCapsuleId;
    const requirementKey = row.requirementKey;
    const providerInterfaceId = row.providerInterfaceId;
    setEditing(rowKey(row));
    setCandidates([]);
    setCandidateError(undefined);
    setChoice("");
    setError(undefined);
    setLoading(true);
    try {
      const result = await getInterfaceLinkCandidates(consumerCapsuleId, requirementKey, { isCurrent: attemptCurrent });
      if (!attemptCurrent()) return;
      setCandidates(result.candidates);
      setGeneration(result.generation);
      setChoice(result.candidates.some((candidate) => candidate.interfaceId === providerInterfaceId)
        ? providerInterfaceId! : result.candidates.length === 1 ? result.candidates[0]!.interfaceId : "");
    } catch (cause) {
      if (attemptCurrent()) setCandidateError(friendlyError(cause, t).message);
    } finally {
      if (candidateAbort === attempt) {
        candidateAbort = undefined;
        if (!owner.signal.aborted) {
          setLoading(false);
          if (attemptCurrent() && typeof document !== "undefined") {
            queueMicrotask(() => {
              if (!attemptCurrent() || !choiceContainer?.isConnected) return;
              const target =
                choiceContainer.querySelector<HTMLElement>("select:not([disabled])") ??
                choiceContainer.querySelector<HTMLElement>("button:not([disabled])");
              target?.focus({ preventScroll: true });
            });
          }
        }
      }
    }
  };
  const changeLink = async (
    actionKey: string,
    submit: (scope: LinkWriteScope) => Promise<unknown>,
    confirmation?: ConfirmDialogOptions,
    focusHint?: {
      readonly rowKey?: string;
      readonly listSelector?: string;
      readonly rowIndex?: number;
    },
  ) => {
    if (busy() || confirming) return;
    const { app, visible, signal } = requestScopes();
    if (!visible.isCurrent()) return;
    if (confirmation) {
      confirming = true;
      let accepted = false;
      try {
        accepted = await confirm({ ...confirmation, signal });
      } finally {
        confirming = false;
      }
      if (!accepted || !visible.isCurrent() || busy()) return;
    }
    const shouldRestoreFocus =
      typeof document !== "undefined" &&
      Boolean(
        document.activeElement === null ||
          document.activeElement === document.body ||
          document.getElementById("links")?.contains(document.activeElement),
      );
    setBusyActionKey(actionKey);
    let succeeded = false;
    try {
      setError(undefined);
      let dispatched = false;
      try {
        await submit({ ...visible, beforeDispatch: () => { dispatched = true; } });
        succeeded = true;
      } catch (cause) {
        if (visible.isCurrent()) setError(friendlyError(cause, t).message);
      }
      // A sent change can affect the same app after the links pane closes.
      if (dispatched && app.isCurrent()) {
        try {
          await props.onChanged(app);
        } catch {
          if (visible.isCurrent()) setError(t("app.links.unreadable"));
        }
      }
    } finally {
      if (!owner.signal.aborted) setBusyActionKey(undefined);
      if (succeeded && visible.isCurrent()) cancelChoosing();
      if (succeeded && visible.isCurrent() && shouldRestoreFocus) {
        restoreLinkFocus(focusHint);
      }
    }
  };
  const save = (row: CapsuleAppLink, rowIndex?: number) => {
    const interfaceId = choice();
    if (loading() || !interfaceId) return;
    const input = { interfaceId, expectedGeneration: generation() };
    return changeLink(
      `save:${rowKey(row)}`,
      (scope) => setInterfaceLink(row.consumerCapsuleId, row.requirementKey, input, scope),
      undefined,
      { rowKey: rowKey(row), listSelector: 'li[data-testid="app-link-use"]', rowIndex },
    );
  };
  const revoke = (row: CapsuleAppLink, incoming?: boolean, rowIndex?: number) =>
    changeLink(
      `revoke:${rowKey(row)}`,
      (scope) => revokeInterfaceLink(row.consumerCapsuleId, row.requirementKey, row.generation, scope),
      {
        title: t("app.links.revokeTitle"),
        message: props.app.capsuleId === row.consumerCapsuleId
          ? t("app.links.revokeHint")
          : t("app.links.revokeProviderHint", { name: name(row) }),
        confirmText: t("app.links.revoke"), cancelText: t("common.cancel"), danger: true,
      },
      {
        rowKey: rowKey(row),
        listSelector: incoming ? 'li[data-testid="app-link-used-by"]' : 'li[data-testid="app-link-use"]',
        rowIndex,
      },
    );
  // The provider's consent. This page is the provider app: a pending usedBy
  // row is decided here by link id and the generation the page read.
  const decide = (row: CapsuleAppLink, decision: "approve" | "decline", rowIndex?: number) => {
    const linkId = row.linkId;
    if (!linkId) return;
    const providerCapsuleId = props.app.capsuleId;
    const permissions = interfacePermissionList(row.permissions);
    return changeLink(
      `${decision}:${rowKey(row)}`,
      (scope) => decideInterfaceLink(providerCapsuleId, linkId, decision, row.generation, scope),
      decision === "approve"
        ? {
            title: t("app.links.approveTitle"),
            message: t("app.links.approveHint", { name: name(row), permissions }),
            confirmText: t("app.links.approve"), cancelText: t("common.cancel"),
          }
        : {
            title: t("app.links.declineTitle"),
            message: t("app.links.declineHint", { name: name(row) }),
            confirmText: t("app.links.decline"), cancelText: t("common.cancel"), danger: true,
          },
      {
        rowKey: rowKey(row),
        listSelector: 'li[data-testid="app-link-used-by"]',
        rowIndex,
      },
    );
  };
  const stateText = (row: CapsuleAppLink, incoming: boolean) =>
    !incoming && row.state === "pending_approval" && row.otherApp
      ? t("app.links.waitingFor", { name: name(row) })
      : t(STATE_LABELS[row.state]);
  type KeyedLink = CapsuleAppLink & { readonly key: string };
  const toKeyed = (list: readonly CapsuleAppLink[]): KeyedLink[] =>
    list.map((item) => ({ ...item, key: rowKey(item) }));
  const usesLinks = () => (props.app.links ? props.app.links.uses : []);
  const usedByLinks = () => (props.app.links ? props.app.links.usedBy : []);
  const [retryingLinks, setRetryingLinks] = createSignal(false);
  const retryLinks = async () => {
    if (retryingLinks() || busy()) return;
    const { app, visible } = requestScopes();
    if (!visible.isCurrent()) return;
    const shouldRestoreFocus =
      typeof document !== "undefined" &&
      Boolean(document.getElementById("links")?.contains(document.activeElement));
    setRetryingLinks(true);
    setError(undefined);
    try {
      await props.onChanged(app);
    } catch (cause) {
      if (visible.isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (!owner.signal.aborted) setRetryingLinks(false);
      if (visible.isCurrent() && shouldRestoreFocus) {
        restoreLinkFocus();
      }
    }
  };
  const onChoiceKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || isImeComposing(event) || busy()) return;
    event.preventDefault();
    event.stopPropagation();
    cancelChoosing({ restoreFocus: true });
  };
  const LinkRows = (rowProps: {
    readonly values: () => readonly CapsuleAppLink[];
    readonly incoming: boolean;
  }) => {
    // Reconcile polled link objects by stable key so an open <Select> or
    // focused button survives background props.app refreshes.
    const [store, setStore] = createStore<{ items: KeyedLink[] }>({
      items: untrack(() => toKeyed(rowProps.values())),
    });
    createRenderEffect(() => {
      setStore("items", reconcile(toKeyed(rowProps.values()), { key: "key" }));
    });
    return (
      <ul class="ap-list">
        <For each={store.items}>{(row, index) => (
          <li class="ap-list-row" data-link-key={row.key} data-testid={rowProps.incoming ? "app-link-used-by" : "app-link-use"} data-requirement={row.requirementKey}>
            <AppFace name={name(row)} iconUrl={row.otherApp?.iconUrl} class="ap-linked-face" />
            <div class="ap-list-main">
              <Show when={row.otherApp} fallback={<strong>{row.requirementKey}</strong>}>
                {(app) => <a href={appPageHref(app().capsuleId)}>{name(row)}</a>}
              </Show>
              <span class="ap-detail">{row.interfaceType} · {row.interfaceVersion}</span>
              <Show when={row.permissions.length > 0}><span class="ap-detail">{t("app.links.permissions", { permissions: interfacePermissionList(row.permissions) })}</span></Show>
              <span data-testid="app-link-state">{stateText(row, rowProps.incoming)}</span>
              <Show when={row.state === "active" && row.health !== "ok"}>
                <p class="wa-error">{t(HEALTH_LABELS[row.health as Exclude<typeof row.health, "ok">])}</p>
              </Show>
            </div>
            <Show when={rowProps.incoming && row.state === "pending_approval" && row.canApprove === true && row.linkId}>
              <div class="ap-row-actions" data-testid="app-link-request-actions">
                <Button
                  type="button"
                  variant="primary"
                  aria-label={t("app.links.approveNamed", { name: accessibleName(row, true, index()), permissions: interfacePermissionList(row.permissions) })}
                  busy={busyActionKey() === `approve:${rowKey(row)}`}
                  disabled={busy() && busyActionKey() !== `approve:${rowKey(row)}`}
                  onClick={() => void decide(row, "approve", index())}
                >
                  {t("app.links.approve")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={t("app.links.declineNamed", { name: accessibleName(row, true, index()) })}
                  busy={busyActionKey() === `decline:${rowKey(row)}`}
                  disabled={busy() && busyActionKey() !== `decline:${rowKey(row)}`}
                  onClick={() => void decide(row, "decline", index())}
                >
                  {t("app.links.decline")}
                </Button>
              </div>
            </Show>
            <Show when={row.canManage && !(rowProps.incoming && row.state === "pending_approval" && row.canApprove === true)}>
              <div class="ap-row-actions">
                <Show when={!rowProps.incoming}>
                  <Button
                    ref={(el: HTMLButtonElement) => { chooseTriggers.set(rowKey(row), el); }}
                    type="button"
                    variant="secondary"
                    aria-label={t(row.state === "active" ? "app.links.changeNamed" : "app.links.chooseNamed", { name: accessibleName(row, false, index()) })}
                    busy={loading() && editing() === rowKey(row)}
                    disabled={busy() || (loading() && editing() !== rowKey(row))}
                    onClick={() => void startChoosing(row)}
                  >
                    {t(row.state === "active" ? "app.links.change" : "app.links.choose")}
                  </Button>
                </Show>
                <Show when={row.state === "active" || row.state === "pending_approval"}>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={t("app.links.revokeNamed", { name: accessibleName(row, rowProps.incoming, index()) })}
                    busy={busyActionKey() === `revoke:${rowKey(row)}`}
                    disabled={busy() && busyActionKey() !== `revoke:${rowKey(row)}`}
                    onClick={() => void revoke(row, rowProps.incoming, index())}
                  >
                    {t("app.links.revoke")}
                  </Button>
                </Show>
              </div>
            </Show>
            <Show when={editing() === rowKey(row)}>
              <div
                class="ap-linked-choice"
                data-testid="app-link-choice"
                ref={(el) => { choiceContainer = el; }}
                onKeyDown={onChoiceKeyDown}
              >
                <Show when={!loading()} fallback={<Spinner size={18} />}>
                  <Show
                    when={!candidateError()}
                    fallback={
                      <>
                        <p class="wa-error" role="alert" data-testid="app-link-candidates-error">{candidateError()}</p>
                        <Button type="button" variant="secondary" disabled={busy()} onClick={() => void startChoosing(row)}>
                          {t("common.retry")}
                        </Button>
                      </>
                    }
                  >
                    <Show when={candidates().length > 0} fallback={<p>{t("app.links.noCandidates")}</p>}>
                      <Select aria-label={t("app.links.selectNamed", { name: accessibleName(row, false, index()) })} value={choice()} disabled={busy()} onChange={(event) => setChoice(event.currentTarget.value)}>
                        <option value="" disabled>{t("installStore.interfaces.choose")}</option>
                        <For each={candidates()}>{(candidate) => <option value={candidate.interfaceId}>{candidate.providerCapsuleName} · {candidate.interfaceName}</option>}</For>
                      </Select>
                      <Button
                        type="button"
                        variant="primary"
                        busy={busyActionKey() === `save:${rowKey(row)}`}
                        disabled={!choice() || (busy() && busyActionKey() !== `save:${rowKey(row)}`)}
                        onClick={() => void save(row, index())}
                      >
                        {t("app.links.save")}
                      </Button>
                    </Show>
                  </Show>
                </Show>
                <Button type="button" variant="ghost" disabled={busy()} onClick={() => cancelChoosing({ restoreFocus: true })}>{t("common.cancel")}</Button>
              </div>
            </Show>
          </li>
        )}</For>
      </ul>
    );
  };
  return (
    <AppSection id="links" title={t("app.links.title")} testId="app-linked">
      <Show
        when={!props.app.incomplete?.includes("links")}
        fallback={
          <div class="ap-row-actions" data-testid="app-links-load-error">
            <p class="wa-error" role="alert">{t("app.links.unreadable")}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              busy={retryingLinks()}
              onClick={() => void retryLinks()}
            >
              {t("common.retry")}
            </Button>
          </div>
        }
      >
        <Show when={usesLinks().length + usedByLinks().length > 0} fallback={<p class="ap-detail">{t("app.links.empty")}</p>}>
          <Show when={usesLinks().length > 0}><h3>{t("app.links.uses")}</h3><LinkRows values={usesLinks} incoming={false} /></Show>
          <Show when={usedByLinks().length > 0}><h3>{t("app.links.usedBy")}</h3><LinkRows values={usedByLinks} incoming={true} /></Show>
        </Show>
        <Show when={props.app.links.offerUnavailable}><p class="ap-detail" data-testid="app-links-offer-unavailable">{t("app.links.offerUnavailable")}</p></Show>
      </Show>
      <Show when={error()}>{(message) => <p class="wa-error" role="alert">{message()}</p>}</Show>
    </AppSection>
  );
}
