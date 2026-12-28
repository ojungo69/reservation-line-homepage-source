# 調べたこと

2026-12-24 · [仕様](spec.md)。LINE の公式ページで確かめた（出典つき）。推測は「推測」と書く。

| 事実 | 出典 |
|---|---|
| LINE ログインのチャネルにある LIFF アプリは、ミニアプリに移せない。新しいチャネルと、新しい LIFF ID が要る | [FAQ](https://developers.line.biz/ja/faq/) |
| ミニアプリのチャネルは消せず、ほかのプロバイダーに移せない。プロバイダーが同じなら、利用者の ID は同じ | [コンソールの説明](https://developers.line.biz/ja/docs/line-developers-console/overview/) |
| 1 つのチャネルに、開発用・審査用・本番用の 3 つの内部チャネルと LIFF ID ができる。審査用は LINE の審査の担当者が使う | [コンソールの手引き](https://developers.line.biz/ja/docs/line-mini-app/discover/console-guide/) |
| サービスメッセージは無料。本番で送れるのは、審査に通ったミニアプリだけ。審査の前は、開発用のチャネルで、管理者と試す人にだけ送れる | [サービスメッセージ](https://developers.line.biz/ja/docs/line-mini-app/develop/service-messages/) |
| 送れるのは、アプリの中での操作への返事だけ。1 回の操作に 5 通まで、鍵は 1 年 | 同上、[運用の決まり](https://developers.line.biz/en/docs/line-mini-app/service/service-operation/) |
| ミニアプリから申し込んだ予約についての、確定、お断り、店からの時間の変更と取消、前日のリマインダーは、その返事に当たる | LINE に聞いた答え（2026-12-28） |
| 鍵は `POST /message/v3/notifier/token` に、お客様の LIFF のアクセストークンを渡して取る。1 つのアクセストークンで 1 回だけ。**お客様がページを閉じると、アクセストークンは期限の前でも無効になる** | [API](https://developers.line.biz/en/reference/line-mini-app/) |
| 送るのは `POST /message/v3/notifier/send?target=service`。送るたびに鍵が替わる。残りが 0 なら、送れたが次の鍵は無い。400 は中身か相手、401 は鍵、403 は権限かテンプレート | 同上 |
| チャネルのアクセストークンは、期限 15 分の使い捨て（stateless）を使う。長期のものは使えない | 同上 |
| 文面は LINE のテンプレートだけ。テンプレートも審査がある。1 チャネルに 20 個まで | [サービスメッセージ](https://developers.line.biz/ja/docs/line-mini-app/develop/service-messages/) |
| 届く場所は「LINEミニアプリ お知らせ」。お店の公式アカウントのトークではない | 同上 |
| 審査に通ると、始めに渡る許可は `openid` だけになり、`profile` は別の画面で求める。審査前の本番では今までどおり | [許可の簡略化](https://developers.line.biz/en/docs/line-mini-app/develop/channel-consent-simplification/) |
| `liff.init()` は、入口の URL かその下でだけ動く。終わる前に、サーバーの 301・302 や URL を変える処理をしてはいけない | [LIFF アプリの初期化](https://developers.line.biz/ja/docs/liff/developing-liff-apps/) |
| 許可の画面（`liff.permission.requestAll()`）は、ミニアプリだけ。LINE の外のブラウザで使えるかは、書かれていない。まだの許可があるときだけ呼ぶ | [LIFF の API](https://developers.line.biz/ja/reference/liff/) |
| 友だちの状態を聞く API には、`profile` の許可が要る | [LINE ログインの API](https://developers.line.biz/en/reference/line-login/) |
| 審査は 1〜2 週間。後から名前・許可・公式アカウント・本番の URL・テンプレートを変えると、もう一度審査 | [申請](https://developers.line.biz/ja/docs/line-mini-app/submit/submission-guide/)、[更新](https://developers.line.biz/en/docs/line-mini-app/service/update-service/) |
| LIFF はいずれミニアプリに一本化されるが、日は決まっていない。今の LIFF アプリは使い続けられる | [お知らせ](https://developers.line.biz/en/docs/liff/versioning-policy/) |

サービスメッセージが月の通数に入らないことは、LINE の比較表の「無料」から読める。「数えない」と一文で書いたページは見つからなかった。送る前後で通数を見て確かめる。

## 選ばなかった案

- **今の LIFF のまま、有料のプランにする**: 確実で早いが、毎月の費用がかかる。審査に通らなかったときの代わりにする。
- **お客様を見分ける鍵を、ミニアプリのチャネルに書き換える**: 今のお客様が全員新しいお客様になる。戻せない。
- **ページやホストを 2 つにする**: 直す場所が 2 倍になる。
- **入口を `?app=mini` で見分け、`sessionStorage` に覚える**: ページの中のリンクで落ちると、今の入口と同じ URL になる。クエリの付いた入口は、`liff.init()` を 2 か所で動かす決まりもある。
- **断られた鍵を戻して使い直す**: 同じ中身では直らない。その予約の残りの知らせがプッシュになるだけなので、捨てるほうが単純。
- **送信中の印のために、表や列を足す**: 予約ごとの順番待ちだけでは、途中で止まった送り手の後と、準備に失敗してプッシュした後を見分けられないので、印は要る。仕事の行に今ある `email_inflight_at` で足りる（計画の「行き来しない」）。
- **鍵を後から取る**: お客様がページを閉じると取れない。
- **返事をしてから鍵を取る**: 同じ理由で、閉じるのが早いお客様の分を落とす。
