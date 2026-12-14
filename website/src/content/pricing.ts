export interface PlanFeature {
  readonly label: string;
}

export interface PricingPlan {
  readonly id: "self-host" | "platform";
  readonly name: string;
  readonly price: string;
  readonly priceNote: string;
  readonly features: readonly PlanFeature[];
  readonly cta?: { readonly label: string; readonly href: string };
}

/** Public pricing copy for the unreleased Hosted service. */
export const PRICING_PLANS: readonly PricingPlan[] = [
  {
    id: "self-host",
    name: "自分で動かす（セルフホスト）",
    price: "ソフトウェア利用料なし",
    priceNote: "Takosumi Core はオープンソースです。自分の環境で使う場合、Takosumi の利用料はかかりません。",
    features: [
      { label: "自分の環境で運用し、実行環境と接続を自分で管理できます" },
      { label: "クラウドを使う場合、そのクラウドの料金は別途かかります" },
      { label: "すべてオープンソース。中身を読んで、直して、移行できます" },
    ],
    cta: { label: "セルフホストガイド", href: "/docs/concepts/self-host" },
  },
  {
    id: "platform",
    name: "公式 Takosumi Hosted / Takoserver（提供準備中）",
    price: "月 $2 / 組織 + 従量",
    priceNote:
      "新規の公式サービスに採用した料金方針です。管理・稼働のどちらかを使う組織に基本料が月1回かかります。販売開始前に契約条件を提示します。現在は提供準備中です。",
    features: [
      { label: "登録、アプリの閲覧、見積もりの確認だけでは料金は発生しません" },
      { label: "同じ組織で管理と稼働を利用する場合も、月の基本料は1回です" },
      { label: "公式 Runner は作業ごとに実行秒数を1度だけ分単位に切り上げ、$0.01/分。待機と運営側の再試行は請求しません" },
      { label: "管理データ保存は $0.03/GB・30日。通常の管理通信と Runner 通信は各料金に含みます" },
      { label: "Takoserver の Worker は100万呼出あたり $0.50、100万 CPU ms あたり $0.03。DB 等の単価は未確定です" },
      { label: "確定した未精算の従量額が $10 に達するごとに $10 を回収し、残りは月次更新時に精算する方針です" },
      { label: "自分の Cloudflare 上のアプリ利用には公式の稼働費を加えません。外部クラウドの料金は別です" },
      { label: "無料枠、無料 Runner、初回クレジットはありません" },
      { label: "見積もりの確認は任意です。契約・利用開始前に、料金と月間上限を確認できます" },
      { label: "既存の契約には、それぞれの契約条件が適用されます" },
    ],
  },
];
