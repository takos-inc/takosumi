# Takosumi App compatibility requirements

Takosumi App is a browser for the web apps installed on a Takosumi site. The site you choose is its home.
When you open Yurucommu, for example, your installed Yurucommu serves the feed and the post editor.
Takosumi App displays those pages and provides the controls for moving between them.

## What each action does

| Action | Result in Takosumi App |
| --- | --- |
| Open the App for the first time | Offer `https://app.takosumi.com` as the default choice so the person can continue without typing a URL. “Another site” accepts a self-hosted HTTPS origin. After selection, open that site’s `/` and use its sign-in flow if needed. |
| Tap an app icon on Home | Open the authorized web screen inside the App in the same profile. For an app without a launch screen, open its Takosumi management page. Installation, settings, and updates use the connected site's web UI. |
| Go back while browsing | Go back one entry in the current view's history. If history is empty, return to the originating site's home. Home takes the person directly there from any depth. |
| Check which site is open | Show the current origin in the App's own controls. On the feed this is Yurucommu's origin. On a sign-in page it is the sign-in site's origin. Opening an external browser or dedicated app is a user choice. |
| Return from another app or reopen a connection | Keep the current page if the view is still alive. If the view must be recreated, restore the last successfully opened, resumable page for that connection and profile, falling back to its home. Never replay a sign-in callback or form submission. |
| Encounter a connection or page-load failure | Show that the page could not open. Offer retry in the same profile and a way home. Close protected content when access is revoked. |

Gestures on phones and menus or windows on desktops can place these controls differently.
A connected site can change its home design and routes and still work through ordinary web links and sign-in.
The requirements below specify this experience. Support on each OS is verified separately.

## Minimum API for a connected site

The selected site serves its own home, sign-in, installation, and management pages. Choosing the official site opens the official UI.
A self-hosted site can change the branding, text, layout, and page routes. Its web home starts at `/` on the selected origin.
The following HTTP contract lets a site serve as a Takosumi App connection.

| Read | Required response and meaning |
| --- | --- |
| `GET /.well-known/takosumi` | Before sign-in, return HTTP 200 and JSON with `product` set to `takosumi` and `takosumi.dev/v1alpha1` in `api_versions`. Both `apiBaseUrl` and `endpoints.api` point to `/api/v1` on the selected origin. |
| `GET /api/v1/capabilities` | Publish the document identified by discovery’s `endpoints.capabilities`. It has the above `apiVersion` and advertises available features in `adapters` and `extensions`. |
| `GET /api/v1/apps` | Return apps the signed-in person owns or belongs to in the `apps` array. An empty array is valid. Each app includes `capsuleId`, `state`, `primaryAction`, and the authorized `screens` with `interfaceId` and `url`. Use `incomplete` to mark unavailable supplemental data. A `nextCursor` indicates another page. |
| `GET /api/v1/capsules/{capsuleId}/app` | Return `app.state`, `app.primaryAction`, and `app.screens`. To reopen a specific screen, use its `screens[].interfaceId` and `url` from the current response. If the matching screen is gone, do not launch a saved URL. |

Public discovery identifies the site. For personal app reads, the site authenticates the person and authorizes each request.
Never switch to an official or other site's session to recover from failure. The selected site owns the sign-in UI and routes.
Hosted-specific session APIs, the Store, a Runner, and a native `oidcClientId` are optional for this browsing experience.
Discovery’s `endpoints.openapi` points to the operator's API document. The App does not require access to that document.
Rendering an ordinary web page does not require polling all these APIs. See the [API reference](./api.md#discovery) for the full response schemas and optional features.

### Sign-in methods

The site may offer passkeys, a password, or a federated provider according to its issuer's configuration.
Starting federated sign-in requires the person's choice. The App does not select a provider based on the site's hostname or a provider already signed in on the device.
Use the operating system's authentication surface for external OAuth and return after sign-in or cancellation. In ordinary browsing, the site identity remains available in the App's controls.

For a native OAuth session, use the selected issuer's advertised client with Authorization Code and PKCE. Check the issuer, redirect URI, and request state on return. Keep the resulting native session separate from each Web profile's cookies.
The connected site's own issuer decides which credentials belong to its account. Additional sign-in methods for an existing account preserve that account's access. A matching email address does not authorize account linking.

## Required behavior

| Area | Minimum requirement |
| --- | --- |
| Connections and navigation | Open the HTTPS site the person selected and let them switch sites and profiles. Show the current site in the App's own controls, separate from the page, and provide a way back to the selected site's home. |
| Sign-in and storage | Use the site's regular web sign-in. Keep cookies and web storage separate between profiles, including profiles connected to the same site. Inside each profile, follow the browser's origin and cookie rules. |
| Opening an app | Use a screen Takosumi currently authorizes the person to open. If it cannot open, show the reason and provide a way back home. The Takosumi site authorizes management actions, and the opened app authorizes access to its own features. |
| Device access | Follow web and OS permissions for files, cameras, microphones, and similar capabilities. Limit Takosumi-specific device actions to the scope of each operation the person chooses to invoke. Keep credentials in their original web session. |

Apps that offer a screen use `interface.ui.surface` and `ui.open`, as described in
[Show your app on the home screen](../getting-started/home-launcher.md). Apps without a screen remain
accessible from their management page.

## Optional integrations

Check the supported version of each optional device integration. Regular web use continues when a
feature is absent or its version is unknown. Use the capability signal to decide what to show.
The receiving side checks authorization and device permissions when people invoke the operation.

### Home Screen shortcuts

A supporting client uses the original connection and profile together with the app and screen IDs.

1. Accept an add request when the person chooses it on the matching app page of the connected site.
   Follow the device's confirmation flow.
2. On every tap, ask that same site for the current HTTPS URL of the requested screen with the
   profile's current access.
3. If the app or screen is gone or access has been revoked, stop the launch and offer a way home.

If your screen also has a dedicated native app, see the [`clients` declaration](../getting-started/home-launcher.md#declare-your-phone-app).
