# Optional official management authorization

For new free management use the shared-account profile without the legacy
management subscription flag. Keep current Workspace authorization. On
official Runner owners set `TAKOSUMI_BILLING_REQUIRED=1` with the complete
billing port. This separates access to management from permission to spend.
A destination or a browser preference cannot waive a Runner reservation.
Keep the legacy composition for existing contracts until explicitly migrated.

## Legacy paid management

2026-12-14 implementation contract for the explicit Hosted composition. It is
not enabled by an OSS/self-host install or by the existing shared-account
profile alone. The billing owner determines whether a management subscription
is active and funded; portable Control does not store prices, wallet state or
subscription logic.

Set `TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION=1` only alongside the
`TAKOSUMI_SHARED_AUTH_PROFILE=shared-account` staging composition. An invalid
value fails closed. On each protected Control request, local Accounts identity,
scope and current canonical Workspace membership/app access run first. The
Workspace ID comes from the existing Workspace or addressed resource record,
or from a body-selected Workspace only after local authorization. An
Organization ID or client identity header is never used as authority.

The Worker composition requires a complete host billing port whenever this
profile is selected. The subscription verdict covers management access.
The port separately prices or declines each managed Run and checks its
reservation before apply. A Workspace's disabled showback setting does not
turn off these decisions. Missing required ports fail initialization before
opening the Control store. Configure the same mandatory composition on
each Run owner, including any separately configured Worker. Hosts without
the management flag retain their [existing billing modes](../operations/cloud-pricing.md).

When billing is required, the claimed Plan consults `evaluatePlanQuota`
with `phase: "before-plan"` before resolving its execution environment and
again immediately before Runner dispatch. These read-only calls have no
priced output yet. They use an unrated zero estimate and an empty change
list, and never create a reservation. The host checks admission for new
work, including payment or quota suspension. Denial or a changed app owner
prevents dispatch. The normal post-plan rating, quota and reservation,
apply checks, recovery of previously committed effects, destroy and
refresh-only cleanup retain their separate rules. A drift check that
starts a new Runner Plan requires admission. Suspension after dispatch does
not interrupt an already running Plan. The host still needs an execution
deadline and independent limits on its Runner capacity.

The private `HOSTED` binding may supply two separate RPCs:

```ts
readNextManagementAuthorization(
  request: Request,
  session: { authKind: "session"; subject: string },
  workspaceId: string,
): Promise<boolean>
readNextMachineManagementAuthorization(
  account: string,
  workspaceId: string,
): Promise<boolean>
```

The browser RPC receives the original URL/method and only the RP cookie,
origin, fetch-site and accept headers, with no request body. It must verify
that same browser session and subject and return `true` only for current funded
management authority for that Workspace. The machine RPC is called only after
local Accounts PAT verification and current Workspace access. No PAT value is
forwarded. All other credential kinds, absent RPCs, errors and results other
than literal `true` deny. The existing runtime allowance RPC is independent
and cannot authorize management without a funded management verdict.

The Control boundary allows login/session, Workspace inventory and selection,
value-free app/configuration discovery, billing/usage views, Run and
state history, backups and Outputs for export, cancellation, uninstall and
destroy/recovery steps while management is unfunded. Protected operations
include Workspace/app settings, deploy/revision plans, Run apply, Source sync,
and management reads. Destroy-plan approval/apply is identified from the
canonical Run type, not the URL alone. Unknown account-level writers and newly
added resource routes are denied until given an explicit target resolver and
focused coverage. Direct Login start and an unapproved poll remain available;
an approved poll verifies its subject-bound state, current Workspace authority
and funded management before creating or reconnecting a Connection. An
external approval consumed while unfunded needs a fresh login attempt after
funding. A credential OAuth callback also needs the original RP session cookie
and funded current personal Workspace; a browser that withholds the cookie
must restart the helper flow from a session-bearing browser.

An ownership-transfer acceptance uses the transfer record's current recipient
and Capsule Workspace, current membership in that Workspace, and the funded
verdict. The recipient needs active membership before acceptance on this
profile. A current owner may cancel a pending transfer while unfunded, after
the existing app-owned and Workspace checks. Transfer previews on this profile
also filter out apps after Workspace membership is lost.
Account read paths that normally auto-connect a third-party preset defer that
write until the same paid Workspace verdict is available.

This is a Control API admission layer. Hosted-owned pricing, billing contract
and Marketplace routes retain their own owner-side contracts; this flag does not grant or
change authority on third-party execution targets. The internal exact Capsule
view used solely to authorize an extension's app partition keeps its local
app/membership check without imposing this management subscription on that
separately owned target.

## Runner assignment and private proof

New Plans retain the profile ID, executor ID and funding classification on
the private Plan and in its digest-protected inputs. Configure executors
only through the operator's registry. The `customerOwnerAccountId` restricts
access to the verified account. For an account-scoped connection, set
`computeProvider` to `customer` for the user's own infrastructure or
`operator` for service-provided capacity. The latter still requires the
same account and connection checks. The operator-v2 billing reader returns
`self` or `official` from the pinned assignment. An image choice, connection
label or deployment destination cannot decide funding.

Legacy customer executors retain their old ID and customer classification.
Moving a connection to operator compute gives it a different profile ID
and requires an explicit new selection. A queued Plan cannot switch funding
on restart. Never populate ownership or compute classification from an
install request. The public Plan omits the private assignment.
Old Plans without an assignment must use the historical billing path.

When explicitly configuring the matching operator-v2 billing service, its
private `TAKOSUMI_RUNNER_EXECUTIONS` service binding targets the named
`PrivateRunnerExecutionWorker` entrypoint of this Worker. Enable mandatory
Runner billing on the same Control deployment. No public route is needed.
Admission checks the live app owner and registered executor. Settlement
uses the original billing audit and exact committed Apply, including when
the provider committed but projection failed. Releasing a reservation
does not require continued access to the customer's machine. Deploying
this reader alone neither registers a machine nor activates a subscription.
