import { Show } from "solid-js";
import { ExternalLink, RefreshCw } from "lucide-solid";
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
  readonly onBilling?: () => void;
  readonly onSettings?: () => void;
}) {
  const payment = () => ["payment_method_required", "payment_required", "spending_limit_reached"].includes(props.reason);
  const action = () => executionRecoveryLink(
    props.reason, props.operator, billingReadOnly(), runtimeStandaloneAccountOrigin(),
  );
  const settings = () => !payment() && Boolean(action()) && Boolean(props.onSettings);
  const localBilling = () => payment() && Boolean(action()) && Boolean(props.onBilling);
  return (
    <div class="install-status-notice install-recovery" classList={{ "iv-recover-settings": settings() }}>
      <p role="alert">{t(payment() && billingReadOnly()
        ? "installStore.runnerReadOnly" : executionReviewProblemKey(props.reason))}</p>
      <Show when={action()}>
        {(link) => <>
          <p>{t(localBilling() ? "installStore.managementReturn"
            : settings() ? "installStore.checkOnReturn" : "installStore.executionReturn")}</p>
          <Button variant="primary" href={localBilling() ? "/account/usage?intent=management" : link().href}
            target={localBilling() ? undefined : "_blank"} rel={localBilling() ? undefined : "noopener noreferrer"}
            onClick={() => {
              if (localBilling()) props.onBilling?.();
              else if (!payment()) props.onSettings?.();
            }}>
            {t(link().label)}<Show when={!localBilling()}><ExternalLink size={16} aria-hidden="true" /></Show>
          </Button>
        </>}
      </Show>
      <Button type="button" variant={settings() ? "ghost" : "secondary"} busy={props.busy} disabled={props.busy}
        aria-label={settings() ? t("installStore.checkAgain") : undefined}
        title={settings() ? t("installStore.checkAgain") : undefined}
        icon={settings() ? <RefreshCw size={17} /> : undefined}
        onClick={() => props.recheck()}>
        <Show when={!settings()}>{t("installStore.reloadReview")}</Show>
      </Button>
    </div>
  );
}
