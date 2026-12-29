import { For, Show } from "solid-js";
import { A } from "@solidjs/router";
import { ChevronDown } from "lucide-solid";
import { t } from "../../../i18n/index.ts";
import { formatBillingNumber } from "../../../lib/billing-format.ts";
import type { RunQuotaUsageSummary } from "../../../lib/control-api-core.ts";
import { billingContributionHref } from "../../../lib/hosted-billing-link.ts";
import type { PlatformContribution } from "../../../lib/platform-contributions.ts";
import { managementInventory } from "../lib/management-inventory.ts";

export default function ManagementUsage(props: {
  readonly quota?: RunQuotaUsageSummary;
  readonly accountGateway?: PlatformContribution;
  readonly ownedWorkspace?: string;
  readonly current: () => boolean;
  readonly readOnly: boolean;
  readonly webBillingActive?: boolean;
}) {
  const inventory = () => managementInventory(props.quota);
  const contractHref = () => props.accountGateway && props.ownedWorkspace && props.current()
    ? billingContributionHref(props.accountGateway, props.ownedWorkspace, false)
    : undefined;
  return (
    <section class="acct-list-section" aria-labelledby={props.webBillingActive ? undefined : "management-usage-title"}
      aria-label={props.webBillingActive ? t("billing.management.freeHeadline") : undefined}
      data-testid="management-usage">
      <Show when={props.webBillingActive} fallback={<>
      <h2 class="acct-list-title" id="management-usage-title">{t("billing.management.title")}</h2>
      <p class="usage-note">{t("billing.management.free")}</p>
      <Show when={inventory().length}>
        <dl class="usage-capacities">
          <For each={inventory()}>{row => (
            <div><dt>{t(row.label)}</dt><dd>{formatBillingNumber(row.count)}</dd></div>
          )}</For>
        </dl>
      </Show>
      <p class="usage-note">{t("billing.management.storageUnavailable")}</p>
      <div class="tg-settings-group">
        <A class="tg-settings-row tg-settings-link" href="/account#runner-settings">
          <span class="tg-settings-row-text">
            <span class="tg-settings-label">{t("account.runner.title")}</span>
            <span class="tg-settings-note">{t("billing.management.runner")}</span>
          </span>
        </A>
        <A class="tg-settings-row tg-settings-link" href="/connections">
          <span class="tg-settings-row-text">
            <span class="tg-settings-label">{t("billing.management.connections")}</span>
            <span class="tg-settings-note">{t("billing.cloudCosts")}</span>
          </span>
        </A>
      </div>
      <Show when={props.accountGateway && !props.readOnly}>
        <h2 class="acct-list-title">
          <Show when={contractHref()} keyed fallback={t("billing.management.contract")}>
            {href => (
              <a href={href} rel="external" onClick={event => { if (!props.current()) event.preventDefault(); }}>
                {t("billing.management.contract")}
              </a>
            )}
          </Show>
        </h2>
        <p class="usage-note">{t("billing.management.price")}</p>
      </Show>
      <Show when={props.readOnly}>
        <p class="usage-note">{t("billing.management.readOnly")}</p>
      </Show>
      </>}>
        <details class="web-billing-management">
          <summary>{t("billing.management.freeHeadline")}<ChevronDown size={17} aria-hidden="true" /></summary>
          <p>{t("billing.management.free")}</p>
          <Show when={inventory().length}>
            <dl class="usage-capacities">
              <For each={inventory()}>{row => (
                <div><dt>{t(row.label)}</dt><dd>{formatBillingNumber(row.count)}</dd></div>
              )}</For>
            </dl>
          </Show>
          <p>{t("billing.cloudCosts")}</p>
          <nav aria-label={t("billing.management.title")}>
            <A href="/account#runner-settings">{t("account.runner.title")}</A>
            <A href="/connections">{t("billing.management.connections")}</A>
          </nav>
        </details>
      </Show>
    </section>
  );
}
