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

export default function AppSharingSection(props: {
  readonly capsuleId: string;
  readonly routeIsCurrent?: () => boolean;
  readonly role: AppRole | undefined;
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
    (id, { refetching }) => getAppMembers(id, typeof refetching === "object" ? refetching : undefined),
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
      const scope = typeof refetching === "object" ? refetching : undefined;
      return isOwner ? await listAppOwnershipTransfers(capsuleId, scope?.signal, scope)
        : (await listIncomingOwnershipTransfers(scope))?.filter((transfer) => transfer.capsuleId === capsuleId);
    },
  );
  const [email, setEmail] = createSignal("");
  const [consent, setConsent] = createSignal(false);
  const [recipient, setRecipient] = createSignal("");
  const [busy, setBusy] = createSignal(false);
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
  const connectionSummary = () => props.connectionNames?.join(locale() === "ja" ? "、" : ", ");
  const names = () => connectionSummary() || t("app.sharing.noConnections");
  createEffect(() => { void connectionSummary(); setConsent(false); });
  const action = async (run: (scope: SharingActionScope) => Promise<void | false>) => {
    if (busy() || lifetime.signal.aborted) return;
    const { capsuleId, accountId, role } = props;
    const sessionIsCurrent = currentSessionCheck();
    const ownsPage = () => !lifetime.signal.aborted && sessionIsCurrent() &&
      props.capsuleId === capsuleId && props.accountId === accountId &&
      (props.routeIsCurrent?.() ?? true);
    const isCurrent = () => ownsPage() && props.role === role;
    if (!isCurrent()) return;
    setBusy(true); setError(undefined); setNotice(undefined);
    try { if (await run({ signal: lifetime.signal, isCurrent, ownsPage }) !== false && ownsPage()) setNotice(t("app.sharing.saved")); }
    catch (cause) { if (isCurrent()) setError(friendlyError(cause, t).message); }
    finally { if (!lifetime.signal.aborted) setBusy(false); }
  };
  const confirmChange = async (scope: SharingActionScope, title: string, message: string) =>
    await confirm({ signal: scope.signal, title, message, confirmText: title, cancelText: t("common.cancel"), danger: true }) &&
    scope.isCurrent();
  return (
    <AppSection id="sharing" title={t("app.sharing.title")} testId="app-sharing">
        <Show when={sharing.loading && !members()}>
          <span role="status"><Spinner size={18} decorative /> {t("common.loading")}</span>
        </Show>
        <Show when={sharing.error}>
          <Toast tone="error">{friendlyError(sharing.error, t).message}<Button variant="secondary" onClick={() => void refetch()}>{t("common.retry")}</Button></Toast>
        </Show>
        <Show when={!sharing.loading && !sharing.error && !members()}>
          <p class="ap-muted">{t("app.manage.sectionUnavailable")}</p>
        </Show>
        <Show when={members()}>{(group) => <>
          <p>{t("app.sharing.owner")}: {group().owner.displayName}</p>
          <ul class="ap-sharing-members">
            <For each={group().members}>{(member) => <li>
              <span>{member.displayName}<Show when={owner() && member.email}> ({member.email})</Show></span>
              <Show when={owner()}><Button type="button" variant="secondary" size="sm" disabled={busy()}
                aria-label={t("app.sharing.removeAria", { name: `${member.displayName} (${member.email ?? member.accountId})` })}
                onClick={() => void action(async (scope) => {
                  if (!owner() || !await confirmChange(scope, t("app.sharing.remove"), t("app.sharing.removeConfirm", { name: member.displayName }))) return false;
                  await removeAppMember(props.capsuleId, member.accountId, scope);
                  if (scope.isCurrent()) await refetch(scope);
                })}>{t("app.sharing.remove")}</Button></Show>
            </li>}</For>
          </ul>
          <Show when={owner()}>
            <form class="ap-sharing-form" onSubmit={(event) => { event.preventDefault(); if (!consent() || !email().trim() || !owner() || props.connectionNames === undefined) return; void action(async (scope) => {
              await inviteAppMember(props.capsuleId, email().trim(), "connections_and_code", scope);
              if (!scope.isCurrent()) return false;
              setEmail(""); setConsent(false);
              await refetch(scope);
            }); }}>
              <FormField label={t("app.sharing.email")}><Input type="email" name="sharing-email" required value={email()} onInput={(event) => { setEmail(event.currentTarget.value); setConsent(false); }} /></FormField>
              <Show
                when={props.connectionNames !== undefined}
                fallback={
                  <Show
                    when={props.connectionsFailed && !props.connectionsLoading}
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
                            <Button type="button" variant="secondary" onClick={() => retry()()}>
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
              <Button type="submit" variant="primary" disabled={!consent() || !email().trim() || busy() || props.connectionNames === undefined}>{t("app.sharing.invite")}</Button>
            </form>
          </Show>
          <Show when={transfers.error}>
            <Toast tone="error">{friendlyError(transfers.error, t).message}<Button variant="secondary" onClick={() => void refetchTransfers()}>{t("common.retry")}</Button></Toast>
          </Show>
          <Show when={!transfers.error && !transfers.loading && isSettled(transfers) && transfersValue() === undefined}>
            <p class="muted">{t("app.sharing.transfersUnavailable")}</p>
          </Show>
          <For each={pendingTransfers()}>{(transfer) => <div role="status">
            <p>{t(owner() ? "app.sharing.pending" : "app.sharing.incoming")}</p>
            <Show when={owner()} fallback={
              <Button type="button" variant="secondary" disabled={busy()} onClick={() => void action(async (scope) => {
                if (!await confirmChange(scope, t("app.sharing.acceptTransfer"), t("app.sharing.acceptConfirm"))) return false;
                await acceptAppOwnershipTransfer(transfer.transferId, scope); resetAppOwnershipCache();
                if (!scope.isCurrent()) return false;
                await props.onChanged();
                const readScope = { signal: scope.signal, isCurrent: scope.ownsPage };
                if (readScope.isCurrent()) await refetch(readScope);
                if (readScope.isCurrent()) await refetchTransfers(readScope);
              })}>{t("app.sharing.acceptTransfer")}</Button>
            }>
              <Button type="button" variant="secondary" disabled={busy()} onClick={() => void action(async (scope) => {
                if (!owner()) return false;
                await cancelAppOwnershipTransfer(transfer.transferId, scope);
                if (scope.isCurrent()) await refetchTransfers(scope);
              })}>{t("app.sharing.cancelTransfer")}</Button>
            </Show>
          </div>}</For>
          <Show when={owner() && !transfers.error && !transfers.loading && transfersValue() !== undefined && pendingTransfers().length === 0}>
            <form class="ap-sharing-form" onSubmit={(event) => { event.preventDefault(); const recipientId = recipient(); if (!owner() || !recipientId || !activeMembers().some((member) => member.accountId === recipientId)) return; void action(async (scope) => {
              if (!await confirmChange(scope, t("app.sharing.transfer"), t("app.sharing.transferConfirm"))) return false;
              await transferAppOwnership(props.capsuleId, recipientId, scope);
              if (!scope.isCurrent()) return false;
              setRecipient("");
              await refetchTransfers(scope);
            }); }}>
              <FormField label={t("app.sharing.transferRecipient")}><Select name="transfer-recipient" value={recipient()} onChange={(event) => setRecipient(event.currentTarget.value)}>
                <option value="">{t("app.sharing.chooseRecipient")}</option>
                <For each={activeMembers()}>{(member) => <option value={member.accountId}>{member.displayName}</option>}</For>
              </Select></FormField>
              <Button type="submit" variant="secondary" disabled={!recipient() || !activeMembers().some((member) => member.accountId === recipient()) || busy()}>{t("app.sharing.transfer")}</Button>
            </form>
          </Show>
          <Show when={props.role === "member"}>
            <Button type="button" variant="secondary" disabled={busy() || !props.accountId} onClick={() => void action(async (scope) => {
              const accountId = props.accountId;
              if (!accountId || !await confirmChange(scope, t("app.sharing.leave"), t("app.sharing.leaveConfirm"))) return false;
              await removeAppMember(props.capsuleId, accountId, scope);
              resetAppOwnershipCache();
              clearDashboardBootstrapCache();
              void refreshNotificationFeed({ force: true }).catch(() => {});
              if (scope.isCurrent()) navigate("/", { replace: true });
            })}>{t("app.sharing.leave")}</Button>
          </Show>
        </>}</Show>
        <Show when={error()}>{(message) => <p class="wa-error" role="alert">{message()}</p>}</Show>
        <Show when={notice()}>{(message) => <p role="status">{message()}</p>}</Show>
    </AppSection>
  );
}
