import "./CommercialBillingDetails.css";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  Show,
  Switch,
} from "solid-js";
import { CreditCard, ExternalLink, RefreshCw } from "lucide-solid";
import {
  Badge,
  Button,
  Checkbox,
  FormField,
  Select,
  Toast,
} from "../ui/index.ts";
import DataTable, { type Column } from "../ui/DataTable.tsx";
import {
  type CommercialBillingAutoRechargeSettings,
  type CommercialBillingConfiguration,
  type CommercialBillingPayment,
  type CommercialBillingSummary,
  type CommercialBillingTransaction,
  updateCommercialBillingAutoRecharge,
} from "../../lib/commercial-billing.ts";
import { formatUsdMicros } from "../../lib/billing-format.ts";
import {
  formatDate,
  formatDateTime,
  intlLocale,
  type MessageKey,
  t,
} from "../../i18n/index.ts";
import { friendlyError } from "../../lib/error-copy-core.ts";
import { currentSessionCheck } from "../../views/account/lib/session.ts";
import { createCommercialBillingTransactions } from "./commercial-billing-transactions.ts";

const PAYMENT_STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  paid: "billing.commercial.payment.status.paid",
  failed: "billing.commercial.payment.status.failed",
  partially_refunded: "billing.commercial.payment.status.partiallyRefunded",
  refunded: "billing.commercial.payment.status.refunded",
  disputed: "billing.commercial.payment.status.disputed",
};

const TRANSACTION_STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  charged: "billing.commercial.transaction.status.charged",
  reversed: "billing.commercial.transaction.status.reversed",
};

export interface CommercialBillingAutoRechargeBodyProps {
  readonly section: "autoRecharge";
  readonly basePath: `/${string}`;
  readonly workspaceId: string;
  readonly configuration: CommercialBillingConfiguration;
  readonly billing: CommercialBillingSummary;
  readonly saved: boolean;
  readonly onSavedChange: (saved: boolean) => void;
  readonly onActionError: (message: string | undefined) => void;
  readonly onRefetch: () => Promise<unknown> | unknown;
  readonly signal: AbortSignal;
}

export interface CommercialBillingTransactionsBodyProps {
  readonly section: "transactions";
  readonly basePath: `/${string}`;
  readonly workspaceId: string;
}

export interface CommercialBillingPaymentsBodyProps {
  readonly section: "payments";
  readonly billing: CommercialBillingSummary;
  readonly portalBusy: boolean;
  readonly onOpenPortal: () => void;
}

export type CommercialBillingDetailsProps =
  | CommercialBillingAutoRechargeBodyProps
  | CommercialBillingTransactionsBodyProps
  | CommercialBillingPaymentsBodyProps;

export default function CommercialBillingDetails(
  props: CommercialBillingDetailsProps,
) {
  return (
    <Switch>
      <Match when={props.section === "autoRecharge"}>
        <AutoRechargeDetails
          {...(props as CommercialBillingAutoRechargeBodyProps)}
        />
      </Match>
      <Match when={props.section === "transactions"}>
        <TransactionsDetails
          {...(props as CommercialBillingTransactionsBodyProps)}
        />
      </Match>
      <Match when={props.section === "payments"}>
        <PaymentsDetails {...(props as CommercialBillingPaymentsBodyProps)} />
      </Match>
    </Switch>
  );
}

function AutoRechargeDetails(props: CommercialBillingAutoRechargeBodyProps) {
  const [settingsBusy, setSettingsBusy] = createSignal(false);
  const [autoRechargeDraft, setAutoRechargeDraft] = createSignal<
    CommercialBillingAutoRechargeSettings | undefined
  >(undefined);

  createEffect(
    on(
      () => [props.basePath, props.workspaceId] as const,
      () => {
        setAutoRechargeDraft(undefined);
      },
      { defer: true },
    ),
  );

  const serverAutoRecharge = createMemo(
    () => props.billing.credits.autoRecharge,
  );
  const autoRecharge = (): CommercialBillingAutoRechargeSettings | undefined =>
    autoRechargeDraft() ?? serverAutoRecharge();

  const formatAutoRechargeSummary = (
    settings: CommercialBillingAutoRechargeSettings | undefined,
  ): string => {
    if (!settings?.enabled) return t("billing.commercial.autoRecharge.off");
    return t("billing.commercial.autoRecharge.onSummary", {
      threshold: formatUsdMicros(settings.thresholdUsdMicros),
      amount: formatUsdMicros(settings.rechargeUsdMicros),
      limit: formatUsdMicros(settings.monthlyLimitUsdMicros),
    });
  };
  const autoRechargeSummary = createMemo(() =>
    formatAutoRechargeSummary(autoRecharge()),
  );
  const savedAutoRechargeSummary = createMemo(() =>
    formatAutoRechargeSummary(serverAutoRecharge() ?? autoRecharge()),
  );

  const saveAutoRecharge = async () => {
    const settings = autoRecharge();
    if (!settings || settingsBusy() || props.signal.aborted) return;
    const sessionIsCurrent = currentSessionCheck();
    const targetBasePath = props.basePath;
    const targetWorkspaceId = props.workspaceId;
    const isCurrent = () =>
      !props.signal.aborted &&
      sessionIsCurrent() &&
      props.basePath === targetBasePath &&
      props.workspaceId === targetWorkspaceId;
    setSettingsBusy(true);
    props.onActionError(undefined);
    props.onSavedChange(false);
    try {
      const saved = await updateCommercialBillingAutoRecharge({
        basePath: targetBasePath,
        workspaceId: targetWorkspaceId,
        ...settings,
        signal: props.signal,
      });
      if (!isCurrent()) return;
      setAutoRechargeDraft(saved);
      await props.onRefetch();
      if (!isCurrent()) return;
      setAutoRechargeDraft(undefined);
      props.onSavedChange(true);
    } catch (error) {
      if (isCurrent()) props.onActionError(friendlyError(error, t).message);
    } finally {
      if (!props.signal.aborted) setSettingsBusy(false);
    }
  };

  const updateAutoRecharge = (
    patch: Partial<CommercialBillingAutoRechargeSettings>,
  ) => {
    if (settingsBusy()) return;
    const current =
      autoRecharge() ??
      props.configuration.credits.autoRecharge.defaultSettings;
    if (!current) return;
    props.onSavedChange(false);
    const next = { ...current, ...patch };
    if (next.monthlyLimitUsdMicros < next.rechargeUsdMicros) {
      const limitOptions =
        props.configuration.credits.autoRecharge.monthlyLimitOptionsUsdMicros ??
        [];
      const clampedLimit =
        limitOptions.find((option) => option >= next.rechargeUsdMicros) ??
        next.rechargeUsdMicros;
      setAutoRechargeDraft({ ...next, monthlyLimitUsdMicros: clampedLimit });
      return;
    }
    setAutoRechargeDraft(next);
  };

  return (
    <div class="wb-billing-auto-body">
      <Checkbox
        label={t("billing.commercial.autoRecharge.enable")}
        checked={autoRecharge()?.enabled ?? false}
        disabled={
          settingsBusy() ||
          (!props.billing.credits.paymentMethodReady &&
            autoRecharge()?.enabled !== true &&
            serverAutoRecharge()?.enabled !== true)
        }
        onInput={(event) => {
          const nextEnabled = event.currentTarget.checked;
          if (
            nextEnabled &&
            !props.billing.credits.paymentMethodReady &&
            serverAutoRecharge()?.enabled !== true
          ) {
            event.currentTarget.checked = false;
            return;
          }
          updateAutoRecharge({
            enabled: nextEnabled,
          });
        }}
      />
      <Show when={!props.billing.credits.paymentMethodReady}>
        <span>{t("billing.commercial.autoRecharge.requiresCard")}</span>
      </Show>
      <Show when={autoRecharge()?.enabled}>
        <div class="wb-billing-auto-summary">
          <RefreshCw size={16} aria-hidden="true" />
          <span>{autoRechargeSummary()}</span>
        </div>
        <div class="wb-billing-form-grid">
          <FormField label={t("billing.commercial.autoRecharge.threshold")}>
            <Select
              value={autoRecharge()?.thresholdUsdMicros}
              disabled={settingsBusy()}
              onInput={(event) =>
                updateAutoRecharge({
                  thresholdUsdMicros: Number(event.currentTarget.value),
                })
              }
            >
              <For
                each={
                  props.configuration.credits.autoRecharge
                    .thresholdOptionsUsdMicros
                }
              >
                {(amount) => (
                  <option
                    value={amount}
                    selected={autoRecharge()?.thresholdUsdMicros === amount}
                  >
                    {formatUsdMicros(amount)}
                  </option>
                )}
              </For>
            </Select>
          </FormField>
          <FormField label={t("billing.commercial.autoRecharge.amount")}>
            <Select
              value={autoRecharge()?.rechargeUsdMicros}
              disabled={settingsBusy()}
              onInput={(event) =>
                updateAutoRecharge({
                  rechargeUsdMicros: Number(event.currentTarget.value),
                })
              }
            >
              <For
                each={
                  props.configuration.credits.autoRecharge
                    .rechargeOptionsUsdMicros
                }
              >
                {(amount) => (
                  <option
                    value={amount}
                    selected={autoRecharge()?.rechargeUsdMicros === amount}
                  >
                    {formatUsdMicros(amount)}
                  </option>
                )}
              </For>
            </Select>
          </FormField>
          <FormField label={t("billing.commercial.autoRecharge.monthlyLimit")}>
            <Select
              value={autoRecharge()?.monthlyLimitUsdMicros}
              disabled={settingsBusy()}
              onInput={(event) =>
                updateAutoRecharge({
                  monthlyLimitUsdMicros: Number(event.currentTarget.value),
                })
              }
            >
              <For
                each={
                  props.configuration.credits.autoRecharge
                    .monthlyLimitOptionsUsdMicros
                }
              >
                {(amount) => (
                  <option
                    value={amount}
                    disabled={amount < (autoRecharge()?.rechargeUsdMicros ?? 0)}
                    selected={autoRecharge()?.monthlyLimitUsdMicros === amount}
                  >
                    {formatUsdMicros(amount)}
                  </option>
                )}
              </For>
            </Select>
          </FormField>
        </div>
      </Show>
      <Show when={props.saved}>
        <Toast tone="success" onDismiss={() => props.onSavedChange(false)}>
          {`${t("billing.commercial.autoRecharge.title")}: ${savedAutoRechargeSummary()}`}
        </Toast>
      </Show>
      <Button
        variant="secondary"
        busy={settingsBusy()}
        disabled={
          !props.billing.account ||
          !autoRecharge() ||
          (autoRecharge()?.enabled === true &&
            !props.billing.credits.paymentMethodReady)
        }
        onClick={() => void saveAutoRecharge()}
      >
        {t("billing.commercial.autoRecharge.save")}
      </Button>
    </div>
  );
}

function TransactionsDetails(props: CommercialBillingTransactionsBodyProps) {
  let bodyRef: HTMLDivElement | undefined;
  const transactions = createCommercialBillingTransactions(() => ({
    basePath: props.basePath,
    workspaceId: props.workspaceId,
  }));
  // This component mounts only when the disclosure opens, so begin reading
  // immediately without requiring a second toggle.
  transactions.open();

  const retryTransactions = (button: HTMLButtonElement) => {
    const hadFocus =
      typeof document !== "undefined" && document.activeElement === button;
    const summary = button
      .closest<HTMLDetailsElement>("details")
      ?.querySelector<HTMLElement>("summary");
    void Promise.resolve(transactions.retry()).finally(() => {
      if (!hadFocus || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (button.isConnected) return;
        const active = document.activeElement;
        if (
          active &&
          active !== document.body &&
          active !== document.documentElement
        ) {
          return;
        }
        const target =
          (bodyRef?.isConnected ? bodyRef : undefined) ??
          (summary?.isConnected ? summary : undefined);
        target?.focus({ preventScroll: true });
      });
    });
  };

  const transactionColumns = createMemo<
    readonly Column<CommercialBillingTransaction>[]
  >(() => [
    {
      header: t("billing.commercial.transaction.time"),
      class: "wb-billing-col-time",
      cell: (transaction) => formatDateTime(transaction.acceptedAt),
    },
    {
      header: t("billing.commercial.transaction.status"),
      class: "wb-billing-col-status",
      cell: (transaction) => (
        <Badge tone={transactionTone(transaction)}>
          {transactionStatusLabel(transaction)}
        </Badge>
      ),
    },
    {
      header: t("billing.commercial.transaction.resource"),
      class: "wb-billing-col-resource",
      cell: (transaction) => (
        <span class="wb-billing-cell-stack">
          <span>{transaction.resourceId}</span>
          <small>{transaction.workspaceId}</small>
        </span>
      ),
    },
    {
      header: t("billing.commercial.transaction.operation"),
      class: "wb-billing-col-operation",
      cell: (transaction) => (
        <span class="wb-billing-cell-stack">
          <span>{transaction.operation}</span>
          <small>{transaction.meterId}</small>
        </span>
      ),
    },
    {
      header: t("billing.commercial.transaction.quantity"),
      class: "wb-billing-col-quantity",
      cell: (transaction) => `${transaction.quantity} ${transaction.unit}`,
    },
    {
      header: t("billing.commercial.transaction.amount"),
      align: "right",
      class: "wb-billing-col-amount",
      cell: (transaction) => formatTransactionAmount(transaction),
    },
  ]);

  return (
    <div ref={bodyRef} tabindex="-1" class="wb-billing-history-body">
      <DataTable
        class="wb-billing-table wb-billing-transactions-table"
        columns={transactionColumns()}
        rows={transactions.items()}
        loading={transactions.loading()}
        error={
          transactions.error()
            ? t("billing.commercial.transaction.error", {
                message: friendlyError(transactions.error(), t).message,
              })
            : undefined
        }
        rowKey={(transaction) => transaction.transactionId}
        empty={t("billing.commercial.transaction.empty")}
      />
      <Show when={transactions.error()}>
        <Button
          size="sm"
          variant="secondary"
          busy={transactions.loading()}
          onClick={(event) => retryTransactions(event.currentTarget)}
        >
          {t("common.retry")}
        </Button>
      </Show>
      <Show when={transactions.loadMoreError()}>
        {(loadMoreError) => (
          <Toast tone="error">
            {t("billing.commercial.transaction.error", {
              message: friendlyError(loadMoreError(), t).message,
            })}
            <Button
              size="sm"
              variant="secondary"
              busy={transactions.loadingMore()}
              onClick={(event) => retryTransactions(event.currentTarget)}
            >
              {t("common.retry")}
            </Button>
          </Toast>
        )}
      </Show>
      <Show when={transactions.canLoadMore()}>
        <Button
          size="sm"
          variant="secondary"
          busy={transactions.loadingMore()}
          onClick={() => void transactions.loadMore()}
        >
          {t("billing.commercial.transaction.more")}
        </Button>
      </Show>
    </div>
  );
}

function PaymentsDetails(props: CommercialBillingPaymentsBodyProps) {
  const paymentColumns = createMemo<
    readonly Column<CommercialBillingPayment>[]
  >(() => [
    {
      header: t("billing.commercial.payment.date"),
      cell: (payment) =>
        payment.createdAt ? formatDate(payment.createdAt) : "-",
    },
    {
      header: t("billing.commercial.payment.status"),
      cell: (payment) => (
        <Badge tone={paymentTone(payment)}>{paymentStatusLabel(payment)}</Badge>
      ),
    },
    {
      header: t("billing.commercial.payment.amount"),
      align: "right",
      cell: (payment) => formatPaymentAmount(payment),
    },
    {
      header: t("billing.commercial.payment.action"),
      align: "right",
      cell: (payment) => (
        <Show when={payment.receiptUrl} fallback="-">
          {(href) => (
            <Button
              href={href()}
              target="_blank"
              rel="noopener noreferrer"
              variant="ghost"
              size="sm"
              icon={<ExternalLink size={14} />}
            >
              {t("billing.commercial.payment.open")}
            </Button>
          )}
        </Show>
      ),
    },
  ]);

  return (
    <div class="wb-billing-history-body">
      <div class="wb-billing-payment-actions">
        <Badge tone={props.billing.credits.paymentMethodReady ? "ok" : "muted"}>
          {props.billing.credits.paymentMethodReady
            ? t("billing.commercial.paymentMethod.ready")
            : t("billing.commercial.paymentMethod.missing")}
        </Badge>
        <Show when={props.billing.account}>
          <Button
            variant="secondary"
            busy={props.portalBusy}
            icon={<CreditCard size={16} />}
            onClick={() => props.onOpenPortal()}
          >
            {t("billing.commercial.manage")}
          </Button>
        </Show>
      </div>
      <p>{t("billing.commercial.payment.subtitle")}</p>
      <DataTable
        class="wb-billing-table"
        columns={paymentColumns()}
        rows={props.billing.payments}
        rowKey={(payment) => payment.id}
        empty={t("billing.commercial.payment.empty")}
      />
    </div>
  );
}

function formatPaymentAmount(payment: CommercialBillingPayment): string {
  if (payment.amountUsdMicros !== undefined) {
    return formatUsdMicros(payment.amountUsdMicros);
  }
  if (payment.amountMinor === undefined) return "-";
  try {
    const formatter = new Intl.NumberFormat(intlLocale(), {
      style: "currency",
      currency: payment.currency,
    });
    const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    return formatter.format(payment.amountMinor / 10 ** digits);
  } catch {
    return `${payment.currency} ${payment.amountMinor}`;
  }
}

function paymentStatusLabel(payment: CommercialBillingPayment): string {
  const key = PAYMENT_STATUS_KEYS[payment.status];
  return key ? t(key) : t("billing.commercial.status.unknown");
}

function paymentTone(
  payment: CommercialBillingPayment,
): "ok" | "warn" | "danger" | "muted" {
  if (payment.status === "disputed" || payment.status === "failed")
    return "danger";
  if (
    payment.status === "refunded" ||
    payment.status === "partially_refunded"
  )
    return "warn";
  if (payment.paid) return "ok";
  return "muted";
}

function formatTransactionAmount(
  transaction: CommercialBillingTransaction,
): string {
  if (!Number.isFinite(transaction.amountUsdMicros)) return "-";
  try {
    return new Intl.NumberFormat(intlLocale(), {
      style: "currency",
      currency: transaction.currency,
      currencyDisplay: "code",
      minimumFractionDigits: 2,
      maximumFractionDigits:
        Math.abs(transaction.amountUsdMicros) % 10_000 === 0 ? 2 : 6,
    }).format(transaction.amountUsdMicros / 1_000_000);
  } catch {
    return `${transaction.currency} ${transaction.amountUsdMicros}`;
  }
}

function transactionStatusLabel(
  transaction: CommercialBillingTransaction,
): string {
  const key = TRANSACTION_STATUS_KEYS[transaction.status];
  return key ? t(key) : t("billing.commercial.status.unknown");
}

function transactionTone(
  transaction: CommercialBillingTransaction,
): "ok" | "warn" | "danger" | "muted" {
  return transaction.status === "reversed" ? "warn" : "ok";
}
