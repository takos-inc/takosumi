# Takosumi Hosted and Takoserver pricing

**Takosumi is free. No card is required.** You can manage apps, connect external services, store OpenTofu state and use your own Runner. Takosumi has no separate paid management plan.

**Takoserver charges a $2 monthly base fee per organization plus usage.** You need a Takoserver subscription to use the official Runner or run apps on Takoserver. Using both costs one base fee. A subscription also increases your Takosumi storage allowance.

Choose where to run your app separately from where to run OpenTofu. For example, you can deploy to your own Cloudflare account with your own Runner and pay only your external providers. If you choose the official Runner for the same deployment, you also pay Takoserver for the subscription and Runner time.

These terms describe the upcoming offer. Checkout and live billing are still in preparation. Signing in, browsing apps and viewing prices do not start a subscription.

## Adopted rates and items awaiting a price

| Item | Rate | Scope |
| --- | ---: | --- |
| Organization base fee | $2 per month | Once per billing period for Takoserver. |
| Official Runner | $0.01 per work minute | Round execution seconds up **once per work item**. Queuing, approval waits and operator-caused retries are excluded. Normal Runner traffic is included. Your own Runner is not metered by this rate. |
| Takoserver Worker requests | $0.50 per million | Actual accepted requests, including supported non-HTTP invocations. |
| Takoserver Worker CPU | $0.03 per million CPU ms | Measured CPU time. |
| Other app resources | To be determined | Database, storage, queue, Container and other rates require a supported meter and a price before sale. Container outbound transfer has no adopted rate. |

Takoserver Worker responses have no separate transfer rate in this proposal. Your own Cloudflare traffic and CPU are billed under your Cloudflare agreement.

For example, one 61-second official Runner work item costs $0.02. Twenty jobs of five minutes each cost $1.00 in Runner usage, or $3.00 with the base fee. One million Takoserver Worker requests and three million CPU ms add $0.59. These examples exclude resources whose prices are still under review.

## Billing and limits

Review the services, supported unit prices, USD currency, monthly spending limit, renewal date, payment method and cancellation terms before approving an order in your browser. Registering a payment method alone does not start service. The initial $2 payment covers the first billing period. The mobile app displays your organization's usage and statements.

Whenever confirmed, unsettled usage reaches $10, we collect $10. The monthly statement credits those payments and shows the remaining usage. If you continue, we collect that balance with the next $2 base fee. Your own Cloudflare invoice is separate. These payment flows are still in preparation.

For $23.40 of usage, two $10 payments leave $3.40 to settle. The renewal payment would be $5.40 including the next month's $2 base fee. The current period costs $25.40 in total, including the $2 already paid when it began.

### Card rounding and cancellation

For new card orders the quote shows the minimum card charge. All Takoserver usage is added together, including any usage after you restart service within the same billing period. We round down to whole cents once at the monthly close. If your Takoserver subscription has ended by then and the remaining balance is below the minimum, we cover that balance. A balance equal to the minimum is charged.

For example, with a $0.50 card minimum, a final unpaid $0.49999999 costs you nothing extra. A final $0.50 is charged once. The statement shows usage, previous payments and any amount we cover separately.

New paid work pauses if a payment fails or the next operation would exceed your approved limit. Reaching a limit does not delete data or authorize a limit increase. Canceling Takoserver stops renewal of the base fee. Restarting in the same billing period keeps the original closing date and does not add a second base fee. Disconnecting a provider is not cancellation. Earlier usage remains governed by its original terms.

After you cancel Takoserver, you can keep managing your apps for free. If your management data exceeds the free storage allowance, it is not deleted immediately. You can still view, export and delete it.

## Self-hosting and existing agreements

The open-source Takosumi Core has no official usage fee when you operate it yourself. External providers bill under their own agreements. Running only self-hosted management and your own Runner does not create an official subscription.

[Earlier Free and USD terms](./legacy-pricing.md) remain historical and apply only where an existing agreement says so. Approved orders, balances, currencies and past statements are not converted by this new policy. An earlier [prepaid order in Japanese yen](./prepaid.md) retains its own approved terms; it is not a way to buy this new USD offer.
