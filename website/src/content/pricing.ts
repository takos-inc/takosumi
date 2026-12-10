/**
 * Free-tier-only launch pricing copy. `app.takosumi.com` launches with free
 * Run quotas and no credit card requirement; Takoserver provides personal-org
 * monthly $1.50 free credit via `takoform.com/v1` (`takos-inc/edge` 1.0.1 and
 * `takos-inc/takoform` 1.0.1). Paid plans are planned for a later release.
 * Internal allowance, payment-provider IDs, cost estimates, and readiness
 * evidence stay in operator-private state.
 */

export interface PlanFeature {
  readonly label: string;
}

export interface PricingPlan {
  readonly id: "self-host" | "platform";
  readonly name: string;
  /** Short, honest price line. Never a fabricated number. */
  readonly price: string;
  readonly priceNote: string;
  readonly features: readonly PlanFeature[];
  readonly cta: { readonly label: string; readonly href: string };
}

export const PRICING_PLANS: readonly PricingPlan[] = [
  {
    id: "self-host",
    name: "自分で動かす (セルフホスト)",
    price: "無料",
    priceNote: "オープンソース。Takosumi への利用料はありません。",
    features: [
      {
        label:
          "自分の環境で Takosumi を動かし、デプロイの設定も実行記録も自分で持ちます",
      },
      {
        label: "サーバー代は、あなたがクラウドに直接払います (Takosumi には払いません)",
      },
      { label: "課金画面も従量課金もありません。止める人も、値上げする人もいません" },
      { label: "すべてオープンソース。中身を読めて、直せて、引っ越せます" },
    ],
    cta: { label: "セルフホストガイド", href: "/docs/" },
  },
  {
    id: "platform",
    name: "Takosumi Hosted（無料枠ローンチ）",
    price: "Free（$0 / カード不要）",
    priceNote:
      "app.takosumi.com は無料 Run クォータで公開中。Takoserver 個人組織の毎月 $1.50 無料クレジットと組み合わせて始められます。有料プランは後日提供予定です。",
    features: [
      { label: "Free はカード不要。app.takosumi.com の無料 Run クォータ範囲で利用できます" },
      {
        label:
          "Takoserver（takoform.com/v1）の個人組織に毎月 $1.50/月分の無料クレジットを付与（takos-inc/edge 1.0.1・takos-inc/takoform 1.0.1 対応）",
      },
      {
        label:
          "上限到達時は停止が初期値。意図せず有料プランへ切り替わることはありません",
      },
      { label: "有料プランと追加残高の提供は後日案内します" },
    ],
    cta: { label: "無料枠の詳細を見る", href: "https://app.takosumi.com/docs/pricing" },
  },
];
