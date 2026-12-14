# Usage and billing

Takosumi can record resource usage and display Run estimates. The default
self-hosted setup has no price list or payment collection. A hosting operator
can supply pricing, spending limits and billing through its own services.

## Reading usage

Put a [token you created](../reference/cli.md#creating-a-token) with `read` in
`$TAKOSUMI_DEPLOY_CONTROL_TOKEN` for these examples.

```bash
curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/workspaces/ws_example/usage" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN"

curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/capsules/cap_example/usage-summary" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN"

curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/runs/run_example/cost" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN"
```

Workspace usage comes back as a list of line items, each saying what was measured, how
much, when, and which Resource it belongs to. The per-Capsule summary answers which
service used how much. A Run's cost estimate can be read **before you apply it**.

## Billing modes

```bash
curl -s "$TAKOSUMI_DEPLOY_CONTROL_URL/api/v1/workspaces/ws_example/billing" \
  -H "authorization: Bearer $TAKOSUMI_DEPLOY_CONTROL_TOKEN"
```

The Workspace setting controls the open-source usage ledger.

| Mode | Meaning |
| --- | --- |
| `disabled` | Skips usage entries in the open-source ledger |
| `showback` | Records usage for reporting |

An operator can require a billing check in either mode. Switching off the
usage ledger leaves the operator's spending limits in effect. The hosting
service and each connected cloud provider set their own prices.

## Review a Run

The dashboard checks that the estimate belongs to the current Plan. A
missing USD estimate can still mean charges apply. If the operator supplies
additional billing information while reporting is disabled, the dashboard
pauses installation for review. Check the operator's price and usage details
before confirming. An estimate alone never starts a subscription.

See [Product boundaries](./boundaries.md) for what the operator manages.

## Related

- [Run model](./run-model.md)
- [Product boundaries](./boundaries.md)
