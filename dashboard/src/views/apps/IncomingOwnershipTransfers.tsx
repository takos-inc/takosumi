import { createEffect, createResource, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { Button, Toast } from "../../components/ui/index.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { acceptAppOwnershipTransfer, listIncomingOwnershipTransfers } from "../../lib/control-api-apps-transfers.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../account/lib/session.ts";

/** Recipients can discover and accept a transfer without already being a member. */
export default function IncomingOwnershipTransfers(props: {
  readonly id: string;
  readonly onPending: (pending: boolean) => void;
  readonly onChanged: () => Promise<unknown>;
  readonly appNames?: ReadonlyMap<string, string>;
}) {
  const controller = new AbortController();
  const sessionIsCurrent = currentSessionCheck();
  const isCurrent = () => !controller.signal.aborted && sessionIsCurrent();
  const owner = { signal: controller.signal, isCurrent };
  onCleanup(() => controller.abort());
  const [transfers, { refetch }] = createResource(() => listIncomingOwnershipTransfers(owner));
  // Solid's latest accessor can suspend until the first response. Ownership
  // notices should never hold back the app list.
  const incoming = () => {
    const state = transfers.state;
    return state === "ready" || state === "refreshing"
      ? untrack(() => transfers.latest)
      : undefined;
  };
  createEffect(() => props.onPending((incoming()?.length ?? 0) > 0));
  const [busyTransferId, setBusyTransferId] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [accepted, setAccepted] = createSignal<{ readonly capsuleId: string; readonly name: string }>();
  let sectionRef: HTMLElement | undefined;
  const { confirm } = useConfirmDialog();
  return <>
    <Show when={transfers.error}>
      <Toast tone="error">
        {friendlyError(transfers.error, t).message}
        <Button variant="secondary" type="button" busy={transfers.loading} onClick={() => { setError(undefined); void refetch(); }}>{t("common.retry")}</Button>
      </Toast>
    </Show>
    <Show when={error()}>
      {(message) => (
        <Toast tone="error" onDismiss={() => setError(undefined)}>
          {message()}
        </Toast>
      )}
    </Show>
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
    <Show when={(incoming()?.length ?? 0) > 0}>
      <section ref={sectionRef} id={props.id} class="av-incoming-transfers" tabindex="-1" aria-label={t("app.sharing.incomingApp")}>
        <h2>{t("app.sharing.incomingApp")}</h2>
        <For each={incoming()}>{(transfer) => {
          const appName = () => props.appNames?.get(transfer.capsuleId) ?? transfer.capsuleId;
          const isRowBusy = () => busyTransferId() === transfer.transferId;
          const isOtherBusy = () => busyTransferId() !== undefined && busyTransferId() !== transfer.transferId;
          return <div class="av-transfer-row tg-card">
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
                if (!await confirm({ title: t("app.sharing.acceptTransfer"), message: `${resolvedName}: ${t("app.sharing.acceptConfirm")}`,
                  confirmText: t("app.sharing.acceptTransfer"), cancelText: t("common.cancel"), danger: true, signal: owner.signal }) || !isCurrent()) return;
                setBusyTransferId(transfer.transferId);
                setError(undefined);
                setAccepted(undefined);
                let acceptedSuccess = false;
                try {
                  await acceptAppOwnershipTransfer(transfer.transferId, owner);
                  if (!isCurrent()) return;
                  await refetch();
                  if (isCurrent()) await props.onChanged();
                  if (isCurrent()) {
                    setAccepted({
                      capsuleId: transfer.capsuleId,
                      name: props.appNames?.get(transfer.capsuleId) ?? resolvedName,
                    });
                    acceptedSuccess = true;
                  }
                } catch (cause) {
                  if (isCurrent()) setError(friendlyError(cause, t).message);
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
          </div>;
        }}</For>
      </section>
    </Show>
  </>;
}
