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

The adopted collection policy is to collect $10 whenever confirmed, unsettled usage reaches $10, then collect only the remaining amount at monthly renewal. The threshold is neither a surcharge nor a monthly cap. Your own Cloudflare invoice is outside this calculation. A spending limit, supported unit prices, currency, payment method, renewal and cancellation terms must appear in the quote before approval. This collection flow is not live yet.

If the next operation would exceed an approved limit, new paid work stops. Reaching a limit does not delete data or authorize a limit increase. Ending management and runtime separately is possible; the shared base fee ends after both contracts end. Disconnecting a provider is not cancellation. Earlier usage remains governed by its original terms.

## Self-hosting and existing agreements

The open-source Takosumi Core has no official usage fee when you operate it yourself. External providers bill under their own agreements. Running only self-hosted management and your own Runner does not create an official subscription.

[Earlier Free and USD terms](./legacy-pricing.md) remain historical and apply only where an existing agreement says so. Approved orders, balances, currencies and past statements are not converted by this new policy. An earlier [prepaid order in Japanese yen](./prepaid.md) retains its own approved terms; it is not a way to buy this new USD offer.
