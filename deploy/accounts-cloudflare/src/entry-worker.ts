import { waitUntil } from "cloudflare:workers";
import { keepRequestWork } from "../../../core/shared/request_work.ts";
import { useInvocationWaitUntil } from "../../../worker/src/own_notification_dispatch.ts";
import { createAuthWorker, type AuthWorker } from "./auth-worker.ts";
import { createAccountsFinancialProofEntrypoint } from "./accounts-financial-proof-entrypoint.ts";
export { AccountsOwnerAdmission } from "./accounts-owner-admission-entrypoint.ts";
export { CapsuleOwnerSubject } from "./capsule-owner-subject-entrypoint.ts";
export { AccountsFederatedAssertion, AccountsFederatedGrantStatus } from "./accounts-federated-assertion-entrypoint.ts";

// Calls to the private entrypoints below also share start-up work.
useInvocationWaitUntil(waitUntil);

const authWorker = createAuthWorker();
// The default export is the provider-facing surface, and workerd dispatches
// RPC to any function on it with the caller's argument first. Expose only the
// HTTP and cron handlers; the in-process financial source resolver stays on
// authWorker and is reached solely through AccountsFinancialProof.
export default Object.freeze({
  fetch: (...[request, env, context]: Parameters<AuthWorker["fetch"]>) =>
    keepRequestWork(context, authWorker.fetch(request, env, context)),
  scheduled: (...args: Parameters<AuthWorker["scheduled"]>) => authWorker.scheduled(...args),
});
export const AccountsFinancialProof = createAccountsFinancialProofEntrypoint(authWorker);
