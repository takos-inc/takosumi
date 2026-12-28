/** Inline execution terms for an explicitly retried first install. */
import { createEffect, createSignal, createUniqueId, onCleanup, Show } from "solid-js";
import { Button } from "../ui/index.ts";
import { t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../../views/account/lib/session.ts";
import {
  readInitialRetryOffer, reviewCanBeAccepted,
  type InitialRetryOffer, type InitialRetryScope,
} from "../../lib/initial-retry-offer.ts";

/** If the saved receipt cannot be matched, only a refresh is safe. */
export function RetryTermsUnavailable(props: { readonly refresh: () => unknown }) {
  return (
    <div class="run-retry-offer" role="status" data-testid="retry-terms-unavailable">
      <Show when={reviewCanBeAccepted()} fallback={<p>{t("run.retryReadOnly")}</p>}>
        <p>{t("run.retryPricingFailed")}</p>
        <Button type="button" variant="secondary" onClick={() => void props.refresh()}>
          {t("run.retryPricingRefresh")}
        </Button>
      </Show>
    </div>
  );
}

export default function InitialRetryButton(props: {
  readonly scope: InitialRetryScope;
  readonly busy: boolean;
  readonly blocked: boolean;
  readonly failed: () => boolean;
  readonly trigger?: (element: HTMLButtonElement) => void;
  readonly preload?: () => void;
  readonly submit: (offer: InitialRetryOffer) => Promise<unknown>;
}) {
  const [offer, setOffer] = createSignal<InitialRetryOffer>();
  const [loading, setLoading] = createSignal(false);
  const [revision, refresh] = createSignal(0);
  const [expired, setExpired] = createSignal(false);
  const detailsId = createUniqueId();
  const currentSession = currentSessionCheck();
  let alive = true;
  onCleanup(() => { alive = false; });
  const reread = () => refresh((value) => value + 1);
  createEffect(() => {
    revision();
    const scope = props.scope;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => {
      controller.abort();
      if (timer) clearTimeout(timer);
    });
    setOffer(undefined);
    setExpired(false);
    if (!currentSession() || !reviewCanBeAccepted()) return;
    setLoading(true);
    const owns = () => !controller.signal.aborted && currentSession();
    void readInitialRetryOffer(scope, controller.signal).then((value) => {
      if (!owns()) return;
      setOffer(value);
      if (value.kind === "quote") timer = setTimeout(() => {
        if (owns()) setExpired(true);
      }, Math.max(0, value.validUntil - performance.now()));
    }, () => {
      if (owns()) setOffer(undefined);
    }).finally(() => { if (owns()) setLoading(false); });
  });
  const visible = () => !loading() && !expired() ? offer() : undefined;
  const accept = async () => {
    if (props.blocked || props.busy || loading() || !currentSession() || !reviewCanBeAccepted()) return;
    const value = visible();
    if (!value || (value.kind === "quote" && performance.now() >= value.validUntil)) {
      reread();
      return;
    }
    // The click consumes only this in-memory display. On a lost reply, re-read
    // the same idempotency key to find a committed Plan without a second launch.
    await props.submit(value);
    if (alive && currentSession() && value === offer() && props.failed() && !props.blocked) reread();
  };
  return (
    <div class="run-retry-offer" data-testid="initial-retry-offer">
      <Show when={reviewCanBeAccepted()} fallback={<p role="status">{t("run.retryReadOnly")}</p>}>
        <p id={detailsId} role="status">
          <Show when={visible()?.kind === "quote" && props.scope.partialStateVersionId}>
            {t("run.retrySavedState")}{" "}
          </Show>
          {(() => {
            if (loading()) return t("run.retryPricing");
            const value = visible();
            if (!value) return t(expired() ? "run.retryPricingExpired" : "run.retryPricingFailed");
            if (value.kind === "existing") return t("run.retryAlreadyCreated");
            const destination = value.review.destinationLabel.trim();
            return value.computeProvider === "operator"
              ? t("run.retryTakoserver", { destination: destination === "Takoserver" ? destination : `Takoserver (${destination})` })
              : t("run.retryCustomer", { destination });
          })()}
        </p>
        <Button
          ref={(element: HTMLButtonElement) => props.trigger?.(element)}
          variant={visible() ? "primary" : "secondary"}
          type="button"
          aria-describedby={detailsId}
          disabled={props.blocked || loading()}
          busy={props.busy}
          onPointerEnter={props.preload}
          onFocus={props.preload}
          onTouchStart={props.preload}
          onClick={() => void accept()}
        >
          {t(!visible() ? "run.retryPricingRefresh" : visible()?.kind === "existing" ? "run.retryOpenExisting"
            : visible()?.computeProvider === "operator" ? "run.retryWithCap" : "run.retryAtDestination")}
        </Button>
      </Show>
    </div>
  );
}
