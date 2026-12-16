/**
 * Interactive incoming ownership transfer list and accept/confirm UI.
 * Loaded lazily from `IncomingOwnershipTransfers.tsx` only when the account
 * actually has pending incoming transfers so cold Home (`/`) stays lean.
 */
import "./IncomingOwnershipTransfersList.css";
import { createSignal, For, Show } from "solid-js";
import { Button, Toast } from "../../components/ui/index.ts";
import { appPageHref } from "../../lib/app-url.ts";
import {
  acceptAppOwnershipTransfer,
  type AppOwnershipTransfer,
} from "../../lib/control-api-apps-transfers.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { t } from "../../i18n/index.ts";

export interface IncomingOwnershipTransfersListProps {
  readonly id: string;
  readonly incoming: readonly AppOwnershipTransfer[];
  readonly appNames?: ReadonlyMap<string, string>;
  readonly owner: {
    readonly signal: AbortSignal;
    readonly isCurrent: () => boolean;
  };
  readonly onError: (message: string | undefined) => void;
  readonly onRefetch: () => unknown;
  readonly onChanged: () => Promise<unknown>;
}

export default function IncomingOwnershipTransfersList(
  props: IncomingOwnershipTransfersListProps,
) {
  const [busyTransferId, setBusyTransferId] = createSignal<string>();
  const [accepted, setAccepted] = createSignal<{ readonly capsuleId: string; readonly name: string }>();
  let sectionRef: HTMLElement | undefined;
  const { confirm } = useConfirmDialog();
  const isCurrent = () => props.owner.isCurrent();

  return (
    <>
      <Show when={accepted()}>
        {(transfer) => (
          <div class="av-home-toast" data-testid="incoming-transfer-accepted-toast">
            <Toast tone="success" onDismiss={() => setAccepted(undefined)}>
              <span>{`${t("app.sharing.incomingApp")}: ${transfer().name}`}</span>
              <Button variant="secondary" size="sm" href={appPageHref(transfer().capsuleId)}>
                {t("apps.manage")}
              </Button>
            </Toast>
          </div>
        )}
      </Show>
      <Show when={props.incoming.length > 0}>
        <section ref={sectionRef} id={props.id} class="av-incoming-transfers" tabindex="-1" aria-label={t("app.sharing.incomingApp")}>
          <h2>{t("app.sharing.incomingApp")}</h2>
          <For each={props.incoming}>{(transfer) => {
            const appName = () => props.appNames?.get(transfer.capsuleId) ?? transfer.capsuleId;
            const isRowBusy = () => busyTransferId() === transfer.transferId;
            const isOtherBusy = () => busyTransferId() !== undefined && busyTransferId() !== transfer.transferId;
            return (
              <div class="av-transfer-row tg-card">
                <div class="av-transfer-main">
                  <p class="av-transfer-title">{appName()}</p>
                  <p class="av-transfer-copy">{t("app.sharing.incoming")}</p>
                </div>
                <div class="av-transfer-actions">
                  <Button variant="secondary" type="button" busy={isRowBusy()} disabled={isOtherBusy()} onClick={async (event) => {
                    if (busyTransferId() !== undefined || !isCurrent()) return;
                    const clickedButton = event.currentTarget;
                    const acceptButtons = [...(sectionRef?.querySelectorAll<HTMLButtonElement>(".av-transfer-actions button") ?? [])];
                    const clickedIndex = acceptButtons.indexOf(clickedButton);
                    const resolvedName = appName();
                    if (!await confirm({
                      title: t("app.sharing.acceptTransfer"),
                      message: `${resolvedName}: ${t("app.sharing.acceptConfirm")}`,
                      confirmText: t("app.sharing.acceptTransfer"),
                      cancelText: t("common.cancel"),
                      danger: true,
                      signal: props.owner.signal,
                    }) || !isCurrent()) return;
                    setBusyTransferId(transfer.transferId);
                    props.onError(undefined);
                    setAccepted(undefined);
                    let acceptedSuccess = false;
                    try {
                      await acceptAppOwnershipTransfer(transfer.transferId, props.owner);
                      if (!isCurrent()) return;
                      await props.onRefetch();
                      if (isCurrent()) await props.onChanged();
                      if (isCurrent()) {
                        setAccepted({
                          capsuleId: transfer.capsuleId,
                          name: props.appNames?.get(transfer.capsuleId) ?? resolvedName,
                        });
                        acceptedSuccess = true;
                      }
                    } catch (cause) {
                      if (isCurrent()) props.onError(friendlyError(cause, t).message);
                    } finally {
                      if (isCurrent()) setBusyTransferId(undefined);
                    }
                    if (acceptedSuccess && isCurrent()) {
                      queueMicrotask(() => {
                        if (!isCurrent() || clickedButton.isConnected) return;
                        const active = document.activeElement;
                        if (active && active !== document.body && active !== document.documentElement) return;
                        const remaining = [...(sectionRef?.querySelectorAll<HTMLButtonElement>(".av-transfer-actions button") ?? [])]
                          .filter((btn) => btn.isConnected && btn !== clickedButton);
                        const nextButton = clickedIndex >= 0
                          ? remaining[Math.min(clickedIndex, remaining.length - 1)]
                          : remaining[0];
                        const homeHeading = document.querySelector<HTMLElement>('[data-testid="home-apps"] h1');
                        const target = nextButton ?? homeHeading;
                        if (!target?.isConnected) return;
                        if (target === homeHeading && !target.hasAttribute("tabindex")) {
                          target.setAttribute("tabindex", "-1");
                        }
                        target.focus({ preventScroll: true });
                      });
                    }
                  }}>{t("app.sharing.acceptTransfer")}</Button>
                </div>
              </div>
            );
          }}</For>
        </section>
      </Show>
    </>
  );
}
