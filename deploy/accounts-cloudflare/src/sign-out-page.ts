import { authLanguage, authPage, escapeAuthHtml as escapeHtml, stagingSignInProduct } from "../../../accounts/service/src/auth-page.ts";
import { AUTH_STAGING_ISSUER, type AuthTargetConfig } from "./auth-target.ts";

const pageCopy = {
  en: {
    title: "Sign out",
    signedIn: "This browser is still signed in.",
    scope: "You will be signed out of Takosumi and Takoserver in this browser. Some apps need you to sign out there too.",
    button: "Sign out",
    done: "You are signed out",
    doneDetail: "This browser is signed out of Takosumi and Takoserver. Close any other tabs that are still open.",
    refused: "Nothing was changed. Press the button to sign out.",
    unconfirmed: "We couldn't confirm the sign-out. You may still be signed in. Try again.",
    back: (product: string) => `Back to ${product}`,
    stage: "Staging",
  },
  ja: {
    title: "サインアウト",
    signedIn: "このブラウザーは、まだサインインしています。",
    scope: "Takosumi と Takoserver からサインアウトします。アプリによっては、アプリ側でもサインアウトが必要です。",
    button: "サインアウト",
    done: "サインアウトしました",
    doneDetail: "このブラウザーは Takosumi と Takoserver からサインアウトしています。ほかに開いたままのタブがあれば閉じてください。",
    refused: "何も変わっていません。サインアウトするには、ボタンを押してください。",
    unconfirmed: "サインアウトを確認できませんでした。まだサインインしている可能性があります。もう一度お試しください。",
    back: (product: string) => `${product} に戻る`,
    stage: "ステージング",
  },
} as const;

/**
 * The issuer's own sign-out page. Opening it changes nothing. Its button posts
 * to the same address, and the global sign-out of Accounts decides: it checks
 * the Origin, ends the issuer session and clears the cookie.
 */
export async function handleSignOutPage(input: {
  request: Request;
  issuer: string;
  clients: AuthTargetConfig["clients"];
  accountsHandler: (request: Request) => Promise<Response>;
}): Promise<Response> {
  const { request, issuer } = input;
  const copy = pageCopy[authLanguage(request)];
  const back = wayBack(new URL(request.url), input.clients);
  const ask = (description: string, status = 200) => page(request, issuer, status, copy.title, description,
    `<form method="post" action="/sign-out${back ? `?return=${encodeURIComponent(back.origin)}` : ""}"><button class="auth-button auth-button--primary" type="submit">${copy.button}</button></form>`);
  const done = () => page(request, issuer, 200, copy.done, copy.doneDetail, back
    ? `<a class="auth-button" href="${escapeHtml(back.origin)}">${escapeHtml(copy.back(back.product))}</a>` : "");
  const accounts = async (path: string, method: string, forwarded: readonly string[]) => {
    const headers = new Headers({ accept: "application/json" });
    for (const name of forwarded) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return await input.accountsHandler(new Request(issuer + path, { method, headers }));
  };

  if (request.method === "GET" || request.method === "HEAD") {
    try {
      const response = await accounts("/api/v1/account/session/me", "GET", ["cookie"]);
      if (!response.ok) return ask(copy.scope);
      const session = await response.json() as { subject?: unknown };
      return typeof session.subject === "string" ? ask(`${copy.signedIn} ${copy.scope}`) : done();
    } catch {
      return ask(copy.scope);
    }
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD, POST" } });
  }
  try {
    const response = await accounts("/api/v1/account/session/global-logout", "POST", ["cookie", "origin"]);
    if (response.status === 403) return ask(copy.refused, 403);
    if (!response.ok) return ask(copy.unconfirmed, 503);
    const result = done();
    for (const cookie of response.headers.getSetCookie()) result.headers.append("set-cookie", cookie);
    return result;
  } catch {
    return ask(copy.unconfirmed, 503);
  }
}

/** Only the exact origin of a registered product, so no address needs parsing. */
function wayBack(url: URL, clients: AuthTargetConfig["clients"]): { origin: string; product: string } | undefined {
  const requested = url.searchParams.getAll("return");
  if (requested.length !== 1) return undefined;
  for (const client of clients) {
    const product = stagingSignInProduct(client.clientId);
    for (const uri of client.redirectUris) {
      const { protocol, origin } = new URL(uri);
      if (product && protocol === "https:" && origin === requested[0]) return { origin, product };
    }
  }
}

function page(request: Request, issuer: string, status: number, title: string, description: string, body: string): Response {
  const language = authLanguage(request);
  const nonce = crypto.randomUUID();
  const html = authPage({
    language, nonce, issuer, title, description, body,
    ...(issuer === AUTH_STAGING_ISSUER ? { badge: pageCopy[language].stage } : {}),
  });
  return new Response(request.method === "HEAD" ? null : html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-language": language,
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      // Under "no-referrer" a browser posts the form with "Origin: null".
      "referrer-policy": "same-origin",
    },
  });
}
