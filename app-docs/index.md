# Takosumi hosted service

The Takosumi hosted service runs OpenTofu modules from Git and connects them to
the cloud services they need. A Workspace keeps Plans, Applies, state,
outputs, audit and usage together. Your organization owns the billing account.

**Takosumi is free. No card is required.** Manage apps, connect your cloud,
store OpenTofu state and use your own Runner for free. Your cloud provider
charges separately for its services.

The official Runner and app hosting on Takoserver share one Takoserver
subscription at $2 per organization each month plus usage.
The new offer is not yet available for purchase or live billing. You can review
[prices and terms](./pricing.md) before subscribing. Signing in does not
start a subscription. If an earlier approved order specifies prepayment in JPY, see
[Prepaid billing in Japanese yen](./prepaid.md).

The dashboard and the authenticated Takosumi catalog show the current
`available` state.

## Your first install

1. Sign in to the [dashboard](https://app.takosumi.com/) (switch workspaces only if needed).
2. Choose an app in the **Store**. Git URLs and app install links open the same app page.
3. Check the description and source, then press **Review settings**. Nothing is created in your cloud yet.
   Stay on this app page throughout. **About this app** shows its repository and pinned version;
   open **Version** to choose a tag, branch or commit, and **Configuration** to change connections, the app name or optional settings.
   Missing required inputs, missing connections and invalid answers open their fields automatically.
4. If a connection is missing, use **Connect** on that connection's row to create and verify it on the same screen.
   A connection with only one candidate, declared setting defaults, and the configuration named by the Store (or the only available configuration) are chosen automatically.
   Choose a configuration only when the repository has no unambiguous selection.
5. Once nothing is missing, Takosumi says **Checking what will be created** and shows a cost estimate (or says when the cost can't be estimated).
   This check creates nothing in your cloud. Open **Resource details** to see what will be created; details open automatically for changes to existing resources or deletions.
   While preparing, Takosumi shows the next input or the current progress. When the review is ready, it shows **Install** with the numbers of resources to create, change, or delete and the cost estimate.
   Pressing **Install** can complete a straightforward installation in one step.
   A positive or unknown estimate pauses for review. Deletions and replacements
   require extra confirmation. Reloading or opening a URL never grants consent.
6. When the install finishes, the same screen offers **Open** (when the app has an authorized screen)
   and **Manage app** (the app's own page). Failures show the reason and the next step, and can be
   retried with a new review without discarding partially created state.
7. In **Uninstall**, choose **Review removal** to see which cloud resources and other apps are affected.
   Complete any required approval and confirmation, then choose **Allow and uninstall** to start removal. If scheduling is available, **Cancel uninstall** cancels scheduled removal during the grace period.

### Changing inputs, resuming, or canceling

- **Versions and input timing**: An unspecified Store version displays **Latest** and resolves the latest stable release when you start. Reopening a saved attempt shows its saved version; it does not automatically switch to a newer release. Typed settings, the name and the version count once you leave the field (or press Enter); while you type, checking and allowing wait.
- **Re-planning after edits**: Changing the name, version, a connection or a setting after the check marks the shown result out of date (it can no longer be allowed) and checks again with your change, saying **Preparing the install again with your change**.
- **Stopping an install**: **Stop installing** throws the whole install attempt away, including the unapplied app it created.
- **Resuming later**: You can reopen a saved attempt using its URL. Reopening an attempt is read-only and never starts the installation automatically.
- **Secret handling**: Secret settings are never saved: they are sent only to check what will be created. Provider secrets and install inputs are not saved to browser storage.

## Keeping an installed app

Home lists every installed app, including apps without a screen and apps still installing. Each app
shows when it needs attention, has an update, or is installing; apps with a screen can be started
with **Open**. Select an app's name to open its page.

- **Needs attention**: a failed change, a screen that could not be opened, or a scheduled uninstall.
- **Version**: the installed version (tag and commit), a newer version, **Update**, automatic
  updates, going back to a previous version, and choosing a version.
- **Settings**: change its values and the connection it uses for each cloud; connect in place.
- **What it created**: the resources the last applied change created in your cloud, counted per
  cloud, and the cost. An unknown cost is shown as unknown.
- **Linked apps**, **History** (each event opens its reason and logs), and **Uninstall**.

Updating, changing the version, and changing settings all follow the same steps on the page:
**Review** → what will be created and the cost estimate → **Allow and update** / **Allow and apply**.
Nothing applies automatically.

```text
Git repository
  → OpenTofu plan / review / apply
  → provider control plane
  → state + typed Output
  → authorized Interface
```

Cloudflare, AWS, Takoform, and other providers are ordinary peers from the
runner's point of view. Each provider control plane owns the lifecycle of the
objects it creates. Takosumi does not duplicate those objects into a second
resource ledger.

## What the Takosumi hosted service owns

The Takosumi hosted service provides:

- the hosted dashboard, Accounts, runner, state, outputs, and audit;
- provider connections and runner-only credential materialization;
- billing, usage, quotas and spending limits;
- available hosted services and standard protocol endpoints; and
- Interface and InterfaceBinding authorization for deployed services.

Hosted-service availability, price, capacity, billing, and support are separate from
Takoform Form maturity. Publishing a provider or schema alone does not enable
a hosted service.

## Takoform and Takoserver

[Takoform](https://takoform.com/) owns the portable Form specification, Host API, and OpenTofu providers (`takos-inc/edge` `1.0.1` and `takos-inc/takoform` `1.0.1`).
[Takoserver](https://takoserver.com/) is an independent, self-hostable cloud control plane and Takoform Host.
You can connect Takoserver (`takoform.com/v1`) via Direct Login. Your
organization's active contract determines its allowance and currency.

Takoform is still an ordinary provider rather than a hidden runner mode. The hosted-service default uses ProviderConnection and ProviderBinding, and users may replace it with their own compatible Host connection or external cloud providers (Cloudflare, AWS, Google Cloud, GitHub, and more).

## Data endpoints

`app.takosumi.com` provides the control plane (dashboard, Accounts, OpenTofu runner, state, and audit) and does not mount S3-compatible object gateway or OpenAI-compatible AI gateway endpoints. Data paths, when offered by a hosted service, are never creation APIs: the repository's provider graph always owns lifecycle, and outputs and Interfaces provide the endpoint and authorization.

- [Resources and providers](./resources.md)
- [Data endpoints](./endpoints.md)
- [Pricing](./pricing.md)
- [Support](./support.md)
- [SLA](./sla.md)
- [Takosumi software docs](https://takosumi.com/docs/)
