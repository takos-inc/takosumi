# App Handoff Protocol

Takosumi App Handoff is the small URL protocol for installing a Takosumi-managed
app from any client: web app, desktop app, mobile app, browser link,
or CLI output.

The Takosumi dashboard is a web/dashboard flow. Clients always open the standard HTTPS
`/install` URL on the selected Takosumi origin; when the operator configures Universal Links
or Android App Links for `/install`, an installed Takosumi mobile app can intercept that URL
automatically, while devices without a native app fall back directly to the system browser.
In either case, clients return to their own product app or web callback URL.

It is not a mobile-only protocol and it is not a product registry. Takosumi
receives a plain OpenTofu/Terraform source, creates a Capsule, runs the normal
Takosumi flow, then optionally returns a connection payload to the client.

If you only need an install link for a README or website, read
[Share an install link](../getting-started/install-link.md). This page covers the whole
protocol, including returning to your own client after installation.

```text
client
  -> /install URL
  -> Takosumi dashboard
  -> Source / Capsule / ProviderBinding / Run
  -> StateVersion / Output
  -> optional return_uri
```

## Entry URL

The public entrypoint is on the Takosumi origin selected by the operator:

```text
https://<takosumi-origin>/install
```

The official Takosumi hosted service origin is `app.takosumi.com`, but the same protocol
works at any explicit self-hosted or Operator origin.

The dashboard may canonicalize the flow to `/new`, but external clients should
link `/install`.

Supported query parameters:

| Parameter    | Required | Meaning                                                       |
| ------------ | -------- | ------------------------------------------------------------- |
| `git`        | `git` or `source` | HTTPS Git URL for a plain OpenTofu/Terraform module           |
| `source`     | `git` or `source` | Packed module address: `git::<HTTPS URL>//<module folder>?ref=<ref>` (`//<folder>` and `?ref=` are optional) |
| `ref`        | no       | Git branch, tag, or commit                                    |
| `sourcePath` | no       | Git subtree captured, archived, and scanned; defaults to `.`  |
| `path`       | no       | Folder of the module to install, relative to `sourcePath`; it must be confirmed by the scan |
| `name`       | no       | App name. Supplied text is normalized to lowercase letters, numbers, and hyphens; without it, Takosumi proposes a name from the Git URL |
| `product`    | no       | Client product key, only with `return_uri`                    |
| `return_uri` | no       | Connection payload target, only with `product`                |
| `handoff_nonce` | no    | Optional opaque one-time roundtrip token (`^[A-Za-z0-9._-]{16,128}$`), only with `product` and `return_uri`; echoed back verbatim onto `return_uri` |

`git` or `source` selects what Takosumi should create. Store nodes are
discovery / presentation entrypoints that prefill this URL; they are not the
creation target or release-ref authority. `product` does not select the install
target. Use `product` and `return_uri` together only when Takosumi should return
to a client. `handoff_nonce` is valid only alongside both `product` and `return_uri`;
Takosumi does not interpret it as authentication and simply echoes it back in the
return payload so the calling client can distinguish its own roundtrip from an
unsolicited external connect link.

If `return_uri` is absent, the flow is a normal app-install link. In that case, do not include
`product` or `handoff_nonce`. If `return_uri` is present,
Takosumi preserves `product`, `return_uri`, and optional `handoff_nonce` through sign-in, provider
connection setup, plan, and apply screens.

If a Plan blocks an install for payment or quota, the billing or usage link
opens a separate tab during an app handoff. The dashboard keeps the original
review open and sends no handoff parameters or referrer with the link.
Return to the original tab and reload costs. The dashboard keeps the action
disabled through a failed reload or a reply for another Plan. A fresh decision
for this Plan can clear the refusal. The user still confirms the action.

These forms do not exist:

```text
/install?=product
/install?product
/install?product=notes-app
```

They do not specify an OpenTofu source, so there is no install target.

Example:

```text
https://takosumi.example.com/install
  ?git=https%3A%2F%2Fgit.example.com%2Facme%2Fnotes.git
  &ref=v1.2.3
  &sourcePath=infra
  &path=deploy%2Fopentofu
  &product=notes-app
  &return_uri=notesapp%3A%2F%2Fconnect
  &handoff_nonce=nonce_example_0123456789
```

## Universal Links and Android App Links

External mobile clients should launch `https://<takosumi-origin>/install?...` through the
OS external URL opener rather than probing for a custom scheme or using an in-app webview.
Operators who publish a native Takosumi app can serve domain association documents on their
Takosumi origin via environment variables (both return `404` when unset or invalid):

- `GET /.well-known/apple-app-site-association`: enabled by `TAKOSUMI_APPLE_APP_IDS`
  (comma-separated `<TEAMID>.<bundle.id>` entries), scoped strictly to `/install` and
  `/install/*` so `/api/*` and `/oauth/*` remain browser/server routes.
- `GET /.well-known/assetlinks.json`: enabled by `TAKOSUMI_ANDROID_APP_LINKS` (JSON array
  of `{ "packageName", "sha256CertFingerprints" }` entries).

## Opening the Takosumi registered in the browser

You can also use `web+takosumi:install?<the same query>`, which names no origin. If the person
registered their browser under **Account**, in **Where store installs land**, the browser opens
the link at `/install?handoff=<the whole link>` on the Takosumi they registered.

Takosumi reads the `handoff` value as a `web+takosumi:install` link, takes only the nine
parameters above, and opens `/new`. Query parameters outside `handoff` are dropped. The value is not
used, and `/new` opens with nothing filled in, if any of these is true:

- It has an unknown or repeated parameter
- A value is empty, has spaces around it, or contains a line break or NUL
- It has both or neither of `git` and `source`
- `path` or `sourcePath` breaks the rules
- Only one of `product` and `return_uri` is given, `handoff_nonce` is given without both, or any of the three breaks its rules
- It is longer than 4,096 characters once decoded

The values it takes are then checked by `/new` with the same rules as `/install`. The authority form `web+takosumi://install` is not
supported. How to use it is in
[Share an install link](../getting-started/install-link.md#a-link-that-opens-the-visitor-s-own-takosumi).

## OpenTofu-Native Flow

The URL does not install anything by itself. It only pre-fills an explicit
dashboard flow. The person presses **Install** to read the Git version, sets the app name,
connections, and settings, then reviews the planned changes under **What this install does**.
They choose **Allow and install** to apply them. To enter a Git URL manually, choose **Install from Git** on an empty Home or in the Store. Enter the URL
and choose **Continue** to open the install screen.

The underlying technical sequence covers preparation, review, and application:

```text
Git URL / ref / sourcePath
  -> Source
  -> tree scan / path selection
  -> Capsule
  -> ProviderBinding review
  -> Run(plan)
  -> Run(apply)
  -> StateVersion / Output
```

The source repository stays a plain OpenTofu/Terraform module. Takosumi does not
require a Takosumi-specific source metadata file or product-specific metadata
file.

`sourcePath` and `path` accept only `.` or canonical relative directories. If the
install link has `git` or `source` and returns to the store list because of an unknown,
duplicate, or invalid query field, none of its values are used and an invalid-link message is shown
([When a link is not used](../getting-started/install-link.md#when-a-link-is-not-used)).
Module inputs do not travel in the URL; links carrying `var.<name>` or
`varjson.<name>` are rejected. Inputs are entered in the Takosumi dashboard screen.
Secrets, tokens, provider credentials, and private
keys are separate again, and must come from Provider Connections, Credential
Recipes, Provider Bindings, Secrets, or product-owned setup flows.

## Return Payload

After a successful apply — or when the user chooses an already-installed running app from
the same repository on the `/new` handoff screen — Takosumi builds a connect URL by
appending query parameters to `return_uri`:

```text
<return_uri>
  ?host_url=https%3A%2F%2Fcreated-host.example
  &product=notes-app
  &run_id=run_...
  &capsule_id=cap_...
  &handoff_nonce=nonce_example_0123456789
```

`run_id` is included on newly applied runs and omitted when connecting an already-installed
app. `handoff_nonce` is echoed whenever the incoming handoff carried one. `setup_ticket` may
be added when a product-owned setup flow needs a one-time handoff token. On the completed
install screen, Takosumi also keeps a copyable host URL fallback in case the browser blocks
custom scheme navigation.

The client then discovers the host through:

```text
GET /.well-known/takosumi
GET /api/v1/capabilities
GET /openapi.json
```

If the client needs product-specific metadata, it may also read:

```text
GET /.well-known/<product>
```

Takosumi does not probe for first-party product names.

## Product Key And Return URI Rules

`product` is a generic lower-case key:

```text
^[a-z0-9][a-z0-9._:-]{0,63}$
```

It is not a Takosumi enum. `takos`, `yurucommu`, and future apps all use the
same field as ordinary clients.

`return_uri` may be:

```text
notesapp://connect
https://app.example/connect
```

It must be absolute, contain no username/password, and contain no existing query
or fragment. Web callbacks use `https:`; native callbacks use an app-owned
custom scheme in authority form (`<app-scheme>://...`). Browser-executable and
browser-local schemes such as `javascript:`, `data:`, `vbscript:`, `file:`, and
`blob:` are rejected. Takosumi appends the connect payload itself.

Also, an `http:` web callback and a custom scheme that is not in authority form (such as
`notesapp:connect`) are rejected. In addition, the `javascript:`, `data:`, `vbscript:`,
`blob:`, `file:`, `about:`, `filesystem:`, and `view-source:` schemes are rejected even in
authority form (`javascript://…`). The connect link is rendered as an anchor in
the dashboard, so those are not links: they are script execution in the
dashboard origin.

## Boundary

Takosumi owns the protocol, the Takosumi dashboard flow, Source/Capsule/Run lifecycle,
state, output, audit, provider connection review, and capability discovery.

The client owns product UI, custom scheme handling, web callback handling,
native plugins, push notification registration, calls, and any product-owned
post-connect API calls.

Push notification delivery is not a Takosumi Resource Shape or provider. A
client may send a product-owned device token to its own host API after connect,
but Takosumi does not advertise a push capability.
