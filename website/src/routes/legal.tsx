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
                <p class="legal-eyebrow">Takosumi Hosted / Takoserver</p>
                <h1>プライバシーポリシー / Privacy Policy</h1>
                <p class="legal-lead">
                  本ポリシーは、Takos Inc.（以下「運営者」）が提供する公式 Takosumi と Takoserver のサービスにおける
                  利用者情報の取り扱いを説明します。セルフホスト環境の情報は各環境の運営者が管理します。
                </p>
              </header>

              <section class="legal-section">
                <h2>1. 取得する情報</h2>
                <ul>
                  <li>
                    <strong>アカウント情報:</strong> Google OAuth 等の外部認証プロバイダによるサインイン時に取得する識別子、メールアドレス、表示名。
                  </li>
                  <li>
                    <strong>接続・設定情報:</strong> 利用者が登録したプロバイダ接続（暗号化保管される認証情報）、アプリ設定、実行ログ・実行履歴。
                  </li>
                  <li>
                    <strong>料金・請求情報:</strong> 料金や請求に伴い取り扱う情報の範囲は、サービスの提供条件とあわせて案内します。
                  </li>
                </ul>
              </section>

              <section class="legal-section">
                <h2>2. 利用目的</h2>
                <ul>
                  <li>認証、セッション管理、および利用者が開始した OpenTofu 実行（Plan / Apply / Destroy / Sync）の提供。</li>
                  <li>契約、利用状況、料金と利用上限の管理、および不正利用・悪用の防止。</li>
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
                  This Privacy Policy governs official Takosumi services operated by Takos Inc. We handle account
                  identity, encrypted provider connection settings, and run records. The information handled for
                  pricing and billing will be described with the applicable service terms. To request account deletion
                  or ask privacy questions, contact{" "}
                  <a href="mailto:support@takos.jp">support@takos.jp</a>.
                </p>
              </section>
            </>
          ) : (
            <>
              <header class="legal-header">
                <p class="legal-eyebrow">Takosumi Hosted / Takoserver</p>
                <h1>利用規約 / Terms of Service</h1>
                <p class="legal-lead">
                  本規約は、Takos Inc.（以下「運営者」）が提供する公式 Takosumi と Takoserver のサービスの
                  利用条件を定めるものです。OSS 本体（Takosumi Core）は AGPL-3.0 ライセンスの下で公開されています。
                </p>
              </header>

              <section class="legal-section">
                <h2>1. 提供範囲と料金</h2>
                <p>
                  公式 Takosumi の管理または Takoserver の稼働を利用開始する場合は有料です。登録、アプリの閲覧、見積もりの確認だけでは料金は発生しません。
                  公式の管理と稼働は個別に契約でき、同じ組織で両方を利用する場合も月の基本料は1回です。基本料に、各サービスの実際の利用分が加わります。
                  無料枠、無料 Runner、初回クレジットはありません。
                  新規の価格方針は組織あたり月 $2 と従量料金です。公式 Runner は作業ごとに分単位で $0.01、管理データ保存は $0.03/GB・30日、Takoserver Worker は100万呼出あたり $0.50 と100万 CPU ms あたり $0.03 です。その他の単価は未確定です。
                  申込み時に契約範囲、適用単価、月間上限、更新日、通貨、決済方法と契約条件を提示し、継続課金への同意を確認します。支払い方法の登録だけでは契約は始まりません。新方式は提供準備中で、現在この表示から購入や実課金はできません。
                  既存の契約には、それぞれの契約条件が適用されます。
                  外部クラウド事業者の料金は別途かかる場合があります。
                </p>
                <p>
                  基本料は利用開始時に支払います。確定した未精算の従量料金が $10 に達するたびに $10 を決済します。月の締め日に残額を精算し、継続時は次の月の基本料を合わせて請求します。
                  同じ請求期間内に解約して再開した利用分は合算し、基本料は重複しません。
                </p>
                <p>
                  新規のカード契約では、管理と稼働の利用分を合算して締め日に1セント未満を切り捨てます。締め日に両方が終了していて、残額が申込み時に表示した最低決済額を下回る場合、その残額は運営者が負担します。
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
                  <li>利用制限の回避、暗号資産マイニング、DDoS・スパム・マルウェア配布等の不正利用。</li>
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
                  公式サービスは現状有姿（AS-IS）で提供され、特定目的適合性や無停止稼働を保証しません。
                  アカウント削除や本規約に関するお問い合わせは{" "}
                  <a href="mailto:support@takos.jp">support@takos.jp</a> までご連絡ください。
                </p>
              </section>

              <section class="legal-section" lang="en">
                <h2>English Summary</h2>
                <p>
                  Official Takosumi management and Takoserver runtime are paid services from activation. Registration,
                  browsing apps, and reviewing a quote do not incur charges. Each service can be contracted separately.
                  An organization pays the monthly base fee once plus actual usage for each service. Contract scope, price,
                  and monthly caps are shown before activation, with consent required to proceed. The adopted new-service
                  policy is $2 per organization each month plus usage. Rates include official Runner at $0.01 per work minute, managed
                  state $0.03 per GB per 30 days, and Takoserver Worker $0.50 per million requests plus $0.03 per million
                  CPU ms. Other rates and payment terms will be shown before service availability. The new offer is not
                  yet available for purchase or live billing. There is no complimentary tier, free Runner allowance,
                  or initial credit.
                </p>
                <p>
                  Registration of a payment method alone does not activate service. The $2 base fee is due at activation.
                  We collect $10 each time unpaid usage reaches $10. At the monthly close we settle the remainder
                  and add the next base fee if you continue. Restarting in the same billing period keeps the original
                  base fee and combines all usage for that period.
                  For new card agreements, we round down to whole cents once on combined usage at the monthly close.
                  If both services have ended and the final balance is below the card minimum shown before approval,
                  we cover that balance.
                </p>
                <p>
                  Existing agreements remain
                  subject to their own terms. You remain responsible for the repositories you deploy and
                  external provider accounts you connect. Abuse, usage-limit circumvention, unauthorized security
                  probing, and unlawful workloads are prohibited and may result in suspension. The service is provided
                  as-is. Contact{" "}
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
