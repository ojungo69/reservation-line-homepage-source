# 計画

2026-12-24 · [仕様](spec.md) · [作業表](tasks.md)

## 形

- **記録は予約の行に 2 列**: 移行 0072 で `reservations` に `app_request_pushed_at` と `app_expiring_pushed_at`（どちらも NULL を許す TEXT）を足す。ブラウザの通知の `approval_expiry_pushed_at` と同じやり方。送信の表、回数、状態は持たない。「送れていない」は NULL で足り、送り直しは定期の処理が NULL を拾うだけになる。期限の知らせの印は、期限の 1 時間前より後の時刻のときだけ数える。それより古い印は、日時を変える前の期限のもの。日時を変える側では印を消さない: 変える経路は複数あり、送っている途中の通知が後から印を書くこともあり、消すと「最後に届いた時刻」が戻って見張りが復旧に気づけない。
- **印は成功の後に付ける**: 1 つの `UPDATE reservations … WHERE id = ?` で書く。`app_request_pushed_at` は `COALESCE` で最初の時刻を残し、`app_expiring_pushed_at` は期限の知らせのたびに上書きする（`IS NULL` の条件を付けると、日時を変えた後の知らせの印が付かず、送り続ける）。`updated_at` と版は変えない（アプリと画面が、見ていた版として送ってくるため）。
- **送る処理**: `src/notifications/apns.ts`。
  - 設定は 1 つの secret `APNS_KEY_JSON`（`teamId`、`keyId`、`privateKey`〔PKCS#8 の PEM〕、`topic`）。
  - 送信用のトークンは ES256 の JWT。作った時刻（`iat`）は 40 分刻みに切り捨てる。Apple は 20 分より短い間隔の作り直しを断り、1 時間を超えたものも断る。Worker は同時にいくつも動くので、どれも同じ時刻になるようにする。そろうのは時刻だけで、署名は毎回違うので、トークンの文字は isolate ごとに違う（下の「順番」3 で確かめる）。
  - 宛先のホストは、端末の `push_environment` で決める（`production` は `api.push.apple.com`、`sandbox` は `api.sandbox.push.apple.com`）。ほかのホストへは送らない。
  - ヘッダー: `apns-topic`、`apns-push-type: alert`、`apns-priority: 10`、`apns-expiration`（1 時間後。承認の期限が先ならその時刻）、`apns-collapse-id: request:<予約の番号>`（2 つの通知とも同じ。後のものが前のものを置き換える）。
  - 本文: `aps`（`alert` の題と本文、`sound`、`badge` は承認待ちの件数、`thread-id` は店の番号、`interruption-level: time-sensitive`）と `booking`。題は「新しい申込み」と「返事の期限が近づいています」、本文は「京都店 1月12日(火) 14:00」の形。
  - 答え: 200 は成功。410 と、400 の `BadDeviceToken` は、同じ宛先のままの端末からだけ宛先を消す。`DeviceTokenNotForTopic` は、鍵の `topic` を書き誤ると全端末に返り、消すと鍵を直しても戻らないので、消さずに失敗とする。403、429、5xx、時間切れも失敗。理由の文字は、決まった形のものだけを記録する。
- **送るきっかけ**: お客様の申込みを作った所（`notifyAdminPush` の隣）で `waitUntil` に渡す。定期の処理は、ブラウザの期限の通知の隣に、別の仕事として置き、失敗と制限時間を分ける。外への接続は 1 回の起動で同時に 6 本までで、ほかの仕事と分け合うので、申込みは 1 件ずつ、端末は同時に 4 台までに送る。1 回に 8 件まで、期限の近い順。1 件ごとに申込みと端末を読み直し、始めて 1 分たったら次を始めない（制限時間は 90 秒）。作られて 1 分たっていない申込みは、最初の送信に任せる。
- **内部の入口**: `src/operations-health.ts` に経路を足す。`/job-health` と `/minimo-health` の答えは変えない。

## 順番

1. 移行だけの PR。
2. 送る処理と内部の入口の PR。組 `push` は、どの環境にも入れない。
3. 組を入れるのは、アプリの側と、鍵の用意ができてから。入れる前に、本物の鍵で次の 2 つを送り、429 `TooManyProviderTokenUpdates` が返らないことを見る。返るなら、1 つのトークンを保存して全部の isolate で使い回す形に変えてから入れる。Apple は「[同じ接続で新しいトークンを使うのは 20 分に 1 回まで](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)」と書くが、何で新しいと見分けるかは書いていない。
   - 2 つの isolate から、20 分以内に。
   - 40 分の境目のすぐ前に初めて送り、すぐ後にもう一度（20 分は、トークンが初めて使われた時から数えるという[報告](https://github.com/jchambers/pushy/issues/931)がある）。
