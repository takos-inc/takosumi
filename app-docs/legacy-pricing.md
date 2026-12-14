# Earlier plans and USD pricing references

These terms and cost examples describe earlier offers. They are not a
price list for new subscriptions. Check the order your organization
approved. See [Hosted pricing](./pricing.md) for new subscriptions.

## Existing Free agreements

The original Free launch paired Takosumi Run quotas with a personal
Takoserver organization credit of `$1.50` per month. That credit expired at
each UTC month boundary. The Free offer required no card and stopped
execution at the quota by default. Reaching the limit did not enroll
anyone in a paid plan. The original per-account limits were as follows.

| Limit | Original quota |
| --- | ---: |
| Concurrent Runs | `1` |
| Rolling 24-hour Runs | `30` |
| Rolling 30-day Runs | `200` |
| Max duration per Run | `10 min` |
| Installed apps | `5` |
| Sources (repositories) | `10` |
| Provider connections | `5` |

## Existing USD agreements

The original price version, tax treatment, spending authorization and
currency continue to govern each approved order and its usage history.
A change in supplier prices does not update those orders. An existing
minimum may include usage up to the minimum. Check the original terms
before comparing it with a base fee that is added to usage.

The earlier USD model represented amounts in integer micro-USD
(`$1 = 1,000,000 micro-USD`). Fractional usage events were aggregated
before rounding a payment to cents. A price reference does not authorize
a charge or activate an unavailable product. An unpriced meter, inactive
catalog, missing manager or expired quote prevents the operation from
starting.

### Historical Container examples

These figures came from an earlier supplier-based proposal. They do not
establish current availability, applicable rates or permission to run a
Container. The earlier [shared pricing definitions](https://github.com/takos-inc/takoserver/blob/main/config/shared-hosted-pricing.json)
used a multiple of the referenced supplier rates.

| Meter | Billing unit | Reference rate |
| --- | --- | ---: |
| CPU | vCPU-second | `$0.000060` |
| Memory | GiB-second | `$0.0000075` |
| Egress | GB | `$0.075` |
| Image storage | GB-month | `$0.045` |

The proposal used [Cloudflare Containers](https://developers.cloudflare.com/containers/platform/pricing/)
for CPU, memory and egress, and [R2 Standard](https://developers.cloudflare.com/r2/pricing/)
for image storage. Separate providers bill according to their own contracts.
