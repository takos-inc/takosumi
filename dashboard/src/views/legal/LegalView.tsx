/**
 * Provider-neutral legal surface for an operator deployment. Operator identity
 * and support contacts are supplied dynamically via `/api/v1/capabilities`
 * (`TAKOSUMI_OPERATOR_NAME`, `TAKOSUMI_SUPPORT_EMAIL`, `TAKOSUMI_SUPPORT_URL`)
 * or host `legal.*` extension contributions, never hardcoded in OSS Core.
 */
import "../../styles/legal.css";
import { A, useParams } from "@solidjs/router";
import { createEffect, For, lazy, Show, Suspense } from "solid-js";
import type { TakosumiOperatorLegalInfo } from "takosumi-contract";
import {
  dashboardProductName,
  runtimeOperatorLegal,
} from "../../lib/runtime-capabilities.ts";
import { locale, setDocumentTitle, t } from "../../i18n/index.ts";
import { routeModule } from "../../lib/route-module.ts";
import RuntimeDiscovery from "../../components/RuntimeDiscovery.tsx";
import LogoMark from "../account/components/brand/LogoMark.tsx";

const NotFoundView = lazy(routeModule(() => import("../NotFoundView.tsx")));

type LegalPage =
  | "terms-of-service"
  | "privacy-policy"
  | "refund-policy"
  | "cancellation-policy"
  | "support";

interface Props {
  readonly page?: LegalPage;
}

const PAGES: readonly LegalPage[] = [
  "terms-of-service",
  "privacy-policy",
  "refund-policy",
  "cancellation-policy",
  "support",
];

interface LegalSection {
  readonly heading: string;
  readonly paragraphs: readonly string[];
}

interface LegalDocument {
  readonly title: string;
  readonly lead: string;
  readonly sections: readonly LegalSection[];
}

function buildCopy(
  language: "ja" | "en",
  legal: TakosumiOperatorLegalInfo | undefined,
): Record<LegalPage, LegalDocument> {
  const operatorJa = legal?.operatorName
    ? `${legal.operatorName}（この Takosumi インスタンスの運用者）`
    : "この Takosumi インスタンスの運用者（以下「運用者」）";
  const operatorEn = legal?.operatorName
    ? `${legal.operatorName} (the operator of this Takosumi deployment)`
    : "the operator of this Takosumi deployment";
  const supportJa = legal?.supportEmail
    ? `アカウント、データエクスポート・アカウント削除の請求、セキュリティ報告、利用上の不明点は ${legal.supportEmail} までご連絡ください。`
    : "アカウント、データエクスポート・アカウント削除の請求、セキュリティ報告、利用上の不明点は、このデプロイの運用者が公開するサポート窓口までご連絡ください。";
  const supportEn = legal?.supportEmail
    ? `For account assistance, full data export or account deletion requests, security disclosures, or general inquiries, contact ${legal.supportEmail}.`
    : "For account assistance, full data export or account deletion requests, security disclosures, or general inquiries, use the support channel published by the operator of this deployment.";

  if (language === "ja") {
    return {
      "terms-of-service": {
        title: "利用規約",
        lead: `本利用規約は、${operatorJa}が提供する Takosumi インスタンスおよび関連機能の利用条件を定めます。`,
        sections: [
          {
            heading: "1. 提供内容と利用上限",
            paragraphs: [
              "Takosumi は、利用者が選択した外部クラウドやホスティング接続先へアプリをインストール・管理するためのコントロールプレーンを提供します。安定した運用のため、運用者は同時実行数・実行回数・1回あたりの実行時間・アプリ数・ソース数・接続先数に上限を設ける場合があります。",
              "セルフホストまたは独自の運用者が提供する環境では、運用者が別途公開する規約・料金・SLA・サポート範囲が優先されます。",
            ],
          },
          {
            heading: "2. アカウントと禁止事項",
            paragraphs: [
              "利用者は Google 等の OAuth / OIDC 認証プロバイダーを通じてアカウントを作成し、認証情報を適切に管理する責任を負います。不正アクセス、実行環境の悪用（暗号資産マイニング、過度な負荷、許可されていない外部プロバイダーバイナリの実行試行等）、第三者の権利侵害は禁止されます。",
              "悪用またはセキュリティ上の懸念が確認された場合、運用者は事前の通知なく実行制限またはアカウント停止を行うことがあります。",
            ],
          },
          {
            heading: "3. 外部接続先・免責",
            paragraphs: [
              "Takosumi を通じて接続する外部インフラ・アプリ・データの管理および課金責任は、利用者および各接続先事業者に帰属します。無料枠は現状有姿（AS-IS）で提供され、特定目的への適合性や継続稼働を保証しません。",
            ],
          },
        ],
      },
      "privacy-policy": {
        title: "プライバシーポリシー",
        lead: `このページは、${operatorJa}が取り扱う個人情報と接続先認証データの保護方針を定めます。`,
        sections: [
          {
            heading: "1. 収集する情報",
            paragraphs: [
              "サインイン時に Google 等の OAuth / OIDC プロバイダーから提供される識別子、メールアドレス、表示名・プロフィール画像をアカウント管理および認証のために保存します。",
              "アプリの導入・運用に必要な設定、接続先メタデータ、実行履歴・監査ログを保存します。",
            ],
          },
          {
            heading: "2. 接続先認証情報の保護",
            paragraphs: [
              "利用者が登録した接続先トークンやシークレットはサーバー側で暗号化して保存し、実行時に必要な範囲でのみ復号して使用します。登録済みのシークレット値をブラウザや API レスポンスへ平文で返却しません。",
            ],
          },
          {
            heading: "3. 第三者提供・データエクスポートとアカウント削除",
            paragraphs: [
              "法令に基づく場合およびサービス提供に必要なインフラ事業者（クラウドホスティング・認証基盤等）への委託を除き、個人情報を第三者へ販売・提供しません。",
              "利用者は管理画面からアプリや接続先をいつでも削除できます。アカウント自体の完全削除や保存データのエクスポート請求については、サポートページ記載の窓口までご連絡ください。",
            ],
          },
        ],
      },
      "refund-policy": {
        title: "返金ポリシー",
        lead: "無料枠には Takosumi のプラットフォーム利用料金が発生しません。OSS Takosumi 自体は支払いを処理しません。",
        sections: [
          {
            heading: "1. 無料枠および外部接続先の料金",
            paragraphs: [
              "無料枠の利用においてプラットフォーム利用料金の請求や返金は発生しません。利用者が接続した外部クラウド・ホスティング先で発生する料金・返金・クレジットの条件は、各事業者の規約に従います。",
              "有料機能を提供する運用者の環境では、その運用者が公開する返金規約および適用法令が適用されます。",
            ],
          },
        ],
      },
      "cancellation-policy": {
        title: "解約・退会",
        lead: "利用者はいつでもアプリをアンインストールし、接続先を削除できます。",
        sections: [
          {
            heading: "1. アプリ・接続先の削除とアカウント削除",
            paragraphs: [
              "各アプリの設定画面からアンインストールを実行すると、確認のうえで管理対象リソースの削除が行われます。接続先認証情報は「接続」画面からいつでも削除でき、即時に利用できなくなります。",
              "アカウント自体の完全削除はサポートページ記載の窓口までご依頼ください。有料機能を提供する運用者の環境では、運用者の管理画面と規約に従って更新停止・解約を行ってください。",
            ],
          },
        ],
      },
      support: {
        title: "サポート・お問い合わせ",
        lead: `${operatorJa}へのお問い合わせ案内です。`,
        sections: [
          {
            heading: "1. お問い合わせ窓口",
            paragraphs: [
              supportJa,
              "セルフホスト環境をご利用の場合は、その環境の運用者が案内するサポート窓口と手順をご利用ください。",
            ],
          },
        ],
      },
    };
  }

  return {
    "terms-of-service": {
      title: "Terms of Service",
      lead: `These terms govern use of this Takosumi deployment operated by ${operatorEn}.`,
      sections: [
        {
          heading: "1. Scope and Usage Quotas",
          paragraphs: [
            "Takosumi provides a control plane to install and manage apps on external cloud and hosting providers chosen by the user. To keep deployments reliable, the operator may enforce limits on concurrent runs, rolling run counts, per-run duration, apps, sources, and provider connections.",
            "On self-hosted or independently operated deployments, the operator's separately published terms, pricing, SLA, and support scope take precedence.",
          ],
        },
        {
          heading: "2. Accounts and Acceptable Use",
          paragraphs: [
            "You sign in through an OAuth/OIDC identity provider such as Google and are responsible for activity under your account. Abuse of execution infrastructure, including unauthorized resource consumption, cryptocurrency mining, denial-of-service activity, or attempting to run unapproved provider binaries, is prohibited.",
            "The operator may rate-limit, pause, or suspend accounts that violate these terms or pose a security risk.",
          ],
        },
        {
          heading: "3. External Providers and Disclaimer",
          paragraphs: [
            "External infrastructure, apps, and provider charges created through your connections remain between you and the external provider. Free-tier access is provided as-is without warranties of uninterrupted availability or fitness for a particular purpose.",
          ],
        },
      ],
    },
    "privacy-policy": {
      title: "Privacy Policy",
      lead: `This policy explains how ${operatorEn} collects, protects, and deletes account and connection data.`,
      sections: [
        {
          heading: "1. Information We Collect",
          paragraphs: [
            "When you sign in with Google or another configured OAuth/OIDC provider, we store your account subject identifier, email address, and display profile solely to authenticate your session and manage your account.",
            "We also store app configurations, provider connection metadata, run records, and audit logs needed to operate and secure the control plane.",
          ],
        },
        {
          heading: "2. Encrypted Provider Credentials",
          paragraphs: [
            "Provider tokens and secrets you save are encrypted at rest on the server and decrypted only when needed to execute authorized operations. Stored secret values are never returned in plaintext to browsers or API clients.",
          ],
        },
        {
          heading: "3. Subprocessors, Data Export, and Account Deletion",
          paragraphs: [
            "Personal data is never sold. Data is shared only with infrastructure subprocessors required to run the deployment (such as cloud hosting and authentication providers) or when required by law.",
            "You can remove provider connections and uninstall apps directly in the dashboard. To request a full account data export or permanent account deletion, contact the support channel listed on the Support page.",
          ],
        },
      ],
    },
    "refund-policy": {
      title: "Refund Policy",
      lead: "Free-tier usage has no platform fee. OSS Takosumi does not process payments.",
      sections: [
        {
          heading: "1. Free Tier and External Provider Charges",
          paragraphs: [
            "No platform charges or refunds apply to free-tier usage. Any fees, credits, or refunds for external hosting or cloud providers you connect are governed by that external provider's terms.",
            "Where an operator offers paid functionality on a separate deployment, refund and credit conditions are defined by that operator's published terms and applicable law.",
          ],
        },
      ],
    },
    "cancellation-policy": {
      title: "Cancellation",
      lead: "You may uninstall apps and revoke provider connections at any time.",
      sections: [
        {
          heading: "1. Removing Apps, Connections, and Accounts",
          paragraphs: [
            "Uninstalling an app from its settings screen removes managed resources after your confirmation. Deleting a provider connection removes stored credentials immediately.",
            "To request permanent deletion of your account, contact the support channel listed on the Support page. For paid offerings provided by an operator, cancellation and retention follow that operator's management surface and terms.",
          ],
        },
      ],
    },
    support: {
      title: "Support & Contact",
      lead: `Contact guidance for ${operatorEn}.`,
      sections: [
        {
          heading: "1. How to Reach Support",
          paragraphs: [
            supportEn,
            "For self-hosted instances, use the support channel and runbooks published by your deployment operator.",
          ],
        },
      ],
    },
  };
}

/** Allow only credential-free `https:` or `mailto:` support links. */
export function safeSupportUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "https:") {
      if (!url.hostname || url.username || url.password) return undefined;
      return url.href;
    }
    if (url.protocol === "mailto:") {
      if (!url.pathname.trim() || url.username || url.password) return undefined;
      return url.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export default function LegalView(props: Props) {
  const params = useParams();
  // An unknown /legal/<slug> used to silently render the Terms page under the
  // wrong URL. Showing the wrong legal document is exactly where a silent
  // fallback is unacceptable.
  const page = (): LegalPage | null => {
    const value = props.page ?? params.page;
    return PAGES.includes(value as LegalPage) ? (value as LegalPage) : null;
  };
  const language = () => (locale().startsWith("ja") ? "ja" : "en");
  const legal = () => runtimeOperatorLegal();
  const supportHref = () => safeSupportUrl(legal()?.supportUrl);
  const docs = () => buildCopy(language(), legal());
  const copy = () => docs()[page() ?? "terms-of-service"];
  createEffect(() => {
    const current = page();
    if (current) setDocumentTitle(copy().title);
  });

  return (
    <Show
      when={page()}
      fallback={
        <Suspense>
          <NotFoundView />
        </Suspense>
      }
    >
      <main class="legal-page">
        <section class="legal-card" aria-labelledby="legal-title">
          <header class="legal-header">
            <A class="legal-brand" href="/">
              <span aria-hidden="true">
                <LogoMark size={24} />
              </span>
              {dashboardProductName()}
            </A>
            <A class="legal-sign-in" href="/sign-in">
              {t("auth.signIn")}
            </A>
          </header>
          <nav class="legal-nav" aria-label={t("legal.policiesNav")}>
            <For each={PAGES}>
              {(key) => (
                <A
                  class="legal-nav-link"
                  classList={{ active: page() === key }}
                  aria-current={page() === key ? "page" : undefined}
                  href={key === "support" ? "/support" : `/legal/${key}`}
                >
                  {docs()[key].title}
                </A>
              )}
            </For>
          </nav>
          <article class="legal-content">
            <h1 id="legal-title">{copy().title}</h1>
            <RuntimeDiscovery>
              <p class="legal-lead">{copy().lead}</p>
              <For each={copy().sections}>
                {(section) => (
                  <section class="legal-section">
                    <h2>{section.heading}</h2>
                    <For each={section.paragraphs}>
                      {(paragraph) => <p>{paragraph}</p>}
                    </For>
                  </section>
                )}
              </For>
              <Show when={page() === "support" && (legal()?.supportEmail || supportHref())}>
                <section class="legal-section" data-testid="legal-operator-contact">
                  <Show when={legal()?.supportEmail}>
                    {(email) => (
                      <p>
                        <a href={`mailto:${email()}`}>{email()}</a>
                      </p>
                    )}
                  </Show>
                  <Show when={supportHref()}>
                    {(url) => (
                      <p>
                        <a
                          href={url()}
                          target={url().startsWith("mailto:") ? undefined : "_blank"}
                          rel={url().startsWith("mailto:") ? undefined : "noopener noreferrer"}
                        >
                          {url()}
                        </a>
                      </p>
                    )}
                  </Show>
                </section>
              </Show>
            </RuntimeDiscovery>
          </article>
        </section>
      </main>
    </Show>
  );
}
