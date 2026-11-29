# マーケット掲載申請の下書き（Zerdy モバイルオーダー）

L Harness Plugin Market の掲載申請フォーム（GitHub の Issue フォーム「プラグイン掲載申請」）に貼る文の下書きです。

- フォーム：https://github.com/Shudesu/line-harness-oss/issues/new?template=plugin-submission.yml
- **申請は公開の Issue になります。** API キー、顧客の情報、店舗の LINE アカウント ID、Worker の URL は書かないでください。
- 送るのは、次の3つがそろってからです。
  - リポジトリを公開する
  - `compatibility.md` の未記入の欄を埋める
  - オーナーが確かめる
- 送るのは外に出る操作です。

---

## プラグイン名・バージョン

Zerdy（ゼルディ）モバイルオーダー `line-harness-plugin-line-mobile-order` 0.1.0

## 解決する課題・できること

小さな飲食店が、LINE の公式アカウントだけでモバイルオーダーを始められるようにします。専用アプリや注文端末は要りません。

- お客さま：テーブルの QR を LINE で読んで注文（追加注文、同じテーブルの伝票）。テイクアウトは、受け取り時間を選んで事前に注文
- お店：スタッフ画面でキッチン・ホール・会計。ハンディ注文・電話注文、売り切れと受付停止
- オーナー：メニュー（写真・オプション・販売時間帯）、テーブルと QR の印刷、売上・日計、会計ソフト向けの CSV、操作ログ
- お客さまへの LINE 通知（できあがりなど）は、L Harness 経由で送ります。種類ごとにオン・オフでき、文面も編集できます
- 任意：LINE 会員カードへのポイント連携
- 任意：Claude API による「話して注文」「声で指示」（試験機能）

## ソースコードURL・ライセンス

https://github.com/funwave392-sys/line-harness-plugin-line-mobile-order ／MIT License

## 導入・停止手順のURL

https://github.com/funwave392-sys/line-harness-plugin-line-mobile-order/blob/main/docs/plugin/install-and-stop.md

## 動作確認した本体・SDK・実行環境のバージョン

- L Harness 本体 v0.24.3
- `@line-harness/sdk` 0.24.0
- Cloudflare Workers ＋ D1（`compatibility_date` 2026-09-07）、wrangler 4.165.0、Node.js 22 以上
- テスト：型チェックと自動テスト 67件（金額のサーバー計算、冪等キー、権限、QR の改ざん、確認モードなど）。実機では、LINE からの注文13件、会計・返金・取り消し、確認モードと実際の LINE 通知、会員カードのポイントの付与と取り消しを確認
- 既知の制限：
  - オンライン決済なし、数の在庫管理なし
  - 定期処理がないときの再送は、スタッフ画面の読み直しのついで
  - 1 Worker で1店舗

くわしくは `docs/plugin/compatibility.md` を見てください。

## 使用するAPI・データ・外部送信先

- **L Harness 本体 API**（API キー `LINE_HARNESS_API_KEY`）
  - `GET /api/friends`：注文した人を友だちと突き合わせる。読むだけ
  - `POST /api/friends/:id/messages`：お客さまへの通知を送る
  - タグ・シナリオ・リッチメニューは作らず、変えません。本体の D1 にも手を入れません
- **LINE ログインの ID トークン検証 API**（`api.line.me/oauth2/v2.1/verify`）
  - LIFF のログインを、サーバーで確かめるためだけに使います。メッセージは送りません
- **LINE 会員カード**（任意。`MEMBER_CARD_API_URL`・`MEMBER_CARD_API_SECRET`、HMAC 署名）
  - 会計でポイントを付け、返金で取り消します
- **Claude API**（任意。`ANTHROPIC_API_KEY`）
  - 話した文と、メニューの名前・ID を送って、注文の候補や指示に置き換えます
  - 使う回数に上限があります
- **そのほかの秘密の値**：`QR_SIGNING_SECRET`、`SESSION_SECRET`
  - どの値も `wrangler secret` に置き、リポジトリには入れません
- **プラグインの D1 に保存するもの**
  - メニュー・写真、伝票と注文
  - お客さまの LINE ユーザーID・表示名
  - スタッフ（PBKDF2 でハッシュ化したパスワード）
  - 操作ログ、送信の記録
- **通知の重複防止**
  - 冪等キー（`mo-msg-{注文ID}-{できごと}`）で、1回だけ送ります
  - 送信待ちの表（outbox）で、間をあけて計6回まで再送します
  - 確認モード（`DRY_RUN`）では、送らずに記録だけします
- **停止後に残るデータ**
  - プラグインの D1（消すまで）
  - L Harness の送信履歴
  - 会員カードのポイント履歴
  - 消し方は導入・停止手順に書いています

## 作者名・サポート窓口URL

Funwave International Co., Ltd.／https://github.com/funwave392-sys/line-harness-plugin-line-mobile-order （個別のサポートはしていません。MIT License のとおり現状のままの提供で、使うかどうかは利用者の判断と責任です。不具合の報告は Issues に書けますが、返事や直す時期は約束しません）
