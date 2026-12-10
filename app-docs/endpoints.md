# データエンドポイント

Takosumi hosted service は既存の service instance に標準 protocol で接続する data endpoint を提供
できます。endpoint は object の lifecycle API ではありません。作成、更新、削除は Git
repository の OpenTofu provider graph で行います。

## エンドポイントの確認

endpoint URL、audience、必要な permission は Run の Output または authorized Interface
から取得します。base URL や tenant hostname を推測しないでください。

認証済み Takosumi catalog は現在利用できる protocol family を返します。この catalog endpoint は
hosted service owner が定義する外部 surface です。Takosumi OSS platform worker は廃止済みの
`/v1/cloud/catalog` を mount せず、`/api/v1/cloud/catalog` という互換 alias も提供しません。
実際の URL は hosted service owner の契約または authorized Interface から取得してください。

通常の Takosumi API key、S3 access key、runtime Interface credential は別の authority です。
相互に使い回しません。

## 無料枠ローンチ時の提供範囲

`app.takosumi.com` の無料枠ローンチ時点では、管理 API（コントロールプレーン）と OIDC Accounts を提供しています。S3 互換オブジェクトゲートウェイおよび OpenAI 互換 AI ゲートウェイはマウントしていません。

将来、ホスト側がデータプレーンエンドポイントを提供する場合でも、それらは既存インスタンスのデータを扱うための経路であり、バケットやモデル等の作成・削除 API にはなりません。リソースのライフサイクルは常に Git リポジトリの OpenTofu provider graph が所有し、エンドポイント URL と権限は Run の Output または authorized Interface から取得します。

## Takosumi API キー

ダッシュボードの **アカウント** → **CLI・APIから使う** で Takosumi API キーを作成し、表示された secret を一度だけ保存します。
automation では最小 scope と一つの Workspace を選びます。secret は repository、OpenTofu
state、Output、Interface document に書きません。

data endpoint 固有の credential は、対応する service の Interface / credential flow から
取得します。Takosumi API key を data-plane credential へ変換しません。

## 課金とエラー時の挙動

有料 request は backend call 前に Workspace、permission、availability、credit、quota を確認
します。未構成、権限不足、残高不足は fail closed し、別 service へ自動 fallback しません。

retryable error でも、同じ logical request を重複課金・重複 mutation しない fence が必要です。
backend outcome が不明な場合は成功を返さず、同じ request identity で recovery します。

問題が続く場合は response の request ID を [Support](./support.md) へ添えてください。secret、
access key、Authorization header は送らないでください。
