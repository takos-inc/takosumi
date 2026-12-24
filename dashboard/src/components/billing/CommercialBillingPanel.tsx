import "./CommercialBillingPanel.css";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  ErrorBoundary,
  For,
  lazy,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
} from "solid-js";
import {
  CreditCard,
  ReceiptText,
  RefreshCw,
  WalletCards,
} from "lucide-solid";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  FormField,
  Select,
  Skeleton,
  Toast,
} from "../ui/index.ts";
import {
  beginCommercialBillingCheckout,
  type CommercialBillingAccount,
  type CommercialBillingConfiguration,
  type CommercialBillingCustomerType,
  type CommercialBillingSummary,
  loadCommercialBilling,
  openCommercialBillingPortal,
} from "../../lib/commercial-billing.ts";
import { formatUsdMicros } from "../../lib/billing-format.ts";
import { intlLocale, type MessageKey, t } from "../../i18n/index.ts";
import { friendlyError } from "../../lib/error-copy-core.ts";
import {
  billingReturnUrl,
  checkoutReturnUrl,
} from "../../lib/billing-return-url.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../lib/chunk-reload.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { settledOrUndefined } from "../../lib/resource-read.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import { currentSessionCheck } from "../../views/account/lib/session.ts";

const POST_NAVIGATE_RESET_MS = 2_000;

const CommercialBillingDetails = lazy(
  routeModule(() => import("./CommercialBillingDetails.tsx")),
);

const preloadCommercialBillingDetails = () => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void CommercialBillingDetails.preload().catch(() => {});
};

function CommercialBillingDetailsLoadError(props: {
  readonly err: unknown;
  readonly reset: () => void;
}) {
  const unrequested = props.err instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.err)) ||
      isLikelyStaleAssetError(props.err));
  const offline = createOfflineState();
  if (staleAsset) {
    if (!offline()) reloadForStaleAsset(props.err);
    onCleanup(() => cancelDashboardRecovery(props.err));
  }
  const handleRetry = (
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) => {
    if (offline()) return;
    const details = event.currentTarget.closest<HTMLDetailsElement>("details");
    const hadFocus = document.activeElement === event.currentTarget;
    props.reset();
    if (!hadFocus) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement
      ) {
        return;
      }
      details?.querySelector<HTMLElement>("summary")?.focus({
        preventScroll: true,
      });
    });
  };
  return (
    <div
      class="wb-billing-history-body"
      data-testid="commercial-billing-details-load-error"
    >
      <Toast tone="error">
        {offline() || unrequested
          ? t("errorBoundary.routeOffline")
          : t("billing.commercial.loadError", {
              message: friendlyError(props.err, t).message,
            })}
        <Show
          when={staleAsset}
          fallback={
            <Button
              size="sm"
              variant="secondary"
              type="button"
              disabled={offline()}
              onClick={handleRetry}
            >
              {t("common.retry")}
            </Button>
          }
        >
          <Button
            size="sm"
            variant="secondary"
            type="button"
            busy={checkingDashboardAsset(props.err)}
            disabled={offline()}
            onClick={() => reloadDashboard(props.err)}
          >
            {t("errorBoundary.reload")}
          </Button>
        </Show>
      </Toast>
    </div>
  );
}

interface Props {
  readonly basePath: `/${string}`;
  readonly workspaceId: string;
  readonly title: string;
  readonly description?: string;
  readonly onSettled?: () => void;
}

type CompleteCommercialBillingSnapshot = {
  readonly configuration: CommercialBillingConfiguration;
  readonly billing: CommercialBillingSummary;
};

export default function CommercialBillingPanel(props: Props) {
  const requests = new AbortController();
  let panelSectionRef: HTMLElement | undefined;
  let walletHeadingRef: HTMLSpanElement | undefined;
  let configHeadingRef: HTMLSpanElement | undefined;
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
  const [customerTypeDraft, setCustomerTypeDraft] = createSignal<
    CommercialBillingCustomerType | undefined
  >(undefined);
  const [countryDraft, setCountryDraft] = createSignal<string | undefined>(
    undefined,
  );
  const [checkoutAmount, setCheckoutAmount] = createSignal<number>();
  const [portalBusy, setPortalBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal<string>();
  const [autoRechargeSaved, setAutoRechargeSaved] = createSignal(false);
  const [autoRechargeOpened, setAutoRechargeOpened] = createSignal(false);
  const [transactionsOpened, setTransactionsOpened] = createSignal(false);
  const [paymentsOpened, setPaymentsOpened] = createSignal(false);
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

  // SolidJS throws when an errored resource accessor is read and suspends
  // ancestor <Suspense> on raw `snapshot()`. Use `settledOrUndefined` so
  // failures stay local and refetches never collapse the panel into skeletons.
  const snapshotValue = createMemo(() => {
    if (snapshot.error) return undefined;
    return settledOrUndefined(snapshot);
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
  // Derive profile synchronously from the resolved snapshot so the wallet
  // card, low-credit notice, and country hint paint settled on the very first
  // frame without a post-paint effect shift. Once a billing profile is
  // established on the server, return server values directly so stale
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
  createEffect(
    on(
      () => [props.basePath, props.workspaceId] as const,
      () => {
        setCustomerTypeDraft(undefined);
        setCountryDraft(undefined);
        setAutoRechargeSaved(false);
      },
      { defer: true },
    ),
  );
  createEffect(() => {
    if (!completeSnapshot()) {
      setAutoRechargeOpened(false);
      setTransactionsOpened(false);
      setPaymentsOpened(false);
    }
  });
  createEffect(() => {
    if (!snapshot.loading) {
      props.onSettled?.();
    }
  });

  const serverAutoRecharge = createMemo(
    () => completeSnapshot()?.billing.credits.autoRecharge,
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
    return (
      current.billing.credits.availableUsdMicros <= settings.thresholdUsdMicros
    );
  });
  const lowCreditMessage = createMemo(() => {
    return serverAutoRecharge()?.enabled === true
      ? t("billing.commercial.lowCredit.autoRecharge")
      : t("billing.commercial.lowCredit.manual");
  });

  const retrySnapshot = (button: HTMLButtonElement) => {
    if (snapshot.loading || requests.signal.aborted) return;
    const hadFocus =
      typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetch()).finally(() => {
      if (
        !hadFocus ||
        requests.signal.aborted ||
        typeof document === "undefined"
      ) {
        return;
      }
      queueMicrotask(() => {
        if (requests.signal.aborted || button.isConnected) return;
        const active = document.activeElement;
        if (
          active &&
          active !== document.body &&
          active !== document.documentElement
        ) {
          return;
        }
        const target =
          (walletHeadingRef?.isConnected ? walletHeadingRef : undefined) ??
          (configHeadingRef?.isConnected ? configHeadingRef : undefined) ??
          (panelSectionRef?.isConnected ? panelSectionRef : undefined);
        target?.focus({ preventScroll: true });
      });
    });
  };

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

  const handleAutoRechargeToggle = (event: Event) => {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (details?.open) setAutoRechargeOpened(true);
  };
  const handleTransactionToggle = (event: Event) => {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (details?.open) setTransactionsOpened(true);
  };
  const handlePaymentsToggle = (event: Event) => {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (details?.open) setPaymentsOpened(true);
  };

  return (
    <section
      ref={panelSectionRef}
      tabindex="-1"
      class="wb-billing-native"
      aria-label={props.title}
    >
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
            onClick={(event) => retrySnapshot(event.currentTarget)}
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
              onClick={(event) => retrySnapshot(event.currentTarget)}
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
              title={
                <span ref={configHeadingRef} tabindex="-1">
                  {props.title}
                </span>
              }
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
              <Toast tone="neutral">{lowCreditMessage()}</Toast>
            </Show>

            <Card class="wb-billing-wallet">
              <CardHeader
                title={
                  <span ref={walletHeadingRef} tabindex="-1">
                    {props.title}
                  </span>
                }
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
              <details
                class="wb-billing-auto-disclosure"
                onToggle={handleAutoRechargeToggle}
              >
                <summary
                  onPointerEnter={preloadCommercialBillingDetails}
                  onFocus={preloadCommercialBillingDetails}
                  onTouchStart={preloadCommercialBillingDetails}
                >
                  <span>
                    <RefreshCw size={18} aria-hidden="true" />
                    <span>
                      <strong>
                        {t("billing.commercial.autoRecharge.title")}
                      </strong>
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
                <Show when={autoRechargeOpened()}>
                  <ErrorBoundary
                    fallback={(err, reset) => (
                      <CommercialBillingDetailsLoadError
                        err={err}
                        reset={reset}
                      />
                    )}
                  >
                    <Suspense
                      fallback={
                        <div class="wb-billing-history-body">
                          <Skeleton variant="row" count={2} />
                        </div>
                      }
                    >
                      <CommercialBillingDetails
                        section="autoRecharge"
                        basePath={props.basePath}
                        workspaceId={props.workspaceId}
                        configuration={data().configuration}
                        billing={data().billing}
                        saved={autoRechargeSaved()}
                        onSavedChange={setAutoRechargeSaved}
                        onActionError={setActionError}
                        onRefetch={() => refetch()}
                        signal={requests.signal}
                      />
                    </Suspense>
                  </ErrorBoundary>
                </Show>
              </details>
            </Card>

            <Card class="wb-billing-history">
              <details
                class="wb-billing-disclosure"
                onToggle={handleTransactionToggle}
              >
                <summary
                  onPointerEnter={preloadCommercialBillingDetails}
                  onFocus={preloadCommercialBillingDetails}
                  onTouchStart={preloadCommercialBillingDetails}
                >
                  <span>
                    <ReceiptText size={18} aria-hidden="true" />
                    <span>
                      <strong>
                        {t("billing.commercial.transaction.title")}
                      </strong>
                      <small>
                        {t("billing.commercial.transaction.subtitle")}
                      </small>
                    </span>
                  </span>
                  <span>{t("common.details")}</span>
                </summary>
                <Show when={transactionsOpened()}>
                  <ErrorBoundary
                    fallback={(err, reset) => (
                      <CommercialBillingDetailsLoadError
                        err={err}
                        reset={reset}
                      />
                    )}
                  >
                    <Suspense
                      fallback={
                        <div class="wb-billing-history-body">
                          <Skeleton variant="row" count={2} />
                        </div>
                      }
                    >
                      <CommercialBillingDetails
                        section="transactions"
                        basePath={props.basePath}
                        workspaceId={props.workspaceId}
                      />
                    </Suspense>
                  </ErrorBoundary>
                </Show>
              </details>
            </Card>

            <Card class="wb-billing-history">
              <details
                class="wb-billing-disclosure"
                onToggle={handlePaymentsToggle}
              >
                <summary
                  onPointerEnter={preloadCommercialBillingDetails}
                  onFocus={preloadCommercialBillingDetails}
                  onTouchStart={preloadCommercialBillingDetails}
                >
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
                <Show when={paymentsOpened()}>
                  <ErrorBoundary
                    fallback={(err, reset) => (
                      <CommercialBillingDetailsLoadError
                        err={err}
                        reset={reset}
                      />
                    )}
                  >
                    <Suspense
                      fallback={
                        <div class="wb-billing-history-body">
                          <Skeleton variant="row" count={2} />
                        </div>
                      }
                    >
                      <CommercialBillingDetails
                        section="payments"
                        billing={data().billing}
                        portalBusy={portalBusy()}
                        onOpenPortal={() => void openPortal()}
                      />
                    </Suspense>
                  </ErrorBoundary>
                </Show>
              </details>
            </Card>
          </>
        )}
      </Show>
    </section>
  );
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
