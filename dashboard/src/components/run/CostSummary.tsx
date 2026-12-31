/**
 * Pre-apply cost / shortfall panel — backend-computed values only.
 *
 * Renders one {@link RunCostDisplayState} (lib/run-cost.ts): a positive
 * estimate, an explicit "unrated" line for an unavailable USD estimate, and an
 * explicit "unavailable" line when the cost read failed — an unknown cost is
 * never presented as free. A rated zero or plain disabled showback only
 * renders a blocked decision. Additional host evidence with disabled
 * showback keeps the estimate unknown.
 */
import "../../styles/wave-a.css";
import "./CostSummary.css";
import { createUniqueId, For, Match, Show, Switch } from "solid-js";
import { t } from "../../i18n/index.ts";
import { hasPlatformExtensionCapability } from "../../lib/runtime-capabilities.ts";
import { formatRunCostReason } from "./cost-reason.ts";
import {
  formatUsdMicros,
  runCostDisplayHasContent,
  type RunCostDisplayState,
} from "../../lib/run-cost.ts";
import { billingReadOnly } from "../../views/account/lib/billing-display.ts";
import { Button } from "../ui/index.ts";

export interface CostSummaryProps {
  readonly state: RunCostDisplayState;
  /** Keep the app handoff in its original tab, out of billing and its referrer. */
  readonly preserveReview?: boolean;
  /** Show only a refusal. App actions leave prices to the destination's contract screens. */
  readonly hideEstimate?: boolean;
}

export default function CostSummary(props: CostSummaryProps) {
  const returnHintId = createUniqueId();
  const cost = () =>
    props.state.kind === "unavailable" ? undefined : props.state.cost;
  const estimatedUsdMicros = () =>
    props.state.kind === "estimated" ? props.state.estimatedUsdMicros : 0;
  // The host's structured decision, never inferred from error-code prefixes.
  const blocked = () =>
    props.state.kind === "unavailable" ? props.state.blocked === true : cost()?.blocked === true;
  const readOnly = () => billingReadOnly();
  const reasons = () => (cost()?.reasons ?? []).filter(reason => !readOnly() ||
    reason === "monthly_spending_limit" || reason === "insufficient_funds");
  const commercialBilling = () =>
    hasPlatformExtensionCapability("billing.commercial.v1");
  return (
    <Show when={props.hideEstimate ? blocked() : runCostDisplayHasContent(props.state)}>
      <div class={`wa-cost${blocked() ? " wa-cost-blocked" : ""}`}>
        <Switch>
          <Match when={props.hideEstimate}>{null}</Match>
          <Match when={props.state.kind === "unavailable"}>
            <p class="wa-cost-line">{t("run.cost.unavailable")}</p>
          </Match>
          <Match when={props.state.kind === "unrated"}>
            <p class="wa-cost-line">{t("run.cost.unrated")}</p>
          </Match>
          <Match when={estimatedUsdMicros() > 0}>
            <p class="wa-cost-line">
              {t("run.cost.required", {
                n: formatUsdMicros(estimatedUsdMicros()),
              })}
            </p>
          </Match>
        </Switch>
        <Show when={blocked()}>
          <p class="wa-error">{t("run.cost.capacityBlocked")}</p>
          <Show when={reasons().length > 0}>
            <ul class="wa-cost-reasons">
              <For each={reasons()}>{(reason) => <li>{formatRunCostReason(reason)}</li>}</For>
            </ul>
          </Show>
          <Show when={!commercialBilling()}>
            <p class="muted">{t("run.cost.operatorHelp")}</p>
          </Show>
          <Show when={!readOnly()}>
            <Show when={props.preserveReview}>
              <p class="muted" id={returnHintId}>{t("run.cost.returnToReview")}</p>
            </Show>
            <Button
              variant="secondary"
              size="sm"
              href="/account/billing"
              aria-describedby={props.preserveReview ? returnHintId : undefined}
              target={props.preserveReview ? "_blank" : undefined}
              rel={props.preserveReview ? "noopener noreferrer" : undefined}
            >
              {commercialBilling() ? t("run.cost.billingCta") : t("run.cost.quotaCta")}
            </Button>
          </Show>
        </Show>
      </div>
    </Show>
  );
}
