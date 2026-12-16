import "./CommercialBillingPanel.css";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  CreditCard,
  ExternalLink,
  ReceiptText,
  RefreshCw,
  WalletCards,
} from "lucide-solid";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Checkbox,
  FormField,
  Select,
  Skeleton,
  Toast,
} from "../ui/index.ts";
import DataTable, { type Column } from "../ui/DataTable.tsx";
import {
  beginCommercialBillingCheckout,
  type CommercialBillingAccount,
  type CommercialBillingAutoRechargeSettings,
  type CommercialBillingConfiguration,
  type CommercialBillingCustomerType,
  type CommercialBillingPayment,
  type CommercialBillingSummary,
  type CommercialBillingTransaction,
  loadCommercialBilling,
  openCommercialBillingPortal,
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
import {
  billingReturnUrl,
  checkoutReturnUrl,
} from "../../lib/billing-return-url.ts";
import { currentSessionCheck } from "../../views/account/lib/session.ts";
import { createCommercialBillingTransactions } from "./commercial-billing-transactions.ts";

const POST_NAVIGATE_RESET_MS = 2_000;

interface Props {
  readonly basePath: `/${string}`;
  readonly workspaceId: string;
  readonly title: string;
  readonly description?: string;
  readonly onSettled?: () => void;
}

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

type CompleteCommercialBillingSnapshot = {
  readonly configuration: CommercialBillingConfiguration;
  readonly billing: CommercialBillingSummary;
};

export default function CommercialBillingPanel(props: Props) {
  const requests = new AbortController();
  let postNavigateResetTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPostNavigateResetTimer = () => {
    if (postNavigateResetTimer !== undefined) {
      clearTimeout(postNavigateResetTimer);
      postNavigateResetTimer = undefined;
    }
  };
  const schedulePostNavigateReset = (reset: () => void) => {
    clearPostNavigateResetTimer();
    postNavigateResetTimer = setTimeout(() => {
      postNavigateResetTimer = undefined;
      if (!requests.signal.aborted) reset();
    }, POST_NAVIGATE_RESET_MS);
  };
  const [snapshot, { refetch }] = createResource(
    () => ({ basePath: props.basePath, workspaceId: props.workspaceId }),
    (input) => loadCommercialBilling({ ...input, signal: requests.signal }),
  );
  const [customerTypeDraft, setCustomerTypeDraft] =
    createSignal<CommercialBillingCustomerType | undefined>(undefined);
  const [countryDraft, setCountryDraft] = createSignal<string | undefined>(undefined);
  const [checkoutAmount, setCheckoutAmount] = createSignal<number>();
  const [portalBusy, setPortalBusy] = createSignal(false);
  const [settingsBusy, setSettingsBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal<string>();
  const [autoRechargeDraft, setAutoRechargeDraft] =
    createSignal<CommercialBillingAutoRechargeSettings | undefined>(undefined);
  const [autoRechargeSaved, setAutoRechargeSaved] = createSignal(false);
  const [checkoutResult, setCheckoutResult] = createSignal<
    "success" | "cancelled" | undefined
  >(initialCheckoutResult());

  const restoreBillingNavigation = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    clearPostNavigateResetTimer();
    setCheckoutAmount(undefined);
    setPortalBusy(false);
  };
  onMount(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("pageshow", restoreBillingNavigation);
    const params = new URLSearchParams(window.location.search);
    if (params.has("checkout")) {
      params.delete("checkout");
      const next = params.toString();
      window.history.replaceState(
        window.history.state,
        "",
        window.location.pathname +
          (next ? `?${next}` : "") +
          window.location.hash,
      );
    }
  });
  onCleanup(() => {
    requests.abort();
    clearPostNavigateResetTimer();
    if (typeof window !== "undefined") {
      window.removeEventListener("pageshow", restoreBillingNavigation);
    }
  });

  // SolidJS throws when an errored resource accessor is read. Keep those
  // failures local to this panel so the surrounding workspace settings remain
  // usable and the error toast below can preserve the HTTP evidence.
  const snapshotValue = createMemo(() => {
    if (snapshot.error) return undefined;
    return snapshot();
  });
  const completeSnapshot = createMemo<
    CompleteCommercialBillingSnapshot | undefined
  >(() => {
    const current = snapshotValue();
    return current?.configuration && current.billing
      ? {
          configuration: current.configuration,
          billing: current.billing,
        }
      : undefined;
  });
  const configurationOnly = createMemo(() => {
    const current = snapshotValue();
    return current?.configuration && !current.billing
      ? current.configuration
      : undefined;
  });
  const hasEstablishedProfile = createMemo(() => {
    const current = snapshotValue();
    return Boolean(
      current?.billing?.account?.customerType &&
        current?.billing?.account?.taxJurisdiction,
    );
  });
  // Derive profile & auto-recharge synchronously from the resolved snapshot so
  // the wallet card, low-credit notice, and country hint paint settled on the
  // very first frame without a post-paint effect shift. Once a billing profile
  // is established on the server, return server values directly so stale
  // pre-profile drafts never override them.
  const customerType = (): CommercialBillingCustomerType => {
    const serverType = snapshotValue()?.billing?.account?.customerType;
    if (hasEstablishedProfile() && serverType) return serverType;
    return customerTypeDraft() ?? serverType ?? "individual";
  };
  const country = (): string => {
    const serverCountry = snapshotValue()?.billing?.account?.taxJurisdiction;
    if (hasEstablishedProfile() && serverCountry) return serverCountry;
    return countryDraft() ?? serverCountry ?? "";
  };
  const autoRecharge = (): CommercialBillingAutoRechargeSettings | undefined =>
    autoRechargeDraft() ??
    snapshotValue()?.billing?.credits.autoRecharge;
  createEffect(
    on(
      () => [props.basePath, props.workspaceId] as const,
      () => {
        setCustomerTypeDraft(undefined);
        setCountryDraft(undefined);
        setAutoRechargeDraft(undefined);
      },
      { defer: true },
    ),
  );
  createEffect(() => {
    if (!snapshot.loading) {
      props.onSettled?.();
    }
  });

  const transactions = createCommercialBillingTransactions(() => ({
    basePath: props.basePath,
    workspaceId: props.workspaceId,
  }));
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
  const serverAutoRecharge = createMemo(
    () => completeSnapshot()?.billing.credits.autoRecharge,
  );
  const savedAutoRechargeSummary = createMemo(() =>
    formatAutoRechargeSummary(serverAutoRecharge() ?? autoRecharge()),
  );
  const snapshotLoadErrors = createMemo((): readonly string[] => {
    const configError = snapshotValue()?.errors?.configuration;
    const summaryError = snapshotValue()?.errors?.summary;
    const messages: string[] = [];
    if (configError) {
      messages.push(friendlyError(configError, t).message);
    }
    if (summaryError) {
      const message = friendlyError(summaryError, t).message;
      if (!messages.includes(message)) messages.push(message);
    }
    return messages;
  });
  const lowCredit = createMemo(() => {
    const current = completeSnapshot();
    const settings = serverAutoRecharge();
    if (
      !current?.billing.configured ||
      current.billing.account?.usageAllowed === false ||
      !settings
    ) {
      return false;
    }
    return current.billing.credits.availableUsdMicros <= settings.thresholdUsdMicros;
  });
  const lowCreditMessage = createMemo(() => {
    return serverAutoRecharge()?.enabled === true
      ? t("billing.commercial.lowCredit.autoRecharge")
      : t("billing.commercial.lowCredit.manual");
  });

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

  const beginCheckout = async (amountUsdMicros: number) => {
    if (checkoutAmount() || requests.signal.aborted) return;
    const sessionIsCurrent = currentSessionCheck();
    const targetBasePath = props.basePath;
    const targetWorkspaceId = props.workspaceId;
    const isCurrent = () =>
      !requests.signal.aborted &&
      sessionIsCurrent() &&
      props.basePath === targetBasePath &&
      props.workspaceId === targetWorkspaceId;
    setCheckoutAmount(amountUsdMicros);
    setCheckoutResult(undefined);
    setActionError(undefined);
    setAutoRechargeSaved(false);
    try {
      const origin = window.location.origin;
      const destination = await beginCommercialBillingCheckout({
        basePath: targetBasePath,
        workspaceId: targetWorkspaceId,
        amountUsdMicros,
        customerType: customerType(),
        country: country(),
        successUrl: checkoutReturnUrl(targetWorkspaceId, "success", origin)
          .href,
        cancelUrl: checkoutReturnUrl(targetWorkspaceId, "cancelled", origin)
          .href,
        signal: requests.signal,
      });
      if (!isCurrent()) {
        if (!requests.signal.aborted) setCheckoutAmount(undefined);
        return;
      }
      window.location.assign(destination);
      schedulePostNavigateReset(() => setCheckoutAmount(undefined));
    } catch (error) {
      if (isCurrent()) setActionError(friendlyError(error, t).message);
      if (!requests.signal.aborted) setCheckoutAmount(undefined);
    }
  };

  const openPortal = async () => {
    if (portalBusy() || requests.signal.aborted) return;
    const sessionIsCurrent = currentSessionCheck();
    const targetBasePath = props.basePath;
    const targetWorkspaceId = props.workspaceId;
    const isCurrent = () =>
      !requests.signal.aborted &&
      sessionIsCurrent() &&
      props.basePath === targetBasePath &&
      props.workspaceId === targetWorkspaceId;
    setPortalBusy(true);
    setCheckoutResult(undefined);
    setActionError(undefined);
    setAutoRechargeSaved(false);
    try {
      const destination = await openCommercialBillingPortal({
        basePath: targetBasePath,
        workspaceId: targetWorkspaceId,
        returnUrl: billingReturnUrl(targetWorkspaceId, window.location.origin)
          .href,
        signal: requests.signal,
      });
      if (!isCurrent()) {
        if (!requests.signal.aborted) setPortalBusy(false);
        return;
      }
      window.location.assign(destination);
      schedulePostNavigateReset(() => setPortalBusy(false));
    } catch (error) {
      if (isCurrent()) setActionError(friendlyError(error, t).message);
      if (!requests.signal.aborted) setPortalBusy(false);
    }
  };

  const saveAutoRecharge = async () => {
    const settings = autoRecharge();
    if (!settings || settingsBusy() || requests.signal.aborted) return;
    const sessionIsCurrent = currentSessionCheck();
    const targetBasePath = props.basePath;
    const targetWorkspaceId = props.workspaceId;
    const isCurrent = () =>
      !requests.signal.aborted &&
      sessionIsCurrent() &&
      props.basePath === targetBasePath &&
      props.workspaceId === targetWorkspaceId;
    setSettingsBusy(true);
    setActionError(undefined);
    setAutoRechargeSaved(false);
    try {
      const saved = await updateCommercialBillingAutoRecharge({
        basePath: targetBasePath,
        workspaceId: targetWorkspaceId,
        ...settings,
        signal: requests.signal,
      });
      if (!isCurrent()) return;
      setAutoRechargeDraft(saved);
      await refetch();
      if (!isCurrent()) return;
      setAutoRechargeDraft(undefined);
      setAutoRechargeSaved(true);
    } catch (error) {
      if (isCurrent()) setActionError(friendlyError(error, t).message);
    } finally {
      if (!requests.signal.aborted) setSettingsBusy(false);
    }
  };

  const updateAutoRecharge = (
    patch: Partial<CommercialBillingAutoRechargeSettings>,
  ) => {
    if (settingsBusy()) return;
    const current =
      autoRecharge() ??
      snapshotValue()?.configuration?.credits.autoRecharge.defaultSettings;
    if (!current) return;
    setAutoRechargeSaved(false);
    const next = { ...current, ...patch };
    if (next.monthlyLimitUsdMicros < next.rechargeUsdMicros) {
      const limitOptions =
        snapshotValue()?.configuration?.credits.autoRecharge
          .monthlyLimitOptionsUsdMicros ?? [];
      const clampedLimit =
        limitOptions.find((option) => option >= next.rechargeUsdMicros) ??
        next.rechargeUsdMicros;
      setAutoRechargeDraft({ ...next, monthlyLimitUsdMicros: clampedLimit });
      return;
    }
    setAutoRechargeDraft(next);
  };

  const handleTransactionToggle = (event: Event) => {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (details?.open) transactions.open();
  };

  return (
    <section class="wb-billing-native" aria-label={props.title}>
      <Show when={checkoutResult() === "success"}>
        <Toast tone="success" onDismiss={() => setCheckoutResult(undefined)}>
          {t("billing.commercial.checkout.success")}
        </Toast>
      </Show>
      <Show when={checkoutResult() === "cancelled"}>
        <Toast tone="neutral" onDismiss={() => setCheckoutResult(undefined)}>
          {t("billing.commercial.checkout.cancelled")}
        </Toast>
      </Show>
      <Show when={actionError()}>
        {(message) => (
          <Toast tone="error" onDismiss={() => setActionError(undefined)}>
            {t("billing.commercial.actionError", { message: message() })}
          </Toast>
        )}
      </Show>
      <Show when={snapshot.error}>
        <Toast tone="error">
          {t("billing.commercial.loadError", {
            message: friendlyError(snapshot.error, t).message,
          })}
          <Button
            size="sm"
            variant="secondary"
            busy={snapshot.loading}
            onClick={() => void refetch()}
          >
            {t("common.retry")}
          </Button>
        </Toast>
      </Show>
      <For each={snapshotLoadErrors()}>
        {(message) => (
          <Toast tone="error">
            {t("billing.commercial.loadError", { message })}
            <Button
              size="sm"
              variant="secondary"
              busy={snapshot.loading}
              onClick={() => void refetch()}
            >
              {t("common.retry")}
            </Button>
          </Toast>
        )}
      </For>
      <Show when={snapshot.loading && !snapshotValue()}>
        <Card class="wb-billing-loading">
          <Skeleton variant="row" count={2} />
          <Skeleton variant="card" />
        </Card>
      </Show>

      <Show when={configurationOnly()}>
        {(configuration) => (
          <Card class="wb-billing-add">
            <CardHeader
              title={props.title}
              subtitle={
                props.description ?? t("billing.commercial.description")
              }
            />
            <div class="wb-billing-amount-picker" aria-disabled="true">
              <For each={configuration().credits.purchaseOptionsUsdMicros}>
                {(amount) => (
                  <Button
                    class="wb-billing-amount"
                    variant="secondary"
                    disabled
                  >
                    <strong>{formatUsdMicros(amount)}</strong>
                    <span>{t("billing.commercial.credits.add")}</span>
                  </Button>
                )}
              </For>
            </div>
          </Card>
        )}
      </Show>

      <Show when={completeSnapshot()}>
        {(data) => (
          <>
            <Show when={!data().billing.configured}>
              <Toast tone="neutral">
                {t("billing.commercial.unavailable")}
              </Toast>
            </Show>
            <Show when={data().billing.account}>
              {(account) => (
                <Show when={!account().usageAllowed}>
                  <Toast tone="error">
                    <span>{billingAccountBlockingMessage(account())}</span>
                    <Button
                      variant="primary"
                      size="sm"
                      busy={portalBusy()}
                      icon={<CreditCard size={16} />}
                      onClick={() => void openPortal()}
                    >
                      {t("billing.commercial.manage")}
                    </Button>
                  </Toast>
                </Show>
              )}
            </Show>
            <Show when={lowCredit()}>
              <Toast tone="neutral">
                {lowCreditMessage()}
              </Toast>
            </Show>

            <Card class="wb-billing-wallet">
              <CardHeader
                title={props.title}
                subtitle={
                  props.description ?? t("billing.commercial.description")
                }
              />
              <div class="wb-billing-wallet-main">
                <div class="wb-billing-balance">
                  <span class="wb-billing-kicker">
                    {t("billing.commercial.balance.available")}
                  </span>
                  <strong>
                    {formatUsdMicros(data().billing.credits.availableUsdMicros)}
                  </strong>
                  <span class="wb-billing-price">
                    {t("billing.commercial.balance.noExpiry")}
                  </span>
                </div>
                <div class="wb-billing-wallet-state">
                  <Show when={data().billing.account}>
                    {(account) => (
                      <Badge tone={account().usageAllowed ? "ok" : "danger"}>
                        {billingAccountStatusLabel(account())}
                      </Badge>
                    )}
                  </Show>
                </div>
              </div>
              <dl class="wb-billing-stats">
                <div>
                  <dt>{t("billing.commercial.balance.reserved")}</dt>
                  <dd>
                    {formatUsdMicros(data().billing.credits.reservedUsdMicros)}
                  </dd>
                </div>
              </dl>
            </Card>

            <Card class="wb-billing-add">
              <CardHeader
                title={t("billing.commercial.credits.title")}
                subtitle={t("billing.commercial.credits.subtitle")}
                actions={<WalletCards size={20} aria-hidden="true" />}
              />
              <Show when={!hasEstablishedProfile()}>
                <div class="wb-billing-profile">
                  <div class="wb-billing-profile-heading">
                    <strong>{t("billing.commercial.profile.title")}</strong>
                    <span>{t("billing.commercial.profile.hint")}</span>
                  </div>
                  <div class="wb-billing-form-grid">
                    <FormField
                      label={t("billing.commercial.customerType.label")}
                    >
                      <Select
                        name="billingCustomerType"
                        value={customerType()}
                        onInput={(event) =>
                          setCustomerTypeDraft(
                            event.currentTarget
                              .value as CommercialBillingCustomerType,
                          )
                        }
                      >
                        <option value="individual">
                          {t("billing.commercial.customerType.individual")}
                        </option>
                        <option value="business">
                          {t("billing.commercial.customerType.business")}
                        </option>
                      </Select>
                    </FormField>
                    <FormField
                      label={t("billing.commercial.country.label")}
                      required
                    >
                      <Select
                        name="billingCountry"
                        value={country()}
                        onInput={(event) =>
                          setCountryDraft(event.currentTarget.value)
                        }
                      >
                        <option value="">
                          {t("billing.commercial.country.select")}
                        </option>
                        <For
                          each={
                            data().configuration.countryMatrix
                              ?.supportedCountries ?? []
                          }
                        >
                          {(code) => (
                            <option value={code}>{countryLabel(code)}</option>
                          )}
                        </For>
                      </Select>
                    </FormField>
                  </div>
                </div>
              </Show>
              <div
                class="wb-billing-amount-picker"
                aria-label={t("billing.commercial.credits.choose")}
              >
                <For
                  each={data().configuration.credits.purchaseOptionsUsdMicros}
                >
                  {(amount) => (
                    <Button
                      class="wb-billing-amount"
                      variant="primary"
                      busy={checkoutAmount() === amount}
                      disabled={
                        !data().billing.configured ||
                        country() === "" ||
                        (checkoutAmount() !== undefined &&
                          checkoutAmount() !== amount)
                      }
                      onClick={() => void beginCheckout(amount)}
                    >
                      <strong>{formatUsdMicros(amount)}</strong>
                      <span>{t("billing.commercial.credits.add")}</span>
                    </Button>
                  )}
                </For>
              </div>
              <Show when={data().billing.configured && country() === ""}>
                <p class="wb-billing-tax-note" role="status">
                  {t(
                    (data().configuration.countryMatrix?.supportedCountries
                      .length ?? 0) === 0
                      ? "billing.commercial.unavailable"
                      : "billing.commercial.country.select",
                  )}
                </p>
              </Show>
              <p class="wb-billing-tax-note">
                {t("billing.commercial.credits.taxNote")}
              </p>
            </Card>

            <Card class="wb-billing-auto">
              <details class="wb-billing-auto-disclosure">
                <summary>
                  <span>
                    <RefreshCw size={18} aria-hidden="true" />
                    <span>
                      <strong>{t("billing.commercial.autoRecharge.title")}</strong>
                      <small>
                        {t("billing.commercial.autoRecharge.subtitle")}
                      </small>
                    </span>
                  </span>
                  <Badge
                    tone={
                      serverAutoRecharge()?.enabled === true ? "ok" : "muted"
                    }
                  >
                    {serverAutoRecharge()?.enabled === true
                      ? t("billing.commercial.autoRecharge.on")
                      : t("billing.commercial.autoRecharge.off")}
                  </Badge>
                </summary>
                <div class="wb-billing-auto-body">
                  <Checkbox
                    label={t("billing.commercial.autoRecharge.enable")}
                    checked={autoRecharge()?.enabled ?? false}
                    disabled={
                      settingsBusy() ||
                      (!data().billing.credits.paymentMethodReady &&
                        autoRecharge()?.enabled !== true &&
                        serverAutoRecharge()?.enabled !== true)
                    }
                    onInput={(event) => {
                      const nextEnabled = event.currentTarget.checked;
                      if (
                        nextEnabled &&
                        !data().billing.credits.paymentMethodReady &&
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
                  <Show when={!data().billing.credits.paymentMethodReady}>
                    <span>
                      {t("billing.commercial.autoRecharge.requiresCard")}
                    </span>
                  </Show>
                  <Show when={autoRecharge()?.enabled}>
                    <div class="wb-billing-auto-summary">
                      <RefreshCw size={16} aria-hidden="true" />
                      <span>{autoRechargeSummary()}</span>
                    </div>
                    <div class="wb-billing-form-grid">
                      <FormField
                        label={t("billing.commercial.autoRecharge.threshold")}
                      >
                        <Select
                          value={autoRecharge()?.thresholdUsdMicros}
                          disabled={settingsBusy()}
                          onInput={(event) =>
                            updateAutoRecharge({
                              thresholdUsdMicros: Number(
                                event.currentTarget.value,
                              ),
                            })
                          }
                        >
                          <For
                            each={
                              data().configuration.credits.autoRecharge
                                .thresholdOptionsUsdMicros
                            }
                          >
                            {(amount) => (
                              <option
                                value={amount}
                                selected={
                                  autoRecharge()?.thresholdUsdMicros === amount
                                }
                              >
                                {formatUsdMicros(amount)}
                              </option>
                            )}
                          </For>
                        </Select>
                      </FormField>
                      <FormField
                        label={t("billing.commercial.autoRecharge.amount")}
                      >
                        <Select
                          value={autoRecharge()?.rechargeUsdMicros}
                          disabled={settingsBusy()}
                          onInput={(event) =>
                            updateAutoRecharge({
                              rechargeUsdMicros: Number(
                                event.currentTarget.value,
                              ),
                            })
                          }
                        >
                          <For
                            each={
                              data().configuration.credits.autoRecharge
                                .rechargeOptionsUsdMicros
                            }
                          >
                            {(amount) => (
                              <option
                                value={amount}
                                selected={
                                  autoRecharge()?.rechargeUsdMicros === amount
                                }
                              >
                                {formatUsdMicros(amount)}
                              </option>
                            )}
                          </For>
                        </Select>
                      </FormField>
                      <FormField
                        label={t(
                          "billing.commercial.autoRecharge.monthlyLimit",
                        )}
                      >
                        <Select
                          value={autoRecharge()?.monthlyLimitUsdMicros}
                          disabled={settingsBusy()}
                          onInput={(event) =>
                            updateAutoRecharge({
                              monthlyLimitUsdMicros: Number(
                                event.currentTarget.value,
                              ),
                            })
                          }
                        >
                          <For
                            each={
                              data().configuration.credits.autoRecharge
                                .monthlyLimitOptionsUsdMicros
                            }
                          >
                            {(amount) => (
                              <option
                                value={amount}
                                disabled={
                                  amount <
                                  (autoRecharge()?.rechargeUsdMicros ?? 0)
                                }
                                selected={
                                  autoRecharge()?.monthlyLimitUsdMicros === amount
                                }
                              >
                                {formatUsdMicros(amount)}
                              </option>
                            )}
                          </For>
                        </Select>
                      </FormField>
                    </div>
                  </Show>
                  <Show when={autoRechargeSaved()}>
                    <Toast
                      tone="success"
                      onDismiss={() => setAutoRechargeSaved(false)}
                    >
                      {`${t("billing.commercial.autoRecharge.title")}: ${savedAutoRechargeSummary()}`}
                    </Toast>
                  </Show>
                  <Button
                    variant="secondary"
                    busy={settingsBusy()}
                    disabled={
                      !data().billing.account ||
                      !autoRecharge() ||
                      (autoRecharge()?.enabled === true &&
                        !data().billing.credits.paymentMethodReady)
                    }
                    onClick={() => void saveAutoRecharge()}
                  >
                    {t("billing.commercial.autoRecharge.save")}
                  </Button>
                </div>
              </details>
            </Card>

            <Card class="wb-billing-history">
              <details
                class="wb-billing-disclosure"
                onToggle={handleTransactionToggle}
              >
                <summary>
                  <span>
                    <ReceiptText size={18} aria-hidden="true" />
                    <span>
                      <strong>{t("billing.commercial.transaction.title")}</strong>
                      <small>
                        {t("billing.commercial.transaction.subtitle")}
                      </small>
                    </span>
                  </span>
                  <span>{t("common.details")}</span>
                </summary>
                <Show when={transactions.opened()}>
                  <div class="wb-billing-history-body">
                    <DataTable
                      class="wb-billing-table wb-billing-transactions-table"
                      columns={transactionColumns()}
                      rows={transactions.items()}
                      loading={transactions.loading()}
                      error={
                        transactions.error()
                          ? t("billing.commercial.transaction.error", {
                              message: friendlyError(transactions.error(), t)
                                .message,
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
                        onClick={() => void transactions.retry()}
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
                            onClick={() => void transactions.retry()}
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
                </Show>
              </details>
            </Card>

            <Card class="wb-billing-history">
              <details class="wb-billing-disclosure">
                <summary>
                  <span>
                    <ReceiptText size={18} aria-hidden="true" />
                    <span>
                      <strong>{t("billing.commercial.payment.title")}</strong>
                      <small>
                        {t("billing.commercial.payment.count", {
                          count: data().billing.payments.length,
                        })}
                      </small>
                    </span>
                  </span>
                  <span>{t("common.details")}</span>
                </summary>
                <div class="wb-billing-history-body">
                  <div class="wb-billing-payment-actions">
                    <Badge
                      tone={
                        data().billing.credits.paymentMethodReady
                          ? "ok"
                          : "muted"
                      }
                    >
                      {data().billing.credits.paymentMethodReady
                        ? t("billing.commercial.paymentMethod.ready")
                        : t("billing.commercial.paymentMethod.missing")}
                    </Badge>
                    <Show when={data().billing.account}>
                      <Button
                        variant="secondary"
                        busy={portalBusy()}
                        icon={<CreditCard size={16} />}
                        onClick={() => void openPortal()}
                      >
                        {t("billing.commercial.manage")}
                      </Button>
                    </Show>
                  </div>
                  <p>{t("billing.commercial.payment.subtitle")}</p>
                  <DataTable
                    class="wb-billing-table"
                    columns={paymentColumns()}
                    rows={data().billing.payments}
                    rowKey={(payment) => payment.id}
                    empty={t("billing.commercial.payment.empty")}
                  />
                </div>
              </details>
            </Card>
          </>
        )}
      </Show>
    </section>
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

function billingAccountStatusLabel(account: CommercialBillingAccount): string {
  const key: MessageKey =
    account.status === "active"
      ? "billing.commercial.account.status.active"
      : account.status === "trialing"
        ? "billing.commercial.account.status.trialing"
        : account.status === "past_due"
          ? "billing.commercial.account.status.pastDue"
          : account.status === "disabled"
            ? "billing.commercial.account.status.disabled"
            : "billing.commercial.status.unknown";
  return t(key);
}

function billingAccountBlockingMessage(
  account: CommercialBillingAccount,
): string {
  const key: MessageKey =
    account.suspensionReason === "payment_disputed"
      ? "billing.commercial.account.blocked.paymentDisputed"
      : account.suspensionReason === "payment_past_due"
        ? "billing.commercial.account.blocked.paymentPastDue"
        : account.suspensionReason === "billing_disabled"
          ? "billing.commercial.account.blocked.disabled"
          : "billing.commercial.account.blocked.suspended";
  return t(key);
}

function countryLabel(country: string): string {
  try {
    return (
      new Intl.DisplayNames([intlLocale()], { type: "region" }).of(country) ??
      country
    );
  } catch {
    return country;
  }
}

function initialCheckoutResult(): "success" | "cancelled" | undefined {
  if (typeof window === "undefined") return undefined;
  const result = new URLSearchParams(window.location.search).get("checkout");
  return result === "success" || result === "cancelled" ? result : undefined;
}
