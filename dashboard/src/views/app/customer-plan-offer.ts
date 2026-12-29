/** Keep one read-only preview per visible app. The attention card can remount
 * while a Run starts, but that must not issue a second approval. */
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { BASE } from "../../lib/control-api-core.ts";
import { controlFetch, withControlDeadline } from "../../lib/control-transport.ts";
import { parseExecutionReview, type ExecutionReview } from "../../lib/execution-review-data.ts";
import { reviewCanBeAccepted } from "../../lib/initial-retry-offer.ts";
import { currentSessionCheck } from "../account/lib/session.ts";

export type CustomerPlanOffer = {
  readonly scope: string;
  readonly review: ExecutionReview;
  readonly validUntil: number;
};

export function createCustomerPlanPreview(scope: () => string | undefined, appId: () => string) {
  const key = createMemo(scope);
  const [offer, setOffer] = createSignal<CustomerPlanOffer>();
  const [loading, setLoading] = createSignal(false);
  const [version, refresh] = createSignal(0);
  const session = currentSessionCheck();
  createEffect(on([key, version], ([target]) => {
    setOffer(undefined);
    setLoading(false);
    if (!target || !session() || !reviewCanBeAccepted()) return;
    const capsuleId = appId();
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && session() && key() === target;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onCleanup(() => {
      controller.abort();
      clearTimeout(timer);
    });
    setLoading(true);
    // Use elapsed time to account for transit and different browser clocks.
    // The server still checks expiry and the saved registration on submit.
    const validUntil = performance.now() + 280_000;
    void withControlDeadline("Cloud plan review", { signal: controller.signal }, (options) =>
      controlFetch<{ executionReview?: unknown }>(
        `${BASE}/capsules/${encodeURIComponent(capsuleId)}/plan-review`,
        { ...options, method: "POST", cache: "no-store", body: {} },
      )).then((response) => {
      if (!current() || !reviewCanBeAccepted() || performance.now() >= validUntil) return;
      const review = parseExecutionReview(response?.executionReview, "plan", capsuleId);
      if (review?.computeProvider !== "customer") return;
      setOffer({ scope: target, review, validUntil });
      timer = setTimeout(() => { if (current()) setOffer(undefined); }, validUntil - performance.now());
    }, () => { /* Offer a read-only refresh. Do not attempt a Plan. */ })
      .finally(() => { if (current()) setLoading(false); });
  }));
  return {
    key, loading, offer,
    refresh: () => { if (!loading() && session()) refresh(v => v + 1); },
    consume(value: CustomerPlanOffer) {
      if (offer() !== value) return false;
      setOffer(undefined);
      return session() && reviewCanBeAccepted() && value.scope === key() && performance.now() < value.validUntil;
    },
  };
}

export type CustomerPlanPreview = ReturnType<typeof createCustomerPlanPreview>;
