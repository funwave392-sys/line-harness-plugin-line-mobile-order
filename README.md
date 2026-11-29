# Zerdy（ゼルディ）— LINEモバイルオーダー（L Harness プラグイン）

飲食店向けのモバイルオーダーです。お客さまはLINE（LIFF）から注文し、お店はスタッフ画面で受け取ります。
会計が済むと、LINE会員カード（別の L Harness プラグイン `line-member-card`）にポイントが付きます。会員カードを使わなくても動きます。

> このプラグインは Funwave International が作ったもので、L Harness の開発元の公式のものではありません。LINE ヤフー株式会社とも関係はありません。「L Harness」「LINE」は、それぞれの持ち主の名前です。L Harness 本体は [line-harness-oss](https://github.com/Shudesu/line-harness-oss)（MIT License）です。

## サポートについて

- 個別のサポート、導入の代行、問い合わせへの返事はしていません。
- [MIT License](LICENSE) のとおり、現状のままの提供です。使うかどうかは、利用する方の判断と責任でお願いします。
- 不具合の報告は GitHub の Issues に書けます。ただし、返事や直す時期は約束しません。
- API キーやお客さまの情報は、Issues に書かないでください。

- Cloudflare Workers ＋ プラグイン専用の D1（L Harness 本体の D1 には手を入れません）
- Hono / Preact / Vite / Vitest / `@line-harness/sdk` 0.24.0（会員カードと同じ作り）
- お客さまへのLINE通知は、必ず L Harness 経由で送ります（LINEの送信APIは直接呼びません）

導入と停止の手順は [docs/plugin/install-and-stop.md](docs/plugin/install-and-stop.md)、動作確認の記録は [docs/plugin/compatibility.md](docs/plugin/compatibility.md) にあります。オーナー向けの使い方は [docs/owner-guide.md](docs/owner-guide.md)、イラスト付きのガイド（お客さま・スタッフ・オーナー向け）は [docs/guide/index.html](docs/guide/index.html) にあります。

## できること

| | |
| --- | --- |
| 営業の形 | 最初の設定で「店内のみ」「テイクアウトのみ」「両方」から選ぶ（あとから変更できる） |
| 店内 | テーブルのQRをLINEで読む → メニュー → 注文。追加注文ができ、同じテーブルの人の注文は1枚の伝票にまとまる |
| テイクアウト | 受け取り時間（刻み・準備時間・1枠の上限を設定できる）を選んで事前に注文。状況はLINEの画面で見られる |
| ハンディ注文 | スタッフがテーブル番号を選んで注文を入れる。お客さまの注文と同じ伝票に入る。電話のテイクアウト注文も入力できる |
| メニュー | カテゴリ、商品（税込価格・写真・説明・アレルギー・おすすめ）、オプション（必須・任意、選べる数、追加料金）、販売時間帯、店内用・持ち帰り用 |
| 売り切れ | スタッフ画面からワンタップで切り替える（商品・オプションの選択肢ごと）。数の在庫管理はしない |
| 店舗側 | キッチン（新しい注文の音と表示、品目ごとの「できた」）、ホール（テーブルの状況、会計、席の移動、取り消し）、受付の一時停止 |
| 会計 | レジで支払いを受けて「会計済み」にする。値引きができる。返金（会計の取り消し）はオーナーだけ |
| 通知 | 新しい注文はスタッフ画面の音と表示だけ（LINEの通数を使わない）。お客さまへのLINE通知は、種類ごとにオン・オフでき、文面も編集できる（既定ではテイクアウトの「できあがり」だけオン） |
| ポイント | 会計済みにすると、注文した人の会員カードにポイントが付く。返金するとポイントも取り消す |
| 管理画面 | 売上（日別・商品別）、伝票の履歴、メニュー、テーブルとQRの印刷、スタッフ、お店の設定・通知、お客さまの一覧、連携の状態、操作ログ |
| スマホ | お客さま・スタッフ・管理のどの画面も、スマホの縦画面で使える。タブレットやPCでは広く表示する |

オンライン決済は、まだありません（支払いはレジ）。あとから足せるよう、会計は「会計済みにする」1か所にまとめています。

## 画面とURL

| 画面 | URL | 使う人 |
| --- | --- | --- |
| お客さま | `https://liff.line.me/{LIFF_ID}?t={テーブルトークン}`（テーブルのQR）／`?mode=takeout`（テイクアウト） | お客さま |
| スタッフ | `/staff/` | スタッフ・オーナー |
| 管理 | `/admin/` | オーナーだけ |

## 安全のしくみ

| ルール | このプラグインでの実装 |
| --- | --- |
| LIFFのIDトークンはサーバーで確かめる | `POST /api/liff/session` で LINE の検証API（`/oauth2/v2.1/verify`）を呼び、`aud` と期限を確かめる。LINEユーザーIDはここで得たものだけを使う（`src/auth/liff.ts`） |
| QR・トークンは署名付き・短い期限 | テーブルQRは HMAC 署名付き。印刷するので期限はないが、「QRを作り直す」で古いQRを無効にできる。QRを読んだだけでは注文できず、LINEログイン後に発行する**テーブルセッション（3時間、伝票が開いている間だけ、本人だけ）**が必要。お客さまセッションは1時間（`src/auth/tokens.ts`） |
| 二重の処理を冪等キーで防ぐ | 注文は `Idempotency-Key` 必須（同じキーの再送は最初の結果、中身が違えば 422）。会計は「表示していた小計」と一致するときだけ通り、再送は同じ結果を返す。LINE通知（`mo-msg-{注文ID}-{できごと}`）とポイント（`mo-earn-{伝票ID}-{ユーザーのハッシュ}`）も冪等キーで1回だけ |
| 金額はマイナスにならない・履歴を残す | 金額はサーバーがメニューから計算する（画面から来た金額は使わない）。D1 の CHECK 制約で、小計・値引き・合計がマイナスにならず、`小計 − 値引き = 合計` を守る。伝票の変更は楽観ロック（`check_locks`）で同時更新を片方だけ通す。注文・取り消し・会計・返金・設定変更はすべて `audit_logs` に残す。品目の名前と価格は注文した時点のものを残す |
| 画面とAPIは認証で守り、権限を分ける | スタッフ・オーナーは Cookie セッション（HttpOnly・Secure・SameSite=Strict、ハッシュで保存、12時間）。書き換えは同じオリジンからだけ受け付ける（CSRF対策）。管理画面のAPIはオーナーだけ。返金もオーナーだけ |
| パスワードは安全にハッシュ化・試行回数に上限 | PBKDF2-SHA256（10万回）。ログインIDごとに15分で5回、IPごとに20回失敗すると15分ロック |
| 個人情報の一覧はオーナーだけ | お客さまの一覧（`/api/admin/customers`）はオーナーだけ。スタッフの会計画面ではLINEユーザーIDを見せず、表示名と番号だけ |
| 秘密の値はリポジトリに入れない | `wrangler secret`（ローカルは `.dev.vars`）。`.dev.vars` と `wrangler.jsonc` は `.gitignore` 済み |
| LINEへの送信は必ず L Harness 経由 | `src/harness/client.ts` の `POST /api/friends/:id/messages`（L Harness 本体のAPI）だけ。確認モード（`DRY_RUN`）では送らずに内容だけ記録 |
| L Harness 本体と D1 には手を入れない | 専用の D1 を使う。L Harness には友だちの読み取りとメッセージ送信だけ |

## 決めた値（仮）

| 項目 | 値 |
| --- | --- |
| お客さまセッション | 1時間（画面は55分で自動で開き直す） |
| テーブルセッション | 3時間、伝票が開いている間だけ |
| 営業日の切り替え | 日本時間の朝5時（伝票番号・注文番号は営業日ごとに1から） |
| 1回の注文の上限 | 合計30個（設定で変更できる）、品目は50行まで |
| テイクアウトの既定 | 15分刻み、準備20分、1枠5件まで。その営業日の分だけ受け付ける |
| 写真 | 画面で長い辺1200pxのJPEGに縮小し、1MB以下で D1 に保存 |
| 外への送信の再送 | 1・2・4・8・16分あけて計6回。だめなら「失敗」として管理画面に出し、手でやり直せる。再送は5分ごとの定期処理（cron 1つ）と、スタッフ画面の読み直しのついで（1分に1回まで）の両方で行う。Cloudflare の無料プランは cron がアカウントで5つまでなので、空きがなければ cron なしでも動く |
| ポイントを付ける相手 | 既定は「注文した人それぞれに、その人の注文分」。スタッフが入れた分は最初にテーブルに着いた人へ。値引きは金額の割合で按分（1円未満切り捨て）。会計のときに「全額を1人に」「付けない」も選べる |

---

## ローカルで動かす（Windows）

先に確認すること：

- Node.js 22 以上を入れる
- フォルダは `C:\dev\line-mobile-order` のような短いパスに置く
- wrangler をローカルで動かすには、Microsoft Visual C++ 再頒布可能パッケージが要る

### 1. インストール

```powershell
cd C:\dev\line-mobile-order
npm.cmd install
Copy-Item wrangler.example.jsonc wrangler.jsonc
Copy-Item .dev.vars.example .dev.vars
notepad .dev.vars
```

`.dev.vars` の `QR_SIGNING_SECRET` と `SESSION_SECRET` に、それぞれ別の32文字以上のランダムな文字列を入れます（作り方の例：`[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }) -as [byte[]])`）。
`DEV_FAKE_LIFF=true` は、LINEアプリなしでお客さまの画面を試すための開発用ログインです。**localhost からのアクセスでだけ有効**で、本番では設定しません。

### 2. D1（ローカル）・デモデータ・オーナー

```powershell
npm.cmd run db:migrate:local
npx.cmd wrangler d1 execute line-mobile-order --local --file=scripts/demo-seed.sql
npm.cmd run create-owner
```

デモデータ（`scripts/demo-seed.sql`）は、店名「デモ食堂」、終日営業、メニュー5品、テーブル A1・A2・B1 です。本番の D1 には流さないでください。

### 3. 起動

```powershell
npm.cmd run dev
```

`http://localhost:8790` で起動します（会員カードの 8787 と同時に動かせるよう、ポートを分けています）。

| 画面 | URL |
| --- | --- |
| お客さま（開発用ログイン） | <http://localhost:8790/liff/> |
| スタッフ | <http://localhost:8790/staff/> |
| 管理 | <http://localhost:8790/admin/> |

### 4. 一連の流れを試す

1. `/admin/` にオーナーでログイン →「テーブル・QR」→「QRコードを表示」。LIFF_ID が未設定のときは、QRは `http://localhost:8790/liff/?t=...` を指します。
2. A1 のQRの中身（URL）をブラウザで開く → 開発用ログイン → メニューから注文。
3. 別のタブで `/staff/` を開き、「音をオンにする」→ キッチンに注文が出る（数秒ごとに読み直し）。「受付」→「調理開始」→「できあがり」→「提供済み」。
4. 「注文を取る」で A1 を選んで注文 → 同じ伝票に入る。
5. 「ホール・会計」で A1 → 会計済みにする。
6. `/liff/?mode=takeout` でテイクアウトを注文 →「できあがり」にすると、確認モードの記録が「連携の状態」に出る（`DRY_RUN="true"` の間は送らない）。

### 5. テスト

```powershell
npm.cmd test
npm.cmd run typecheck
```

テストは workerd を使わず、Node.js 組み込みの SQLite で D1 を再現して動かします（`test/d1-shim.ts`）。L Harness と会員カードは `test/fakes.ts` の偽物に差し替えています。

主なテスト（46件）：
- 店内：金額のサーバー計算、メニューを保存し直したあとのカート、同じテーブルの伝票、他人のテーブルセッション、冪等キー（再送・中身違い）、必須オプション・選びすぎ・売り切れ・販売時間外、QRの作り直しと改ざん、営業の形・受付停止・ラストオーダー、会計後の注文
- スタッフ：ハンディ注文、状態の進め方と通知のオン・オフ、品目・注文の取り消しと金額、会計（小計の不一致・再送）、席の移動、権限（スタッフは管理画面・お客さまの一覧を使えない）、CSRF、ログインのロック
- テイクアウト：受け取り時間の候補、できあがり通知、店内だけの商品、1枠の上限と電話注文、受け取り時間での販売時間、定休日・閉店後、友だちにいない人・確認モード、L Harness の一時的な失敗と再送
- ポイント：注文した人ごとの付与、値引きの按分、1人に全額・付けない、会員カードの一時的な失敗と再送（二重に付かない）、返金での取り消し（残高不足は失敗として表示）、送る前の返金、接続設定がないとき、署名（会員カード側のテスト用の値と一致）

### ローカルの定期処理を手で動かす

```powershell
curl.exe "http://localhost:8790/__scheduled?cron=*/5+*+*+*+*"
```

---

## 会員カードとのポイント連携

### しくみ

1. スタッフが伝票を「会計済み」にすると、ポイントを付ける相手と金額を決めて、送信待ち（`outbox`）に積みます。伝票の更新と同じ D1 の batch で積むので、「会計したのに送信待ちがない」状態にはなりません。
2. 送信待ちは、レスポンスのあとと5分ごとの定期処理で、会員カードの `POST /api/integrations/points/earn` に送ります。会員カードは、LINEユーザーIDで会員を探し（いなければ作り）、ランク倍率どおりにポイントを付けます。
3. 冪等キーは `mo-earn-{伝票ID}-{LINEユーザーIDのsha256先頭16桁}` です。何度送っても1回分しか付きません。
4. 返金すると、`POST /api/integrations/points/reverse` でポイントを取り消します。お客さまがもう使っていて残高が足りないときは、取り消しは「失敗」になり、管理画面の「連携の状態」に出ます（会員カードの管理画面で手動調整します）。
5. ポイントが付くのは、LINEで注文した（＝IDトークンで本人を確かめた）お客さまだけです。スタッフが入れた注文だけの伝票には付きません。お客さまがテーブルのQRを読めば、その人に付けられます。

### 認証

会員カード側の `POINTS_API_SECRET` と、こちらの `MEMBER_CARD_API_SECRET` に同じ値を入れます。送るたびに、次のヘッダーを付けます。

- `X-LMC-Timestamp`：UNIX秒（±300秒まで）
- `X-LMC-Signature`：`v1=` + base64url(HMAC-SHA256(秘密の鍵, `v1\n{timestamp}\n{METHOD}\n{path}\n{sha256hex(本文)}`))
- `Idempotency-Key`

仕様の全文は、会員カードの README の「サーバー同士で呼ぶポイントAPI」にあります。

### ローカルでの確かめ方（両方を動かす）

1. **会員カード**（`C:\dev\line-member-card`）の `.dev.vars` に `POINTS_API_SECRET=<32文字以上の値>` を入れ、`wrangler.jsonc` の vars を `"POINTS_API_ENABLED": "true"` にして `npm.cmd run dev`（8787）。
2. **モバイルオーダー**の `.dev.vars` に `MEMBER_CARD_API_SECRET=<同じ値>`、`wrangler.jsonc` の vars を `"MEMBER_CARD_API_URL": "http://localhost:8787"`、`"MEMBER_CARD_STORE_ID": "store-main"` にして `npm.cmd run dev`（8790）。
3. 会員カードの `/liff/` を開発用ログインで開き、開発用ログインの画面に出ているLINEユーザーIDを控えます。
4. モバイルオーダーの開発用ログインに同じIDを入れ、A1 のQRから注文（例：唐揚げ定食 980円 + 生ビール 600円 = 1,580円）。
5. スタッフ画面で A1 を「会計済みにする」。
6. 確かめること：
   - モバイルオーダーの管理画面 →「連携の状態」→「すべて」で、ポイント加算が「送信済み」になっている（`earnedPoints` と `balanceAfter` が出る）
   - 会員カードの `/liff/` を開き直すと、残高が増えている（既定は100円で1pt、ランク倍率あり → 15pt）。会員カードの管理画面の会員詳細にも履歴が出る
   - モバイルオーダーの「連携の状態」でその行を「もう一度送る」ことはできない（送信済みのため）。定期処理（`/__scheduled`）を何度動かしても、残高は増えない
   - 管理画面の「売上・伝票」→ その伝票 →「返金」で、会員カードの残高が元に戻る
7. うまくいかないとき：「連携の状態」の上にある「会員カード（ポイント）」の表示と、送信の記録の「失敗」の理由を見ます（401 は秘密の鍵の不一致か時刻のずれ、404 は会員カード側で `POINTS_API_ENABLED` がオフか店舗IDの誤り）。

### 本番で使うまでに必要なこと（会員カード側の作業を含む。1つずつ確認してから行います）

1. 会員カード 0.3.0 のコミット・push・`db:migrate:remote`・`POINTS_API_SECRET` の設定・`POINTS_API_ENABLED="true"` でのデプロイ
2. モバイルオーダーの `MEMBER_CARD_API_SECRET` の設定（会員カードと同じ値。入力はオーナー本人）
3. モバイルオーダーの `wrangler.jsonc` に `MEMBER_CARD_API_URL`（会員カードのWorkerのURL）と `MEMBER_CARD_STORE_ID` を入れてデプロイ

---

## 本番に出す（Cloudflare）

外に出る操作です。1つずつ確認しながら進めてください。L Harness は、まずテスト用の LINE アカウントで試してから本番のアカウントで使います。

1. D1 を作る：`npx.cmd wrangler d1 create line-mobile-order` → 表示された `database_id` を `wrangler.jsonc` に入れる
2. マイグレーション：`npm.cmd run db:migrate:remote`
3. 秘密の値（入力はオーナー本人）：
   ```powershell
   npx.cmd wrangler secret put QR_SIGNING_SECRET
   npx.cmd wrangler secret put SESSION_SECRET
   npx.cmd wrangler secret put LINE_HARNESS_API_KEY
   npx.cmd wrangler secret put MEMBER_CARD_API_SECRET
   ```
4. LINE Developers で LIFF アプリを作る（エンドポイントURL：`https://<WorkerのURL>/liff/`、サイズ：Full、スコープ：`openid` と `profile`、「QRコードリーダー」をオン）。`LIFF_ID` と `LINE_LOGIN_CHANNEL_ID` を `wrangler.jsonc` に入れる
5. `wrangler.jsonc` の `LINE_HARNESS_API_URL`・`LINE_ACCOUNT_ID` を入れる（`DRY_RUN` は `"true"` のまま）
6. デプロイ：`npm.cmd run deploy`（見本の設定は定期処理なし `crons: []` です。再送はスタッフ画面の読み直しのついでに行われます。動作を確かめたら `["*/5 * * * *"]` にして再デプロイできます。「5 cron triggers per account」と出たら、無料プランの cron の上限なので `[]` に戻します）
7. オーナーを作る：`npm.cmd run create-owner -- --remote`
8. 管理画面で最初の設定 → メニュー → テーブル → QRを印刷
9. 確認モードで通知の内容を確かめたら、`DRY_RUN` を `"false"` にして再デプロイ
10. テイクアウトの入口（`https://liff.line.me/{LIFF_ID}?mode=takeout`）を、L Harness のリッチメニューに設定する

## API

| メソッド | パス | 認証 | 内容 |
| --- | --- | --- | --- |
| GET | `/api/liff/config` | なし | 公開設定・いま注文できるか |
| POST | `/api/liff/session` | IDトークン | お客さまセッションの発行 |
| GET | `/api/menu?kind=dine_in\|takeout&at=` | なし | メニュー |
| GET | `/api/images/:id` | なし | メニューの写真 |
| POST | `/api/table/join` | お客さま | テーブルQRで席に着く → テーブルセッション |
| GET | `/api/table/check` | お客さま＋テーブル | 伝票と注文 |
| POST | `/api/table/orders` | お客さま＋テーブル＋冪等キー | 店内の注文 |
| GET | `/api/takeout/slots` | なし | 受け取り時間の候補 |
| POST | `/api/takeout/orders` | お客さま＋冪等キー | テイクアウトの注文 |
| GET | `/api/me/orders` | お客さま | 自分の最近の注文 |
| GET | `/api/staff/context` `/board` `/menu` `/takeout/slots` | スタッフ | 画面の情報・注文の一覧 |
| POST | `/api/staff/orders` | スタッフ＋冪等キー | ハンディ注文・電話注文 |
| POST | `/api/staff/orders/:id/status` `/cancel` | スタッフ | 状態を進める・取り消す |
| POST | `/api/staff/order-items/:id/cancel` `/done` | スタッフ | 品目の取り消し・できた |
| GET/POST | `/api/staff/checks/:id`（`/pay` `/cancel` `/move`） | スタッフ | 伝票・会計・取り消し・席の移動 |
| POST | `/api/staff/sold-out` `/pause` | スタッフ | 売り切れ・受付停止 |
| * | `/api/admin/*` | オーナー | 設定・メニュー・写真・テーブル・QR・スタッフ・伝票・返金・支払い方法の訂正・売上・日計と会計ソフト用 CSV（`/api/admin/accounting/daily`、`daily.csv`（format は summary・freee・mf））・お客さま・送信・操作ログ |
| * | `/api/auth/*` | — | ログイン・ログアウト・パスワード変更 |

## これから足せること

- オンライン決済（Stripe など）：席での会計、テイクアウトの事前決済
- テイクアウトの翌日以降の予約
- テーブルを開くのをスタッフに限る設定（QRの写真を持ち帰った人が注文できないように）
- テイクアウトの1枠の上限を、同時に注文が来たときも厳密に守る（いまは同時のときに1件超えることがある）

## LP（一般向けのページ）

- 中身は [docs/lp/index.html](docs/lp/index.html) です（claude.ai のページと共用のため、`<html>` や `<body>` を持たない形で書いています）。
- 公開先は Vercel のプロジェクト `zerdy`（<https://zerdy.vercel.app>）です。直したら、次の手順で公開し直します（公開は外に出る操作なので、内容を確かめてから行います）。

```powershell
node scripts/build-lp.mjs
```

```powershell
cd dist-lp; npx.cmd vercel deploy --prod --yes --project zerdy; cd ..
```

## Claude 連携（MCP）

Claude（claude.ai・Claudeアプリ・Claude Code など）から、話しかけてお店を操作できます。

- 入口：`POST /mcp`（MCP の Streamable HTTP。状態を持たない形で JSON を返す）
- 認証：OAuth 2.1（`/.well-known/oauth-authorization-server`、動的クライアント登録、PKCE S256、更新トークンの入れ替え）。許可の画面で**オーナーのIDとパスワード**を毎回入れる（スタッフは不可、試行回数の上限はログインと共通）。トークンはハッシュで保存（`migrations/0002_claude_mcp.sql`）。管理画面の「Claude 連携」で一覧・停止
- ツール：`get_overview` `list_menu` `set_sold_out` `add_category` `add_menu_item` `update_menu_item` `stop_selling_menu_item` `get_sales` `list_checks` `get_check` `get_store_settings` `set_business_hours` `set_ordering_paused` `set_notification` `refund_check` `cancel_check` `cancel_order`
- 戻せない操作（返金・取り消し）：1回目は内容と確認コードだけを返し、同じ内容＋確認コード（HMAC署名・5分）で呼ばれたときだけ実行する
- 操作ログには `ログインID (Claude)` と残る
- 本番で使うには、`npm.cmd run db:migrate:remote`（0002）と、`wrangler.jsonc` の `run_worker_first` に `/mcp` と `/.well-known/*` が必要（`wrangler.example.jsonc` に反映済み）

## 話して注文（試験機能）

お客さまの注文画面（LIFF）に「🎤 話して注文する」を出せます。話した（打った）文を Claude API（`claude-haiku-5-5`、effort low、構造化出力）がメニューの商品・選択肢IDに置き換え、カートの候補として返します（`POST /api/voice/parse`）。

- 注文はしません。候補はサーバーでメニューと照らし合わせ（ないID・ない選択肢は捨てる、売り切れ・時間外は別枠、必須オプションの未選択は本人に選ばせる）、注文の確定はいつものカート画面から。
- アレルギー・「〜抜き」などは AI の判定に加えて言葉でも拾い、画面で注意と確認のチェックを求めます。AI は食材の判断をしません。
- 使いすぎ防止: お客さま1人1時間15回、お店全体1日1000回（`usage_counters`、migration 0003）。
- 設定: 管理画面の「話して注文」をオン ＋ secret `ANTHROPIC_API_KEY`（`npx wrangler secret put ANTHROPIC_API_KEY`）。キーがなければ画面に出ません。ローカルで `DEV_FAKE_LIFF=true` かつキーなしなら、商品名を拾うだけの簡易版で画面を試せます。
