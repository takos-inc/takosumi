/**
 * Provider-neutral readout for a Connection's live usage/headroom summary
 * (`GET /api/v1/connections/:id/usage`). Shared by ConnectionsTab and BillingTab.
 */
import { For, Show } from "solid-js";
import { ExternalLink } from "lucide-solid";
import type {
  ConnectionUsageBudget,
  ConnectionUsageQuotaItem,
  ConnectionUsageSummary,
} from "../../../lib/control-api.ts";
import {
  budgetUsagePercent,
  formatBillingNumber,
  formatUsageAmount,
} from "../../../lib/billing-format.ts";
import { formatDate, formatDateTime, t } from "../../../i18n/index.ts";

function safeHttpsHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Concise one-line headline suitable for a collapsed connection summary row. */
export function connectionUsageInlineSummary(
  usage: ConnectionUsageSummary | undefined,
): string | undefined {
  if (!usage || usage.status !== "available") return undefined;
  const budget = usage.budgets?.[0];
  if (budget && (budget.remaining !== undefined || budget.spent !== undefined)) {
    return budgetHeadline(budget);
  }
  const quota = usage.quotas?.[0];
  if (quota) {
    const unit = quota.unit ? ` ${quota.unit}` : "";
    return `${formatBillingNumber(quota.used)} / ${formatBillingNumber(quota.limit)}${unit}`;
  }
  return undefined;
}

function budgetHeadline(budget: ConnectionUsageBudget): string {
  if (budget.remaining !== undefined && budget.limit !== undefined) {
    return t("conn.usage.remainingOf", {
      remaining: formatUsageAmount(budget.remaining, budget.asset),
      limit: formatUsageAmount(budget.limit, budget.asset),
    });
  }
  if (budget.remaining !== undefined) {
    return t("conn.usage.remaining", {
      amount: formatUsageAmount(budget.remaining, budget.asset),
    });
  }
  if (budget.spent !== undefined) {
    return t("conn.usage.spent", {
      amount: formatUsageAmount(budget.spent, budget.asset),
    });
  }
  if (budget.limit !== undefined) {
    return t("conn.usage.limit", { amount: formatUsageAmount(budget.limit, budget.asset) });
  }
  if (budget.activeAllowances !== undefined) {
    return t("conn.usage.allowances", { count: formatBillingNumber(budget.activeAllowances) });
  }
  return t("conn.usage.noValues");
}

function quotaPercent(item: ConnectionUsageQuotaItem): number | undefined {
  if (!Number.isFinite(item.limit) || item.limit <= 0 || !Number.isFinite(item.used)) {
    return undefined;
  }
  return Math.max(0, Math.min(100, Math.round((item.used / item.limit) * 100)));
}

function periodLabel(start?: string, end?: string) {
  if (start && end) return t("conn.usage.period", { start: formatDate(start), end: formatDate(end) });
  if (start) return t("conn.usage.periodStart", { start: formatDate(start) });
  if (end) return t("conn.usage.periodEnd", { end: formatDate(end) });
  return undefined;
}

// Subtract only whole counts with a positive cap. Budget balances always
// come from the connection, never from a difference computed by the client.
function countLabel(item: ConnectionUsageQuotaItem) {
  if (!Number.isSafeInteger(item.used) || item.used < 0 ||
    !Number.isSafeInteger(item.limit) || item.limit <= 0) return undefined;
  const left = item.limit - item.used;
  const amount = formatBillingNumber(Math.abs(left)) + (item.unit ? " " + item.unit : "");
  return t(left < 0 ? "conn.usage.over" : "conn.usage.remaining", { amount });
}

export default function ConnectionUsageBlock(props: {
  readonly usage: ConnectionUsageSummary;
  readonly timestampInHeading?: boolean;
}) {
  const manageHref = () => safeHttpsHref(props.usage.manageUrl);
  const period = () => periodLabel(props.usage.periodStart, props.usage.periodEnd);
  const timestamp = () => !props.timestampInHeading && props.usage.asOf;

  return (
    <Show when={props.usage.status !== "unsupported"}>
      <div class="conn-usage-block" data-testid="connection-usage-summary">
        <Show
          when={props.usage.status === "available"}
          fallback={
            <div class="conn-usage-meta">
              <span>{t("conn.usage.unavailable")}</span>
              <Show when={manageHref()}>
                {(href) => (
                  <a href={href()} target="_blank" rel="noopener noreferrer">
                    {t("conn.usage.manage")}
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                )}
              </Show>
            </div>
          }
        >
          <Show when={!props.usage.budgets?.length && !props.usage.quotas?.length}>
            <span class="conn-usage-meta">{t("conn.usage.noValues")}</span>
          </Show>
          <For each={props.usage.budgets ?? []}>
            {(budget) => {
              const pct = () => budgetUsagePercent(budget);
              const dates = () => periodLabel(budget.periodStart, budget.periodEnd);
              return (
                <>
                  <div class="conn-usage-head">
                    <span>{budget.label || budget.asset}</span>
                    <strong class="conn-usage-primary">{budgetHeadline(budget)}</strong>
                  </div>
                  <Show when={pct() !== undefined}>
                    <div class="conn-usage-bar" aria-hidden="true">
                      <div
                        class="conn-usage-bar-fill"
                        style={{ width: `${pct()}%` }}
                      />
                    </div>
                  </Show>
                  <Show when={budget.spent !== undefined && (budget.remaining !== undefined || budget.limit !== undefined)}>
                    <div class="conn-usage-meta">
                      <span>{budget.remaining !== undefined
                        ? t("conn.usage.spent", { amount: formatUsageAmount(budget.spent, budget.asset) })
                        : t("conn.usage.limit", { amount: formatUsageAmount(budget.limit, budget.asset) })}</span>
                    </div>
                  </Show>
                  <Show when={dates() && dates() !== period()}>
                    <span class="conn-usage-meta">{dates()}</span>
                  </Show>
                </>
              );
            }}
          </For>
          <For each={props.usage.quotas ?? []}>
            {(item) => {
              const pct = () => quotaPercent(item);
              const label = () => countLabel(item);
              const unit = item.unit ? " " + item.unit : "";
              const used = () => {
                const quantity = formatBillingNumber(item.used);
                const limit = formatBillingNumber(item.limit);
                if (item.limit === 0) return t("conn.usage.zeroLimit", { used: quantity + unit, limit: limit + unit });
                return t("conn.usage.quotaUsed", { amount: quantity + " / " + limit + unit });
              };
              return (
                <>
                  <div class="conn-usage-head">
                    <span>{item.label ?? item.key}</span>
                    <strong class="conn-usage-primary">{label() ?? used()}</strong>
                  </div>
                  <Show when={pct() !== undefined}>
                    <div class="conn-usage-bar" classList={{ "usage-at-limit": item.used >= item.limit }} aria-hidden="true">
                      <div
                        class="conn-usage-bar-fill"
                        style={{ width: `${pct()}%` }}
                      />
                    </div>
                  </Show>
                  <Show when={label() || item.resetsAt || !item.unit}>
                    <div class="conn-usage-meta">
                      <Show when={label()}><span>{used()}</span></Show>
                      <Show when={!item.unit}><span>{t("conn.usage.noUnit")}</span></Show>
                      <Show when={item.resetsAt}>{(date) => (
                        <time datetime={date()}>{t("conn.usage.resets", { time: formatDateTime(date()) })}</time>
                      )}</Show>
                    </div>
                  </Show>
                </>
              );
            }}
          </For>
          <Show when={period() || timestamp() || manageHref()}>
            <div class="conn-usage-meta">
              <Show when={period()}>
                {(label) => <span>{label()}</span>}
              </Show>
              <Show when={timestamp()}>{(date) => (
                <time datetime={date()}>{t("conn.usage.asOf", { time: formatDateTime(date()) })}</time>
              )}</Show>
              <Show when={manageHref()}>
                {(href) => (
                  <a href={href()} target="_blank" rel="noopener noreferrer">
                    {t("conn.usage.manage")}
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                )}
              </Show>
            </div>
          </Show>
        </Show>
      </div>
    </Show>
  );
}
