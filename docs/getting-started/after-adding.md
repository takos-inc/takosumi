# Update, restore, or delete a service

Open an app you added from the dashboard. The same page contains **Version**, **Settings**,
**History**, and **Uninstall** for the owner.

For manual changes, review the plan before you press **Allow and update** or **Allow and apply**.
Check which resources will be created, changed, or deleted and who pays for them.

Preparing a version and creating a plan can also cost money. The execution destination is
configured separately from the cloud where the app runs. Check the destination and price before
starting. Your cloud provider bills you for work on your own connection. Takoserver shows its
execution rate and limit when it provides the compute. If the quote is unavailable, use
**Recheck destination and costs**. This refreshes the quote without starting work. Reopening
the page or cancelling a confirmation leaves the change unapproved.

## Update to a new version

Open **Version**. For supported public Git sources installed from a commit or stable
release tag, Takosumi checks stable release tags without starting paid work. A tag
must still point to the installed commit before it can be used for a comparison. If you are up to date, **Check again**
refreshes the result for free. When an update is available, compare the versions and
the execution cost, then press **Prepare update**. If the tag moves, Takosumi shows the
changed target and waits for a new request. The version check never approves a different commit.

On other installations, a button that mentions both checking and preparing can start
paid work at the rates shown. Review the proposed changes and press **Allow and update**
to apply them.

Changes with deletes or replacements have an extra confirmation checkbox. Plans that need
approval also require **Approve this change**. A plan held by approval, policy, or billing
conditions cannot be applied.

The Cloudflare build supports an hourly check and Source webhooks for eligible sources.
The standard Bun and PostgreSQL build has neither. Automatic stable release checks cover
supported public HTTPS repositories with semantic version tags. For private Git repositories,
or if no release is detected, you can select a version manually.

A pinned commit stays fixed. To switch to a different branch, tag, or commit, enter it in
**Tag, branch, or commit** under **Choose a version** and press **Review**. This also waits for
your permission before applying.

To change settings or connections, edit the values or **Connections it uses** under **Settings**
and press **Review**. The app keeps using its current settings until you review the changes and
press **Allow and apply**.

### Update automatically

A pinned commit or an execution destination that requires per-run cost approval needs manual
updates. You can still turn off a setting you enabled earlier. For eligible sources and
destinations, open **Version** and turn on **Update automatically when a newer version is found**
in **Automatic updates**. Takosumi creates one update plan for each new commit it detects.
Only a change with no deletes or replacements, no approval, policy, or billing gate, and a
known list of resource changes is applied automatically. Other changes wait for someone to
review them. A stopped or failed automatic update is not retried for the same commit.
Automatic updates are off by default ([Sources and Capsules](../concepts/sources.md)).
The manual **Update** button is separate from this setting.

## When something fails

The app page shows problems under **Needs attention**. Open **See reason and logs**, or
**Details** under **History**, to inspect the Run's result, reason, and logs.

1. For a connection problem, fix **Connections it uses** under **Settings**; for a module problem,
   fix the Git repository.
2. **Review again** creates a new plan to check before allowing it. If the action says
   **Review the installed version again**, it plans the installed version with the current
   settings instead of retrying the failed change.

If the result is unknown, check **History** and the resources in your cloud before trying again.
Even a failed Run can leave cloud changes or a new StateVersion. If a later review appears,
check the earlier operation named in the warning. A new review cannot confirm its outcome. See [Run model](../concepts/run-model.md#when-a-run-fails).
If the server itself does not respond or cannot reach the runner, the people who run it should
also see [Troubleshooting](../self-host/troubleshooting.md).

## Go back to an earlier version (roll back)

**Go back to a previous version** under **Version** lists earlier applied versions. Press
**Go back to this version** on the one you want to create a plan using its source commit.
It takes effect only after you review it and press **Allow and apply**.

Before you restore:

- The result is added as a new StateVersion. History is never rewound or erased.
- This applies changes using the earlier version's source. It does not restore database rows
  or stored files. Deletes or replacements in the plan can lose the data inside resources.
- Settings and connections do not go back. The plan uses the current settings and connections.
- The target commit must still exist in the repository for the plan to succeed.

See [State and outputs](../concepts/state-and-outputs.md) for details.

## Delete

The owner can remove the app under **Uninstall**. If other apps use it, the affected links
are shown. Uninstall removes the resources this app created in the cloud and can lose the
data inside them.

- Save any data you need before removing an app immediately. Immediate removal does not export data.
  Choose **Uninstall** and check the app name, execution destination and applicable cost in the
  confirmation. Confirm once to start removal. If the destination, price or app state has changed,
  check the new details before trying again.
- If **Schedule removal** is available, you can confirm a later removal instead. The OSS
  default is 7 days. The people who run Takosumi can change it. The app and data stay and billing
  continues during that period. **Cancel uninstall** cancels it. At the deadline, Takosumi tries
  to export the data before deleting. An export failure alone does not stop deletion, but it
  stops if the scheduler's authority, an unknown export result, or the deletion plan or apply
  cannot be confirmed safe ([Scheduled deletion](../concepts/scheduled-uninstall.md)).
  If the operator sets a zero-day grace period, the option is labeled **Queue automatic removal**.

If the app never reached the cloud, you can discard its draft. If the history shows a possible
cloud change without a saved state, or a completed removal conflicts with the app status,
Takosumi stops the ordinary removal flow. Ask the administrator to reconcile the history with
the resources in your cloud before you repeat the operation.

### Resume an uninstall with another key

If the original key is no longer usable, you can use another key for the same cloud account.
If no connection is available, add and verify one using the new key under **Connections** in the dashboard.
Then return to the app.

1. Under **Needs attention** or in the removal review, press **Choose connection for uninstall** and select a verified connection.
2. Press **Review removal**. The connection must match the original cloud account and the settings applied to the app.
3. Review what will be removed, press **Approve this change**, check the confirmation box, and press **Allow and uninstall**.

The selected connection is used only for this uninstall. If you are unsure what an earlier attempt removed,
check **History** before trying again.

If saving cannot be confirmed after you submit a removal review using another connection, you may see
**Check submitted removal review**. This opens the Run page when the Plan you submitted has been saved.
If it cannot yet be confirmed, wait a moment and use the same button again. If the Run has not started
and shows **Cancel this run**, cancel it before returning to the app to create a new removal review.
