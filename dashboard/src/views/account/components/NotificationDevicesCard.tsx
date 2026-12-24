/**
 * アカウント > 通知を受け取る端末. The phones (Takosumi Mobile) registered to
 * receive this instance's own notifications: approval waits, failed Runs and
 * the like. Each can be removed; one whose last send failed is marked so the
 * owner knows to open the app again or remove it.
 */
import "../../../styles/account-subpages.css";
import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { TakosumiAccountsNotificationPusher } from "@takosjp/takosumi-accounts-contract";
import {
  Badge,
  Button,
  Skeleton,
  Toast,
} from "../../../components/ui/index.ts";
import RelativeTime from "./RelativeTime.tsx";
import { fetchFailedMessage, friendlyError } from "../../../lib/error-copy-core.ts";
import { isImeComposing } from "../../../lib/ime.ts";
import { settledOrUndefined } from "../../../lib/resource-read.ts";
import { formatDate, type MessageKey, t } from "../../../i18n/index.ts";
import { ApiError } from "../lib/http.ts";
import { currentSessionCheck } from "../lib/session.ts";
import {
  deleteNotificationPusher,
  listNotificationPushers,
  notificationPusherHealth,
} from "../lib/notification-pushers.ts";

export default function NotificationDevicesCard() {
  const requests = new AbortController();
  onCleanup(() => requests.abort());
  const [list, { refetch }] = createResource(async () => {
    const sessionIsCurrent = currentSessionCheck();
    const result = await listNotificationPushers({ signal: requests.signal });
    if (requests.signal.aborted || !sessionIsCurrent()) {
      throw new ApiError(0, "session_changed", "Session changed while loading notification devices.");
    }
    return result;
  });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [confirming, setConfirming] = createSignal<string>();
  let listSectionRef: HTMLElement | undefined;
  let listHeadingRef: HTMLHeadingElement | undefined;

  const remove = async (pusherId: string) => {
    if (busy() || requests.signal.aborted) return;
    const sessionIsCurrent = currentSessionCheck();
    const removedIndex = rows().findIndex((row) => row.id === pusherId);
    setBusy(true);
    setError(undefined);
    try {
      await deleteNotificationPusher(pusherId, { signal: requests.signal });
      if (requests.signal.aborted || !sessionIsCurrent()) return;
      setConfirming(undefined);
      await refetch();
      if (requests.signal.aborted || !sessionIsCurrent()) return;
      requestAnimationFrame(() => {
        if (requests.signal.aborted || !sessionIsCurrent() || !listSectionRef?.isConnected) return;
        const triggers = listSectionRef.querySelectorAll<HTMLElement>(
          ".acct-row-actions button",
        );
        const nextTrigger =
          triggers.length > 0
            ? triggers[Math.min(Math.max(removedIndex, 0), triggers.length - 1)]
            : undefined;
        (nextTrigger ?? document.getElementById("main"))?.focus();
      });
    } catch (cause) {
      if (!requests.signal.aborted && sessionIsCurrent()) {
        setError(friendlyError(cause, t).message);
      }
    } finally {
      setBusy(false);
    }
  };

  const rows = (): readonly TakosumiAccountsNotificationPusher[] =>
    settledOrUndefined(list)?.pushers ?? [];
  const unavailable = (): MessageKey | undefined => {
    switch (settledOrUndefined(list)?.web_push_unavailable_reason) {
      case "secret_not_configured":
        return "account.devices.unavailable.secret";
      case "relay_not_configured":
        return "account.devices.unavailable.relay";
      case "issuer_not_https":
        return "account.devices.unavailable.issuer";
      default:
        return undefined;
    }
  };

  const retryDevicesList = (button: HTMLButtonElement) => {
    if (list.loading || requests.signal.aborted) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetch()).finally(() => {
      if (!hadFocus || requests.signal.aborted || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (requests.signal.aborted || button.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target =
          (listHeadingRef?.isConnected ? listHeadingRef : undefined) ??
          (listSectionRef?.isConnected ? listSectionRef : undefined) ??
          document.getElementById("main");
        target?.focus({ preventScroll: true });
      });
    });
  };

  return (
    <div class="acct-stack">
      <Show when={unavailable()}>
        {(key) => <p class="tg-settings-note">{t(key())}</p>}
      </Show>
      <Show when={error()}>
        {(message) => (
          <Toast tone="error">
            {t("account.devices.error", { message: message() })}
          </Toast>
        )}
      </Show>

      <section
        ref={listSectionRef}
        tabindex="-1"
        class="acct-list-section"
        aria-label={t("account.devices.listLabel")}
      >
        <h2 ref={listHeadingRef} tabindex="-1" class="acct-list-title">{t("account.devices.listLabel")}</h2>
        <Switch>
          <Match when={list.error}>
            <Toast tone="error">
              <span class="wc-form-actions">
                <span>{fetchFailedMessage(list.error, t)}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  busy={list.loading}
                  onClick={(event) => retryDevicesList(event.currentTarget)}
                >
                  {t("common.retry")}
                </Button>
              </span>
            </Toast>
          </Match>
          <Match when={list.state === "pending" || (list.loading && !settledOrUndefined(list))}>
            <Skeleton variant="card" count={1} />
          </Match>
          <Match when={rows().length === 0}>
            <div class="tg-settings-group">
              <p class="tg-settings-row">{t("account.devices.empty")}</p>
            </div>
            <Show when={!unavailable()}>
              <p class="tg-settings-note">{t("account.devices.help")}</p>
            </Show>
          </Match>
          <Match when>
            <ul class="acct-list tg-settings-group">
              <For each={rows()}>
                {(pusher) => {
                  const health = () => notificationPusherHealth(pusher);
                  let removeTriggerRef: HTMLButtonElement | undefined;
                  let cancelRemoveRef: HTMLButtonElement | undefined;
                  const openRemoveConfirm = () => {
                    if (busy()) return;
                    setConfirming(pusher.id);
                    requestAnimationFrame(() => cancelRemoveRef?.focus());
                  };
                  const cancelRemoveConfirm = () => {
                    setConfirming(undefined);
                    requestAnimationFrame(() => removeTriggerRef?.focus());
                  };
                  return (
                    <li class="acct-row" data-pusher-health={health()}>
                      <div class="acct-row-main">
                        <div class="acct-row-title">
                          <strong>{pusher.device_display_name}</strong>
                          <Badge
                            tone={health() === "failing" ? "danger" : health() === "ok" ? "ok" : "muted"}
                          >
                            {t(
                              health() === "failing"
                                ? "account.devices.failing"
                                : health() === "ok"
                                  ? "account.devices.working"
                                  : "account.devices.unused",
                            )}
                          </Badge>
                        </div>
                        <div class="acct-row-meta">
                          <span>{t("account.devices.added", { date: formatDate(pusher.created_at) })}</span>
                          <Show when={pusher.last_success_at}>
                            {(at) => (
                              <span>
                                {t("account.devices.lastDelivered")} <RelativeTime iso={at()} />
                              </span>
                            )}
                          </Show>
                          <Show when={pusher.failing && pusher.last_failure_at}>
                            {(at) => (
                              <span>
                                {t("account.devices.lastFailed")} <RelativeTime iso={at()} />
                              </span>
                            )}
                          </Show>
                        </div>
                        <Show when={pusher.failing}>
                          <p class="acct-help">{t("account.devices.failingHelp")}</p>
                        </Show>
                      </div>
                      <div class="acct-row-actions">
                        <Show
                          when={confirming() === pusher.id}
                          fallback={
                            <Button
                              ref={removeTriggerRef}
                              variant="ghost"
                              size="sm"
                              aria-label={`${t("account.devices.remove")}: ${pusher.device_display_name}`}
                              disabled={busy()}
                              onClick={openRemoveConfirm}
                            >
                              {t("account.devices.remove")}
                            </Button>
                          }
                        >
                          <div
                            class="acct-confirm"
                            role="group"
                            aria-label={`${t("account.devices.remove")}: ${pusher.device_display_name}`}
                            onKeyDown={(event) => {
                              if (
                                event.key === "Escape" &&
                                !isImeComposing(event) &&
                                !busy()
                              ) {
                                event.preventDefault();
                                event.stopPropagation();
                                cancelRemoveConfirm();
                              }
                            }}
                          >
                            <span>{t("account.devices.removeConsequence")}</span>
                            <Button
                              variant="danger"
                              size="sm"
                              aria-label={`${t("account.devices.removeConfirm")}: ${pusher.device_display_name}`}
                              busy={busy()}
                              onClick={() => void remove(pusher.id)}
                            >
                              {t("account.devices.removeConfirm")}
                            </Button>
                            <Button
                              ref={cancelRemoveRef}
                              variant="ghost"
                              size="sm"
                              disabled={busy()}
                              onClick={cancelRemoveConfirm}
                            >
                              {t("common.cancel")}
                            </Button>
                          </div>
                        </Show>
                      </div>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Match>
        </Switch>
      </section>
    </div>
  );
}
