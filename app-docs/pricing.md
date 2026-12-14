# Takosumi Hosted pricing

**Does your order show a monthly fee in yen?** See
[Prepaid billing in Japanese yen](./prepaid.md) for the shared balance,
how to start or cancel each service and how the monthly spending limit works.
Free Run quotas and USD credits do not apply to those prepaid orders.

## Existing Free and USD terms

The rest of this page covers the original Free launch and its USD pricing
references. A price listed here does not activate a plan or change an
existing order.

The original `app.takosumi.com` launch offered the Free tier.
No credit card is required: you can run apps within the `app.takosumi.com` free
Run quotas together with Takoserver's (`takoform.com/v1`) monthly `$1.50`
personal-organization free credit.

> Under the Free terms, reaching a quota stops execution by default.
> The service never upgrades you to a paid plan automatically.

## Launch availability (Free tier)

| Plan | Monthly price | Included allowance / quotas | Card | Status |
| --- | ---: | --- | --- | --- |
| Free | `$0` | `app.takosumi.com` free Run quotas + Takoserver personal-org `$1.50/month` free credit | Not required | Available |
| Paid plans | TBA | Expanded quotas, paid balance, and top-ups | Required (once launched) | Coming later |

- Free-tier limits per account on `app.takosumi.com` are listed below. Check your current usage in the dashboard under **Account → Billing and usage** (and **Account → Profile**).

| Limit | Free tier |
| --- | ---: |
| Concurrent Runs | `1` |
| Rolling 24-hour Runs | `30` |
| Rolling 30-day Runs | `200` |
| Max duration per Run | `10 min` |
| Installed apps | `5` |
| Sources (repositories) | `10` |
| Provider connections | `5` |

- Takoserver (`takoform.com/v1`) grants personal organizations an expiring `$1.50/month` free credit (resetting on the 1st of each UTC month). Supported OpenTofu / Terraform providers are `takos-inc/edge` `1.0.1` and `takos-inc/takoform` `1.0.1`.

## Account, Workspace and balance

Sign in on `app.takosumi.com` and connect Takoserver or another Takoform v1 Host
via Direct Login without a credit card. Matching email addresses alone never
grant access to another Workspace. Your existing agreement determines the
credit available to the organization.

## Usage prices (planned paid tiers)

For upcoming paid tiers and metered usage, Cloudflare-backed usage is planned
at **three times** the Cloudflare usage rate in the versioned price revision
supplied by Takoserver. A change to a public supplier price does not make the
browser recalculate a charge.

[Takoserver shared hosted pricing](https://github.com/takos-inc/takoserver/blob/main/config/shared-hosted-pricing.json)
owns the supplied price definitions. Takosumi Hosted displays supplied price
and plan snapshots instead of creating another price authority or commercial
ledger. Unpriced meters and upcoming paid plans are not enabled by this page.

### Container launch rates

Containers will use the same rate across execution paths, based on Cloudflare
Containers costs. These adopted additional meters are awaiting publication
and activation of the price revision.

| Meter | Billing unit | Launch rate |
| --- | --- | ---: |
| CPU | vCPU-second | `$0.000060` |
| Memory | GiB-second | `$0.0000075` |
| Egress | GB | `$0.075` |
| Image storage | GB-month | `$0.045` |

CPU and memory use the overage rates in
[Cloudflare Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/).
Egress uses one rate across regions, at three times the `$0.025 / GB` supplier baseline (`$0.075 / GB`). Image storage uses the
[R2 Standard storage rate](https://developers.cloudflare.com/r2/pricing/) of
`$0.015 / GB-month`. Disk is not an added meter in this revision. Usage of
Workers or other services serving a Container is charged by their applicable
enabled meters.

## Usage display and spending limits

The usage display shows the percentage of the allowance consumed and warns
at 80% and 95%. The default `onLimit` is `stop`, which stops consumption beyond
the allowance or balance. It does not automatically select a paid plan or
switch to postpaid billing.

| `onLimit` | Policy |
| --- | --- |
| `stop` | Default; stop affected consumption at the limit |
| `prepaid` | Use purchased balance only when explicitly selected |
| `postpaid` | Explicitly select postpaid billing after support and eligibility checks |
| `on-demand` | Explicitly select metered usage after checking payment method and terms |

Only choices enabled by the authenticated contract are shown. The current
supplier price definition marks `postpaid` as unsupported; it is not currently
an available choice. Reaching a limit does not automatically delete existing
Resources. Delete them through the provider graph that created them.

## Preview and invoice contract

Before execution, Preview shows the applicable price revision, meter, rate,
tax treatment, estimate and expiry. Apply uses the reviewed exact quote. An
unpriced meter, inactive catalog, missing manager, or expired quote stops
execution before the backend is called. Usage, reservations, refunds or
credits and invoice lines are reconciled before closing the billing period.

## Amount precision and tax

The shared ledger stores integer micro-USD (`$1 = 1,000,000 micro-USD`). For
example, Container memory costs `7,500 micro-USD` per `1,000 GiB-second`.
Fractional usage events are not each rounded up to a cent. The aggregated
billed amount is rounded up to cents once at payment time. Check Checkout and
the invoice for tax and the total payable amount.

## App addresses

Hosted apps deployed to Takoserver receive a Takoserver-managed HTTPS endpoint,
surfaced in Run Outputs and the app's **Open** action.
Hosted custom domains are planned after the free-tier launch. Self-hosted
CustomDomain choices remain available.

## Bring your own provider

An external provider connected through your own Provider Connection bills
you directly under its own contract. The Hosted allowance and three-times
rule are not applied again to that provider's charges. Self-hosted Takosumi
software has no usage fee. Pay the execution environment and external
provider costs to their respective suppliers.
