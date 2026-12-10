# Operations: OSS Showback Ledger

> Scope: operating Takosumi OSS `disabled` / `showback` modes using `RunCost`
> and `UsageEvent`. Payments, credits, invoices, official unit prices, and
> provider bill attribution are outside OSS scope.

Takosumi OSS does not ship a commercial cost-attribution system. It owns
non-secret plan estimates and a provider-neutral showback ledger exposed
through the control-plane API.

## Boundary

| Surface | OSS Takosumi | Host extension / hosted service |
| --- | --- | --- |
| Workspace setting | `disabled` / `showback` | May consume OSS setting |
| Plan estimate | `RunCost.estimatedUsdMicros` | Injected `ShowbackRater` sets pricing |
| Successful apply usage | `UsageEvent` | May emit additional meters |
| Rating evidence | `ratingStatus` | May attach non-secret audit evidence |
| Apply blocking | None | Injected `BillingEnforcement` / `QuotaPolicy` |
| Plans, credits, invoices, payments | Not owned | Commercial host |
| Provider invoice attribution | Not owned | Operator finance pipeline |

## Canonical data

### Billing setting

- `disabled` (self-host default): Core never blocks Runs and emits no automatic
  showback estimates or apply usage events.
- `showback`: records plan measurements and successful apply usage. Without an
  injected host rater, OSS sets `usdMicros: 0` and `ratingStatus: "unrated"`
  and never blocks Runs on balance or payment state.

Endpoints: `GET/PATCH /internal/v1/workspaces/:workspaceId/billing`.

### `RunCost`

`GET /internal/v1/runs/:runId/cost` returns `runId`, `billingMode`
(`disabled` | `showback`), `estimatedUsdMicros`, `ratingStatus`
(`not_applicable` | `rated` | `unrated`), `blocked`, `reasons`, and optional
non-secret `extension`.

### `UsageEvent`

`GET /internal/v1/workspaces/:workspaceId/usage` returns cursor-paginated
events with required fields `id`, `workspaceId`, `kind`, `quantity`,
`usdMicros`, `ratingStatus`, `source`, `idempotencyKey`, `createdAt`, plus
optional `capsuleId`, `runId`, `meterId`, `resourceFamily`, `resourceId`,
`operation`, and `resourceMetadata`.

Core writes `source: "runner"`, `kind: "opentofu.apply"` on successful
`showback` applies. `ratingStatus: "unrated"` always carries `usdMicros: 0`
(distinct from explicitly zero-priced `ratingStatus: "rated"` events); never
aggregate `unratedEventCount` as free usage. Deduplicate strictly by
`idempotencyKey`.

## Operational checks

1. Verify Workspace mode (`disabled` vs `showback`).
2. Read `RunCost` during plan review and verify one `UsageEvent` per successful
   `showback` apply.
3. Paginate to completion using `createdAt`, `usdMicros`, and `ratingStatus`;
   preserve unknown `source` tokens as opaque dimensions.

```bash
curl -fsS \
  -H "Authorization: Bearer ${TAKOSUMI_DEPLOY_CONTROL_TOKEN}" \
  "${TAKOSUMI_ORIGIN}/internal/v1/runs/${RUN_ID}/cost"

curl -fsS \
  -H "Authorization: Bearer ${TAKOSUMI_DEPLOY_CONTROL_TOKEN}" \
  "${TAKOSUMI_ORIGIN}/internal/v1/workspaces/${WORKSPACE_ID}/usage?limit=100"
```

## Export, alerts, and validation

Prometheus, OTLP, or warehouse exporters are operator-owned adapters derived
directly from `UsageEvent` and `RunCost`. Recommended ledger alerts:

- Successful `showback` apply missing its runner `UsageEvent`
- Conflicting payloads under the same `idempotencyKey`
- `UsageEvent` referencing a missing Run, Capsule, or Workspace
- Invalid `quantity` / `usdMicros` or summary mismatch against raw ledger

```bash
cd takosumi
bun test \
  ./tests/core/api/billing_routes_test.ts \
  ./tests/core/domains/deploy-control/store_billing_security_d1_test.ts
bun run check
```
