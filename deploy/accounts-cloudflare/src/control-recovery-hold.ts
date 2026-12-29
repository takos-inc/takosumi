import { WorkerEntrypoint } from "cloudflare:workers";

/**
 * Isolated issuer hold for the same Control D1 incident as the Platform hold.
 * Keep the normal issuer's export names without importing its Accounts/Control
 * composition. The operator must activate this for every issuer that binds the
 * recovering Control D1 before any historical database is made reachable.
 */
const unavailable = () => new Response(null, {
  status: 503,
  headers: { "cache-control": "no-store", "retry-after": "60" },
});

function held(): never {
  throw new Error("control_recovery_hold_active");
}

export default Object.freeze({
  fetch: unavailable,
  scheduled: held,
});

class HeldEntrypoint extends WorkerEntrypoint {
  fetch(): Response { return unavailable(); }
}

export class AccountsOwnerAdmission extends HeldEntrypoint {
  readOwnerOperation(): never { return held(); }
}

export class CapsuleOwnerSubject extends HeldEntrypoint {
  ownerSubject(): never { return held(); }
}

export class AccountsFederatedAssertion extends HeldEntrypoint {
  issueForHostedSession(): never { return held(); }
  isHostedGrantCurrent(): never { return held(); }
  revokeHostedGrantForSession(): never { return held(); }
}

export class AccountsFederatedGrantStatus extends HeldEntrypoint {
  isStagingAccountAllowed(): never { return held(); }
  isHostedGrantCurrent(): never { return held(); }
}

export class AccountsFinancialProof extends HeldEntrypoint {
  prove(): never { return held(); }
  loadFinancialIdentityProof(): never { return held(); }
  verifyCurrentFinancialIdentityProof(): never { return held(); }
}
