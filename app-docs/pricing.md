# Takosumi Hosted and Takoserver pricing

The new official service has **one $2 monthly base fee per organization plus usage**. This is the adopted pricing policy for a future offer, not an active checkout or an authorization to bill. Hosted management and Takoserver runtime are still being prepared. The applicable quote, supported resources, payment method and terms must be shown and approved before service begins. Signing in, browsing apps and viewing prices do not start a subscription.

| Service | What it covers |
| --- | --- |
| Takosumi Hosted | Managing installations, updates, Runner work and state. Official management is paid even when you use your own Runner or deploy the app to your own Cloudflare account. |
| Takoserver | Running apps and storing their data. You can use it independently of official management. |

Choose either service or both. The organization pays the base fee once per billing period while either is active; adding the second service in the same period does not add another base fee. Usage is charged from the first unit and is not included in the $2. There is no ongoing free tier, free Runner quota or introductory credit for new subscriptions.

## Adopted rates and items awaiting a price

| Item | Rate | Scope |
| --- | ---: | --- |
| Organization base fee | $2 per month | Once across management and runtime. |
| Official Runner | $0.01 per work minute | Round execution seconds up **once per work item**. Queuing, approval waits and operator-caused retries are excluded. Normal Runner traffic is included. Your own Runner is not metered by this rate. |
| Managed state | $0.03 per GB per 30 days | Stored management data over time. App resource storage is separate. |
| Takoserver Worker requests | $0.50 per million | Actual accepted requests, including supported non-HTTP invocations. |
| Takoserver Worker CPU | $0.03 per million CPU ms | Measured CPU time. |
| Other app resources | To be determined | Database, storage, queue, Container and other rates require a supported meter and a price before sale. Container outbound transfer has no adopted rate. |

Normal management traffic is included in the base fee; normal Runner traffic is included in its time rate. Takoserver Worker responses have no separate transfer rate in this proposal. You pay your own Cloudflare provider for apps running there; Takosumi does **not** add official runtime charges to their app traffic or CPU. Official management and official Runner charges still apply when selected.

For example, one 61-second official Runner work item costs $0.02. Twenty five-minute items plus 1 GB of management state kept for 30 days would cost $1.03 in usage, or $3.03 with the base fee, before any Takoserver runtime charges. One million Takoserver Worker requests and three million CPU ms add $0.59. These examples do not price unapproved resources.

## Billing and limits

Review the services, supported unit prices, USD currency, monthly spending limit, renewal date, payment method and cancellation terms before approving an order in your browser. Registering a payment method alone does not start service. The initial $2 payment covers the first billing period. The mobile app displays your organization's usage and statements.

Whenever confirmed, unsettled usage reaches $10, we collect $10. The monthly statement credits those payments and shows the remaining usage. If you continue, we collect that balance with the next $2 base fee. Your own Cloudflare invoice is separate. These payment flows are still in preparation.

For $23.40 of usage, two $10 payments leave $3.40 to settle. The renewal payment would be $5.40 including the next month's $2 base fee. The current period costs $25.40 in total, including the $2 already paid when it began.

### Card rounding and cancellation

For new card orders the quote shows the minimum card charge. Management and runtime usage are added together, including any usage after you restart service within the same billing period. We round down to whole cents once at the monthly close. If both services have ended by then and the remaining balance is below the minimum, we cover that balance. A balance equal to the minimum is charged.

For example, with a $0.50 card minimum, a final unpaid $0.49999999 costs you nothing extra. A final $0.50 is charged once. The statement shows usage, previous payments and any amount we cover separately.

New paid work pauses if a payment fails or the next operation would exceed your approved limit. Reaching a limit does not delete data or authorize a limit increase. You can end either service independently. After both end, the base fee does not renew. Restarting in the same billing period keeps the original closing date and does not add a second base fee. Disconnecting a provider is not cancellation. Earlier usage remains governed by its original terms.

## Self-hosting and existing agreements

The open-source Takosumi Core has no official usage fee when you operate it yourself. External providers bill under their own agreements. Running only self-hosted management and your own Runner does not create an official subscription.

[Earlier Free and USD terms](./legacy-pricing.md) remain historical and apply only where an existing agreement says so. Approved orders, balances, currencies and past statements are not converted by this new policy. An earlier [prepaid order in Japanese yen](./prepaid.md) retains its own approved terms; it is not a way to buy this new USD offer.
