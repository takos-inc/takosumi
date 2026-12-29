import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { formatDate, formatDateTime, t, type MessageKey } from "../../../i18n/index.ts";
import { formatUsdMicros } from "../../../lib/billing-format.ts";
import {
  WebBillingError, recordedBillingTotal, webBillingCapInput, webBillingCapMicros, webBillingMoney,
  webBillingPaymentUrl, webBillingRequest, webBillingRequestId,
  type WebBillingPlan, type WebBillingQuote, type WebBillingRate, type WebBillingService,
} from "../../../lib/web-billing.ts";
import { currentSessionCheck, readSession } from "../../account/lib/session.ts";
import "./WebBillingPanel.css";

type Intent = "management" | "runtime" | "both";
type Payment = NonNullable<WebBillingPlan["breakdown"]>["payments"][number];
const contractStatus = {
  unstarted: "billing.web.status.unstarted",
  current: "billing.web.status.current",
  due: "billing.web.status.due",
  pending: "billing.web.status.pending",
  failed: "billing.web.status.failed",
  "action-required": "billing.web.status.action-required",
  stopped: "billing.web.status.stopped",
} as const satisfies Record<WebBillingPlan["state"], MessageKey>;
const paymentKind = {
  activation: "billing.web.paymentKind.activation",
  renewal: "billing.web.paymentKind.renewal",
  threshold: "billing.web.paymentKind.threshold",
  final: "billing.web.paymentKind.final",
} as const satisfies Record<Payment["kind"], MessageKey>;
const paymentStatus = {
  paid: "billing.web.paymentStatus.paid",
  pending: "billing.web.paymentStatus.pending",
  failed: "billing.web.paymentStatus.failed",
  "action-required": "billing.web.paymentStatus.action-required",
  voided: "billing.web.paymentStatus.voided",
} as const satisfies Record<Payment["status"], MessageKey>;
const PAYMENT_KEY = "takosumi.web-billing.payment.v1";
const PAYMENT_TTL = 15 * 60_000;
const SERVICES: WebBillingService[] = ["management", "runtime"];

function WebBillingRates(props: { readonly rows: WebBillingRate[]; readonly expanded?: boolean }) {
  const title = () => t("billing.web.rates", { count: String(props.rows.length) });
  return (
    <details class="web-billing-rates" open={props.expanded}>
      <summary>{title()}</summary>
      <dl role="region" tabindex="0" aria-label={title()}>
        <For each={props.rows}>{rate => (
          <div>
            <dt>{rate.label} <small>{rate.unit}</small></dt>
            <dd>{webBillingMoney(rate.amount) ?? t("billing.web.unknown")}</dd>
          </div>
        )}</For>
      </dl>
    </details>
  );
}

function paymentReturn(): {
  outcome: string | null; requestId?: string; quoteRequestId?: string; intent?: Intent;
  selected?: WebBillingService[]; maximum?: string;
} {
  const url = new URL(window.location.href);
  const outcome = url.searchParams.get("payment");
  if (outcome === "complete" || outcome === "cancelled") {
    url.searchParams.delete("payment");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  }
  let requestId: string | undefined;
  let quoteRequestId: string | undefined;
  let intent: Intent | undefined;
  let selected: WebBillingService[] | undefined;
  let maximum: string | undefined;
  try {
    const raw = sessionStorage.getItem(PAYMENT_KEY);
    if (!raw) return { outcome };
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return { outcome };
    const record = saved as Record<string, unknown>;
    if (record.subject === readSession()?.subject && typeof record.expiresAt === "number" &&
      record.expiresAt > Date.now()) {
      if (outcome === "cancelled") {
        sessionStorage.setItem(PAYMENT_KEY, JSON.stringify({ ...record, requestId: null }));
      } else {
        const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
        if (typeof record.requestId === "string" && id.test(record.requestId)) requestId = record.requestId;
        if (typeof record.quoteRequestId === "string" && id.test(record.quoteRequestId)) quoteRequestId = record.quoteRequestId;
      }
      if (record.intent === "management" || record.intent === "runtime" || record.intent === "both") {
        intent = record.intent;
      }
      const choices = record.selected;
      if (Array.isArray(choices) && choices.every(item => item === "management" || item === "runtime")) {
        selected = SERVICES.filter(item => choices.includes(item));
      }
      if (typeof record.maximum === "string" &&
        (record.maximum === "" || webBillingCapMicros(record.maximum) !== undefined)) {
        maximum = record.maximum;
      }
    }
  } catch { /* no usable local return state */ }
  return { outcome, requestId, quoteRequestId, intent, selected, maximum };
}

function errorKey(error: unknown): string {
  if (error instanceof WebBillingError) {
    if (error.status === 401) return "billing.web.error.session";
    if (error.status === 403) return "billing.web.error.access";
    if (error.status === 409) return "billing.web.error.changed";
    if (error.status === 429) return "billing.web.error.busy";
  }
  return "billing.web.error.unavailable";
}

export default function WebBillingPanel(props: {
  readonly accountOrigin: string;
  readonly intent?: Intent;
  readonly onAvailability?: (available: boolean) => void;
  readonly returnToApp?: JSX.Element;
}) {
  const [plan, setPlan] = createSignal<WebBillingPlan>();
  const [quote, setQuote] = createSignal<WebBillingQuote>();
  const [selected, setSelected] = createSignal<readonly WebBillingService[]>([]);
  const [maximum, setMaximum] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [loading, setLoading] = createSignal(true);
  const [absent, setAbsent] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [cancelChoice, setCancelChoice] = createSignal<WebBillingService>();
  const [resumeOptions, setResumeOptions] = createSignal<{
    handoff: string; items: { name: string; hostname: string; resources: number; review: string }[];
  }>();
  const [resumeChoice, setResumeChoice] = createSignal<number>();
  const [paymentPendingId, setPaymentPendingId] = createSignal<string>();
  const stillCurrent = currentSessionCheck();
  let alive = true;
  let resumeReadId = 0;
  let settlementCheck: ReturnType<typeof setTimeout> | undefined;
  const settleDelays = [1_000, 2_500, 5_000, 9_000] as const;
  let settlementReads = 0;
  // The processor may have accepted the request before Account has its final
  // receipt. Only re-read state, never resubmit an approval or a card.
  function checkSettlement() {
    clearTimeout(settlementCheck);
    const delay = settleDelays[settlementReads];
    if (delay === undefined || plan()?.state !== "pending") return;
    settlementCheck = setTimeout(() => {
      if (!alive || !stillCurrent() || document.hidden || busy() || loading() ||
        cancelChoice() || quote() || plan()?.state !== "pending") return;
      settlementReads++;
      void readState(false);
    }, delay);
  }
  let initialIntent = props.intent;
  let restoredSelection: WebBillingService[] | undefined;
  let restoredMaximum: string | undefined;
  onMount(() => {
    const returned = paymentReturn();
    initialIntent = returned.intent ?? props.intent;
    restoredSelection = returned.selected;
    restoredMaximum = returned.maximum;
    void (async () => {
      const ready = await readState(true);
      if (!ready || !stillCurrent() || absent()) return;
      if (returned.requestId && !plan()?.hasPaymentMethod) setPaymentPendingId(returned.requestId);
      if (returned.outcome !== "complete" || !returned.requestId) return;
      // Only a verified card setup for this exact draft can continue to a
      // non-binding quote. A return URL never authorizes a purchase.
      const confirmed = await confirmPayment(returned.requestId);
      if (!confirmed || !alive || !stillCurrent() || !returned.quoteRequestId ||
        !plan()?.hasPaymentMethod || !validDraft() || !returned.selected?.length ||
        returned.selected.length !== selected().length ||
        !returned.selected.every((service, index) => service === selected()[index]) ||
        !returned.maximum || webBillingCapMicros(returned.maximum) !==
          (plan()?.maximumMicros ?? webBillingCapMicros(maximum()))) return;
      await quoteSelection(returned.quoteRequestId);
    })();
  });
  onCleanup(() => { alive = false; clearTimeout(settlementCheck); });

  async function confirmPayment(requestId: string) {
    if (busy()) return false;
    setBusy(true);
    let confirmed = false;
    try {
      const reply = await webBillingRequest({ kind: "payment-confirm", requestId });
      if (reply.kind !== "accepted" || reply.action !== "payment-confirm") {
        throw new WebBillingError(503, "invalid_response");
      }
      if (!alive || !stillCurrent()) return false;
      try { sessionStorage.removeItem(PAYMENT_KEY); } catch { /* optional tab state */ }
      setPaymentPendingId(undefined);
      setError(undefined);
      confirmed = true;
    } catch (reason) {
      if (alive) setError(errorKey(reason));
    } finally {
      if (alive) {
        const fresh = await readState(false);
        confirmed = confirmed && fresh;
        setBusy(false);
      }
    }
    return confirmed;
  }

  async function readState(initial: boolean): Promise<boolean> {
    if (!alive || !stillCurrent()) return false;
    setLoading(true);
    try {
      const reply = await webBillingRequest();
      if (!alive || !stillCurrent()) return false;
      if (reply.kind !== "state") throw new WebBillingError(503, "invalid_response");
      setPlan(reply.plan);
      setQuote(undefined);
      setCancelChoice(undefined);
      if (reply.plan.state !== "pending") settlementReads = 0;
      checkSettlement();
      if (reply.plan.hasPaymentMethod) {
        try { sessionStorage.removeItem(PAYMENT_KEY); } catch { /* optional tab state */ }
        setPaymentPendingId(undefined);
      }
      setAbsent(false);
      props.onAvailability?.(true);
      if (reply.plan.active.runtime) void readResumeOptions();
      else setResumeOptions(undefined);
      if (initial) {
        setSelected(SERVICES.filter(service => reply.plan.available.includes(service) &&
          (restoredSelection ? restoredSelection.includes(service) :
            initialIntent === "both" || initialIntent === service)));
        setMaximum(reply.plan.maximumMicros === null ? (restoredMaximum ?? "") : webBillingCapInput(reply.plan.maximumMicros));
      } else {
        setSelected(previous => previous.filter(service => reply.plan.available.includes(service)));
      }
      return true;
    } catch (reason) {
      if (!alive || !stillCurrent()) return false;
      if (reason instanceof WebBillingError && reason.status === 404) {
        setAbsent(true);
        props.onAvailability?.(false);
      } else {
        setPlan(undefined);
        setQuote(undefined);
        setResumeOptions(undefined);
        setError(errorKey(reason));
      }
      return false;
    } finally {
      if (alive) setLoading(false);
    }
  }

  function toggle(service: WebBillingService) {
    setQuote(undefined);
    setSelected(previous => previous.includes(service)
      ? previous.filter(item => item !== service)
      : SERVICES.filter(item => previous.includes(item) || item === service));
  }

  async function quoteSelection(requestId = webBillingRequestId()) {
    const cap = plan()?.maximumMicros ?? webBillingCapMicros(maximum());
    if (!cap || cap < (plan()?.baseMicros ?? Number.POSITIVE_INFINITY) ||
      selected().length === 0 || busy()) {
      setError("billing.web.error.selection");
      return;
    }
    setError(undefined);
    setBusy(true);
    setQuote(undefined);
    const services = [...selected()];
    try {
      const reply = await webBillingRequest({ kind: "quote", requestId, services, maximumMicros: cap });
      if (alive && stillCurrent()) {
        if (reply.kind !== "quote" || reply.quote.maximumMicros !== cap ||
          reply.quote.services.length !== services.length ||
          !services.every(service => reply.quote.services.includes(service))) {
          throw new WebBillingError(503, "invalid_response");
        }
        setQuote(reply.quote);
      }
    } catch (reason) {
      if (alive) setError(errorKey(reason));
    } finally { if (alive) setBusy(false); }
  }

  async function mutate(command:
    | { kind: "approve"; orderId: string; review: string }
    | { kind: "cancel"; requestId: string; service: WebBillingService; review: string }
    | { kind: "resume"; review: string; handoff: string },
  ) {
    if (busy()) return;
    setBusy(true);
    setError(undefined);
    setQuote(undefined);
    setCancelChoice(undefined);
    setResumeOptions(undefined);
    resumeReadId++;
    try {
      const reply = await webBillingRequest(command);
      if (reply.kind !== "accepted" || reply.action !== command.kind) throw new WebBillingError(503, "invalid_response");
    } catch (reason) {
      if (alive) setError(errorKey(reason));
    } finally {
      // A response failure can follow a change. Only Account's fresh state is shown.
      if (alive) {
        await readState(false);
        setBusy(false);
      }
    }
  }

  async function setupPayment(requiresDraft = true) {
    if (busy()) return;
    if (requiresDraft && !validDraft()) { setError("billing.web.error.selection"); return; }
    const subject = readSession()?.subject;
    if (!subject) { setError("billing.web.error.session"); return; }
    const requestId = webBillingRequestId();
    setBusy(true);
    setError(undefined);
    try {
      const reply = await webBillingRequest({ kind: "payment", requestId });
      if (reply.kind !== "payment") throw new WebBillingError(503, "invalid_response");
      if (!alive || !stillCurrent()) return;
      const destination = webBillingPaymentUrl(reply.url, props.accountOrigin, plan()?.checkoutOrigin);
      if (!destination) throw new WebBillingError(503, "invalid_response");
      sessionStorage.setItem(PAYMENT_KEY, JSON.stringify({
        requestId: new URL(destination).origin === plan()?.checkoutOrigin ? requestId : null,
        quoteRequestId: requiresDraft ? webBillingRequestId() : null,
        subject, expiresAt: Date.now() + PAYMENT_TTL,
        intent: props.intent ?? null, selected: selected(), maximum: maximum(),
      }));
      window.location.assign(destination);
    } catch (reason) {
      if (alive) {
        setError(errorKey(reason));
        await readState(false);
      }
    } finally { if (alive) setBusy(false); }
  }

  async function readResumeOptions() {
    const readId = ++resumeReadId;
    try {
      const reply = await webBillingRequest({ kind: "resume-options" });
      if (reply.kind !== "resume-options") throw new WebBillingError(503, "invalid_response");
      if (alive && stillCurrent() && readId === resumeReadId) {
        setResumeOptions(reply.handoff && reply.items.length > 0
          ? { handoff: reply.handoff, items: reply.items } : undefined);
        setResumeChoice(undefined);
      }
    } catch { if (alive && readId === resumeReadId) setResumeOptions(undefined); }
  }

  const serviceName = (service: WebBillingService) =>
    t(service === "management" ? "billing.web.service.management" : "billing.web.service.runtime");
  const money = (amount: string) => webBillingMoney(amount) ?? t("billing.web.unknown");
  const validDraft = () => {
    const current = plan();
    const cap = current?.maximumMicros ?? webBillingCapMicros(maximum());
    return !!current && selected().length > 0 && cap !== undefined && cap >= current.baseMicros;
  };
  const resumeName = (name: string, hostname: string) =>
    /^app-[0-9a-z]{8,}$/iu.test(name) ? hostname : name;
  const recorded = () => {
    const current = plan();
    return current && recordedBillingTotal(current);
  };
  const isNew = (value: WebBillingPlan) => value.state === "unstarted" &&
    value.maximumMicros === null && value.basePaidMicros === 0 &&
    !value.breakdown?.payments.length &&
    /^0(?:\.0+)?$/u.test(value.usage) && /^0(?:\.0+)?$/u.test(value.reserved) &&
    /^0(?:\.0+)?$/u.test(value.projected);

  return (
    <Show when={!absent()}>
      <section class="web-billing" aria-labelledby="web-billing-title" data-testid="web-billing">
        <header class="web-billing-head">
          <h2 id="web-billing-title">Takoserver</h2>
          <Show when={plan()}>{current => (
            <span class="web-billing-status" data-status={current().state}>
              {t(contractStatus[current().state])}
              <Show when={current().sandbox}> · {t("billing.web.sandbox")}</Show>
            </span>
          )}</Show>
        </header>
        <Show when={loading() && !plan()}><p class="web-billing-muted">{t("billing.web.loading")}</p></Show>
        <Show when={error()}>{key => (
          <p class="web-billing-error" role="alert">{t(key() as Parameters<typeof t>[0])}</p>
        )}</Show>
        <Show when={plan()}>{current => (
          <>
            <Show when={isNew(current())} fallback={
              <div class="web-billing-summary" aria-label={t("billing.web.summary")}>
                <div class="web-billing-primary">
                  <span>{t("billing.web.projected")}</span>
                  <strong>{recorded()?.headline ?? t("billing.web.unknown")}</strong>
                </div>
                <div class="web-billing-cap-current">
                  <span>{t("billing.web.cap")}</span>
                  <strong>{current().maximumMicros === null ? t("billing.web.notSet") : formatUsdMicros(current().maximumMicros!)}</strong>
                </div>
                <Show when={current().periodEnd}>{end => (
                  <p class="web-billing-period">{t("billing.web.period", { date: formatDate(end()) })}</p>
                )}</Show>
                <Show when={current().breakdown || current().basePaidMicros > 0 || current().usage !== "0"}>
                  <details class="web-billing-breakdown">
                    <summary>{t("billing.web.breakdown")}</summary>
                    <dl>
                      <Show when={current().basePaidMicros > 0}>
                        <div><dt>{t("billing.web.basePaid")}</dt><dd>{formatUsdMicros(current().basePaidMicros)}</dd></div>
                      </Show>
                      <Show when={current().breakdown} fallback={
                        <div><dt>{t("billing.web.used")}</dt><dd>{money(current().usage)}</dd></div>
                      }>{lines => (<>
                        <div><dt>{t("billing.web.breakdownManagement")}</dt><dd>{money(lines().management)}</dd></div>
                        <div><dt>{t("billing.web.breakdownRuntime")}</dt><dd>{money(lines().runtime)}</dd></div>
                      </>)}</Show>
                      <div class="web-billing-total">
                        <dt>{t("billing.web.total")}</dt>
                        <dd>{recorded()?.exact ?? t("billing.web.unknown")}</dd>
                      </div>
                    </dl>
                    <Show when={current().reserved !== "0"}>
                      <p class="web-billing-muted web-billing-hold">{t("billing.web.reserved", {
                        amount: money(current().reserved),
                      })}</p>
                    </Show>
                    <Show when={current().breakdown?.payments.length}>
                      <h3 class="web-billing-history">{t("billing.web.payments")}</h3>
                      <dl>
                        <For each={current().breakdown?.payments ?? []}>{payment => (
                          <div><dt>{t(paymentKind[payment.kind])}
                            <small>{formatDate(payment.date)} · {t(paymentStatus[payment.status])}</small>
                          </dt><dd>{money(payment.amount)}</dd></div>
                        )}</For>
                      </dl>
                    </Show>
                    <Show when={current().breakdown && current().breakdown!.paidUsage !== "0"}>
                      <p class="web-billing-muted">{t("billing.web.paidUsage", { amount: money(current().breakdown!.paidUsage) })}</p>
                    </Show>
                  </details>
                </Show>
              </div>
            }>
              <p class="web-billing-intro">{t("billing.web.intro", { amount: formatUsdMicros(current().baseMicros) })}</p>
              <Show when={!current().available.length}>
                <p class="web-billing-muted">{t("billing.web.unavailable")}</p>
              </Show>
            </Show>
            <p class="web-billing-muted">{t("billing.web.settlement", { amount: formatUsdMicros(current().thresholdMicros) })}</p>
            <Show when={current().state === "pending"}>
              <p class="web-billing-muted" role="status">{t("billing.web.pending")}</p>
            </Show>
            <Show when={current().state === "failed" || current().state === "action-required"}>
              <div class="web-billing-payment">
                <strong>{t("billing.web.paymentAttention")}</strong>
                <p>{t("billing.web.paymentAttentionNote")}</p>
                <div class="web-billing-actions">
                  <Show when={paymentPendingId()}>{requestId => (
                    <button type="button" class="tg-btn tg-btn-primary" disabled={busy()}
                      onClick={() => void confirmPayment(requestId())}>{t("billing.web.paymentConfirm")}</button>
                  )}</Show>
                  <Show when={current().canRegisterPayment} fallback={
                    <a class="web-billing-text-button" href={props.accountOrigin + "/account/payment-method"}
                      rel="noopener noreferrer">{t("billing.web.paymentFallback")}</a>
                  }>
                    <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                      onClick={() => void setupPayment(false)}>{t("billing.web.paymentAction")}</button>
                  </Show>
                </div>
              </div>
            </Show>
            <Show when={current().active.management || current().active.runtime}>
              <details class="web-billing-details">
                <summary>{t("billing.web.activeServices")}</summary>
                <div class="web-billing-services">
                  <For each={SERVICES.filter(service => current().active[service])}>{service => (
                    <div class="web-billing-service">
                      <strong>{serviceName(service)}</strong>
                      <Show when={current().cancelReviews[service]}>
                        <button type="button" class="web-billing-text-button" disabled={busy()}
                          onClick={() => setCancelChoice(service)}>{t("billing.web.cancel", { name: serviceName(service) })}</button>
                      </Show>
                    </div>
                  )}</For>
                </div>
              </details>
            </Show>
            <Show when={cancelChoice()}>{service => (
              <div class="web-billing-decision" role="group" aria-label={t("billing.web.cancelTitle", { name: serviceName(service()) })}>
                <strong>{t("billing.web.cancelTitle", { name: serviceName(service()) })}</strong>
                <p>{t(service() === "runtime" ? "billing.web.cancelRuntime" : "billing.web.cancelManagement")}</p>
                <div class="web-billing-actions">
                  <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                    onClick={() => setCancelChoice(undefined)}>{t("billing.web.keep")}</button>
                  <button type="button" class="tg-btn tg-btn-danger" disabled={busy()}
                    onClick={() => {
                      const review = current().cancelReviews[service()];
                      if (review) void mutate({ kind: "cancel", requestId: webBillingRequestId(), service: service(), review });
                    }}>{t("billing.web.confirmCancel")}</button>
                </div>
              </div>
            )}</Show>
            <Show when={quote()} fallback={
              <Show when={current().available.length > 0}>
                <div class="web-billing-order">
                  <h3>{t("billing.web.startTitle")}</h3>
                  <div class="web-billing-choices">
                    <For each={SERVICES.filter(service => current().available.includes(service))}>{service => (
                      <label><input type="checkbox" checked={selected().includes(service)} disabled={busy()}
                        onChange={() => toggle(service)} />
                        <span><strong>{serviceName(service)}</strong><small>{t(service === "management" ? "billing.web.managementHint" : "billing.web.runtimeHint")}</small></span>
                      </label>
                    )}</For>
                  </div>
                  <Show when={current().previewRates?.length}>
                    <WebBillingRates rows={(current().previewRates ?? []).filter(row =>
                      !selected().length || selected().includes(row.service))} />
                  </Show>
                  <Show when={current().maximumMicros === null} fallback={
                    <p class="web-billing-muted">{t("billing.web.existingCap", {
                      amount: formatUsdMicros(current().maximumMicros ?? 0),
                    })}</p>
                  }>
                    <label class="web-billing-cap">
                      <span>{t("billing.web.capInput")}</span>
                      <span><b>$</b><input type="text" inputmode="decimal" autocomplete="off"
                        value={maximum()} disabled={busy()} onInput={event => { setMaximum(event.currentTarget.value); setQuote(undefined); }}
                        aria-describedby="web-billing-cap-help" /></span>
                    </label>
                    <p id="web-billing-cap-help" class="web-billing-muted" classList={{ "web-billing-help-hidden": validDraft() }}>{t("billing.web.capHelp", {
                      amount: formatUsdMicros(current().baseMicros),
                    })}</p>
                  </Show>
                  <Show when={current().hasPaymentMethod} fallback={
                    <Show when={current().canRegisterPayment} fallback={
                      <p class="web-billing-muted">{t("billing.web.paymentBlocked")}</p>
                    }>
                      <p class="web-billing-muted">{t("billing.web.paymentNote")}</p>
                      <div class="web-billing-actions">
                        <Show when={paymentPendingId()}>{requestId => (
                          <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                            onClick={() => void confirmPayment(requestId())}>{t("billing.web.paymentConfirm")}</button>
                        )}</Show>
                        <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !validDraft()}
                          onClick={() => void setupPayment()}>{t("billing.web.paymentAction")}</button>
                      </div>
                    </Show>
                  }>
                    <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !validDraft()}
                      onClick={() => void quoteSelection()}>{t("billing.web.quote")}</button>
                  </Show>
                </div>
              </Show>
            }>{offer => (
              <div class="web-billing-quote" aria-label={t("billing.web.quoteTitle")}>
                <h3>{t("billing.web.quoteTitle")}</h3>
                <p>{t("billing.web.quoteFor", { choices: offer().services.map(serviceName).join("・") })}</p>
                <dl>
                  <div><dt>{t("billing.web.monthlyBase")}
                    <Show when={offer().basePaid}><small>{t("billing.web.alreadyPaid")}</small></Show>
                  </dt><dd>{formatUsdMicros(offer().baseMicros)}</dd></div>
                  <div><dt>{t("billing.web.totalCap")}</dt><dd>{formatUsdMicros(offer().maximumMicros)}</dd></div>
                  <Show when={offer().cardMinimumMicros > 0}>
                    <div><dt>{t("billing.web.cardMinimum")}<small>{t("billing.web.cardMinimumNote")}</small></dt>
                      <dd>{formatUsdMicros(offer().cardMinimumMicros)}</dd></div>
                  </Show>
                </dl>
                <WebBillingRates rows={offer().rates} expanded />
                <p class="web-billing-muted">{t("billing.web.expires", { date: formatDateTime(offer().expiresAt) })}</p>
                <Show when={!current().hasPaymentMethod}>
                  <p class="web-billing-muted">{t("billing.web.cardRequired")}</p>
                </Show>
                <div class="web-billing-actions">
                  <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                    onClick={() => setQuote(undefined)}>{t("billing.web.revise")}</button>
                  <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !current().hasPaymentMethod}
                    onClick={() => void mutate({ kind: "approve", orderId: offer().orderId, review: offer().review })}>
                    {t("billing.web.approve")}
                  </button>
                </div>
              </div>
            )}</Show>
            <Show when={resumeOptions()}>{options => (
              <div class="web-billing-resume">
                <h3>{t("billing.web.resumeTitle")}</h3>
                  <div class="web-billing-resume-options">
                    <For each={options().items}>{(item, index) => (
                      <label><input type="radio" name="web-billing-resume" checked={resumeChoice() === index()}
                        onChange={() => setResumeChoice(index())} />
                        <span><strong>{resumeName(item.name, item.hostname)}</strong><small>{item.hostname} · {t("billing.web.resources", { count: String(item.resources) })}</small></span>
                      </label>
                    )}</For>
                    <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || resumeChoice() === undefined}
                      onClick={() => {
                        const item = options().items[resumeChoice()!];
                        if (item) void mutate({ kind: "resume", handoff: options().handoff, review: item.review });
                      }}>{t("billing.web.resume")}</button>
                  </div>
              </div>
            )}</Show>
          </>
        )}</Show>
        <div class="web-billing-footer">
          <Show when={!plan() || !isNew(plan()!) || error() || !plan()?.available.length}>
            <button type="button" class="web-billing-text-button" disabled={busy() || loading()}
              onClick={() => { setError(undefined); settlementReads = 0; void readState(false); }}>{t("billing.web.refresh")}</button>
          </Show>
          {props.returnToApp}
        </div>
      </section>
    </Show>
  );
}
