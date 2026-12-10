import { authLanguage, authPage, escapeAuthHtml as esc } from "../../../accounts/service/src/auth-page.ts";

const methodsPath = "/api/v1/account/sign-in-methods";
const sessionMePath = "/api/v1/account/session/me";
const providersPath = "/api/v1/auth/providers";
const registerOptionsPath = "/api/v1/auth/passkeys/register/options";
const registerCompletePath = "/api/v1/auth/passkeys/register/complete";
const copy = {
  en: {
    title: "Sign-in methods",
    username: "Username",
    usernameHint: "Use 3–32 letters, numbers, dots, underscores, or hyphens. Start with a letter or number.",
    usernameUnavailable: "That username is already taken.",
    password: "New password",
    current: "Current password",
    add: "Set password",
    change: "Change password",
    again: "Sign in with Google or GitHub",
    stale: "Sign in again to set a password.",
    unavailable: "Connect Google or GitHub to set a password.",
    hint: "Use 15 to 128 characters.",
    failed: "Could not save the password. Check your input or sign in again.",
    saved: "Password saved.",
    addPasskey: "Add a passkey",
    passkeyHint: "Use this device's screen lock or a hardware security key.",
    passkeySaved: "Passkey added to this account.",
    passkeyFailed: "Could not add a passkey. Try again or sign in again.",
    passkeyUnsupported: "Passkey enrollment is unavailable in this browser.",
  },
  ja: {
    title: "ログイン方法",
    username: "ユーザー名",
    usernameHint: "半角英数字と . _ - で3〜32文字。先頭は英数字にしてください。",
    usernameUnavailable: "このユーザー名はすでに使われています。",
    password: "新しいパスワード",
    current: "現在のパスワード",
    add: "パスワードを設定",
    change: "パスワードを変更",
    again: "Google または GitHub でログイン",
    stale: "パスワードを設定するには、ログインし直してください。",
    unavailable: "パスワードを設定するには、GoogleまたはGitHubの連携が必要です。",
    hint: "15〜128文字で入力してください。",
    failed: "保存できませんでした。入力を確認するか、ログインし直してください。",
    saved: "パスワードを保存しました。",
    addPasskey: "パスキーを追加",
    passkeyHint: "この端末の画面ロックまたはセキュリティキーを使います。",
    passkeySaved: "このアカウントにパスキーを追加しました。",
    passkeyFailed: "パスキーを追加できませんでした。もう一度お試しいただくか、ログインし直してください。",
    passkeyUnsupported: "このブラウザーではパスキーを登録できません。",
  },
} as const;

export async function handleStagingSignInMethods(
  request: Request,
  accounts: (request: Request) => Promise<Response> | Response,
  passkeyConfigured = false,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].some((name) => name !== "saved") ||
    url.searchParams.getAll("saved").length > 1 ||
    (url.searchParams.has("saved") && url.searchParams.get("saved") !== "1")) {
    return new Response(null, { status: 400 });
  }
  const cookie = request.headers.get("cookie");
  if (!cookie) return new Response(null, { status: 303, headers: { Location: "/sign-in?return=%2Faccount" } });
  const result = await accounts(new Request(new URL(methodsPath, url.origin), { headers: { cookie, accept: "application/json" } }));
  const discovery = passkeyConfigured
    ? await accounts(new Request(new URL(providersPath, url.origin), { headers: { accept: "application/json" } }))
    : Response.json({ providers: [] });
  if (result.status === 401) return new Response(null, { status: 303, headers: { Location: "/sign-in?return=%2Faccount" } });
  const passkeyEnabled = await hasPasskey(discovery);
  if (!result.ok && (result.status !== 404 || !passkeyEnabled)) return new Response(null, { status: result.status });
  const methods = result.ok
    ? await result.json() as { username: string | null; eligible: boolean; hasPassword: boolean; canSetPassword: boolean }
    : { username: null, eligible: false, hasPassword: false, canSetPassword: false };
  let pageSubject: string | undefined;
  if (passkeyEnabled) {
    const sessionResponse = await accounts(new Request(new URL(sessionMePath, url.origin), { headers: { cookie, accept: "application/json" } }));
    if (!sessionResponse.ok) return new Response(null, { status: sessionResponse.status });
    const session: unknown = await sessionResponse.json();
    if (!isRecord(session) || typeof session.subject !== "string" || session.subject.length === 0) {
      return new Response(null, { status: 303, headers: { Location: "/sign-in?return=%2Faccount" } });
    }
    pageSubject = session.subject;
  }
  const lang = authLanguage(request);
  const labels = copy[lang];
  const nonce = crypto.randomUUID();
  const form = methods.canSetPassword ? `<form id="password-form"><fieldset disabled>
    ${methods.username ? "" : `<label>${esc(labels.username)}<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" title="${esc(labels.usernameHint)}" required></label>`}
    ${methods.hasPassword ? `<label>${esc(labels.current)}<input name="currentPassword" type="password" autocomplete="current-password"></label>` : ""}
    <label>${esc(labels.password)}<input name="password" type="password" autocomplete="new-password" required aria-describedby="password-hint"></label>
    <p class="auth-hint" id="password-hint">${esc(labels.hint)}</p>
    <button class="auth-button auth-button--primary" type="submit">${esc(methods.hasPassword ? labels.change : labels.add)}</button>
  </fieldset></form>` : "";
  const passkey = passkeyEnabled
    ? `<section class="passkey-method"><button class="auth-button auth-button--primary" id="passkey-enroll" type="button" data-account-subject="${esc(pageSubject!)}" hidden>${esc(labels.addPasskey)}</button><p class="auth-hint">${esc(labels.passkeyHint)}</p></section>`
    : "";
  const statusMessage = url.searchParams.get("saved") === "1" ? labels.saved
      : result.ok && !methods.eligible ? labels.unavailable
        : result.ok && !methods.canSetPassword ? labels.stale : "";
  const body = `<style nonce="${nonce}">
    .methods{display:grid;gap:.875rem}.methods fieldset{border:0;margin:0;padding:0;display:grid;gap:.6rem}
    .methods label{display:grid;gap:.25rem;font-size:.875rem}.methods input{padding:.65rem;border-radius:.5rem;border:1px solid var(--auth-control-border);color:var(--auth-fg);background:var(--auth-panel);font:inherit;min-width:0}
    .methods input:focus-visible{outline:2px solid var(--auth-accent)}.methods a{color:var(--auth-fg)}#passkey-enroll[hidden]{display:none}
  </style>
  <div class="methods">
    ${methods.username ? `<p>${esc(labels.username)} <strong>${esc(methods.username)}</strong></p>` : ""}
    ${form}
    ${passkey}
    <p id="password-status" role="status" data-failed="${esc(labels.failed)}" data-username-unavailable="${esc(labels.usernameUnavailable)}" data-passkey-failed="${esc(labels.passkeyFailed)}">${esc(statusMessage)}</p>
    <a href="/sign-in?return=%2Faccount">${esc(labels.again)}</a>
  </div>${form || passkeyEnabled ? `<script nonce="${nonce}">${settingsScript.replaceAll("__PASSKEY_COPY__", JSON.stringify({ failed: labels.passkeyFailed, unsupported: labels.passkeyUnsupported, saved: labels.passkeySaved }).replace(/</gu, "\\u003c"))}</script>` : ""}`;
  return new Response(request.method === "HEAD" ? null : authPage({ language: lang, nonce, title: labels.title, issuer: url.origin, body }), {
    headers: {
      "content-type": "text/html; charset=utf-8", "content-language": lang,
      "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    },
  });
}

async function hasPasskey(response: Response): Promise<boolean> {
  if (!response.ok || !/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) return false;
  try {
    const body: unknown = await response.json();
    return isRecord(body) && Array.isArray(body.providers) && body.providers.some((provider) =>
      isRecord(provider) && provider.id === "passkey" && provider.protocol === "webauthn" && provider.enabled === true);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const settingsScript = `
const form = document.getElementById("password-form");
const fieldset = form?.querySelector("fieldset");
const enroll = document.getElementById("passkey-enroll");
const status = document.getElementById("password-status");
const passkeyCopy = __PASSKEY_COPY__;
let busy = false;
let navigating = false;
let generation = 0;
let controller = new AbortController();
function setBusy(value) {
  busy = value;
  if (fieldset) fieldset.disabled = value;
  if (enroll) enroll.disabled = value;
}
function supported() {
  return window.isSecureContext !== false && typeof PublicKeyCredential !== "undefined" &&
    typeof navigator.credentials?.create === "function" &&
    typeof AuthenticatorAttestationResponse !== "undefined" &&
    typeof AuthenticatorAttestationResponse.prototype.getPublicKey === "function" &&
    typeof AuthenticatorAttestationResponse.prototype.getPublicKeyAlgorithm === "function";
}
addEventListener("pagehide", () => controller.abort());
addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  generation++;
  controller = new AbortController();
  navigating = false;
  setBusy(false);
  status.textContent = "";
  if (enroll) enroll.hidden = !supported();
});
if (enroll) {
  if (supported()) enroll.hidden = false;
  else status.textContent = passkeyCopy.unsupported;
}
if (form) {
  fieldset.disabled = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    const attempt = ++generation;
    const active = controller;
    const data = new FormData(form);
    const inputs = { password: data.get("password") };
    if (data.get("username")) inputs.username = data.get("username");
    if (data.get("currentPassword")) inputs.currentPassword = data.get("currentPassword");
    setBusy(true);
    status.textContent = "";
    try {
      const response = await fetch("${methodsPath}/password", {
        method: "POST", headers: { "content-type": "application/json" }, redirect: "error",
        credentials: "same-origin", cache: "no-store", signal: active.signal, body: JSON.stringify(inputs)
      });
      if (!response.ok) {
        const problem = await response.json();
        if (attempt === generation) status.textContent = problem?.error === "username_unavailable" ? status.dataset.usernameUnavailable : status.dataset.failed;
        return;
      }
      if (active.signal.aborted || attempt !== generation) return;
      form.reset();
      navigating = true;
      location.replace("/account?saved=1");
    } catch {
      if (!active.signal.aborted && attempt === generation) status.textContent = status.dataset.failed;
    } finally {
      if (attempt === generation && !navigating) setBusy(false);
    }
  });
}
function decodeBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw new Error("Invalid WebAuthn data");
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
function encodeBase64Url(value) {
  let binary = "";
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\\+/g, "-").replace(/\\//g, "_");
}
async function accountSession(signal) {
  const response = await fetch("${sessionMePath}", { credentials: "same-origin", cache: "no-store", redirect: "error", signal,
    headers: { accept: "application/json" } });
  if (!response.ok) throw new Error("Account session unavailable");
  const value = await response.json();
  if (!value || typeof value.subject !== "string" || !value.subject) throw new Error("Account session unavailable");
  return value.subject;
}
async function enrollPasskey(capturedSubject, signal) {
  const optionsResponse = await fetch("${registerOptionsPath}", { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
    headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ discoverable: true }) });
  if (!optionsResponse.ok) throw new Error("Passkey enrollment unavailable");
  const options = await optionsResponse.json();
  if (!options || typeof options.challenge !== "string" || !options.rp || options.rp.id !== location.hostname ||
      typeof options.rp.name !== "string" || !options.user || typeof options.user.id !== "string" ||
      typeof options.user.name !== "string" || typeof options.user.displayName !== "string" ||
      !Array.isArray(options.pubKeyCredParams) || !options.pubKeyCredParams.some((item) => item?.type === "public-key" && item.alg === -7) ||
      options.authenticatorSelection?.residentKey !== "required" || options.authenticatorSelection?.userVerification !== "required") {
    throw new Error("Invalid passkey options");
  }
  const userId = decodeBase64Url(options.user.id);
  const optionSubject = new TextDecoder("utf-8", { fatal: true }).decode(userId);
  if (optionSubject !== capturedSubject) throw new Error("Passkey account does not match current session");
  const credential = await navigator.credentials.create({ publicKey: {
    challenge: decodeBase64Url(options.challenge), rp: { id: options.rp.id, name: options.rp.name },
    user: { id: userId, name: options.user.name, displayName: options.user.displayName },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }], timeout: options.timeout,
    attestation: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" },
  }, signal });
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAttestationResponse)) throw new Error("Passkey enrollment cancelled");
  const attestation = credential.response;
  const spki = attestation.getPublicKey();
  if (!spki || attestation.getPublicKeyAlgorithm() !== -7 || !attestation.clientDataJSON.byteLength || !attestation.attestationObject.byteLength) {
    throw new Error("Unsupported passkey credential");
  }
  const imported = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  const publicKeyJwk = await crypto.subtle.exportKey("jwk", imported);
  if (publicKeyJwk.kty !== "EC" || publicKeyJwk.crv !== "P-256" || typeof publicKeyJwk.x !== "string" || typeof publicKeyJwk.y !== "string") {
    throw new Error("Unsupported passkey public key");
  }
  const completeResponse = await fetch("${registerCompletePath}", { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal,
    headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({
      credentialId: encodeBase64Url(credential.rawId), publicKeyJwk, challenge: options.challenge,
      clientDataJSON: encodeBase64Url(attestation.clientDataJSON), attestationObject: encodeBase64Url(attestation.attestationObject),
      signCount: 0, transports: typeof attestation.getTransports === "function" ? attestation.getTransports() : [],
    }) });
  if (!completeResponse.ok) throw new Error("Passkey registration failed");
  const complete = await completeResponse.json();
  const confirmedSubject = await accountSession(signal);
  if (!complete || complete.subject !== capturedSubject || confirmedSubject !== capturedSubject) throw new Error("Passkey registration could not be confirmed");
}
if (enroll) enroll.addEventListener("click", async () => {
  if (busy || !supported()) return;
  const attempt = ++generation;
  const active = controller;
  setBusy(true);
  status.textContent = "";
  try {
    const pageSubject = enroll.dataset.accountSubject;
    if (!pageSubject) throw new Error("Account session unavailable");
    await enrollPasskey(pageSubject, active.signal);
    if (active.signal.aborted || attempt !== generation) return;
    status.textContent = passkeyCopy.saved;
    enroll.hidden = true;
  } catch {
    if (!active.signal.aborted && attempt === generation) status.textContent = status.dataset.passkeyFailed;
  } finally {
    if (attempt === generation && !navigating) setBusy(false);
  }
});
`;
