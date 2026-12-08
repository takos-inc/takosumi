function Arrow() {
  return <span aria-hidden="true">↗</span>;
}

export default function LegalPage(props: { readonly doc: "privacy" | "terms" }) {
  const isPrivacy = props.doc === "privacy";

  return (
    <div class="site-shell">
      <a class="skip-link" href="#main">
        本文へスキップ
      </a>

      <div class="site-header-bar">
        <header class="site-header site-width">
          <a class="brand" href="/" aria-label="Takosumi ホーム">
            <img src="/tako.png" alt="" width="28" height="28" />
            <span>Takosumi</span>
          </a>
          <nav aria-label="サイトナビゲーション">
            <a href="/">ホーム</a>
            <a href="/docs/">ドキュメント</a>
            <a class="nav-login" href="https://app.takosumi.com/">
              サインイン <Arrow />
            </a>
          </nav>
        </header>
      </div>

      <main id="main" tabIndex={-1}>
        <article class="legal-article site-width">
          {isPrivacy ? (
            <>
              <header class="legal-header">
                <p class="legal-eyebrow">Takosumi (app.takosumi.com)</p>
                <h1>プライバシーポリシー / Privacy Policy</h1>
                <p class="legal-lead">
                  本ポリシーは、Takos Inc.（以下「運営者」）が提供する公式ホスティング{" "}
                  <code>app.takosumi.com</code> および <code>takosumi.com</code>{" "}
                  における利用者情報の取り扱いを説明します。セルフホスト環境の情報は各環境の運営者が管理します。
                </p>
              </header>

              <section class="legal-section">
                <h2>1. 取得する情報</h2>
                <ul>
                  <li>
                    <strong>アカウント情報:</strong> Google OAuth 等の外部認証プロバイダまたはパスキーによるサインイン時に取得する識別子、メールアドレス、表示名。
                  </li>
                  <li>
                    <strong>接続・設定情報:</strong> 利用者が登録したプロバイダ接続（暗号化保管される認証情報）、アプリ設定、実行ログ・実行履歴。
                  </li>
                  <li>
                    <strong>無料枠ローンチ時の決済情報:</strong> 無料枠ローンチ時点ではクレジットカードや決済情報の登録は不要であり、運営者はカード番号等を収集しません。
                  </li>
                </ul>
              </section>

              <section class="legal-section">
                <h2>2. 利用目的</h2>
                <ul>
                  <li>認証、セッション管理、および利用者が開始した OpenTofu 実行（Plan / Apply / Destroy / Sync）の提供。</li>
                  <li>無料枠クォータ（同時実行数・日次/月次上限・リソース数上限）の管理および不正利用・悪用の防止。</li>
                  <li>障害対応、セキュリティ監査、および利用者からのお問い合わせへの回答。</li>
                </ul>
              </section>

              <section class="legal-section">
                <h2>3. 情報の保管と保護</h2>
                <p>
                  プロバイダ接続のシークレットおよびステートは暗号化して保管し、実行時のみ隔離された Runner コンテナへ一時的に提供します。
                  外部プロバイダ（Takoserver、Cloudflare、GitHub 等）へ送信されるデータには、各プロバイダのプライバシーポリシーが適用されます。
                </p>
              </section>

              <section class="legal-section">
                <h2>4. データの削除・お問い合わせ</h2>
                <p>
                  アカウントおよび保管データの削除、または個人情報の取り扱いに関するお問い合わせは、運営者サポート（{" "}
                  <a href="mailto:support@takos.jp">support@takos.jp</a> ）までご連絡ください。
                </p>
              </section>

              <section class="legal-section" lang="en">
                <h2>English Summary</h2>
                <p>
                  This Privacy Policy governs the official Takosumi deployment (<code>app.takosumi.com</code> and{" "}
                  <code>takosumi.com</code>) operated by Takos Inc. We collect authentication identity data (such as
                  Google sign-in or passkey credentials), encrypted provider connection settings, and run audit/quota
                  records solely to operate the service and enforce free-tier quotas. No credit card or payment details
                  are collected during the free-tier launch. To request account deletion or ask privacy questions, contact{" "}
                  <a href="mailto:support@takos.jp">support@takos.jp</a>.
                </p>
              </section>
            </>
          ) : (
            <>
              <header class="legal-header">
                <p class="legal-eyebrow">Takosumi (app.takosumi.com)</p>
                <h1>利用規約 / Terms of Service</h1>
                <p class="legal-lead">
                  本規約は、Takos Inc.（以下「運営者」）が提供する公式ホスティング{" "}
                  <code>app.takosumi.com</code> および <code>takosumi.com</code>{" "}
                  の利用条件を定めるものです。OSS 本体（Takosumi Core）は AGPL-3.0 ライセンスの下で公開されています。
                </p>
              </header>

              <section class="legal-section">
                <h2>1. 提供範囲と無料枠ローンチ</h2>
                <p>
                  <code>app.takosumi.com</code> は、カード不要の無料枠（同時実行数・日次/月次 Run 数・実行時間・リソース数の上限付き）で提供されます。
                  アプリの実行先クラウドや外部ホスト（Takoserver 個人組織の毎月 $1.50 無料クレジットを含む）の利用条件・料金は、各プロバイダの規約に従います。
                  上限到達時は実行が停止され、利用者の明示的な選択なく有料プランへ移行することはありません。
                </p>
              </section>

              <section class="legal-section">
                <h2>2. 利用者の責任</h2>
                <ul>
                  <li>利用者は、自身が接続するクラウドアカウント・外部ホストおよび追加する公開 Git リポジトリの内容について責任を負います。</li>
                  <li>接続した認証情報の権限管理、失効（Revoke）、および不要になったアプリの削除は利用者自身の責任で行ってください。</li>
                </ul>
              </section>

              <section class="legal-section">
                <h2>3. 禁止事項</h2>
                <ul>
                  <li>無料枠クォータや実行制限の回避、暗号資産マイニング、DDoS・スパム・マルウェア配布等の不正利用。</li>
                  <li>実行コンテナや基盤に対する未許可のアクセス試行、または他の利用者の利用を妨害する行為。</li>
                  <li>法令または公序良俗に違反するコンテンツやサービスの公開。</li>
                </ul>
                <p>
                  運営者は、禁止事項に該当する利用や基盤の安全を損なう利用を確認した場合、事前通知なく実行停止・アカウント制限を行うことがあります。
                </p>
              </section>

              <section class="legal-section">
                <h2>4. 免責・変更・お問い合わせ</h2>
                <p>
                  無料枠サービスは現状有姿（AS-IS）で提供され、特定目的適合性や無停止稼働を保証しません。
                  アカウント削除や本規約に関するお問い合わせは{" "}
                  <a href="mailto:support@takos.jp">support@takos.jp</a> までご連絡ください。
                </p>
              </section>

              <section class="legal-section" lang="en">
                <h2>English Summary</h2>
                <p>
                  <code>app.takosumi.com</code> is operated by Takos Inc. on a free-tier-only launch basis with enforced
                  run and resource quotas and no credit card requirement. You remain responsible for the repositories
                  you deploy and the external provider accounts (such as Takoserver or Cloudflare) you connect. Abuse,
                  quota circumvention, unauthorized security probing, and unlawful workloads are prohibited and may
                  result in suspension. The service is provided as-is. Contact{" "}
                  <a href="mailto:support@takos.jp">support@takos.jp</a> for support or account deletion requests.
                </p>
              </section>
            </>
          )}
        </article>
      </main>

      <div class="site-footer-bar">
        <footer class="site-footer site-width">
          <div class="footer-brand">
            <img src="/tako.png" alt="" width="22" height="22" />
            <span>Takosumi</span>
            <small>© Takosumi contributors</small>
          </div>
          <nav aria-label="フッター">
            <a href="/">ホーム</a>
            <a href="/docs/">ドキュメント</a>
            <a href="/privacy" aria-current={isPrivacy ? "page" : undefined}>
              プライバシーポリシー
            </a>
            <a href="/terms" aria-current={!isPrivacy ? "page" : undefined}>
              利用規約
            </a>
            <a href="https://github.com/takos-inc/takosumi">
              GitHub <Arrow />
            </a>
          </nav>
        </footer>
      </div>
    </div>
  );
}
