export interface FeaturedApp {
  readonly id: "takos" | "yurucommu" | "office";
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
    id: "yurucommu",
    name: "Yurucommu",
    category: "Social",
    summary: "自分の場所からつながる、連合 SNS。",
    use: "投稿や会話を、自分のコミュニティで楽しむ。",
    prerequisite:
      "Takoform v1（takos-inc/edge 1.0.0・takos-inc/takoform 1.0.0）に対応。app.takosumi.com と Takoserver 個人組織の毎月 $1.50 無料クレジット（カード不要）ですぐ試せます。",
    site: "https://yurucommu.com/",
    install: installLink("https://github.com/takos-inc/yurucommu.git", "ec07c241435491417064dda2f6a3321a38c1ec10", "deploy/takoform-edge-v1", "Yurucommu"),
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
    site: "https://office.takos.jp/",
    install: installLink("https://github.com/takos-inc/takos-office.git", "v0.3.1", ".", "Takos Office"),
    hostedReady: false,
  },
];
