/** Compatibility re-export; canonical auth Worker lives in auth-worker.ts. */
export {
  createAuthStagingWorker,
  createAuthWorker,
  privateAccountsFinancialProofOwner,
  type AuthPrivateProofOwner,
  type AuthStagingOwnerPorts,
  type AuthStagingPrivateProofOwner,
  type AuthStagingWorker,
  type AuthWorker,
} from "./auth-worker.ts";
