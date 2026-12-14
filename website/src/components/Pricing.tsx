import { For } from "solid-js";
import { PRICING_PLANS } from "~/content/pricing";

export default function Pricing() {
  return (
    <section class="pricing" id="pricing" aria-labelledby="pricing-title">
      <div class="container pricing-layout">
        <div class="pricing-copy">
          <h2 id="pricing-title">動かす場所も、自分で選ぶ。</h2>
          <p>
            Takosumi Core はオープンソースです。自分で運用する方法と、公式の管理・稼働サービスを使う方法があります。
          </p>
        </div>
        <div class="pricing-options">
          <For each={PRICING_PLANS}>
            {(plan) => (
              <div class="pricing-option">
                <h3>{plan.name}</h3>
                <p><strong>{plan.price}</strong></p>
                <p>{plan.priceNote}</p>
                <ul>
                  <For each={plan.features}>{(feature) => <li>{feature.label}</li>}</For>
                </ul>
                {plan.cta && (
                  <a href={plan.cta.href}>
                    {plan.cta.label} <span aria-hidden="true">↗</span>
                  </a>
                )}
              </div>
            )}
          </For>
        </div>
      </div>
    </section>
  );
}
