import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { billingContributionHref, isHostedBillingLink } from "../../lib/hosted-billing-link.ts";
import { loadPlatformContributions, platformContributionsForSlot, type PlatformContributionCatalog } from "../../lib/platform-contributions.ts";
import { isKnownSharedAuthRoutePresent } from "../../lib/shared-auth-session-preflight.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import type { InstallAttempt } from "./use-install-attempt.ts";

/** A failed Plan has no pending spend offer. Only open the account gateway. */
export function deniedPlanAccountHref(catalog: PlatformContributionCatalog | undefined, workspaceId: string | undefined) {
  if (!workspaceId || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(workspaceId)) return;
  const account = platformContributionsForSlot(catalog, "workspace.billing").find(
    item => isHostedBillingLink(item) && item.href === "/api/v1/billing/account",
  );
  if (account) return billingContributionHref(account, workspaceId, false);
}

export function useDeniedPlanAccount(workspaceId: string | undefined) {
  const [href, setHref] = createSignal<string>();
  const session = currentSessionCheck();
  const current = () => session() && isKnownSharedAuthRoutePresent();
  if (workspaceId && current()) {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    void loadPlatformContributions({ signal }).then((catalog) => {
      if (!signal.aborted && current()) setHref(deniedPlanAccountHref(catalog, workspaceId));
    }).catch(() => {});
  }
  return { href, current };
}

type Review =
  | { readonly href: string; readonly state: "review" | "resume" | "blocked" | "limit" | "paused"; readonly retry?: never }
  | { readonly href?: never; readonly state: "unauthorized" | "forbidden"; readonly retry: () => void };

export function runnerReviewMessage(state: Review["state"], readOnly: boolean) {
  if (state === "unauthorized") return "installStore.reviewSignIn";
  if (state === "forbidden") return "installStore.reviewPermission";
  if (readOnly) return "installStore.runnerReadOnly";
  switch (state) {
    case "limit": return "installStore.runnerLimit";
    case "paused": return "installStore.runnerPaused";
    case "blocked": return "installStore.runnerBlocked";
    case "resume": return "installStore.runnerReserved";
    case "review": return "installStore.runnerPending";
  }
}

// The quote can arrive after the first queue delivery. Retry only
// read-only probes, bounded to the normal five-minute approval window.
const retryDelays = [1500, 5000, 10000, 20000, 30000, 45000, 60000, 60000, 30000];

/** A display hint only. The billing service independently selects a pending
 * offer and checks the exact Plan again on navigation and submission. */
export function useInstallRunnerReview(attempt: InstallAttempt) {
  const target = createMemo(() => {
    const receipt = attempt.response();
    const plan = receipt?.installPlan;
    if (!receipt || receipt.invalidated || !plan?.planRunId || !plan.workspaceId ||
      plan.runnerComputeProvider !== "operator" || !plan.capsuleId ||
      !(receipt.backgroundInstall?.stage === "preparing" ||
        (plan.phase === "planning" && receipt.userAction.kind === "wait"))) return;
    return new URLSearchParams({ workspaceId: plan.workspaceId, runnerPlanId: plan.planRunId }).toString();
  });
  return usePlanRunnerReview(target, () => attempt.response()?.installPlan.runnerComputeProvider === "operator");
}

export function usePlanRunnerReview(target: () => string | undefined, knownOperator: () => boolean) {
  const [review, setReview] = createSignal<Review>();
  createEffect(on(target, (query) => {
    setReview(undefined);
    if (!query) return;
    const session = currentSessionCheck();
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && session() && query === target();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    const retryUntil = Date.now() + 300_000;
    const retry = (round: number) => {
      const delay = retryDelays[round];
      if (!delay || Date.now() + delay >= retryUntil || document.hidden || !current()) return;
      if (round >= 2 && !knownOperator()) return;
      timer = setTimeout(() => void read(round + 1), delay);
    };
    const read = async (round: number) => {
      if (!current() || document.hidden) return;
      const id = ++generation;
      try {
        // The account gateway allows 40 seconds after authentication. Aborting
        // an in-flight review at eight seconds can hide a valid approval.
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(50_000)]);
        const catalog = await loadPlatformContributions({ signal: deadline });
        const link = platformContributionsForSlot(catalog, "workspace.billing").find(
          item => isHostedBillingLink(item) && item.href === "/api/v1/billing/account",
        );
        if (!current() || id !== generation) return;
        if (!link) {
          setReview(undefined);
          if (!catalog && round < 2) retry(round);
          return;
        }
        const values = new URLSearchParams(query);
        const href = billingContributionHref(link, values.get("workspaceId")!, false) +
          "&runnerPlanId=" + encodeURIComponent(values.get("runnerPlanId")!);
        const result = await fetch(href, {
          headers: { accept: "application/json" },
          signal: deadline,
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
        });
        if (!current() || id !== generation) return;
        // A refusal is not a spend offer. Do not parse its body, expose an
        // account link, or replay the operation. Retry only this exact GET.
        if ((result.status === 401 || result.status === 403) && knownOperator()) {
          setReview({
            state: result.status === 401 ? "unauthorized" : "forbidden",
            retry: () => {
              if (!current() || !knownOperator() || id !== generation || document.hidden) return;
              setReview(undefined);
              void read(0);
            },
          });
          return;
        }
        if (!result.ok || result.headers.get("content-type")?.split(";")[0] !== "application/json") {
          setReview(undefined);
          if (result.status >= 500) retry(round);
          return;
        }
        const value = await result.json();
        if (!current() || id !== generation) return;
        if (value && Object.keys(value).join() === "state" &&
            (value.state === "review" || value.state === "resume" || value.state === "blocked" ||
              value.state === "limit" || value.state === "paused")) {
          setReview({ href, state: value.state });
          return;
        }
        setReview(undefined);
        // An offer may not exist yet immediately after the Plan is created.
        if (value?.state !== "unavailable" || Object.keys(value).length !== 1) return;
      } catch {
        if (!current() || id !== generation) return;
        setReview(undefined);
      }
      retry(round);
    };
    const returned = () => {
      if (review()?.retry) return;
      clearTimeout(timer);
      generation++;
      if (!document.hidden) timer = setTimeout(() => void read(0), 100);
    };
    document.addEventListener("visibilitychange", returned);
    window.addEventListener("focus", returned);
    onCleanup(() => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", returned);
      window.removeEventListener("focus", returned);
    });
    void read(0);
  }));
  return () => target() ? review() : undefined;
}
