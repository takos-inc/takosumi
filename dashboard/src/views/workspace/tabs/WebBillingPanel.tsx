import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { ChevronDown, RefreshCw } from "lucide-solid";
import { formatDate, formatDateTime, locale, t, type MessageKey } from "../../../i18n/index.ts";
import { formatUsdMicros } from "../../../lib/billing-format.ts";
import { listAccessibleApps, type AccessibleApp } from "../../../lib/control-api-core.ts";
import { appNamesByHostname } from "../../../lib/service-names.ts";
import {
  readWebBillingUsage, webBillingNearCap, webBillingRemaining, type WebBillingUsage,
  WebBillingError, recordedBillingShare, recordedBillingTotal, webBillingCapInput, webBillingCapMicros, webBillingEnded, webBillingMoney,
  webBillingPaymentUrl, webBillingRequest, webBillingRequestId,
  type WebBillingPlan, type WebBillingQuote, type WebBillingRate, type WebBillingService, type WebPaymentReview,
  type WebCapReview,
} from "../../../lib/web-billing.ts";
import { currentSessionCheck, readSession } from "../../account/lib/session.ts";
import "./WebBillingPanel.css";

type Intent = "management" | "runtime" | "both";
type Payment = NonNullable<WebBillingPlan["breakdown"]>["payments"][number];
/** After a lost answer `failed` is undefined until the next list. */
type ResumedApp = { hostname: string; failed: boolean | undefined };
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
      <summary>{title()}<ChevronDown size={17} aria-hidden="true" /></summary>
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
  selected?: WebBillingService[]; maximum?: string; change?: boolean;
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
  let change = false;
  try {
    const raw = sessionStorage.getItem(PAYMENT_KEY);
    if (!raw) return { outcome };
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return { outcome };
    const record = saved as Record<string, unknown>;
    const session = readSession();
    const now = Date.now();
    if (session?.subject && record.subject === session.subject &&
      record.accountId === (session.primaryAccountId ?? session.subject) &&
      typeof record.expiresAt === "number" && record.expiresAt > now && record.expiresAt <= now + PAYMENT_TTL) {
      if (outcome === "cancelled") {
        sessionStorage.setItem(PAYMENT_KEY, JSON.stringify({ ...record, requestId: null }));
      } else {
        const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
        if (typeof record.requestId === "string" && id.test(record.requestId)) requestId = record.requestId;
        change = record.change === true;
        if (!change && typeof record.quoteRequestId === "string" && id.test(record.quoteRequestId)) quoteRequestId = record.quoteRequestId;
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
  return { outcome, requestId, quoteRequestId, intent, selected, maximum, change };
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

/** Shared amounts, without checkout controls or service links. */
function BillingTotals(props: { usage: WebBillingUsage; runningApps?: boolean; capOffered?: boolean; canChangeCap?: boolean; onCapChange?: () => void; capChangeBusy?: boolean }) {
  const share = () => recordedBillingShare(props.usage);
  const remaining = () => props.usage.state === "current" ? webBillingRemaining(props.usage) : undefined;
  return (
    <>
      <div class="web-billing-primary">
        <span>{t("billing.web.projected")}</span>
        <strong>{recordedBillingTotal(props.usage)?.headline ?? t("billing.web.unknown")}</strong>
      </div>
      <div class="web-billing-cap-current">
        <span>{t("billing.web.cap")}</span>
        <strong>{props.usage.maximumMicros === null ? t("billing.web.notSet") : formatUsdMicros(props.usage.maximumMicros)}</strong>
        <Show when={props.canChangeCap}>
          <button type="button" class="web-billing-text-button web-billing-cap-edit"
            disabled={props.capChangeBusy} aria-label={t("billing.web.changeCapAccessible")}
            onClick={props.onCapChange}>{t("billing.web.changeCapShort")}</button>
        </Show>
      </div>
      <Show when={share() !== undefined}>
        <div class="web-billing-meter" aria-hidden="true">
          <span style={{ width: `${(share() ?? 0) * 100}%` }} />
        </div>
      </Show>
      <Show when={props.usage.periodEnd || remaining()}>
        <div class="web-billing-period">
          <Show when={props.usage.periodEnd}>{end => (
            <span>{t("billing.web.period", { date: formatDate(end()) })}</span>
          )}</Show>
          <Show when={remaining()}>{amount => (
            <span>{t(/^0(?:\.0+)?$/u.test(props.usage.reserved)
              ? "billing.web.remaining" : "billing.web.remainingAfterHold", { amount: amount() })}</span>
          )}</Show>
        </div>
      </Show>
      <Show when={props.runningApps && webBillingNearCap(props.usage)}>
        <p class="web-billing-muted" role="status" data-testid="web-billing-near-cap">
          {t(props.usage.state !== "current" ? "billing.web.nearCapPayment"
            : props.capOffered ? "billing.web.nearCapRaise" : "billing.web.nearCap")}
        </p>
      </Show>
    </>
  );
}

function capInputValue(micros: number): string {
  return webBillingCapInput(micros).replace(/(\.\d*?[1-9])0+$/u, "$1").replace(/\.0+$/u, "");
}

/** The store app never mounts checkout or processes a payment return. */
export function ReadOnlyBillingUsage(props: { onAvailability: (available: boolean) => void }) {
  const [usage, setUsage] = createSignal<WebBillingUsage>();
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const current = currentSessionCheck();
  let alive = true;
  async function refresh() {
    if (loading() || !alive || !current()) return;
    setLoading(true);
    setError(undefined);
    try {
      const snapshot = await readWebBillingUsage();
      if (!alive || !current()) return;
      setUsage(snapshot);
      props.onAvailability(true);
    } catch (reason) {
      if (!alive || !current()) return;
      setUsage(undefined);
      if (reason instanceof WebBillingError && reason.status === 404) props.onAvailability(false);
      else setError(errorKey(reason));
    } finally {
      if (alive) setLoading(false);
    }
  }
  onMount(() => { void refresh(); });
  onCleanup(() => { alive = false; });
  return (
    <Show when={usage() || loading() || error()}>
      <section class="web-billing" aria-labelledby="web-usage-title" data-testid="web-usage" aria-busy={loading()}>
        <header class="web-billing-head">
          <h2 id="web-usage-title">Takoserver</h2>
          <Show when={usage()}>{snapshot => (
            <span class="web-billing-status" data-status={snapshot().state}>
              {t(contractStatus[snapshot().state])}
              <Show when={snapshot().sandbox}> · {t("billing.web.sandbox")}</Show>
            </span>
          )}</Show>
          <button type="button" class="web-billing-refresh" disabled={loading()}
            title={t("billing.web.refresh")} aria-label={t("billing.web.refresh")} onClick={() => void refresh()}>
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </header>
        <Show when={loading() && !usage()}><p class="web-billing-muted">{t("billing.web.loading")}</p></Show>
        <Show when={error()}>{key => <p class="web-billing-error" role="alert">{t(key() as MessageKey)}</p>}</Show>
        <Show when={usage()}>{snapshot => (
          <Show when={snapshot().state !== "unstarted" || snapshot().maximumMicros !== null}>
            <div class="web-billing-summary" aria-label={t("billing.web.summary")}>
              <BillingTotals usage={snapshot()} />
            </div>
            <Show when={!/^0(?:\.0+)?$/u.test(snapshot().reserved)}>
              <p class="web-billing-muted">{t("billing.web.reserved", {
                amount: webBillingMoney(snapshot().reserved) ?? t("billing.web.unknown"),
              })}</p>
            </Show>
          </Show>
        )}</Show>
      </section>
    </Show>
  );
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
  const [submitting, setSubmitting] = createSignal(false);
  const [loading, setLoading] = createSignal(true);
  // All choices and their signed reviews belong to the displayed snapshot.
  // Serialize changes and reads so a late GET cannot replace a new decision.
  const busy = () => submitting() || loading();
  const [visible, setVisible] = createSignal(!document.hidden);
  const [absent, setAbsent] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [cancelChoice, setCancelChoice] = createSignal<WebBillingService>();
  const [resumeOptions, setResumeOptions] = createSignal<{
    handoff: string; items: { name: string; hostname: string; resources: number; review: string }[];
  }>();
  /** Left out by the customer. Kept by address, so a new list keeps the choice. */
  const [resumeSkipped, setResumeSkipped] = createSignal<readonly string[]>([]);
  const [resuming, setResuming] = createSignal(false);
  /** The apps last asked to resume. An accepted app leaves the list, and comes
   * back only when its start failed without a change. */
  const [resumed, setResumed] = createSignal<{ checks: number; apps: ResumedApp[] }>();
  let resumeResult: HTMLDivElement | undefined;
  const [accountApps, setAccountApps] = createSignal<readonly AccessibleApp[]>([]);
  const appNames = createMemo(() => appNamesByHostname(accountApps(), locale()));
  let namesRequested = false;
  const [paymentPendingId, setPaymentPendingId] = createSignal<string>();
  const [changingCard, setChangingCard] = createSignal(false);
  const [paymentReview, setPaymentReview] = createSignal<WebPaymentReview & { setupRequestId: string | null }>();
  const [cardUpdated, setCardUpdated] = createSignal(false);
  const [capEditorOpen, setCapEditorOpen] = createSignal(false);
  const [capDraft, setCapDraft] = createSignal("");
  const [capReview, setCapReview] = createSignal<WebCapReview>();
  const [capChanged, setCapChanged] = createSignal(false);
  const canEditCap = () => !!plan()?.capChange && !quote() && !paymentReview() &&
    !cancelChoice() && !changingCard() && !paymentPendingId() && !capEditorOpen();
  const ended = () => webBillingEnded(plan());
  const stillCurrent = currentSessionCheck();
  let alive = true;
  let resumeReadId = 0;
  let leavingForPayment = false;
  const settleDelays = [1_000, 2_500, 5_000, 9_000] as const;
  let settlementReads = 0;
  // Only re-read a pending settlement. Hiding the tab or reviewing a change
  // pauses the same bounded series; neither consumes nor resets an attempt.
  const mayPoll = () => visible() && !busy() && plan()?.state === "pending" &&
    !cancelChoice() && !quote() && !paymentReview() && !capEditorOpen();
  createEffect(() => {
    if (!mayPoll()) return;
    const delay = settleDelays[settlementReads];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      if (!alive || !stillCurrent() || !mayPoll()) return;
      settlementReads++;
      void readState(false);
    }, delay);
    onCleanup(() => clearTimeout(timer));
  });
  createEffect(() => {
    const current = resumed();
    const delay = current?.apps.some(app => !app.failed) ? [8_000, 15_000, 30_000][current.checks] : undefined;
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      if (!alive || !stillCurrent()) return;
      setResumed({ ...current!, checks: current!.checks + 1 });
      if (!busy()) void readResumeOptions();
    }, delay);
    onCleanup(() => clearTimeout(timer));
  });
  let initialIntent = props.intent;
  let restoredSelection: WebBillingService[] | undefined;
  let restoredMaximum: string | undefined;
  onMount(() => {
    const visibilityChanged = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibilityChanged);
    onCleanup(() => document.removeEventListener("visibilitychange", visibilityChanged));
    // A back/forward cache restoration does not run onMount again.
    const restoreCheckout = (event: PageTransitionEvent) => {
      if (!event.persisted || !leavingForPayment || !alive || !stillCurrent()) return;
      leavingForPayment = false;
      const returned = paymentReturn();
      setPaymentPendingId(returned.requestId);
      setChangingCard(returned.change === true);
      setSubmitting(false);
      void readState(false);
    };
    window.addEventListener("pageshow", restoreCheckout);
    onCleanup(() => window.removeEventListener("pageshow", restoreCheckout));
    const returned = paymentReturn();
    initialIntent = returned.intent ?? props.intent;
    restoredSelection = returned.selected;
    restoredMaximum = returned.maximum;
    void (async () => {
      if (returned.requestId) {
        setPaymentPendingId(returned.requestId);
        setChangingCard(returned.change === true);
      }
      if (returned.outcome !== "complete" || !returned.requestId) {
        await readState(true);
        return;
      }
      // Confirm first and restore the draft against one fresh Account read.
      // A return URL never authorizes a purchase.
      const confirmed = await confirmPayment(returned.requestId, true);
      if (confirmed && returned.change) {
        await reviewPayment(returned.requestId);
        return;
      }
      if (!confirmed || !alive || !stillCurrent() || !returned.quoteRequestId ||
        !plan()?.hasPaymentMethod || !validDraft() || !returned.selected?.length ||
        returned.selected.length !== selected().length ||
        !returned.selected.every((service, index) => service === selected()[index]) ||
        !returned.maximum || webBillingCapMicros(returned.maximum) !==
          (plan()?.maximumMicros ?? webBillingCapMicros(maximum()))) return;
      await quoteSelection(returned.quoteRequestId);
    })();
  });
  onCleanup(() => { alive = false; });

  function discardSetup() {
    try { sessionStorage.removeItem(PAYMENT_KEY); } catch { /* optional tab state */ }
    setPaymentPendingId(undefined);
    setChangingCard(false);
  }

  function dismissPaymentReview() {
    setPaymentReview(undefined);
    setError(undefined);
    if (changingCard()) discardSetup();
  }

  /** A customer who returns can check the card again, or go back and add one. */
  function explainCardError() {
    if (ended() && changingCard() &&
      (error() === "billing.web.error.changed" || error() === "billing.web.error.unavailable")) {
      setError("billing.web.error.card");
    }
  }

  async function confirmPayment(requestId: string, initial = false) {
    if (submitting() || (!initial && loading()) || !alive || !stillCurrent()) return false;
    setSubmitting(true);
    let confirmed = false;
    try {
      const reply = await webBillingRequest({ kind: "payment-confirm", requestId });
      if (reply.kind !== "accepted" || reply.action !== "payment-confirm") {
        throw new WebBillingError(503, "invalid_response");
      }
      if (!alive || !stillCurrent()) return false;
      // For a replacement, retain this scoped reference until the owner
      // cancels or the Host accepts the change. A review can expire or fail.
      if (!changingCard()) discardSetup();
      setError(undefined);
      confirmed = true;
    } catch (reason) {
      if (alive && stillCurrent()) setError(errorKey(reason));
    } finally {
      if (alive && stillCurrent()) {
        const fresh = await readState(initial);
        if (fresh && !confirmed) explainCardError();
        confirmed = confirmed && fresh;
        setSubmitting(false);
      }
    }
    return confirmed;
  }

  async function readState(initial: boolean): Promise<boolean> {
    if (!alive || !stillCurrent()) return false;
    setLoading(true);
    // Invalidate an outstanding read even if the refreshed contract no longer
    // includes hosting and will not request another list of retained apps.
    resumeReadId++;
    setResumeOptions(undefined);
    try {
      const reply = await webBillingRequest();
      if (!alive || !stillCurrent()) return false;
      if (reply.kind !== "state") throw new WebBillingError(503, "invalid_response");
      setPlan(reply.plan);
      if (!reply.plan.capChange) setCapEditorOpen(false);
      setPaymentReview(undefined);
      setCapReview(undefined);
      setCapChanged(false);
      setQuote(undefined);
      setCancelChoice(undefined);
      if (reply.plan.state !== "pending") settlementReads = 0;
      if (reply.plan.hasPaymentMethod && !changingCard()) discardSetup();
      setAbsent(false);
      props.onAvailability?.(true);
      if (reply.plan.active.runtime) void readResumeOptions();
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
        setCapReview(undefined);
        props.onAvailability?.(false);
      } else {
        setPlan(undefined);
        setQuote(undefined);
        setCapReview(undefined);
        setCapEditorOpen(false);
        setError(errorKey(reason));
      }
      return false;
    } finally {
      if (alive) setLoading(false);
    }
  }

  function refresh() {
    if (busy() || !alive || !stillCurrent()) return;
    setError(undefined);
    settlementReads = 0;
    void readState(!plan());
  }

  function openCapEditor() {
    const current = plan();
    if (!canEditCap() || !current?.capChange || current.maximumMicros === null || busy()) return;
    setCapDraft(capInputValue(current.maximumMicros));
    setCapReview(undefined);
    setCapChanged(false);
    setError(undefined);
    setCapEditorOpen(true);
  }

  function cancelCapEditor() {
    setCapEditorOpen(false);
    setCapReview(undefined);
    setError(undefined);
  }

  const capChangeRange = () => {
    const available = plan()?.capChange;
    if (!available) return;
    const hosting = runtimeCap();
    if (!hosting) return available;
    // Keep a pending hosting selection usable after changing a limit.
    return {
      minimumMicros: Math.max(available.minimumMicros, hosting.minimumMicros),
      maximumMicros: Math.min(available.maximumMicros ?? hosting.maximumMicros, hosting.maximumMicros),
    };
  };
  const parsedCapDraft = () => webBillingCapMicros(capDraft());
  const validCapChange = () => {
    const current = plan();
    const cap = parsedCapDraft();
    const range = capChangeRange();
    return !!current && !!range && cap !== undefined && cap !== current.maximumMicros &&
      cap >= range.minimumMicros && (range.maximumMicros === null || cap <= range.maximumMicros);
  };

  async function reviewCapChange() {
    const current = plan();
    const maximumMicros = parsedCapDraft();
    if (busy() || !alive || !stillCurrent() || !current?.capChange || current.maximumMicros === null ||
      maximumMicros === undefined || !validCapChange()) return;
    setSubmitting(true);
    setError(undefined);
    setCapReview(undefined);
    try {
      const reply = await webBillingRequest({ kind: "cap-review", maximumMicros });
      if (!alive || !stillCurrent()) return;
      if (reply.kind !== "cap-review" || reply.previousMaximumMicros !== current.maximumMicros ||
        reply.maximumMicros !== maximumMicros || reply.periodEnd !== current.periodEnd ||
        typeof reply.review !== "string" || !reply.review) {
        throw new WebBillingError(409, "changed");
      }
      setCapReview(reply);
    } catch (reason) {
      if (alive && stillCurrent()) {
        setError(errorKey(reason));
        // A stale or uncertain review is never retried. Return to the current
        // authoritative cap before allowing another review.
        await readState(false);
      }
    } finally {
      if (alive) setSubmitting(false);
    }
  }

  async function applyCapChange() {
    const review = capReview();
    const current = plan();
    if (busy() || !alive || !stillCurrent() || !review || !current?.capChange ||
      current.maximumMicros !== review.previousMaximumMicros || parsedCapDraft() !== review.maximumMicros ||
      current.periodEnd !== review.periodEnd) return;
    setSubmitting(true);
    setError(undefined);
    setCapChanged(false);
    try {
      const reply = await webBillingRequest({
        kind: "cap-apply", maximumMicros: review.maximumMicros, review: review.review,
      });
      if (reply.kind !== "accepted" || reply.action !== "cap-apply") {
        throw new WebBillingError(503, "invalid_response");
      }
    } catch (reason) {
      if (alive && stillCurrent()) setError(errorKey(reason));
    } finally {
      if (alive && stillCurrent()) {
        // A lost response can follow a successful change. Confirm only from
        // fresh state; never submit the review again automatically.
        const refreshed = await readState(false);
        if (refreshed && plan()?.maximumMicros === review.maximumMicros) {
          setError(undefined);
          setCapChanged(true);
          setCapEditorOpen(false);
        } else if (refreshed) {
          setError(previous => previous ?? "billing.web.error.changed");
          setCapReview(undefined);
        }
        setSubmitting(false);
      }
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
    if (busy() || !alive || !stillCurrent()) return;
    if (!cap || !validDraft()) {
      setError("billing.web.error.selection");
      return;
    }
    setError(undefined);
    setSubmitting(true);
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
      if (alive && stillCurrent()) setError(errorKey(reason));
    } finally { if (alive) setSubmitting(false); }
  }

  async function reviewPayment(setupRequestId: string | null) {
    if (busy() || !alive || !stillCurrent()) return;
    setError(undefined);
    setCardUpdated(false);
    setQuote(undefined);
    setCancelChoice(undefined);
    setSubmitting(true);
    try {
      const reply = await webBillingRequest({ kind: "payment-review", setupRequestId });
      if (!alive || !stillCurrent()) return;
      if (reply.kind !== "payment-review" || (reply.charge === null && !setupRequestId)) {
        throw new WebBillingError(503, "invalid_response");
      }
      setPaymentReview({ ...reply, setupRequestId });
    } catch (reason) {
      if (alive && stillCurrent()) {
        setError(errorKey(reason));
        explainCardError();
      }
    } finally {
      if (alive) setSubmitting(false);
    }
  }

  async function finishCardChange(requestId: string) {
    if (await confirmPayment(requestId)) await reviewPayment(requestId);
  }

  async function mutate(command:
    | { kind: "payment-apply"; setupRequestId: string | null; review: string }
    | { kind: "approve"; orderId: string; review: string }
    | { kind: "cancel"; requestId: string; service: WebBillingService; review: string }
  ) {
    if (busy() || !alive || !stillCurrent()) return;
    setResumed(undefined);
    const changingOnly = command.kind === "payment-apply" && paymentReview()?.charge === null;
    const replacingUnusable = changingOnly && ended() && !plan()?.hasPaymentMethod;
    // Keep the reviewed information in place until the authoritative read
    // returns. Otherwise a slow approval briefly shows the old purchase form.
    setSubmitting(true);
    setError(undefined);
    setCardUpdated(false);
    setResumeOptions(undefined);
    resumeReadId++;
    try {
      const reply = await webBillingRequest(command);
      if (reply.kind !== "accepted" || reply.action !== command.kind) throw new WebBillingError(503, "invalid_response");
      if (command.kind === "payment-apply" && alive && stillCurrent()) {
        if (command.setupRequestId !== null) discardSetup();
        if (changingOnly) setCardUpdated(true);
      }
    } catch (reason) {
      if (alive && stillCurrent()) setError(errorKey(reason));
    } finally {
      // A response failure can follow a change. Only Account's fresh state is shown.
      if (alive && stillCurrent()) {
        const fresh = await readState(false);
        if (fresh && replacingUnusable && changingCard() && plan()?.hasPaymentMethod) {
          // Only the answer was lost: the agreement has a usable card now.
          discardSetup();
          setError(undefined);
          setCardUpdated(true);
        }
        setSubmitting(false);
      }
    }
  }

  async function setupPayment(requiresDraft = true) {
    if (busy() || !alive || !stillCurrent()) return;
    setCardUpdated(false);
    if (requiresDraft && !validDraft()) { setError("billing.web.error.selection"); return; }
    const session = readSession();
    if (!session?.subject) { setError("billing.web.error.session"); return; }
    const requestId = webBillingRequestId();
    setSubmitting(true);
    setError(undefined);
    try {
      const reply = await webBillingRequest({ kind: "payment", requestId });
      if (reply.kind !== "payment") throw new WebBillingError(503, "invalid_response");
      if (!alive || !stillCurrent()) return;
      const destination = webBillingPaymentUrl(reply.url, props.accountOrigin, plan()?.checkoutOrigin);
      if (!destination) throw new WebBillingError(503, "invalid_response");
      const cap = plan()?.maximumMicros;
      sessionStorage.setItem(PAYMENT_KEY, JSON.stringify({
        requestId: new URL(destination).origin === plan()?.checkoutOrigin ? requestId : null,
        quoteRequestId: requiresDraft ? webBillingRequestId() : null,
        change: !requiresDraft,
        subject: session.subject, accountId: session.primaryAccountId ?? session.subject,
        expiresAt: Date.now() + PAYMENT_TTL,
        intent: props.intent ?? null, selected: selected(), maximum: cap == null ? maximum() : webBillingCapInput(cap),
      }));
      // Navigation is asynchronous. Keep this registration locked until the
      // browser leaves so a second click cannot overwrite the return state.
      leavingForPayment = true;
      window.location.assign(destination);
    } catch (reason) {
      leavingForPayment = false;
      if (alive && stillCurrent()) {
        setError(errorKey(reason));
        await readState(false);
      }
    } finally { if (alive && !leavingForPayment) setSubmitting(false); }
  }

  async function readResumeOptions() {
    const readId = ++resumeReadId;
    try {
      const reply = await webBillingRequest({ kind: "resume-options" });
      if (reply.kind !== "resume-options") throw new WebBillingError(503, "invalid_response");
      if (alive && stillCurrent() && readId === resumeReadId) {
        setResumeOptions(reply.handoff && reply.items.length > 0
          ? { handoff: reply.handoff, items: reply.items } : undefined);
        const last = resumed();
        if (last) setResumed({ ...last, apps: last.apps.map(({ hostname, failed }) => ({
          hostname, failed: failed || reply.items.some(item => item.hostname === hostname),
        })) });
        if (resumeOptions()) void readAppNames();
      }
    } catch { /* Keep the list that is shown. The next read replaces it. */ }
  }

  /** Names only label the list, which shows addresses without them. */
  async function readAppNames() {
    if (namesRequested) return;
    namesRequested = true;
    try {
      const apps = await listAccessibleApps(undefined, { isCurrent: () => alive && stillCurrent() });
      if (apps && alive && stillCurrent()) setAccountApps(apps);
    } catch { namesRequested = false; }
  }

  /** Apps that return together are one item: "a.example, b.example +2". */
  const resumeApps = (hostname: string) => {
    const [more = "", hidden = "0"] = / \+(\d+)$/u.exec(hostname) ?? [];
    const addresses = hostname.slice(0, hostname.length - more.length).split(", ");
    const titles = [...new Set(addresses.map(address => appNames().get(address) ?? address))];
    const count = titles.length + Number(hidden);
    titles.push(titles.pop() + more);
    return { named: addresses.some(address => appNames().has(address)), titles, count };
  };
  const resumeTitle = (hostnames: readonly string[]) => new Intl.ListFormat(locale())
    .format(new Set(hostnames.flatMap(hostname => resumeApps(hostname).titles)));
  const resumedTitle = (failed: boolean) => resumeTitle(
    resumed()?.apps.flatMap(app => app.failed === failed ? app.hostname : []) ?? []);
  const resumeChosen = () => resumeOptions()?.items.filter(item => !resumeSkipped().includes(item.hostname)) ?? [];
  const resumeCount = () => resumeChosen().reduce((count, item) => count + resumeApps(item.hostname).count, 0);

  async function resumeChosenApps() {
    const handoff = resumeOptions()?.handoff;
    const items = resumeChosen();
    if (!handoff || !items.length || busy() || !alive || !stillCurrent()) return;
    setSubmitting(true);
    setResuming(true);
    setResumed(undefined);
    setError(undefined);
    setCardUpdated(false);
    resumeReadId++;
    const apps: ResumedApp[] = [];
    for (const { hostname, review } of items) {
      try {
        const reply = await webBillingRequest({ kind: "resume", review, handoff });
        if (reply.kind !== "accepted" || reply.action !== "resume") throw new WebBillingError(503, "invalid_response");
        apps.push({ hostname, failed: false });
      } catch (reason) {
        apps.push({ hostname, failed: reason instanceof WebBillingError && reason.status < 500 ? true : undefined });
      }
      // The rest must not run after the customer left, or in a new session.
      if (!alive || !stillCurrent()) return;
    }
    setResumed({ checks: 0, apps });
    await readState(false);
    if (!alive || !stillCurrent()) return;
    setResuming(false);
    setSubmitting(false);
    // The pressed button is gone. Do not take the focus from anything else.
    if (document.activeElement === document.body) resumeResult?.focus();
  }

  const serviceName = (service: WebBillingService) =>
    t(service === "management" ? "billing.web.service.management" : "billing.web.service.runtime");
  const money = (amount: string) => webBillingMoney(amount) ?? t("billing.web.unknown");
  const runtimeCap = () => selected().includes("runtime") ? plan()?.runtimeCap : undefined;
  const validCap = () => {
    const current = plan();
    const cap = current?.maximumMicros ?? webBillingCapMicros(maximum());
    const range = runtimeCap();
    return !!current && cap !== undefined && cap >= current.baseMicros &&
      (!range || (cap >= range.minimumMicros && cap <= range.maximumMicros));
  };
  const rangeHint = () => {
    const range = runtimeCap();
    if (!range) return t("billing.web.capHelp", { amount: formatUsdMicros(plan()!.baseMicros) });
    return t("billing.web.runtimeCap", {
      minimum: formatUsdMicros(range.minimumMicros), maximum: formatUsdMicros(range.maximumMicros),
    });
  };
  const validDraft = () => selected().length > 0 && validCap();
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
          <Show when={plan() && !isNew(plan()!) && !quote() && !cancelChoice() && !paymentReview() && !capEditorOpen()}>
            <button type="button" class="web-billing-refresh" disabled={busy()}
              title={t("billing.web.refresh")} aria-label={t("billing.web.refresh")}
              onClick={refresh}>
              <RefreshCw size={16} aria-hidden="true" />
            </button>
          </Show>
        </header>
        <Show when={loading() && !plan()}><p class="web-billing-muted">{t("billing.web.loading")}</p></Show>
        <Show when={error()}>{key => (
          <p class="web-billing-error" role="alert">{t(key() as Parameters<typeof t>[0])}</p>
        )}</Show>
        <Show when={plan()}>{current => (
          <>
            <Show when={!quote() && !isNew(current())}>
              <div class="web-billing-summary" aria-label={t("billing.web.summary")}>
                <BillingTotals usage={current()} runningApps={current().active.runtime}
                  capOffered={!!current().capChange} capChangeBusy={busy()}
                  canChangeCap={canEditCap() && validCap()}
                  onCapChange={openCapEditor} />
                <Show when={current().breakdown || current().basePaidMicros > 0 || current().usage !== "0"}>
                  <details class="web-billing-breakdown">
                    <summary>{t("billing.web.breakdown")}<ChevronDown size={17} aria-hidden="true" /></summary>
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
                    <Show when={!current().available.length}>
                      <p class="web-billing-muted web-billing-hold">{t("billing.web.settlement", { amount: formatUsdMicros(current().thresholdMicros) })}</p>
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
            </Show>
            <Show when={capChanged()}>
              <p class="web-billing-muted" role="status">
                {t(current().active.runtime ? "billing.web.capRaised" : "billing.web.capChanged")}
              </p>
            </Show>
            <Show when={capEditorOpen() && current().capChange && current().maximumMicros !== null}>
              <section class="web-billing-cap-editor" aria-label={t("billing.web.capReviewTitle")} data-testid="web-billing-cap-editor">
                <h3 tabindex="-1" ref={node => queueMicrotask(() => { if (node.isConnected) node.focus(); })}>
                  {t("billing.web.capReviewTitle")}
                </h3>
                <Show when={capReview()} fallback={<>
                  <Show when={capChangeRange()}>{range => (
                    <p class="web-billing-muted" id="web-billing-cap-change-range">
                      {range().maximumMicros === null
                        ? t("billing.web.capChangeMinimum", { minimum: formatUsdMicros(range().minimumMicros) })
                        : t("billing.web.capChangeRange", {
                          minimum: formatUsdMicros(range().minimumMicros), maximum: formatUsdMicros(range().maximumMicros!),
                        })}
                    </p>
                  )}</Show>
                  <Show when={current().active.runtime}>
                    <p class="web-billing-muted" id="web-billing-cap-change-up">{t("billing.web.capChangeUpOnly")}</p>
                  </Show>
                  <label class="web-billing-cap" for="web-billing-cap-change">
                    <span>{t("billing.web.capChangeInput")}</span>
                    <span><b>$</b><input id="web-billing-cap-change" type="text" inputmode="decimal"
                      autocomplete="off" value={capDraft()} disabled={busy()}
                      onInput={event => { setCapDraft(event.currentTarget.value); setCapReview(undefined); setCapChanged(false); }}
                      aria-invalid={!!capDraft() && parsedCapDraft() !== current().maximumMicros && !validCapChange()}
                      aria-describedby={`web-billing-cap-change-range ${current().active.runtime ? "web-billing-cap-change-up " : ""}web-billing-cap-change-help`} /></span>
                  </label>
                  <p id="web-billing-cap-change-help" class="web-billing-muted" classList={{
                    "web-billing-error": !!capDraft() && parsedCapDraft() !== current().maximumMicros && !validCapChange(),
                  }}>{t("billing.web.capChangeHelp")}</p>
                </>}>{review => <>
                  <div class="web-billing-cap-delta">
                    <div><span>{t("billing.web.currentAmount")}</span><strong>{formatUsdMicros(review().previousMaximumMicros)}</strong></div>
                    <span aria-hidden="true">→</span>
                    <div><span>{t("billing.web.newAmount")}</span><strong>{formatUsdMicros(review().maximumMicros)}</strong></div>
                  </div>
                  <dl class="web-billing-cap-totals">
                    <div><dt>{t("billing.web.projected")}</dt><dd>{recorded()?.exact ?? t("billing.web.unknown")}</dd></div>
                    <div><dt>{t("billing.web.heldSeparately")}</dt><dd>{money(current().reserved)}</dd></div>
                  </dl>
                  <p class="web-billing-muted">
                    {t(current().active.runtime ? "billing.web.capRaiseEffect" : "billing.web.capChangeEffect")}
                  </p>
                </>}</Show>
                <div class="web-billing-actions">
                  <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                    onClick={cancelCapEditor}>{t("billing.web.stopEditing")}</button>
                  <Show when={capReview()} fallback={
                    <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !validCapChange()}
                      onClick={() => void reviewCapChange()}>{busy() ? t("billing.web.submitting") : t("billing.web.reviewCapChange")}</button>
                  }>
                    <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !validCapChange()}
                      onClick={() => void applyCapChange()}>{busy() ? t("billing.web.submitting") : t("billing.web.applyCapChange")}</button>
                  </Show>
                </div>
              </section>
            </Show>
            <Show when={!quote() && isNew(current())}>
              <div class="web-billing-intro">
                <p><strong>{formatUsdMicros(current().baseMicros)}</strong> {t("billing.web.priceUnit")}</p>
                <p class="web-billing-muted">{t("billing.web.intro")}</p>
              </div>
              <Show when={!current().available.length}>
                <p class="web-billing-muted">{t("billing.web.unavailable")}</p>
              </Show>
            </Show>
            <Show when={!quote() && current().available.length > 0}>
              <p class="web-billing-muted">{t("billing.web.settlement", { amount: formatUsdMicros(current().thresholdMicros) })}</p>
            </Show>
            <Show when={current().state === "pending"}>
              <p class="web-billing-muted" role="status">{t("billing.web.pending")}</p>
            </Show>
            <Show when={cardUpdated()}>
              <p class="web-billing-muted" role="status">{t("billing.web.changedCard")}</p>
            </Show>
            <Show when={resumed()}>
              <div class="web-billing-resumed" tabindex="-1" ref={resumeResult}>
                <Show when={resumedTitle(false)}>{app => (
                  <p class="web-billing-muted" role="status">{t("billing.web.resumeAccepted", { app: app() })}</p>
                )}</Show>
                <Show when={resumedTitle(true)}>{app => (
                  <p class="web-billing-error" role="alert">{t("billing.web.resumeFailed", { app: app() })}</p>
                )}</Show>
              </div>
            </Show>
            <Show when={paymentReview()}>{decision => (
              <div class="web-billing-decision" role="group"
                aria-label={t(decision().charge ? "billing.web.retryTitle" : "billing.web.replaceTitle")}>
                <Show when={decision().charge} fallback={<>
                  <h3>{t("billing.web.replaceTitle")}</h3>
                  <p>{t("billing.web.replaceNote")}</p>
                </>}>{charge => (<>
                  <h3>{t("billing.web.retryTitle")}</h3>
                  <div class="web-billing-service">
                    <span>{t(paymentKind[charge().kind])}</span>
                    <strong>{money(charge().amount)}</strong>
                  </div>
                  <p>{t(charge().kind === "final" ? "billing.web.retryFinal" :
                    decision().setupRequestId ? "billing.web.retryNew" : "billing.web.retryNote")}</p>
                </>)}</Show>
                <div class="web-billing-actions">
                  <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                    onClick={dismissPaymentReview}>{t("billing.web.keep")}</button>
                  <button type="button" class="tg-btn tg-btn-primary" disabled={busy()}
                    onClick={() => void mutate({ kind: "payment-apply", setupRequestId: decision().setupRequestId, review: decision().review })}>
                    {busy() ? t("billing.web.submitting") : decision().charge ? t("billing.web.pay", { amount: money(decision().charge!.amount) }) : t("billing.web.useCard")}
                  </button>
                </div>
              </div>
            )}</Show>
            <Show when={!paymentReview() && changingCard() && paymentPendingId()}>{requestId => (<>
              <Show when={ended() && !busy() && !error()}>
                <p class="web-billing-muted">{t("billing.web.changeCardPending")}</p>
              </Show>
              <div class="web-billing-actions">
                <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                  onClick={dismissPaymentReview}>{t("billing.web.keep")}</button>
                <Show when={current().state === "current" || current().state === "failed" || ended()}>
                  <button type="button" class="tg-btn tg-btn-primary" disabled={busy()}
                    onClick={() => void finishCardChange(requestId())}>{t("billing.web.paymentConfirm")}</button>
                </Show>
              </div>
            </>)}</Show>
            <Show when={current().state === "action-required"}>
              <div class="web-billing-payment">
                <strong>{t("billing.web.paymentAttention")}</strong>
                <p>{t("billing.web.paymentChallenge")}</p>
                <a class="web-billing-text-button" href="/support">{t("billing.web.paymentSupport")}</a>
              </div>
            </Show>
            <Show when={current().state === "failed" && !paymentReview() && !changingCard()}>
              <div class="web-billing-payment">
                <strong>{t("billing.web.paymentAttention")}</strong>
                <p>{t("billing.web.paymentAttentionNote")}<Show when={current().active.runtime}>
                  {" "}{t("billing.web.paymentAttentionApps")}</Show></p>
                <div class="web-billing-actions">
                  <Show when={current().hasPaymentMethod}>
                    <button type="button" class="tg-btn tg-btn-primary" disabled={busy()}
                      onClick={() => void reviewPayment(null)}>{t("billing.web.reviewRetry")}</button>
                  </Show>
                  <Show when={current().canRegisterPayment && current().checkoutOrigin} fallback={
                    <a class="web-billing-text-button" href={props.accountOrigin + "/account/payment-method"}
                      rel="noopener noreferrer">{t("billing.web.paymentFallback")}</a>
                  }>
                    <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                      onClick={() => void setupPayment(false)}>{t("billing.web.changeCard")}</button>
                  </Show>
                </div>
              </div>
            </Show>
            <Show when={!capEditorOpen() && !quote() && !paymentReview() && (current().active.management || current().active.runtime)}>
              <details class="web-billing-details">
                <summary>{t("billing.web.activeServices")}<ChevronDown size={17} aria-hidden="true" /></summary>
                <div class="web-billing-services">
                  <Show when={current().state === "current" && current().canRegisterPayment && current().checkoutOrigin && !changingCard() && !cancelChoice() && !quote()}>
                    <button type="button" class="tg-btn tg-btn-secondary web-billing-change" disabled={busy()}
                      onClick={() => void setupPayment(false)}>{t("billing.web.changeCard")}</button>
                  </Show>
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
                <Show when={service() === "runtime" && current().dataKeptDays}>{days => (
                  <p>{t("billing.web.cancelData", { days: String(days()) })}</p>
                )}</Show>
                <div class="web-billing-actions">
                  <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                    onClick={() => setCancelChoice(undefined)}>{t("billing.web.keep")}</button>
                  <button type="button" class="tg-btn tg-btn-danger" disabled={busy()}
                    onClick={() => {
                      const review = current().cancelReviews[service()];
                      if (review) void mutate({ kind: "cancel", requestId: webBillingRequestId(), service: service(), review });
                    }}>{t(submitting() ? "billing.web.submitting" : "billing.web.confirmCancel")}</button>
                </div>
              </div>
            )}</Show>
            <Show when={quote()} fallback={
              <Show when={current().available.length > 0 && !paymentReview() && !cancelChoice() && !capEditorOpen() &&
                // An unfinished card change comes first. A price review here would use the old card.
                !(ended() && changingCard() && paymentPendingId())}>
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
                  <Show when={current().maximumMicros === null} fallback={<>
                    <p class="web-billing-muted">{t("billing.web.existingCap", {
                      amount: formatUsdMicros(current().maximumMicros ?? 0),
                    })}</p>
                    <Show when={!validCap()}>
                      <Show when={canEditCap() && capChangeRange()!.minimumMicros <= (capChangeRange()!.maximumMicros ?? Infinity)}
                        fallback={
                          // The limit can change only after the card is replaced.
                          <Show when={current().hasPaymentMethod || !ended()} fallback={<p class="web-billing-muted">{rangeHint()}</p>}>
                            <p class="web-billing-error" role="alert">{rangeHint()} {t("billing.web.existingCapUnavailable")}</p>
                            <a href="/connections" class="web-billing-text-button">{t("billing.providerUsage.openConnections")}</a>
                          </Show>
                        }>
                        <p class="web-billing-muted">{rangeHint()}</p>
                        <button type="button" class="web-billing-text-button" disabled={busy()}
                          onClick={openCapEditor}>{t("billing.web.changeCapAccessible")}</button>
                      </Show>
                    </Show>
                  </>}>
                    <label class="web-billing-cap">
                      <span>{t("billing.web.capInput")}</span>
                      <span><b>$</b><input type="text" inputmode="decimal" autocomplete="off"
                        value={maximum()} disabled={busy()} onInput={event => { setMaximum(event.currentTarget.value); setQuote(undefined); }}
                        aria-invalid={!!maximum() && !validCap()} aria-describedby="web-billing-cap-help" /></span>
                    </label>
                    <p id="web-billing-cap-help" class="web-billing-muted" classList={{
                      "web-billing-help-hidden": validCap(), "web-billing-error": !!maximum() && !validCap(),
                    }}>{rangeHint()}</p>
                    <Show when={!runtimeCap() && selected().length > 0 && webBillingCapMicros(maximum()) === current().baseMicros}>
                      <p class="web-billing-muted">{t("billing.web.noHeadroom")}</p>
                    </Show>
                  </Show>
                  <Show when={current().hasPaymentMethod} fallback={
                    <Show when={current().canRegisterPayment} fallback={
                      <p class="web-billing-muted">{t("billing.web.paymentBlocked")}</p>
                    }>
                      <p class="web-billing-muted">{t(ended() ? "billing.web.cardUnusable" : "billing.web.paymentNote")}</p>
                      <div class="web-billing-actions">
                        <Show when={!changingCard() && paymentPendingId()}>{requestId => (
                          <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                            onClick={() => void confirmPayment(requestId())}>{t("billing.web.paymentConfirm")}</button>
                        )}</Show>
                        <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || (!ended() && !validDraft())}
                          onClick={() => void setupPayment(!ended())}>{t("billing.web.paymentAction")}</button>
                      </div>
                    </Show>
                  }>
                    <div class="web-billing-actions">
                      <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !validDraft()}
                        onClick={() => void quoteSelection()}>{t("billing.web.quote")}</button>
                      <Show when={ended() && current().canRegisterPayment && current().checkoutOrigin}>
                        <button type="button" class="web-billing-text-button" disabled={busy()}
                          onClick={() => void setupPayment(false)}>{t("billing.web.changeCard")}</button>
                      </Show>
                    </div>
                  </Show>
                </div>
              </Show>
            }>{offer => (
              <div class="web-billing-quote" role="group" aria-labelledby="web-billing-review">
                <div class="web-billing-review-head">
                  <h3 id="web-billing-review" tabindex="-1" ref={node => queueMicrotask(() => {
                    if (!node.isConnected || !stillCurrent()) return;
                    node.focus({ preventScroll: true });
                    node.scrollIntoView({ block: "nearest" });
                  })}>{t("billing.web.quoteTitle")}</h3>
                  <span>{offer().services.map(serviceName).join(" · ")}</span>
                </div>
                <dl class="web-billing-terms">
                  <div><dt>{t("billing.web.monthlyBase")}</dt><dd>{formatUsdMicros(offer().baseMicros)}</dd></div>
                  <div><dt>{t("billing.web.totalCap")}</dt><dd>{formatUsdMicros(offer().maximumMicros)}</dd></div>
                </dl>
                <div class="web-billing-conditions">
                  <Show when={!isNew(current())}>
                    <p class="web-billing-muted">{t("billing.web.reviewSpend", {
                      amount: recorded()?.exact ?? t("billing.web.unknown"), reserved: money(current().reserved),
                    })}</p>
                  </Show>
                  <Show when={offer().maximumMicros === offer().baseMicros}>
                    <p class="web-billing-error">{t("billing.web.noHeadroom")}</p>
                  </Show>
                  <p>{t(offer().basePaid ? "billing.web.alreadyPaid" : "billing.web.activation")}</p>
                  <p>{t("billing.web.renewal")}</p>
                  <p>{t("billing.web.settlement", { amount: formatUsdMicros(offer().thresholdMicros) })}</p>
                </div>
                <WebBillingRates rows={offer().rates} expanded />
                <Show when={offer().cardMinimumMicros > 0}>
                  <p class="web-billing-muted">{t("billing.web.cardMinimumNote", { amount: formatUsdMicros(offer().cardMinimumMicros) })}</p>
                </Show>
                <p class="web-billing-muted">{t("billing.web.expires", { date: formatDateTime(offer().expiresAt) })}</p>
                <Show when={!current().hasPaymentMethod}>
                  <p class="web-billing-muted">{t("billing.web.cardRequired")}</p>
                </Show>
                <div class="web-billing-actions">
                  <button type="button" class="tg-btn tg-btn-secondary" disabled={busy()}
                    onClick={() => setQuote(undefined)}>{t("billing.web.revise")}</button>
                  <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !current().hasPaymentMethod}
                    onClick={() => void mutate({ kind: "approve", orderId: offer().orderId, review: offer().review })}>
                    <span aria-live="polite">{t(submitting() ? "billing.web.submitting" : "billing.web.approve")}</span>
                  </button>
                </div>
              </div>
            )}</Show>
            <Show when={!quote() && !paymentReview() && !cancelChoice() && !capEditorOpen() && resumeOptions()}>{options => (
              <div class="web-billing-resume" role="group" aria-labelledby="web-billing-resume">
                <h3 id="web-billing-resume">{t("billing.web.resumeTitle")}</h3>
                <div class="web-billing-resume-options">
                  {/* By address, so a new list does not replace a row in use. */}
                  <For each={options().items.map(item => item.hostname)}>{hostname => (
                    <label><input type="checkbox" checked={!resumeSkipped().includes(hostname)} disabled={busy()}
                      onChange={() => setResumeSkipped(skipped => skipped.includes(hostname)
                        ? skipped.filter(item => item !== hostname) : [...skipped, hostname])} />
                      <span><strong>{resumeTitle([hostname])}</strong>
                        <Show when={resumeApps(hostname).named}><small>{hostname}</small></Show></span>
                    </label>
                  )}</For>
                </div>
                <button type="button" class="tg-btn tg-btn-primary" disabled={busy() || !resumeCount()}
                  onClick={() => void resumeChosenApps()}>
                  <span aria-live="polite">{resuming() ? t("billing.web.submitting") : resumeCount() > 1
                    ? t("billing.web.resumeMany", { count: String(resumeCount()) }) : t("billing.web.resume")}</span>
                </button>
              </div>
            )}</Show>
          </>
        )}</Show>
        <div class="web-billing-footer">
          <Show when={!loading() && (!plan() || (isNew(plan()!) && (error() || !plan()?.available.length)))}>
            <button type="button" class="web-billing-text-button" disabled={busy()} onClick={refresh}>
              {t("billing.web.refresh")}
            </button>
          </Show>
          {props.returnToApp}
        </div>
      </section>
    </Show>
  );
}
