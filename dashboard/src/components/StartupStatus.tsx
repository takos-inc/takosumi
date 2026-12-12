import { createSignal, type JSX, onCleanup, onMount, Show } from "solid-js";
import { render } from "solid-js/web";
import { t } from "../i18n/index.ts";

const SLOW_START_MS = 10_000;
let firstScreenDeadline: number | undefined;

// This fallback only replaces a loading indicator, never a view with edits.
// A pending import need not reject. Let the visitor choose whether to reload
// without interrupting a download that can still complete on its own.
export function StartupStatus(props: { children: JSX.Element }) {
  const [slow, setSlow] = createSignal(false);
  onMount(() => {
    const remaining = firstScreenDeadline === undefined ? SLOW_START_MS : firstScreenDeadline - performance.now();
    if (remaining <= 0) {
      setSlow(true);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), remaining);
    onCleanup(() => window.clearTimeout(timer));
  });
  return (
    <Show when={slow()} fallback={props.children}>
      <RecoveryAction />
    </Show>
  );
}

function RecoveryAction(props: { failed?: boolean }) {
  const [offline, setOffline] = createSignal(navigator.onLine === false);
  const [reloading, setReloading] = createSignal(false);
  const update = () => setOffline(navigator.onLine === false);
  window.addEventListener("offline", update);
  window.addEventListener("online", update);
  onCleanup(() => {
    window.removeEventListener("offline", update);
    window.removeEventListener("online", update);
  });
  return (
    <>
      <p role="status">{t(offline() ? "common.startupOffline" : props.failed ? "common.startupRetry" : "common.startupSlow")}</p>
      <button
        class={props.failed ? "tg-btn tg-btn-primary" : "tg-btn tg-btn-secondary"}
        type="button"
        disabled={offline() || reloading()}
        onClick={() => {
          if (navigator.onLine === false || reloading()) return;
          setReloading(true);
          window.location.reload();
        }}
      >
        {t("errorBoundary.reload")}
      </button>
    </>
  );
}

// Both language downloads failed. Only the entry's own copy is available.
export function StartupFailure() {
  return (
    <main class="auth-page startup-recovery">
      <h1>{t("common.startupFailed")}</h1>
      <RecoveryAction failed />
    </main>
  );
}

// The first paint, dictionary, session and first lazy route share a single
// waiting period. Later route transitions keep their existing screen.
export function retainBootStatus(boot: HTMLElement, root: HTMLElement, canReload: boolean): void {
  const status = boot.querySelector('[role="status"]');
  if (status) status.textContent = t("common.loading");
  let dispose: (() => void) | undefined;
  if (canReload && status) {
    firstScreenDeadline = performance.now() + SLOW_START_MS;
    boot.replaceChildren();
    dispose = render(() => <StartupStatus>{status}</StartupStatus>, boot);
  }
  const observer = new MutationObserver(() => {
    if (!root.firstElementChild) return;
    firstScreenDeadline = undefined;
    observer.disconnect();
    dispose?.();
    boot.remove();
  });
  observer.observe(root, { childList: true });
}
