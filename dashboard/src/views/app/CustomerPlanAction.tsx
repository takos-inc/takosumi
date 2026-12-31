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
  const ready = () => Boolean(props.preview.offer()) || props.busy;
  const activate = () => {
    if (props.busy || props.blocked || props.preview.loading()) return;
    const displayed = props.preview.offer();
    if (displayed) void props.submit(displayed, props.retryRunId);
    else props.preview.refresh();
  };
  return (
    <div class="ap-retry-offer" data-testid="customer-plan-offer">
      <Show when={props.preview.offer()}>
        {(shown) => <p id={details}>{t("app.version.planDestination")}: <bdi>{shown().review.destinationLabel}</bdi></p>}
      </Show>
      <Button type="button" variant={props.retryRunId && ready() ? "primary" : "secondary"}
        aria-describedby={props.preview.offer() ? details : undefined}
        disabled={props.blocked} busy={props.busy || props.preview.loading()} onClick={activate}>
        {t(props.preview.loading() ? "app.version.checkingDestination" : !ready()
          ? "app.version.recheckDestination"
          : props.retryRunId ? "app.version.recheckChanges" : "app.problem.driftCheckReview")}
      </Button>
    </div>
  );
}
