import { For } from "solid-js";
import { BILLING_QUESTIONS, OFFICIAL_RATES } from "~/content/pricing";
import "~/styles/pricing.css";

export default function Pricing() {
  return (
    <section class="section-block site-width pricing" id="pricing" aria-labelledby="pricing-title">
      <div class="section-heading">
        <div class="section-heading-copy">
          <div class="pricing-heading">
            <h2 id="pricing-title">公式サービスの料金</h2>
            <span class="pricing-status">提供準備中</span>
          </div>
          <p>Takosumi の管理と Takoserver でのアプリ稼働は、どちらか一方から利用できます。</p>
        </div>
      </div>
      <div class="pricing-layout">
        <div class="pricing-overview">
          <h3>月 $2 / 組織 + 従量</h3>
          <p>
            管理と稼働の両方を使っても、基本料は月に1回です。
            無料枠はなく、最初の利用から従量料金がかかります。
          </p>
          <p>利用開始時に基本料を支払います。従量料金は $10 ごとに決済し、残りは月の締め日に精算します。</p>
          <div class="pricing-example">
            <h4>管理だけを使う場合の月額例</h4>
            <dl>
              <div><dt>基本料</dt><dd>$2.00</dd></div>
              <div><dt>公式 Runner で5分の作業を20回</dt><dd>$1.00</dd></div>
              <div><dt>管理データ 1 GB を30日保存</dt><dd>$0.03</dd></div>
              <div><dt>合計</dt><dd>$3.03</dd></div>
            </dl>
          </div>
        </div>
        <div class="pricing-usage">
          <h3>従量料金</h3>
          <dl class="pricing-rates">
            <For each={OFFICIAL_RATES}>
              {(rate) => (
                <div>
                  <dt>{rate.item}</dt>
                  <dd>{rate.price}</dd>
                  <dd>{rate.note}</dd>
                </div>
              )}
            </For>
          </dl>
          <p>Worker の単価は検討中です。データベースやストレージ、コンテナの単価も、提供開始までにご案内します。</p>
        </div>
      </div>
      <div class="pricing-questions">
        <For each={BILLING_QUESTIONS}>
          {(item) => (
            <details>
              <summary>{item.question}</summary>
              <p>{item.answer}</p>
              {"example" in item && <p>{item.example}</p>}
            </details>
          )}
        </For>
      </div>
      <p class="pricing-self">
        <strong>自分で運用する場合</strong>
        <span>オープンソースの Takosumi Core は利用料なし。外部クラウドの料金は別途かかります。</span>
        <a class="text-link" href="/docs/concepts/self-host">セルフホストガイド <span aria-hidden="true">↗</span></a>
      </p>
    </section>
  );
}
