import { createAuthWorker, type AuthWorker } from "./auth-worker.ts";
import { createAccountsFinancialProofEntrypoint } from "./accounts-financial-proof-entrypoint.ts";
export { AccountsOwnerAdmission } from "./accounts-owner-admission-entrypoint.ts";
export { CapsuleOwnerSubject } from "./capsule-owner-subject-entrypoint.ts";
export { AccountsFederatedAssertion, AccountsFederatedGrantStatus } from "./accounts-federated-assertion-entrypoint.ts";

const authWorker = createAuthWorker();
// The default export is the provider-facing surface, and workerd dispatches
// RPC to any function on it with the caller's argument first. Expose only the
// HTTP and cron handlers; the in-process financial source resolver stays on
// authWorker and is reached solely through AccountsFinancialProof.
export default Object.freeze({
  fetch: (...args: Parameters<AuthWorker["fetch"]>) => authWorker.fetch(...args),
  scheduled: (...args: Parameters<AuthWorker["scheduled"]>) => authWorker.scheduled(...args),
});
export const AccountsFinancialProof = createAccountsFinancialProofEntrypoint(authWorker);
