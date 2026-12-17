import { createSignal, For, onMount } from "solid-js";
import AdringWidget from "~/components/AdringWidget";
import Pricing from "~/components/Pricing";
import { FEATURED_APPS, type FeaturedApp } from "~/content/apps";
import { CAPTURES, DASHBOARD_CAPTURES } from "~/content/captures";

function Arrow() {
  return <span aria-hidden="true">↗</span>;
}

function AppIcon(props: { id: FeaturedApp["id"] }) {
  return props.id === "office" ? (
    <span class="office-mark" aria-hidden="true">
      <img src="/apps/office-docs.svg" alt="" width="96" height="96" />
      <img src="/apps/office-sheet.svg" alt="" width="96" height="96" />
      <img src="/apps/office-slide.svg" alt="" width="96" height="96" />
    </span>
  ) : (
    <img
      src={
        props.id === "edge-starter"
          ? "/apps/edge-starter.svg"
          : props.id === "takos"
            ? "/apps/takos.png"
            : "/apps/yurucommu.svg"
      }
      alt=""
      width="128"
      height="128"
    />
  );
}

function DashboardShot(props: {
  capture: (typeof DASHBOARD_CAPTURES)[keyof typeof DASHBOARD_CAPTURES];
  alt: string;
  class?: string;
  priority?: boolean;
}) {
  return (
    <div class={"dashboard-shot " + (props.class ?? "")}>
      <picture>
        <source
          media="(max-width: 640px) and (prefers-color-scheme: dark)"
          srcset={props.capture.mobile.src}
          width={props.capture.mobile.width}
          height={props.capture.mobile.height}
        />
        <source
          media="(max-width: 640px)"
          srcset={props.capture.mobileLight.src}
          width={props.capture.mobileLight.width}
          height={props.capture.mobileLight.height}
        />
        <source
          media="(prefers-color-scheme: dark)"
          srcset={props.capture.desktop.src}
          width={props.capture.desktop.width}
          height={props.capture.desktop.height}
        />
        <img
          src={props.capture.desktopLight.src}
          width={props.capture.desktopLight.width}
          height={props.capture.desktopLight.height}
          alt={props.alt}
          loading={props.priority ? "eager" : "lazy"}
        />
      </picture>
    </div>
  );
}

/** What each app's demo screen shows, for its alt text. */
const APP_SCREEN_ALT: Record<FeaturedApp["id"], string> = {
  "edge-starter":
    "Edge Counter の追加画面。Git リポジトリとバージョンを確認して自分の接続先へ追加する構成確認画面",
  takos:
    "Takos の会話画面。作業ノートと Office の更新から今週の進捗をまとめるよう頼まれ、2 件のツールを実行して結果をまとめている",
  yurucommu: "Yurucommu のホーム。ストーリーの下に、コミュニティの投稿が並んでいる",
  office: "Takos Office の文書エディター。「今週の進捗メモ」という文書を開いている",
};

function AppShelfItem(props: { app: FeaturedApp }) {
  const source = new URL(props.app.install).searchParams;
  const repo = source.get("git")!.replace(/\.git$/, "");
  const ref = source.get("ref")!;
  const cloudflare = props.app.hostedReady ? props.app.cloudflareModule : undefined;
  const [interactive, setInteractive] = createSignal(false);
  onMount(() => setInteractive(true));
  const [ownCloud, setOwnCloud] = createSignal(Boolean(cloudflare));
  const path = () => (ownCloud() && cloudflare) || source.get("path")!;
  const installUrl = () => {
    const url = new URL(props.app.install);
    url.searchParams.set("path", path());
    return url.toString();
  };
  const moduleUrl = () => repo + "/tree/" + encodeURIComponent(ref) + (path() === "." ? "" : "/" + path());
  const repoName = new URL(repo).pathname.slice(1);
  const refLabel = /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref;
  const capture = CAPTURES[props.app.id];
  const darkCapture = "dark" in capture ? capture.dark : undefined;

  return (
    <article class="app-item" id={"app-" + props.app.id}>
      <div class="app-head">
        <div class="app-icon">
          <AppIcon id={props.app.id} />
        </div>
        <h3>{props.app.name}</h3>
      </div>

      <figure class="app-screen">
        <picture>
          {darkCapture && (
            <source
              media="(max-width: 640px) and (prefers-color-scheme: dark)"
              srcset={darkCapture.mobile.src}
              width={darkCapture.mobile.width}
              height={darkCapture.mobile.height}
            />
          )}
          <source
            media="(max-width: 640px)"
            srcset={capture.mobile.src}
            width={capture.mobile.width}
            height={capture.mobile.height}
          />
          {darkCapture && (
            <source
              media="(prefers-color-scheme: dark)"
              srcset={darkCapture.desktop.src}
              width={darkCapture.desktop.width}
              height={darkCapture.desktop.height}
            />
          )}
          <img
            src={capture.desktop.src}
            width={capture.desktop.width}
            height={capture.desktop.height}
            alt={APP_SCREEN_ALT[props.app.id]}
            loading="lazy"
          />
        </picture>
      </figure>

      <p class="app-summary">
        {props.app.summary}
        {props.app.use}
      </p>
      {cloudflare && (
        <fieldset class="destination-choice" disabled={!interactive()}>
          <legend>公開先を選ぶ</legend>
          <div>
            <label>
              <input type="radio" name={props.app.id + "-target"} checked={ownCloud()} onChange={() => setOwnCloud(true)} />
              自分の Cloudflare
            </label>
            <label>
              <input type="radio" name={props.app.id + "-target"} checked={!ownCloud()} onChange={() => setOwnCloud(false)} />
              対応ホストを選ぶ
            </label>
          </div>
          <p class="app-prerequisite" aria-live="polite">
            {ownCloud()
              ? "次の画面で自分の Cloudflare アカウントを接続します。アプリの稼働料は Cloudflare から請求されます。"
              : "次の画面で Takoform 対応ホストの URL と接続方法を確認します。稼働料は接続先との契約で決まります。公式の Takoserver は提供準備中です。"}
          </p>
          {!ownCloud() && <p class="app-prerequisite">{props.app.prerequisite}</p>}
        </fieldset>
      )}
      <p class="app-prerequisite">
        {cloudflare ? (
          <>
            Takosumi の管理は無料です。公開先にかかわらず、公式 Runner を使うには Takoserver の契約が必要です。{" "}
            <a class="destination-fees" href="#pricing">料金と月間上限を見る</a>
          </>
        ) : props.app.prerequisite}
      </p>

      <div class="app-foot">
        {props.app.hostedReady ? (
          <a
            class="button button-primary app-install-btn"
            href={installUrl()}
            aria-label={props.app.name + (cloudflare ? (ownCloud() ? " を自分の Cloudflare で追加" : " を対応ホストで追加") : " の追加画面を開く")}
          >
            {cloudflare ? (ownCloud() ? "Cloudflare で追加" : "対応ホストで追加") : "追加画面を開く"} <Arrow />
          </a>
        ) : (
          <a
            class="button button-secondary app-install-btn"
            href={moduleUrl()}
            aria-label={props.app.name + " のセルフホスト構成を見る"}
          >
            セルフホスト構成を見る <Arrow />
          </a>
        )}
        <div class="app-links">
          <a href={moduleUrl()}>公開元（{repoName}@{refLabel}） <Arrow /></a>
          <a href={props.app.site}>サイト <Arrow /></a>
        </div>
      </div>
    </article>
  );
}

export default function Home() {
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
            <a class="nav-apps" href="#apps">
              アプリ
            </a>
            <a href="/docs/">ドキュメント</a>
            <a class="nav-login" href="https://app.takosumi.com/">
              サインイン <Arrow />
            </a>
          </nav>
        </header>
      </div>

      <main id="main" tabIndex={-1}>
        <section class="hero site-width" aria-labelledby="site-title">
          <div class="hero-copy">
            <h1 id="site-title">
              Git公開のOSSを、
              <br />
              アプリ感覚で自分のクラウドへ。
            </h1>
            <p class="hero-description">
              Takosumi はカード不要で無料です。公開リポジトリの OpenTofu 定義から、{" "}
              <span class="nowrap">作成・変更・削除</span>{" "}
              されるリソース数を確かめて自分のアカウントへ追加できます。
            </p>
            <div class="hero-actions">
              <a class="button button-primary" href="#apps">
                アプリを選ぶ <span aria-hidden="true">↓</span>
              </a>
              <a class="button button-secondary" href="https://app.takosumi.com/new">
                Git URL から追加 <Arrow />
              </a>
            </div>
          </div>

          <figure class="hero-product">
            <DashboardShot
              capture={DASHBOARD_CAPTURES.home}
              alt="Takosumi のホーム画面。ワークスペースに Takos、Takos Office、Yurucommu のアプリと追加操作が並ぶ"
              class="launcher-shot"
              priority
            />
            <figcaption class="shot-caption">
              Takosumi ダッシュボードのホーム（公開用デモデータ）
            </figcaption>
          </figure>
        </section>

        <section id="apps" class="section-block site-width" aria-labelledby="apps-title">
          <div class="section-heading">
            <div class="section-heading-copy">
              <h2 id="apps-title">公開リポジトリから選ぶ</h2>
              <p>
                Edge Counter と Yurucommu は Takoform v1 に対応しています。公式 Hosted
                で利用できるアプリと条件はサービス開始前に案内します。セルフホストでは、ほかの OpenTofu
                定義も Git URL から追加できます。
              </p>
            </div>
            <a class="text-link" href="https://store.takosumi.com/">
              ストアでアプリを見る <Arrow />
            </a>
          </div>

          <div class="app-shelf">
            <For each={FEATURED_APPS}>{(app) => <AppShelfItem app={app} />}</For>
          </div>

          <p class="section-note">アプリの画面は公開用のデモデータです。</p>
        </section>

        <section id="flow" class="section-block section-block-surface" aria-labelledby="flow-title">
          <div class="site-width">
            <div class="section-heading">
              <div class="section-heading-copy">
                <h2 id="flow-title">導入と更新の流れ</h2>
                <p>
                  使う commit を固定し、クラウドへ変更を加える前に必ずリソース数を確認します。
                </p>
              </div>
            </div>

            <div class="proof-stack">
              <div class="proof-row">
                <div class="proof-copy">
                  <h3>
                    <span class="nowrap">作成・変更・削除</span>を追加前に数で見る
                  </h3>
                  <p>
                    削除や作り直しを含む変更は承認するまで進みません。クラウドの認証情報は書き込み専用で保管し、確認とデプロイの実行中だけ処理へ渡します。
                  </p>
                </div>
                <figure class="proof-figure">
                  <DashboardShot
                    capture={DASHBOARD_CAPTURES.review}
                    alt="Takos を追加する前の確認画面。構成 deploy/opentofu/cloudflare、必要な接続 Cloudflare の下に、作成 13、変更 0、削除 0 と「追加する」ボタンが並ぶ"
                    class="install-shot"
                  />
                  <figcaption class="shot-caption">
                    Takos 追加前の確認画面（公開用デモデータ。件数は v0.12.7 の Cloudflare 構成から算出）
                  </figcaption>
                </figure>
              </div>

              <div class="proof-row">
                <div class="proof-copy">
                  <h3>更新も巻き戻しも履歴を残す</h3>
                  <p>
                    誰がどの commit を適用したかを記録します。新しい版への更新や前の版へ戻す操作も、変更内容を確認してから実行します。
                  </p>
                </div>
                <figure class="proof-figure">
                  <DashboardShot
                    capture={DASHBOARD_CAPTURES.updates}
                    alt="Takos の「更新」タブ。追跡するバージョン v0.12.7 と更新履歴が並び、第2版には「この状態に戻す」ボタンがある"
                    class="updates-shot"
                  />
                  <figcaption class="shot-caption">
                    ワークロード画面の「更新」タブ（公開用デモデータ）
                  </figcaption>
                </figure>
              </div>
            </div>
          </div>
        </section>

        <Pricing />

        <section id="start" class="section-block site-width" aria-labelledby="start-title">
          <div class="section-heading">
            <div class="section-heading-copy">
              <h2 id="start-title">はじめる</h2>
            </div>
          </div>

          <div class="start-grid">
            <div class="start-column">
              <h3>自分で動かす</h3>
              <p>
                手元や自分のサーバーで動かせます。クイックスタートならクラウドの認証情報なしで試せます（Linux・Docker・Bun・sudo が必要）。
              </p>
              <div class="start-actions">
                <a class="button button-primary" href="/docs/getting-started/quickstart">
                  クイックスタート <Arrow />
                </a>
                <a class="text-link" href="/docs/concepts/self-host">
                  セルフホストについて <Arrow />
                </a>
              </div>
            </div>

            <div class="start-column">
              <h3>公式サービス</h3>
              <p>
                提供準備中です。Takosumi でのアプリ管理は無料です。公式 Runner や公式の公開先を使う場合は Takoserver を契約します。
              </p>
              <div class="start-actions">
                <a class="button button-secondary" href="#pricing">
                  料金の考え方を見る <Arrow />
                </a>
                <a class="text-link" href="https://app.takosumi.com/docs/">
                  ドキュメント <Arrow />
                </a>
              </div>
            </div>
          </div>
          <div class="release-matrix" aria-label="対応版と導入先の目安">
            <h3 class="release-matrix-title">対応版と導入先の目安</h3>
            <dl class="release-matrix-list">
              <div>
                <dt>Takosumi</dt>
                <dd>
                  OSS 現行{" "}
                  <a href="https://github.com/takos-inc/takosumi/releases">v2.0.0</a>（
                  <a href="/docs/">OSS ドキュメント</a>）／ 公式ホスティングは提供準備中 ／
                  アプリ一覧 <a href="https://store.takosumi.com/">store.takosumi.com</a>
                </dd>
              </div>
              <div>
                <dt>Takoform / Takoserver</dt>
                <dd>
                  <a href="https://takoserver.com/">Takoserver</a>（<code>takoform.com/v1</code>）・
                  <a href="https://takoform.com/">Takoform v1 仕様</a>・
                  OpenTofu / Terraform Provider <code>takos-inc/edge</code>{" "}
                  <code>1.0.1</code>・<code>takos-inc/takoform</code>{" "}
                  <code>1.0.1</code>
                </dd>
              </div>
            </dl>
          </div>
        </section>
      </main>

      <AdringWidget />

      <div class="site-footer-bar">
        <footer class="site-footer site-width">
          <div class="footer-brand">
            <img src="/tako.png" alt="" width="22" height="22" />
            <span>Takosumi</span>
            <small>© Takosumi contributors</small>
          </div>
          <nav aria-label="フッター">
            <a href="/docs/">ドキュメント</a>
            <a href="https://store.takosumi.com/">
              ストア <Arrow />
            </a>
            <a href="#pricing">料金</a>
            <a href="https://takoserver.com/">
              Takoserver <Arrow />
            </a>
            <a href="https://takoform.com/">
              Takoform <Arrow />
            </a>
            <a href="/privacy">プライバシーポリシー</a>
            <a href="/terms">利用規約</a>
            <a href="https://github.com/takos-inc/takosumi">
              GitHub <Arrow />
            </a>
          </nav>
        </footer>
      </div>
    </div>
  );
}
