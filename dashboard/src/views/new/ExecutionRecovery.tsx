import { Show } from "solid-js";
import { ExternalLink } from "lucide-solid";
import { Button } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import { runtimeStandaloneAccountOrigin } from "../../lib/runtime-capabilities.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { executionReviewProblemKey } from "./install-destination.ts";
import { executionRecoveryLink } from "./execution-recovery-link.ts";

export function ExecutionRecovery(props: {
  readonly reason: string;
  readonly operator: boolean;
  readonly busy: boolean;
  readonly recheck: () => void;
}) {
  const payment = () => ["payment_method_required", "payment_required", "spending_limit_reached"].includes(props.reason);
  const action = () => executionRecoveryLink(
    props.reason, props.operator, billingReadOnly(), runtimeStandaloneAccountOrigin(),
  );
  return (
    <div class="install-status-notice install-recovery">
      <p role="alert">{t(payment() && billingReadOnly()
        ? "installStore.runnerReadOnly" : executionReviewProblemKey(props.reason))}</p>
      <Show when={action()}>
        {(link) => <>
          <p>{t("installStore.executionReturn")}</p>
          <Button variant="primary" href={link().href} target="_blank" rel="noopener noreferrer">
            {t(link().label)}<ExternalLink size={16} aria-hidden="true" />
          </Button>
        </>}
      </Show>
      <Button type="button" variant="secondary" busy={props.busy} disabled={props.busy}
        onClick={() => props.recheck()}>{t("installStore.reloadReview")}</Button>
    </div>
  );
}
