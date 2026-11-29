# 導入と停止の手順（Zerdy モバイルオーダー）

L Harness のプラグインとして、お店ごとの Cloudflare アカウントに入れて使います。L Harness 本体のファイルやデータベース（D1）には手を入れません。

外に出る操作（デプロイ、秘密の値の登録、削除）は、1つずつ確かめながら進めてください。秘密の値はオーナー本人が入力します。

## 用意するもの

- 動いている L Harness 本体と、その API キー（このプラグイン専用に発行するのがおすすめ）
- お店の Cloudflare アカウント
- LINE Developers の LINE ログインチャネル（LIFF アプリを作る）
- Node.js 22 以上、Git
- 任意：
  - LINE 会員カード（ポイント連携）
  - Claude API のキー（「話して注文」「声で指示」を使うときだけ）

## 導入

くわしいコマンドは [README の「本番に出す」](../../README.md#本番に出すcloudflare) にあります。流れは次のとおりです。

1. リポジトリを取得する：`npm install` → `wrangler.example.jsonc` を `wrangler.jsonc` にコピーする
2. プラグイン専用の D1 を作り、`database_id` を `wrangler.jsonc` に入れる → `npm run db:migrate:remote`
3. 秘密の値を `wrangler secret put` で入れる：
   - `QR_SIGNING_SECRET`
   - `SESSION_SECRET`
   - `LINE_HARNESS_API_KEY`
   - 会員カードを使うなら `MEMBER_CARD_API_SECRET`
   - 声の機能を使うなら `ANTHROPIC_API_KEY`
4. LIFF アプリを作り、`LIFF_ID` と `LINE_LOGIN_CHANNEL_ID` を入れる
5. `LINE_HARNESS_API_URL` と `LINE_ACCOUNT_ID` を入れる
   - `LINE_HARNESS_API_URL` には、本体 API のオリジンを入れます（`/console` は付けない）
6. `DRY_RUN` は `"true"`、`triggers.crons` は `[]` のまま `npm run deploy`
7. `npm run create-owner -- --remote` でオーナーを作る（パスワードは本人が入力）
8. 管理画面で、最初の設定・メニュー・テーブルを作り、QR を印刷する
9. 試しに注文して、管理画面の「連携の状態」で、送るはずだった LINE 通知の内容を確かめる
10. まずテスト用の LINE アカウントで `DRY_RUN` を `"false"` にして再デプロイし、実際に届くことを確かめる
11. 本番のアカウントでは `DRY_RUN` を `"true"` から始め、同じ順で切り替える
12. 必要なら定期処理を有効にする
    - `triggers.crons` を `["*/5 * * * *"]` にすると、送信待ちを5分ごとに再送します。
    - 定期処理がなくても動きます。再送は、スタッフ画面を読み直したついでに行います。
    - Cloudflare の無料プランでは、cron はアカウント全体で5つまでです。
13. テイクアウトの入口 `https://liff.line.me/{LIFF_ID}?mode=takeout` を、L Harness のリッチメニューに置く

## 停止

### 一時的に止める（データは残す）

1. スタッフ画面の「受付の一時停止」で、新しい注文を止める
2. LINE 通知も止めるときは、`DRY_RUN` を `"true"` にし、`triggers.crons` を `[]` にして再デプロイする
   - 送信待ちの通知は、送らずに記録だけになります

再開するときは、逆の順に戻します。

### 完全にやめる

1. 受付を一時停止し、L Harness のリッチメニューからテイクアウトの入口を外す。テーブルの QR を片付ける
2. 必要なら、管理画面の「売上・伝票」から CSV を書き出して保存する
3. Worker を消す：`npx wrangler delete line-harness-plugin-line-mobile-order`
   - 画面と API が止まり、Worker の秘密の値も一緒に消えます。
4. L Harness で、このプラグイン用に発行した API キーを無効にする
5. LINE Developers で LIFF アプリを消す
6. 会員カードを使っていたなら、会員カードの側で店舗の連携用の秘密の値を無効にする
7. プラグインの D1 を消すかどうか決める：`npx wrangler d1 delete line-mobile-order`
   - 元に戻せません。
   - お客さまの LINE ユーザーID と表示名が入っているので、残す理由がなければ消してください。

### やめたあとに残るもの

| 残る場所 | 残るもの | 消し方 |
| --- | --- | --- |
| プラグインの D1（消すまで） | メニュー・写真、伝票と注文、お客さま（LINE ユーザーID・表示名）、スタッフ、操作ログ、送信の記録、Claude 連携のトークン（ハッシュ） | 手順 7 |
| L Harness 本体 | このプラグインが送った LINE メッセージの記録（L Harness の送信履歴） | L Harness の側で扱う |
| 会員カード | 付けたポイントと、その履歴 | 会員カードの側で扱う |
| LINE | お客さまのトーク画面に届いた通知 | 消せない |
| 印刷物 | テーブルの QR | Worker を消すと、読んでも開けなくなる |

L Harness の友だち情報は、このプラグインは読むだけです。タグ・シナリオ・リッチメニューを自動で作ったり変えたりはしないので、やめたあとに L Harness の設定は残りません（リッチメニューに手で置いたリンクは、手で外してください）。
