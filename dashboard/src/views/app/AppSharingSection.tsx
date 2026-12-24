import "./app-page-panes.css";
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { Button, Checkbox, FormField, Input, Select, Spinner, Toast } from "../../components/ui/index.ts";
import { isSettled, settledValue } from "../../lib/app-page.ts";
import { resetAppOwnershipCache, type AppRole } from "../../lib/control-api-core.ts";
import {
  acceptAppOwnershipTransfer, cancelAppOwnershipTransfer,
  getAppMembers, inviteAppMember, removeAppMember, transferAppOwnership,
  listAppOwnershipTransfers, listIncomingOwnershipTransfers,
  type AppMembers, type AppOwnershipTransfer,
} from "../../lib/control-api-apps.ts";
import { clearDashboardBootstrapCache } from "../../lib/dashboard-bootstrap.ts";
import { refreshNotificationFeed } from "../../lib/notifications.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { locale, t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { AppSection } from "./app-ui.tsx";

type SharingRequestScope = {
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
};
type SharingActionScope = SharingRequestScope & {
  readonly ownsPage: () => boolean;
};
type SharingBusyAction =
  | "invite"
  | `remove:${string}`
  | `accept:${string}`
  | `cancel:${string}`
  | "transfer"
  | "leave";

export default function AppSharingSection(props: {
  readonly capsuleId: string;
  readonly routeIsCurrent?: () => boolean;
  readonly role: AppRole | undefined;
  readonly roleLoading?: boolean;
  readonly onInitialSettled?: () => void;
  readonly accountId: string | undefined;
  readonly connectionNames: readonly string[] | undefined;
  readonly connectionsLoading?: boolean;
  readonly connectionsFailed?: boolean;
  readonly onRetryConnections?: () => void;
  readonly onChanged: () => Promise<unknown>;
  readonly onAvailability?: (available: boolean) => void;
}) {
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const [sharing, { refetch }] = createResource<AppMembers | undefined, string, SharingRequestScope>(
    () => props.capsuleId,
    (id, { refetching }) => getAppMembers(id, typeof refetching === "object" ? refetching : { signal: lifetime.signal }),
  );
  const owner = () => props.role === "owner";
  const [transfers, { refetch: refetchTransfers }] = createResource<
    readonly AppOwnershipTransfer[] | undefined,
    string,
    SharingRequestScope
  >(
    () => props.role ? JSON.stringify([props.capsuleId, owner()]) : null,
    async (key, { refetching }) => {
      const [capsuleId, isOwner] = JSON.parse(key) as [string, boolean];
      const requestScope = typeof refetching === "object" ? refetching : undefined;
      const signal = requestScope?.signal ?? lifetime.signal;
      return isOwner ? await listAppOwnershipTransfers(capsuleId, signal, requestScope)
        : (await listIncomingOwnershipTransfers(requestScope ?? { signal }))?.filter((transfer) => transfer.capsuleId === capsuleId);
    },
  );
  const [email, setEmail] = createSignal("");
  const [consent, setConsent] = createSignal(false);
  const [recipient, setRecipient] = createSignal("");
  const [busyAction, setBusyAction] = createSignal<SharingBusyAction>();
  const [error, setError] = createSignal<string>();
  const [notice, setNotice] = createSignal<string>();
  const members = () => (sharing.error ? undefined : settledValue(sharing));
  const transfersValue = () => (transfers.error ? undefined : settledValue(transfers));
  const pendingTransfers = () => transfersValue() ?? [];
  const activeMembers = createMemo(() =>
    (members()?.members ?? []).filter((member) => member.status === "active"),
  );
  createEffect(() => {
    const selected = recipient();
    if (selected && !activeMembers().some((member) => member.accountId === selected)) {
      setRecipient("");
    }
  });
  createEffect(() => {
    if (!sharing.loading) props.onAvailability?.(Boolean(sharing.error || members()));
  });
  let initialSettled = false;
  createEffect(() => {
    if (initialSettled || !props.onInitialSettled || props.roleLoading) return;
    const membersDone =
      !sharing.loading && (sharing.state === "ready" || sharing.state === "errored");
    if (!membersDone) return;
    const membersLoaded = Boolean(members());
    const connectionsDone =
      !membersLoaded ||
      !owner() ||
      props.connectionNames !== undefined ||
      Boolean(props.connectionsFailed);
    const transfersDone =
      !membersLoaded ||
      !props.role ||
      (!transfers.loading && (transfers.state === "ready" || transfers.state === "errored"));
    if (connectionsDone && transfersDone) {
      initialSettled = true;
      props.onInitialSettled();
    }
  });
  const connectionSummary = () => props.connectionNames?.join(locale() === "ja" ? "、" : ", ");
  const names = () => connectionSummary() || t("app.sharing.noConnections");
  createEffect(() => { void connectionSummary(); setConsent(false); });
  const confirmChange = async (scope: SharingActionScope, title: string, message: string) =>
    await confirm({ signal: scope.signal, title, message, confirmText: title, cancelText: t("common.cancel"), danger: true }) &&
    scope.isCurrent();
  const restoreFocusIfLost = (resolveTarget: () => HTMLElement | null) => {
    queueMicrotask(() => {
      if (lifetime.signal.aborted || typeof document === "undefined") return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      (resolveTarget() ?? document.getElementById("sharing-title"))?.focus({ preventScroll: true });
    });
  };
  let connectionsRetryFocused = false;
  createEffect(() => {
    const ready = props.connectionNames !== undefined;
    const failed = Boolean(props.connectionsFailed);
    const loading = Boolean(props.connectionsLoading);
    if (!connectionsRetryFocused || loading) return;
    if (ready || failed) {
      connectionsRetryFocused = false;
      restoreFocusIfLost(() =>
        ready
          ? document.querySelector<HTMLElement>('#sharing input[name="sharing-consent"]')
          : document.querySelector<HTMLElement>(
              '[data-testid="app-sharing-connections-error"] button:not([disabled])',
            ),
      );
    }
  });
  const retrySharing = (button: HTMLButtonElement) => {
    if (sharing.loading || lifetime.signal.aborted) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetch()).finally(() => {
      if (!hadFocus || lifetime.signal.aborted) return;
      restoreFocusIfLost(() => (button.isConnected ? button : document.getElementById("sharing-title")));
    });
  };
  const retryTransfers = (button: HTMLButtonElement) => {
    if (transfers.loading || lifetime.signal.aborted) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetchTransfers()).finally(() => {
      if (!hadFocus || lifetime.signal.aborted) return;
      restoreFocusIfLost(() =>
        button.isConnected
          ? button
          : document.querySelector<HTMLElement>(
              '#sharing select[name="transfer-recipient"], #sharing [data-sharing-cancel-transfer]',
            ),
      );
    });
  };
  const action = async (
    key: SharingBusyAction,
    run: (scope: SharingActionScope) => Promise<void | false>,
    confirmation?: { readonly title: string; readonly message: string },
  ): Promise<boolean> => {
    if (busyAction() !== undefined || lifetime.signal.aborted) return false;
    const { capsuleId, accountId, role } = props;
    const sessionIsCurrent = currentSessionCheck();
    const ownsPage = () => !lifetime.signal.aborted && sessionIsCurrent() &&
      props.capsuleId === capsuleId && props.accountId === accountId &&
      (props.routeIsCurrent?.() ?? true);
    const isCurrent = () => ownsPage() && props.role === role;
    if (!isCurrent()) return false;
    const scope: SharingActionScope = { signal: lifetime.signal, isCurrent, ownsPage };
    // Run confirm BEFORE marking busy so openModalDialog captures the focused
    // trigger button and restores focus cleanly on Cancel or Escape.
    if (confirmation) {
      if (!await confirmChange(scope, confirmation.title, confirmation.message)) return false;
      if (busyAction() !== undefined || lifetime.signal.aborted) return false;
    }
    setBusyAction(key); setError(undefined); setNotice(undefined);
    let succeeded = false;
    try {
      if (await run(scope) !== false && ownsPage()) {
        setNotice(t("app.sharing.saved"));
        succeeded = true;
      }
    } catch (cause) {
      if (isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (!lifetime.signal.aborted) setBusyAction(undefined);
    }
    return succeeded;
  };
  const guardImeSubmit = (event: KeyboardEvent) => {
    if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
  };
  const isSiblingBusy = (key: SharingBusyAction) =>
    busyAction() !== undefined && busyAction() !== key;
  return (
    <AppSection id="sharing" title={t("app.sharing.title")} testId="app-sharing">
        <Show when={sharing.loading && !members() && !sharing.error}>
          <span role="status"><Spinner size={18} decorative /> {t("common.loading")}</span>
        </Show>
        <Show when={sharing.error}>
          <Toast tone="error">
            {friendlyError(sharing.error, t).message}
            <Button type="button" variant="secondary" busy={sharing.loading} onClick={(event) => retrySharing(event.currentTarget)}>{t("common.retry")}</Button>
          </Toast>
        </Show>
        <Show when={!sharing.loading && !sharing.error && !members()}>
          <p class="ap-muted">{t("app.manage.sectionUnavailable")}</p>
        </Show>
        <Show when={members()}>{(group) => <>
          <p>{t("app.sharing.owner")}: {group().owner.displayName}</p>
          <Show when={group().members.length > 0}>
            <ul class="ap-sharing-members">
              <For each={group().members}>{(member) => {
                const removeKey = (): SharingBusyAction => `remove:${member.accountId}`;
                return (
                  <li>
                    <span>{member.displayName}<Show when={owner() && member.email}> ({member.email})</Show></span>
                    <Show when={owner()}><Button type="button" variant="secondary" size="sm"
                      data-sharing-remove={member.accountId}
                      busy={busyAction() === removeKey()}
                      disabled={isSiblingBusy(removeKey())}
                      aria-label={t("app.sharing.removeAria", { name: `${member.displayName} (${member.email ?? member.accountId})` })}
                      onClick={() => {
                        if (!owner()) return;
                        const currentIndex = (members()?.members ?? []).findIndex((m) => m.accountId === member.accountId);
                        void action(
                          removeKey(),
                          async (scope) => {
                            if (!owner()) return false;
                            await removeAppMember(props.capsuleId, member.accountId, scope);
                            if (scope.isCurrent()) await refetch(scope);
                          },
                          {
                            title: t("app.sharing.remove"),
                            message: t("app.sharing.removeConfirm", { name: member.displayName }),
                          },
                        ).then((removed) => {
                          if (!removed) return;
                          restoreFocusIfLost(() => {
                            const remaining = document.querySelectorAll<HTMLElement>("#sharing [data-sharing-remove]");
                            if (remaining.length === 0) return null;
                            return remaining[Math.min(Math.max(0, currentIndex), remaining.length - 1)] ?? null;
                          });
                        });
                      }}>{t("app.sharing.remove")}</Button></Show>
                  </li>
                );
              }}</For>
            </ul>
          </Show>
          <Show when={owner()}>
            <form class="ap-sharing-form" onKeyDown={guardImeSubmit} onSubmit={(event) => {
              event.preventDefault();
              if (!consent() || !email().trim() || !owner() || props.connectionNames === undefined) return;
              void action("invite", async (scope) => {
                await inviteAppMember(props.capsuleId, email().trim(), "connections_and_code", scope);
                if (!scope.isCurrent()) return false;
                setEmail(""); setConsent(false);
                await refetch(scope);
              });
            }}>
              <FormField label={t("app.sharing.email")}><Input type="email" name="sharing-email" required value={email()} onInput={(event) => { setEmail(event.currentTarget.value); setConsent(false); }} /></FormField>
              <Show
                when={props.connectionNames !== undefined}
                fallback={
                  <Show
                    when={props.connectionsFailed}
                    fallback={
                      <span class="ap-muted" role="status" data-testid="app-sharing-connections-loading">
                        <Spinner size={16} decorative /> {t("common.loading")}
                      </span>
                    }
                  >
                    <div data-testid="app-sharing-connections-error">
                      <Toast tone="error">
                        {t("conn.list.error")}
                        <Show when={props.onRetryConnections}>
                          {(retry) => (
                            <Button
                              type="button" variant="secondary" onClick={() => retry()()} busy={props.connectionsLoading}
                              onFocus={() => { connectionsRetryFocused = true; }}
                              onBlur={(event) => {
                                if (event.relatedTarget) connectionsRetryFocused = false;
                              }}
                            >
                              {t("common.retry")}
                            </Button>
                          )}
                        </Show>
                      </Toast>
                    </div>
                  </Show>
                }
              >
                <Checkbox name="sharing-consent" checked={consent()} onChange={(event) => setConsent(event.currentTarget.checked)} label={t("app.sharing.consent", { names: names() })} />
              </Show>
              <Button
                type="submit"
                variant="primary"
                busy={busyAction() === "invite"}
                disabled={!consent() || !email().trim() || props.connectionNames === undefined || isSiblingBusy("invite")}
              >{t("app.sharing.invite")}</Button>
            </form>
          </Show>
          <Show when={transfers.error}>
            <Toast tone="error">
              {friendlyError(transfers.error, t).message}
              <Button type="button" variant="secondary" busy={transfers.loading} onClick={(event) => retryTransfers(event.currentTarget)}>{t("common.retry")}</Button>
            </Toast>
          </Show>
          <Show when={!transfers.error && !transfers.loading && isSettled(transfers) && transfersValue() === undefined}>
            <p class="muted">{t("app.sharing.transfersUnavailable")}</p>
          </Show>
          <For each={pendingTransfers()}>{(transfer) => {
            const acceptKey = (): SharingBusyAction => `accept:${transfer.transferId}`;
            const cancelKey = (): SharingBusyAction => `cancel:${transfer.transferId}`;
            return (
              <div role="status">
                <p>{t(owner() ? "app.sharing.pending" : "app.sharing.incoming")}</p>
                <Show when={owner()} fallback={
                  <Button
                    type="button"
                    variant="secondary"
                    busy={busyAction() === acceptKey()}
                    disabled={isSiblingBusy(acceptKey())}
                    onClick={() => void action(
                      acceptKey(),
                      async (scope) => {
                        await acceptAppOwnershipTransfer(transfer.transferId, scope); resetAppOwnershipCache();
                        if (!scope.isCurrent()) return false;
                        const readScope = { signal: scope.signal, isCurrent: scope.ownsPage };
                        try {
                          await props.onChanged();
                          if (readScope.isCurrent()) await refetch(readScope);
                          if (readScope.isCurrent()) await refetchTransfers(readScope);
                        } catch (cause) {
                          if (readScope.isCurrent()) setError(friendlyError(cause, t).message);
                          return false;
                        }
                      },
                      {
                        title: t("app.sharing.acceptTransfer"),
                        message: t("app.sharing.acceptConfirm"),
                      },
                    ).then((accepted) => {
                      if (accepted) restoreFocusIfLost(() => null);
                    })}
                  >{t("app.sharing.acceptTransfer")}</Button>
                }>
                  <Button
                    type="button"
                    variant="secondary"
                    data-sharing-cancel-transfer={transfer.transferId}
                    busy={busyAction() === cancelKey()}
                    disabled={isSiblingBusy(cancelKey())}
                    onClick={() => void action(cancelKey(), async (scope) => {
                      if (!owner()) return false;
                      await cancelAppOwnershipTransfer(transfer.transferId, scope);
                      if (scope.isCurrent()) await refetchTransfers(scope);
                    }).then((cancelled) => {
                      if (cancelled) {
                        restoreFocusIfLost(() =>
                          document.querySelector<HTMLElement>('#sharing select[name="transfer-recipient"]'),
                        );
                      }
                    })}
                  >{t("app.sharing.cancelTransfer")}</Button>
                </Show>
              </div>
            );
          }}</For>
          <Show when={owner() && !transfers.error && !transfers.loading && transfersValue() !== undefined && pendingTransfers().length === 0}>
            <form class="ap-sharing-form" onKeyDown={guardImeSubmit} onSubmit={(event) => {
              event.preventDefault();
              const recipientId = recipient();
              if (!owner() || !recipientId || !activeMembers().some((member) => member.accountId === recipientId)) return;
              void action(
                "transfer",
                async (scope) => {
                  await transferAppOwnership(props.capsuleId, recipientId, scope);
                  if (!scope.isCurrent()) return false;
                  setRecipient("");
                  await refetchTransfers(scope);
                },
                {
                  title: t("app.sharing.transfer"),
                  message: t("app.sharing.transferConfirm"),
                },
              ).then((transferred) => {
                if (transferred) {
                  restoreFocusIfLost(() =>
                    document.querySelector<HTMLElement>("#sharing [data-sharing-cancel-transfer]"),
                  );
                }
              });
            }}>
              <FormField label={t("app.sharing.transferRecipient")}><Select name="transfer-recipient" value={recipient()} onChange={(event) => setRecipient(event.currentTarget.value)}>
                <option value="">{t("app.sharing.chooseRecipient")}</option>
                <For each={activeMembers()}>{(member) => <option value={member.accountId}>{member.displayName}</option>}</For>
              </Select></FormField>
              <Button
                type="submit"
                variant="secondary"
                busy={busyAction() === "transfer"}
                disabled={!recipient() || !activeMembers().some((member) => member.accountId === recipient()) || isSiblingBusy("transfer")}
              >{t("app.sharing.transfer")}</Button>
            </form>
          </Show>
          <Show when={props.role === "member"}>
            <Button
              type="button"
              variant="secondary"
              busy={busyAction() === "leave"}
              disabled={!props.accountId || isSiblingBusy("leave")}
              onClick={() => {
                const accountId = props.accountId;
                if (!accountId) return;
                void action(
                  "leave",
                  async (scope) => {
                    await removeAppMember(props.capsuleId, accountId, scope);
                    resetAppOwnershipCache();
                    clearDashboardBootstrapCache();
                    void refreshNotificationFeed({ force: true }).catch(() => {});
                    if (scope.isCurrent()) navigate("/", { replace: true });
                  },
                  {
                    title: t("app.sharing.leave"),
                    message: t("app.sharing.leaveConfirm"),
                  },
                );
              }}
            >{t("app.sharing.leave")}</Button>
          </Show>
        </>}</Show>
        <Show when={error()}>{(message) => <p class="wa-error" role="alert">{message()}</p>}</Show>
        <p role="status" aria-live="polite" class={notice() ? undefined : "sr-only"}>{notice() ?? ""}</p>
    </AppSection>
  );
}
