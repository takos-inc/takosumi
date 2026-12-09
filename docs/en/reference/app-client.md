# Takosumi App compatibility requirements

Takosumi defines the minimum requirements for its App and a connected Takosumi site's web UI here.
The shared flow lets people sign in to the site they chose, open an app they can access, and return
to that site's home. Each UI implementation decides its layout, copy, and menu placement.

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
