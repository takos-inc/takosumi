# Takosumi Web design

The application uses an iOS Settings-like hierarchy: quiet grouped rows,
clear current values, and one primary action for the current task. This is the
shared design for Home, Store, install, app management, connections and account.
The existing app icons and Takosumi brand remain unchanged.

## Visual system

- The sole token source is `dashboard/src/styles/tokens.css`. Use its `--tg-*`
  roles for colour, spacing, type, corners and motion; do not introduce a parallel theme.
- Use system sans-serif including Japanese, normal headings, neutral flat surfaces,
  hairline separators and one restrained brand accent. Dark is the default;
  preserve light/system and the user's saved preference.
- Use short labelled rows with their current value. Group related rows once;
  avoid nested cards, decorative badges, gradients, oversized display headings,
  repeated subtitles and explanations of self-evident buttons.
- Interactive targets are at least 44 CSS pixels. Use visible keyboard focus,
  readable contrast, reduced motion and stable space for loading/error states.
- Home is a launcher. Give each app a stable place in an icon grid, with its
  name below its artwork. Tapping opens its available screen or its app page.
  One Manage control switches the same grid to app management. A tile in
  Manage opens the app overview, where settings, version and history are
  available according to the user’s role. On each page, put apps with an
  authorized launch screen first, followed by management-only apps and
  apps waiting for action. Keep the search and order in place when changing
  modes. Show the reason for a blocked launch on its tile.
- Store is for choosing. Pair each listing’s identity with its description;
  details retain the real publisher, source, reviews and media. Artwork
  supplies its own shape and frame on both Home and Store.
- In the mobile tab bar, weight and accent identify the current destination.
  Keep previously rendered text at full contrast while the next route loads.

## Interaction and copy

- Select a Store app’s name to read about it, or choose **Get** to go straight
  to its installation. Ask for missing settings on that screen. Once the
  changes are ready, **Install** starts the work.
- A configuration selection updates the choice once; it does not require another
  confirmation. Only declared defaults or unique valid candidates are preselected.
  Keep latest distinct from an explicitly selected or resumed pinned version.
- Show the selected account/connection, known cost and consequential changes
  before applying. Unknown cost is not free. Destructive and policy-required
  approvals remain explicit. Never equate successful Apply with a usable app.
- Show a fact once. Normal success updates its existing row/button. Errors say
  what failed and how to recover, beside the affected control. Retain inputs,
  attempt identity, scroll position and focus across retry or return.
- App management stays on the same app: Settings, Version, Connections, History,
  Resources and Sharing are identifiable destinations. Do not remove capabilities
  merely to reduce the initial screen. Old links keep their meaning.
- Button labels name the outcome. Copy supports a real decision, state or recovery;
  do not fill empty space with reassurance or implementation explanations.

## Waiting during everyday use

Home should let people tap a ready app as soon as its icon appears. In the Store,
keep the current search and results available when someone opens a listing and
comes back. In app management, activity, connections and account settings, keep
the page title and navigation in place while a section loads. On refresh, retain
the last confirmed value when the session and permissions still allow it.
Put retry on the section that failed.

An install has one recognizable place on the app detail screen. Keep the app's
artwork and name there throughout these steps.

Place the estimated cost beside **Install**. If the service cannot give an
estimate, say so there. Keep resource counts and logs under details for an
ordinary installation. Show consequential changes and required approvals
where the person decides. This applies to each installation individually.

Give feedback as soon as the person presses **Install**. They can return to
Home during submission. Say that the tab can close only after the service has
accepted the work. The service can then finish an eligible install or pause
for a decision. Let people open another app while it runs.

On Home, show the pending app beside the apps people already use. Its icon
opens the exact install attempt. The Store card and the original app link
should offer the same way back. On completion, refresh the installed apps and
use their authorized launch destinations. A picture, a local bookmark, or a
successful Plan alone never enables **Open**.

| What has happened | What the person should see and be able to do |
| --- | --- |
| The install request has been sent | Immediate feedback that the request is being sent. A second tap cannot submit it again. |
| The service is preparing the install | The current step advances when the service reports a change. Offer a way back to the same attempt once it has a saved identity. |
| The service needs a decision | Show the settings, permissions, cost or changes that need review, with an explicit action to continue. |
| The install is running | Show the app and the current operation together, within the first phone screen. Indeterminate motion is sufficient when the service cannot measure remaining work. |
| Progress cannot be read | Explain what could not be checked. Retry reads the saved attempt. Submitting a new install or applying again requires a separate decision. |
| The app is ready | Offer **Open** when a launch destination is available. Apps without a launch screen lead to their management page. |

Measure cold arrival, return visits and input-to-visible-response separately.
For a long-running operation, record both the time to first feedback and the
time the service takes to finish. Keep the viewport, CPU, network and fixture
data the same when comparing builds.

## Verification

Verify desktop and 320/375/414/768 px, Japanese/English, dark/light, keyboard,
long names, loading, empty, unavailable, invalid, success and failure states.
Use the existing portable browser fixture or an authorized dedicated test account,
never the user's account. Compare the same journeys before and after; record actual
requests, decisions and screenshots rather than treating a passing build as UX proof.
