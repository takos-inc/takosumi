import type { StateExportConsent } from "../../worker/src/owned-state-export.ts";

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export const privateHeaders = {
  "cache-control": "private, no-store",
  // Same-origin form POSTs need the real Origin. Suppress referrers on all other origins.
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

export function stateExportPage(ja: boolean) {
  const t = (a: string, b: string) => ja ? a : b;
  const button = (action: string, label: string, secondary = false) =>
    `<button name="action" value="${action}" class="${secondary ? "quiet" : "primary"}">${label}</button>`;
  function page(title: string, content: string, status = 200) {
    const nonce = crypto.randomUUID();
    return new Response(`<!doctype html><html lang="${ja ? "ja" : "en"}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Takosumi</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#f5f7f9;color:#192a37;font:16px/1.65 system-ui,sans-serif}
main{max-width:42rem;margin:6vh auto;padding:clamp(18px,5vw,42px);background:white;border:1px solid #dae3e8;border-radius:18px}
small{color:#12665b;font-weight:650;letter-spacing:.05em}h1{font-size:1.55rem;line-height:1.35;margin:.6rem 0 1rem}
dl{margin:1.4rem 0}dt,label{font-weight:650}dt{font-size:.88rem;color:#516876}dd{margin:0 0 .75rem;overflow-wrap:anywhere}
code,textarea{font: .94rem/1.6 ui-monospace,monospace;overflow-wrap:anywhere}textarea{display:block;width:100%;border:1px solid #8296a5;border-radius:8px;padding:12px}
button{border:1px solid transparent;border-radius:9px;font:inherit;font-weight:600;padding:10px 16px;cursor:pointer;margin:12px 6px 0 0}
.primary{background:#086657;color:white}.quiet{background:white;color:#203843;border-color:#bbc9d0}
aside{padding:12px 16px;border-left:3px solid #bc771b;background:#fff7e7;color:#60400e}
a{color:#096358}button:hover{filter:brightness(.93)}:focus-visible{outline:3px solid #2b83de;outline-offset:3px}
@media(max-width:44rem){main{margin:0;border:none;border-radius:0;min-height:100vh}button{width:100%}}
</style><main><small>Takosumi &nbsp; / &nbsp; OpenTofu</small><h1>${title}</h1>${content}</main></html>`, {
      status, headers: { ...privateHeaders, "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` },
    });
  }
  const back = `<p><a href="">${t("受取先の入力に戻る", "Return to recipient entry")}</a></p>`;
  return {
    start: (offerConfiguration = false) => page(t("State を持ち出す", "Export State"), `
<p>${t("書き込みを停止したワークスペースの最新の State を、受取人の公開鍵で暗号化します。アプリの稼働は続きます。", "Export the current State from a frozen workspace. Your deployed app keeps running.")}</p>
<aside>${t("State には認証情報が含まれる場合があります。自分で確認した受取先の公開鍵だけを入力してください。秘密鍵は入力しないでください。", "State can contain credentials. Use a verified recipient public key. Never enter a private key.")}</aside>
<form method="post"><p><label for="recipient">${t("受取人の age 公開鍵", "Recipient age public key")}</label></p>
<textarea id="recipient" name="recipient" rows="3" required maxlength="62" minlength="62" placeholder="age1…" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
${offerConfiguration ? `<p><label><input type="checkbox" name="bundle" value="configuration"> ${t("適用した構成と Provider ロックファイルも含める", "Include applied configuration and provider lockfile")}</label></p>
<p>${t("構成にはソースコードと設定値が含まれます。接続用の認証情報や外部ファイルは移管先で別途用意してください。", "Configuration includes code and input values. Supply connection credentials and external files separately.")}</p>` : ""}
${button("review", t("内容を確認", "Review export"))}</form>
<form method="post">${button("resume", t("確認中の手続きを開く", "Resume pending export"), true)}</form>`),
    review: (consent: StateExportConsent, approved: boolean, name: string) => {
      const a = consent.approval;
      const rows = [[t("取得内容", "Contents"), a.configurationDigest
        ? t("State と適用した構成（コード・設定値・Provider 固定情報）", "State, applied code, input values and provider locks")
        : t("State のみ", "State only")], [t("アプリ", "App"), name], [t("ワークスペース", "Workspace"), a.workspaceId],
        [t("アプリ ID", "App ID"), a.capsuleId], [t("環境", "Environment"), a.environment],
        [t("State の世代", "State generation"), String(a.generation)], [t("受取人の age 公開鍵", "Recipient age public key"), a.ageRecipient],
        [t("有効期限（UTC）", "Expires (UTC)"), a.expiresAt.slice(0, 19).replace("T", " ")]];
      return page(approved ? t("ダウンロードの準備ができました", "Ready to download") : t("受取先と State を確認", "Check the recipient and State"),
        `<dl>${rows.map(([key, value]) => `<dt>${key}</dt><dd><code>${escape(value!)}</code></dd>`).join("")}</dl>
<aside>${approved ? t("取得は1回限りです。通信が切れた場合は再承認が必要です。", "Download once. A lost response requires fresh approval.") :
          t("この公開鍵に対応する秘密鍵を持つ人が、認証情報を含む State 全体を読めます。公開鍵を最後まで照合してください。", "Anyone with the matching private key can read the entire State, including credentials. Verify the full key.")}</aside>
<p>${t("取得後も元のワークスペースへの書き込みは停止したままです。", "The original workspace stays frozen after export.")}</p>
<form method="post"><input type="hidden" name="ref" value="${escape(a.approvalRef)}">
${approved ? button("download", t("暗号化ファイルを取得", "Download encrypted file")) : button("approve", t("この受取先を承認", "Approve this recipient"))}
${button("cancel", t("取り消す", "Cancel"), true)}</form>`);
    },
    missingConfiguration: () => page(t("適用時の構成を確認できません", "Applied configuration unavailable"),
      `<p>${t("保存済みの Plan と Provider 固定情報を確認してください。State のみの取得も選択できます。", "Check the saved Plan and provider lockfile. You can also request State alone.")}</p>${back}`, 409),
    invalidKey: () => page(t("公開鍵を確認してください", "Check the recipient key"),
      `<p>${t("age1 で始まる62文字の公開鍵を入力してください。", "Enter the 62-character public key beginning with age1.")}</p>${back}`, 400),
    active: (capsuleId: string) => page(t("State を持ち出す前に", "Before you export State"),
      `<p>${t("Takosumi の運営者に、ワークスペースへの書き込み停止を依頼してください。停止後にこのページを開くと、受取先を指定できます。", "Ask your Takosumi operator to freeze workspace writes. Return here after the freeze to enter the recipient key.")}</p>
<p>${t("公開中のアプリはそのまま使えます。", "Your deployed app stays online.")}</p>
<p><a href="/apps/${escape(encodeURIComponent(capsuleId))}#version">${t("アプリに戻る", "Back to the app")}</a></p>`, 409),
    limited: () => page(t("少し待ってからお試しください", "Please try again shortly"), back, 429),
    cancelled: () => page(t("取り消しました", "Export cancelled"), back),
    unavailable: () => page(t("手続きを続けられません", "Export unavailable"),
      `<p>${t("ログイン、アプリの所有権、書き込みの停止状態を確認してください。期限切れや取得済みの場合は最初からやり直してください。", "Check your login, app ownership and workspace freeze. Start again if the approval expired or was used.")}</p><p><a href="/">${t("ホームに戻る", "Back to home")}</a></p>`, 403),
    busy: () => page(t("確認中の手続きがあります", "An export is pending"),
      `<p>${t("前の手続きを開いて取り消すか、有効期限が切れるまでお待ちください。", "Resume and cancel the existing export or wait until it expires.")}</p><form method="post">${button("resume", t("手続きを開く", "Resume export"))}</form>`, 409),
  };
}
