# Takosumi Hosted pricing

`app.takosumi.com`（Takosumi Hosted）は**無料枠ローンチ**として提供しています。
クレジットカードの登録は不要で、`app.takosumi.com` の無料 Run クォータと、
Takoserver（`takoform.com/v1`）個人組織の毎月 `$1.50` 無料クレジットを組み合わせて
利用できます。

> **提供状態:** 現在は無料枠（Free）のみ提供中です。有料プラン、追加残高（top-up）、
> 従量課金（on-demand）は後日提供予定であり、ローンチ時点ではクレジットカード等の
> 決済情報を登録する必要はありません。上限到達時は実行が停止され、意図せず有料プランへ
> 切り替わることはありません。

## Launch availability（無料枠）

| プラン | 月額料金 | 利用枠・上限 | カード | 提供状態 |
| --- | ---: | --- | --- | --- |
| Free | `$0` | `app.takosumi.com` 無料 Run クォータ ＋ Takoserver 個人組織 `$1.50/月` 無料クレジット | 不要 | 提供中 |
| 有料プラン | 後日案内 | 拡張クォータ・有料残高・top-up | 必要（開始後） | 後日提供予定 |

- `app.takosumi.com` の無料枠クォータ（1アカウントあたり）は以下の通りです。現在の使用状況はダッシュボードの **アカウント → 料金と利用量**（および **アカウント → プロフィール**）で確認できます。

| 項目 | 無料枠上限 |
| --- | ---: |
| 同時実行 Run 数 | `1` |
| 直近 24 時間の Run 数 | `30` |
| 直近 30 日間の Run 数 | `200` |
| 1 回の Run 最大実行時間 | `10 分` |
| インストール済みアプリ数 | `5` |
| ソース（リポジトリ）数 | `10` |
| プロバイダー接続数 | `5` |

- Takoserver（`takoform.com/v1`）は個人組織に毎月 `$1.50` 相当の期限付き無料クレジットを付与します（翌月 UTC 1 日 00:00 に失効・リセット）。対応 OpenTofu / Terraform Provider は `takos-inc/edge` `1.0.1` および `takos-inc/takoform` `1.0.1` です。

## Account, Workspace and balance

`app.takosumi.com` のアカウントでサインインし、Takoserver 等の Takoform v1 Host へは
ダッシュボードの Direct Login からカード不要で接続できます。チームや環境を分ける
Workspace や将来の有料プラン連携は、同一のアカウント・Organization モデルで段階的に
提供します。メールアドレスの一致だけで他の Workspace の権限を得ることはありません。

## Usage prices（将来の有料プラン・従量課金方針）

将来の有料プランおよび従量課金では、Cloudflare-backed の利用料金は Takoserver が供給する
versioned price revision の Cloudflare 従量単価の **3 倍**とする方針です。公開原価が
変わっても、ブラウザがその場で料金を再計算することはありません。

供給側の料金定義は
[Takoserver shared hosted pricing](https://github.com/takos-inc/takoserver/blob/main/config/shared-hosted-pricing.json)
が所有します。Takosumi Hosted はこの料金とプランの snapshot を表示し、別の価格表や
商用 ledger を作りません。価格のない meter や未提供の有料プランを、このページから
有効とは扱いません。

### Container launch rates

Container は実行経路が変わっても同じ単価とし、Cloudflare Containers の原価を基準に
します。以下は採用済みの追加 meter で、価格 revision の公開と有効化を待っています。

| Meter | 課金単位 | ローンチ単価 |
| --- | --- | ---: |
| CPU | vCPU-second | `$0.000060` |
| Memory | GiB-second | `$0.0000075` |
| Egress | GB | `$0.075` |
| Image storage | GB-month | `$0.045` |

CPU と memory は [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/)
の従量単価を基準にします。egress は全地域で共通とし、基準原価 `$0.025 / GB` の 3 倍（`$0.075 / GB`）です。image storage は
[R2 Standard storage pricing](https://developers.cloudflare.com/r2/pricing/) の
`$0.015 / GB-month` を基準にします。disk は今回の追加 meter に含めません。
Container を通る Worker などの利用は、対応する有効な meter が別途適用されます。

## Usage display and spending limits

利用枠の消費率を percent で表示し、80% と 95% で警告します。
`onLimit` の初期値は `stop` で、利用枠や残高を超える消費を止めます。
自動的に有料プランへ変更したり、後払いへ切り替えたりしません。

| `onLimit` | 方針 |
| --- | --- |
| `stop` | 初期値。上限に達したら対象の消費を停止 |
| `prepaid` | 明示的に選択した場合だけ、購入済みの残高を利用 |
| `postpaid` | 対応・適格性を確認してから明示的に選択する後払い |
| `on-demand` | 支払い方法と条件を確認してから明示的に選択する従量利用 |

選択肢は認証済みの契約で有効なものだけを表示します。供給側の現行料金定義では
`postpaid` は未対応であり、今すぐ選択できる機能ではありません。上限到達を理由に
既存 Resource を自動削除せず、削除は作成に使った provider graph から行います。

## Preview and invoice contract

実行前の Preview で、適用する価格 revision、meter、単価、税区分、見積り、有効期限を
確認します。Apply は確認した exact quote を使います。料金がない meter、未発効の
catalog、未設定の billing manager、期限切れの quote は backend 実行前に停止します。
利用量、reservation、返金・credit、請求書の明細は、請求期間の確定前に照合します。

## Amount precision and tax

共通 ledger は整数の micro-USD（`$1 = 1,000,000 micro-USD`）で金額を保持します。
たとえば Container memory は `1,000 GiB-second` あたり `7,500 micro-USD` です。
小数の利用 event ごとに cent へ切り上げず、集計した請求額を支払い時に一度だけ
cent へ切り上げます。税額と支払い総額は Checkout と請求書で確認してください。

## App addresses

Takoserver 上にデプロイした Hosted アプリには、Takoserver が管理する HTTPS エンドポイントが割り当てられ、
Run の Output およびアプリの「開く」ボタンから確認できます。
Hosted 環境の CustomDomain は無料枠ローンチ後の提供予定です。セルフホストで使う
CustomDomain の選択肢は維持します。

## Bring your own provider

自分の Provider Connection で利用する外部 provider は、その provider の契約で
直接請求されます。上記の Hosted 利用枠や 3 倍ルールを外部 provider の請求へ
重ねて適用しません。セルフホストの Takosumi ソフトウェアに利用料はありません。
実行環境と外部 provider の費用は、それぞれの供給元へ支払います。
