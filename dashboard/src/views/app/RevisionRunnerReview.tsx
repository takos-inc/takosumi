import { createSignal, onCleanup, onMount, Show } from "solid-js";
import type { GitRevisionPlan } from "takosumi-contract";
import { Button } from "../../components/ui/index.ts";
import { t } from "../../i18n/index.ts";
import { getRun } from "../../lib/control-api-runs-read.ts";
import { queuedRevisionQuery } from "../../lib/git-revision-plan.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { usePlanRunnerReview } from "../new/install-runner-review.ts";

/** Mounted for one pending revision only. The coordinator still owns progression. */
export default function RevisionRunnerReview(props: { readonly plan: GitRevisionPlan }) {
  const plan = props.plan;
  const [query, setQuery] = createSignal<string>();
  const review = usePlanRunnerReview(query, () => plan.runnerComputeProvider === "operator");
  onMount(() => {
    const id = plan.planRunId;
    if (!id || !plan.workspaceId || plan.runnerComputeProvider !== "operator") return;
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (signal.aborted) return;
      try {
        const run = await getRun(id, { signal, cache: "no-store" });
        if (signal.aborted) return;
        const next = queuedRevisionQuery(plan, run);
        setQuery(next);
        if (!next) return;
      } catch {
        if (signal.aborted) return;
        setQuery(undefined);
      }
      timer = setTimeout(() => void check(), 5000);
    };
    onCleanup(() => {
      controller.abort();
      clearTimeout(timer);
    });
    void check();
  });
  return (
    <Show when={review()}>
      {offer => <aside class="ap-callout ap-callout-info" data-testid="revision-runner-review">
        <div ref={element => queueMicrotask(() => {
          if (element.isConnected) element.scrollIntoView({ block: "nearest" });
        })}>
          <strong role="status">{t(offer().state === "unauthorized" ? "installStore.reviewSignIn"
            : offer().state === "forbidden" ? "installStore.reviewPermission"
            : billingReadOnly() ? "installStore.runnerReadOnly" : offer().state === "blocked"
            ? "installStore.runnerBlocked" : offer().state === "resume" ? "installStore.runnerReserved" : "installStore.runnerPending")}</strong>
          <Show when={offer().href && !billingReadOnly()}><p>{t("installStore.runnerReturn")}</p></Show>
        </div>
        <Show when={offer().retry} keyed>
          {(retry) => <Button type="button" variant="secondary" onClick={retry}>
            {t("installStore.reloadReview")}
          </Button>}
        </Show>
        <Show when={offer().href && !billingReadOnly()}>
          <Button href={offer().href} target="_blank" rel="noopener noreferrer" variant="primary">
            {t("installStore.runnerReview")}
          </Button>
        </Show>
      </aside>}
    </Show>
  );
}
