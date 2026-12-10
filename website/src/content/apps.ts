export interface FeaturedApp {
  readonly id: "edge-starter" | "yurucommu" | "takos" | "office";
  readonly name: string;
  readonly category: string;
  readonly summary: string;
  readonly use: string;
  readonly prerequisite: string;
  readonly site: string;
  readonly install: string;
  /** True when the pinned module runs on the app.takosumi.com free-tier launch (takos-inc/edge + takoform). */
  readonly hostedReady: boolean;
}

function installLink(git: string, ref: string, path: string, name: string): string {
  const url = new URL("https://app.takosumi.com/install");
  url.searchParams.set("git", git);
  url.searchParams.set("ref", ref);
  url.searchParams.set("path", path);
  url.searchParams.set("name", name);
  return url.toString();
}

/** Fixed, published revisions with module paths checked in their owning repositories. */
export const FEATURED_APPS: readonly FeaturedApp[] = [
  {
    id: "edge-starter",
    name: "Edge Counter",
    category: "Starter",
    summary: "エッジで動く最小スターターアプリ。",
    use: "数分で自分のクラウドへ追加し、構成確認から動作までを試す。",
    prerequisite:
      "Takoform v1（takos-inc/edge 1.0.1）に対応。app.takosumi.com と Takoserver 個人組織の毎月 $1.50 無料クレジット（カード不要）ですぐ試せます。",
    site: "https://store.takosumi.com/",
    install: installLink("https://github.com/takos-inc/takosumi-store.git", "v0.1.15", "examples/edge-starter", "Edge Counter"),
    hostedReady: true,
  },
  {
    id: "yurucommu",
    name: "Yurucommu",
    category: "Social",
    summary: "自分の場所からつながる、連合 SNS。",
    use: "投稿や会話を、自分のコミュニティで楽しむ。",
    prerequisite:
      "Takoform v1（takos-inc/edge 1.0.1・takos-inc/takoform 1.0.1）に対応。app.takosumi.com と Takoserver 個人組織の毎月 $1.50 無料クレジット（カード不要）ですぐ試せます。",
    site: "https://yurucommu.com/",
    install: installLink("https://github.com/takos-inc/yurucommu.git", "v2.5.4", "deploy/takoform-edge-v1", "Yurucommu"),
    hostedReady: true,
  },
  {
    id: "takos",
    name: "Takos",
    category: "AI workspace",
    summary: "自分の道具を持ち込める、AI の作業場所。",
    use: "会話から道具を呼び出し、作業を続ける。",
    prerequisite:
      "セルフホスト Takosumi と Cloudflare 接続が必要です（app.takosumi.com 無料枠ローンチでは Takoform v1 対応準備中）。",
    site: "https://takos.jp/",
    install: installLink("https://github.com/takos-inc/takos.git", "v0.12.7", "deploy/opentofu/cloudflare", "takos"),
    hostedReady: false,
  },
  {
    id: "office",
    name: "Takos Office",
    category: "Productivity",
    summary: "文書・スライド・表計算をひとつに。",
    use: "ファイルを作り、編集し、手元の仕事を進める。",
    prerequisite:
      "セルフホスト Takosumi と Cloudflare 接続が必要です（app.takosumi.com 無料枠ローンチでは Takoform v1 対応準備中）。",
    site: "https://github.com/takos-inc/takos-office",
    install: installLink("https://github.com/takos-inc/takos-office.git", "v0.3.1", ".", "Takos Office"),
    hostedReady: false,
  },
];
