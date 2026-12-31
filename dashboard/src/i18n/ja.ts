import { jaAccount } from "./account/ja.ts";
import { jaAppManage } from "./app-manage/ja.ts";
import { jaAppOverview } from "./app-overview/ja.ts";
import { jaAppPhone } from "./app-phone/ja.ts";
import { jaCommercialBilling } from "./commercial-billing/ja.ts";
import { jaConnectionUsage } from "./connection-usage/ja.ts";
import { jaConnections } from "./connections/ja.ts";
import { jaErrorCopy } from "./error-copy/ja.ts";
import { jaHome } from "./home/ja.ts";
import { jaInstall } from "./install/ja.ts";
import { jaNotifications } from "./notifications/ja.ts";
import { jaPublic } from "./public/ja.ts";
import { jaRunErrors } from "./run-errors/ja.ts";
import { jaRunReview } from "./run-review/ja.ts";
import { jaRuns } from "./runs/ja.ts";
import { jaUsage } from "./usage/ja.ts";

/**
 * Japanese master dictionary. This file owns the key set: `en.ts` is
 * type-checked against `keyof typeof ja`, so adding/removing a key here forces
 * the English side to follow. Keys are namespaced `area.item`; `{param}`
 * placeholders are interpolated by `t()`.
 *
 * Vocabulary contract (TASK-0115; do not reintroduce サービス / ワークロード /
 * デプロイ / 公開 / 反映 — 「公開リポジトリ」は普通の日本語なのでよい):
 *   Noun: Git で定義され、ストアに並び、インストールされる単位はアプリ
 *   (Capsule)。起動できる Interface は画面、クラウド上の実体はリソース、
 *   資格情報は接続。所有はアプリ単位で、接続と支払いは個人に属します。
 *   Verb: インストール (意図) → 内容を確認 (plan) → 許可してインストール
 *   (apply) → インストール済み。以後は 更新 / 設定を変更 / アンインストール。
 *   すべての面 (ナビ・ホーム・ストア・アプリ・接続・アカウント・通知) が
 *   この語彙を使う。所有はアプリごとに管理する。API の互換 handle は名前の代わりに
 *   出さない。
 */
export const ja = {
  ...jaPublic,
  ...jaHome,
  ...jaAccount,
  ...jaUsage,
  ...jaCommercialBilling,
  ...jaConnectionUsage,
  ...jaNotifications,
  ...jaConnections,
  ...jaRunErrors,
  ...jaErrorCopy,
  ...jaRuns,
  ...jaRunReview,
  ...jaAppOverview,
  ...jaAppManage,
  ...jaAppPhone,
  ...jaInstall,
} as const;
