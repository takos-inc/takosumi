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
import { formatDate, t } from "../../../i18n/index.ts";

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
  if (budget) {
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
  return budget.label ?? budget.asset;
}

function quotaPercent(item: ConnectionUsageQuotaItem): number | undefined {
  if (!Number.isFinite(item.limit) || item.limit <= 0 || !Number.isFinite(item.used)) {
    return undefined;
  }
  return Math.max(0, Math.min(100, Math.round((item.used / item.limit) * 100)));
}

export default function ConnectionUsageBlock(props: {
  readonly usage: ConnectionUsageSummary;
}) {
  const manageHref = () => safeHttpsHref(props.usage.manageUrl);
  const periodLabel = () => {
    const start = props.usage.periodStart;
    const end = props.usage.periodEnd;
    if (start && end) {
      return t("conn.usage.period", {
        start: formatDate(start),
        end: formatDate(end),
      });
    }
    if (end) {
      return t("conn.usage.periodEnd", { end: formatDate(end) });
    }
    return undefined;
  };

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
          <For each={props.usage.budgets ?? []}>
            {(budget) => {
              const pct = () => budgetUsagePercent(budget);
              return (
                <>
                  <div class="conn-usage-head">
                    <span class="conn-usage-primary">{budgetHeadline(budget)}</span>
                    <Show when={budget.label}>
                      {(label) => <span class="muted">{label()}</span>}
                    </Show>
                  </div>
                  <Show when={pct() !== undefined}>
                    <div class="conn-usage-bar" aria-hidden="true">
                      <div
                        class="conn-usage-bar-fill"
                        style={{ width: `${pct()}%` }}
                      />
                    </div>
                  </Show>
                  <Show when={budget.spent !== undefined && budget.remaining !== undefined}>
                    <div class="conn-usage-meta">
                      <span>
                        {t("conn.usage.spent", {
                          amount: formatUsageAmount(budget.spent, budget.asset),
                        })}
                      </span>
                    </div>
                  </Show>
                </>
              );
            }}
          </For>
          <For each={props.usage.quotas ?? []}>
            {(item) => {
              const pct = () => quotaPercent(item);
              const unit = () => (item.unit ? ` ${item.unit}` : "");
              return (
                <>
                  <div class="conn-usage-head">
                    <span class="conn-usage-primary">{item.label ?? item.key}</span>
                    <span>
                      {formatBillingNumber(item.used)} / {formatBillingNumber(item.limit)}
                      {unit()}
                    </span>
                  </div>
                  <Show when={pct() !== undefined}>
                    <div class="conn-usage-bar" aria-hidden="true">
                      <div
                        class="conn-usage-bar-fill"
                        style={{ width: `${pct()}%` }}
                      />
                    </div>
                  </Show>
                </>
              );
            }}
          </For>
          <Show when={periodLabel() || manageHref()}>
            <div class="conn-usage-meta">
              <Show when={periodLabel()}>
                {(label) => <span>{label()}</span>}
              </Show>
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
