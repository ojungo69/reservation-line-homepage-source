# Quickstart: 通知の記録を 90 日で消す の確かめ方

## 1. 自動の確かめ（公開 source の手元）

```sh
nvm use 24 >/dev/null
npx vitest run test/notification-logs-job-index.test.ts test/retention-sweep.test.ts
npx vitest run --config vitest.worker.config.ts test/notification-retention.worker.test.ts
npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check
```

管理画面は変えないので、`admin:*` は CI に任せる（README の「開発時の確認」の残り）。

- 索引の試験（PR-A）: migration を順に当てると `idx_notification_logs_job` ができ、`SELECT 1 FROM notification_logs WHERE notification_job_id = ?` の実行計画がこの索引を使う。2 回当てても失敗しない。
- 掃除の試験（PR-B）: spec の User Story 1〜3 の受け入れの場面（90 日の前後 1 時間の境、2 つの日時の形、読めない日時、未確認の `dead`・`failed`、確認が 10 日前と 100 日前、確認が 2 回、進行中、試行の記録の連鎖、確認の記録が残る、500 件の上限と翌日の繰り越し、既存の規則の件数が変わらない、規則が最後、通知の削除が失敗してもロックの解放は先に終わる、同じ予約に未確認の失敗か進行中があれば残る）と、切り替えが `production` で偽、`notificationRetention` を渡さないと消さないこと。
- 試験が、規則の無い今のコードで失敗することを先に確かめる（憲法 VI）。

## 2. staging の確認（非公開側。読み取りだけ）

PR-B を採用して staging に出た後、次の日次の掃除の前と後に、staging の通知ジョブを状態ごと・90 日を超えたものごとに数える（集計だけ。個人の値を出さない）。

- 送信済みで 90 日を超えたものが、上限の分だけ減っている。
- 確認済みの失敗は、失敗と最後の確認の両方が 90 日を超えたものだけが減り、確認が 90 日以内のものは減っていない（2 つに分けて数える）。
- 未確認の失敗と進行中は減っていない。それらと同じ予約の送信済みのジョブも減っていない。
- 掃除の日次の印が付き、掃除が失敗していない。

## 3. 本番を開く前（PR-C、非公開側。読み取りだけ）

本番の対象の件数（送信済みで 90 日を超えたもの、確認済みの失敗を「両方が 90 日超」と「確認が 90 日以内」に分けたもの、未確認の失敗、未確認の失敗か進行中がある予約のために残るもの）を数え、規則のとおりであることを確かめる。その件数（集計だけ）を非公開の PR か issue でオーナーに示して承認を得てから、PR-C を採用して昇格する。昇格の後、次の日次の掃除の結果を同じ集計で確かめる。
