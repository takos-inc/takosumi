import { createUniqueId, Show } from "solid-js";
import { Button } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import type { CustomerPlanOffer, CustomerPlanPreview } from "./customer-plan-offer.ts";

/** Show the saved destination beside the single Plan action. */
export default function CustomerPlanAction(props: {
  readonly preview: CustomerPlanPreview;
  readonly retryRunId?: string;
  readonly busy: boolean;
  readonly blocked: boolean;
  readonly submit: (offer: CustomerPlanOffer, retryRunId?: string) => Promise<void>;
}) {
  const details = createUniqueId();
  return (
    <div class="ap-retry-offer" data-testid="customer-plan-offer">
      <Show when={props.preview.offer()} fallback={
        <Show when={!props.preview.loading() && !props.busy} fallback={
          <p role="status">{t(props.busy ? "app.progress.preparing" : "app.version.checkingCost")}</p>
        }>
          <Button type="button" variant="secondary" disabled={props.blocked} onClick={() => props.preview.refresh()}>
            {t("app.version.recheckDestination")}
          </Button>
        </Show>
      }>
        {(shown) => <>
          <p id={details}><bdi>{shown().review.destinationLabel}</bdi> · {t("app.version.retryOwnPrice")}</p>
          <Button type="button" variant={props.retryRunId ? "primary" : "secondary"}
            aria-describedby={details} disabled={props.blocked} busy={props.busy} onClick={() => {
              if (!props.busy && !props.blocked) void props.submit(shown(), props.retryRunId);
            }}>
            {t(props.retryRunId ? "app.version.recheckChanges" : "app.problem.driftCheckReview")}
          </Button>
        </>}
      </Show>
    </div>
  );
}
