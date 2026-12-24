/** Official USD terms for the upcoming Hosted service. No checkout is enabled. */
export const OFFICIAL_RATES = [
  { item: "公式 Runner", price: "$0.01/分", note: "作業ごとに実行時間を合計し、分単位に切り上げます。待機時間と運営側の再試行は除きます。" },
  { item: "Worker の呼び出し", price: "$0.50/100万回", note: "Takoserver で実行した回数に応じて計算します。" },
  { item: "Worker の CPU 時間", price: "$0.03/100万 CPU ms", note: "Takoserver で実際に使った CPU 時間が対象です。" },
] as const;

export const BILLING_QUESTIONS = [
  {
    question: "Takoserver の料金はいつ支払いますか？",
    answer: "登録や見積もりの確認は無料です。申込みは Web で行い、モバイルアプリでは利用状況と明細を確認できます。適用単価、月間上限、更新日、支払い方法を確認して申し込むと、最初に基本料 $2 を支払います。確定した未精算の従量料金が $10 に達するたびに $10 を決済し、月の締め日に残りを精算します。継続する場合は次の月の基本料も一緒に支払います。",
    example: "従量料金が月 $23.40 なら、途中の決済は $10 が2回。継続時の引き落としは、残り $3.40 と次の月の基本料 $2 を合わせた $5.40 です。",
  },
  {
    question: "自分の Cloudflare にアプリを置く場合は？",
    answer: "アプリの通信や実行には、ご自身の Cloudflare 契約の料金が適用されます。デプロイに自前の Runner を使えば、Takoserver の契約は不要です。公式 Runner を選ぶ場合は、別途 Takoserver の基本料と Runner の利用料がかかります。",
  },
  {
    question: "月間上限に達したり、支払いに失敗したら？",
    answer: "上限を超える新しい有料処理は開始しません。支払いの確認が必要な場合も新しい有料処理を一時停止します。明細と支払い状況は引き続き確認できます。",
  },
  {
    question: "Takoserver を解約すると、管理データはどうなりますか？",
    answer: "Takosumi での管理は無料で続けられます。無料の保存容量を超えていても管理データはすぐには削除されず、閲覧・エクスポート・削除ができます。",
  },
  {
    question: "Takoserver の解約時や再開時の請求は？",
    answer: "同じ請求期間内に再開しても基本料は1回です。カード払いでは、1セント未満の端数を月に1回だけ切り捨てます。締め日に契約が終了していて、残りが申込み時に示した最低決済額を下回る場合、その残額は運営が負担します。",
  },
] as const;
