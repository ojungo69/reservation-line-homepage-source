# Research: 通知の記録を 90 日で消す

## R1. 消す条件と、確認済みの失敗の起点

- **Decision**: 送信済み（`succeeded`）は `datetime(updated_at) < datetime(cutoff)`。失敗（`failed`・`dead`）は、`datetime(updated_at) < datetime(cutoff)` かつ、確認の記録が 1 件以上あり（`NOTIFICATION_ACKNOWLEDGEMENT_SQL` の `EXISTS`）、かつ cutoff 以後の確認と、時刻の読めない確認が無い（同じ条件に `(datetime(audit_logs.created_at) IS NULL OR datetime(audit_logs.created_at) >= datetime(cutoff))` を足した `NOT EXISTS`）。cutoff は掃除の時刻の 90 日前の ISO。時刻の読めない確認を条件に入れないと、`NOT EXISTS` が真になり、読めない確認を古いとみなして消してしまう。
- **Rationale**: 確認の操作は `updated_at` を変えない（`UPDATE notification_jobs SET status = status`）。`updated_at` だけで数えると、失敗から 90 日を超えた後で確認した失敗が確認の翌日に消える。最後の確認から数えるので、確認が複数あっても新しいものが効く。未確認の失敗は、管理画面の注意と運用の監視に出る状態で、消すと注意が黙って消える。
- **Alternatives considered**: (a) 失敗も `updated_at` だけで数える → 確認の直後に消える。(b) 未確認の失敗も 90 日で消す → 注意が消える。オーナーの 2026-12-09 の決定（未確認の失敗は自動で消さない）とも合わない。(c) 確認の記録の時刻を通知ジョブに写す列を足す → migration と書き込みの変更が増える。

## R2. 送信の試行の記録の消し方と索引

- **Decision**: 試行の記録は `notification_logs.notification_job_id … ON DELETE CASCADE` に任せ、単独では消さない。`0065` で `CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(notification_job_id)` を足す。
- **Rationale**: 試行の記録はジョブの子で、ジョブより先に消すと失敗の理由が読めなくなる。外部キーの連鎖は、親の 1 行ごとに子を `notification_job_id` で探す。索引が無いと、1 行ごとに試行の記録を全件読む（上限 500 件なら 500 回）。既存の索引は `datetime(created_at)` の式の索引（`0063`）だけで、この探し方には使えない。
- **Alternatives considered**: (a) 試行の記録を先に別の規則で消す → 2 つの規則の上限がずれると、試行の記録だけが消えたジョブが残る。(b) 索引なし → 初回の数日の掃除が時間の上限に近づく。

## R3. 上限と規則の順

- **Decision**: 既存の `cappedDelete`（モジュールの上に移す）と `DELETE_BATCH_LIMIT`（500 件）を使い、規則の配列と孤立した確定ロックの解放（`sweepOrphanedConfirmedLocks`）の後に、別の関数 `sweepNotificationJobs` で動かす。上限は通知ジョブの数で数える。
- **Rationale**: 規則と孤立したロックの解放は順に動き、失敗すると掃除全体が失敗として記録される。最後に置けば、既存の規則とロックの解放（予約の枠を空ける）はその前に終わる。規則の配列の最後では、ロックの解放より前になる。上限の作り方を既存と揃えると、日次の印と記録の形が変わらない。
- **Alternatives considered**: 上限を 1000 にする（`IMPORT_JOB_DELETE_BATCH_LIMIT` の例）→ 連鎖で消える行が増えるので、まず既存と同じ 500 で始める。

## R4. 本番での有効化の切り替え

- **Decision**: `src/runtime-config.ts` に `isNotificationRetentionSweepEnabled(env)` を足し、PR-B では `ENVIRONMENT` が `staging` か `local` のときだけ真にする。`runRetentionSweepPhase1` に `notificationRetention?: boolean`（既定は偽）を足し、日次の掃除（`src/index.ts`）が切り替えの値を渡す。PR-C で `production` を足す。
- **Rationale**: 憲法 I（新しい書き込みの経路は staging だけで有効にし、本番は別の変更で開く）。公開 source の specs/011 の `isReservationMenuChangeEnabled` と同じく、環境変数にしない（残った変数で動いたり止まったりしない）。既定を偽にすると、切り替えの値を渡さない呼び出し（試験や今後の呼び出し）で黙って消すことがない。
- **Alternatives considered**: 環境変数の切り替え → 本番の値の変更に env と Secret の同期が要り、残った値で動くおそれがある。

## R5. 二重送信の防止への影響

- **Decision**: 影響なし。通知ジョブを作る 11 か所の重複を防ぐ鍵（`dedupe_key`）は、予約の今の版（`version` は書き込みのたびに増える）、今日の日付（UTC・JST）、今の時刻の枠のどれかに結び付く。90 日より前の出来事について、同じ鍵のジョブがもう一度作られることはない。
- **Rationale**: 鍵の一意の制約は、消した行の鍵を空ける。作り直しが起きうるのは、古い出来事の鍵をもう一度作る経路があるときだけで、そのような経路は無い。リマインドは送る時刻を 72 時間前までに限る（`reservation_reminder_offset_minutes <= 4320`、`MAX_OFFSET_MINUTES`）ので、まだ先の予約のリマインドの記録が 90 日を超えることはない。
- **Alternatives considered**: 鍵だけを残す墓標の表 → 要らない。

## R6. 読む側への影響

- **Decision**: 影響があるのは、管理画面の予約の詳細の通知の履歴（90 日を超えた予約で空になる）と、送る側の「同じ予約の新しいジョブがあれば古いジョブを送らない」判定（`src/line/notifications.ts` の `customerNotificationEligibilitySql`。同じ予約の、`dead` でない新しいジョブを読む）。後者は、同じ予約に進行中か未確認の失敗がある間、その予約のジョブを消さないことで守る（FR-003）。LINE の月間の送信数（`notification_logs` の当月分、`datetime(created_at) >= ?`）、日次の運用のまとめ（24 時間）、管理画面の注意（未確認の失敗）、送信の再試行（進行中）は変わらない。
- **Rationale**: 当月の集計の下限は 31 日以内で、90 日より新しい。注意と再試行の対象は消さない。再試行に古さの上限は無く、予約日時の変更に先の上限も無いので、確定の失敗（未確認）と 90 日を超えた変更の通知（送信済み）が同じ予約に並びうる。そのとき変更の通知を消すと、確定の通知を再送したときに送ってしまう。

## R8. 消した件数の数え方

- **Decision**: 削除に `RETURNING id` を付けて `.all()` で読み、返った行の数を消したジョブの件数にする。
- **Rationale**: D1 の `meta.changes` は `total_changes()` の差分で、外部キーの連鎖で消えた送信の試行の記録も数える（workerd の D1 で確かめた。`test/notification-retention.worker.test.ts`）。手元の試験の SQLite（`node:sqlite` の `run().changes`）は連鎖を数えないので、この違いは Worker の試験でしか見えない。
- **Alternatives considered**: `meta.changes` を使う → ジョブと試行の記録の合計になり、件数の記録（削除の監査）が誤る。

## R7. 日時の比べ方

- **Decision**: 両辺を `datetime()` で包む。`datetime()` が NULL の値は比べた結果が NULL になり、消えない。`datetime()` は日付の無い時刻（`12:00:00` は 2000-01-01）や数だけの値（ユリウス日）を古い日時として読むので、`YYYY-MM-DD` で始まる値（`GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'`）だけを日時として扱う。
- **Rationale**: `updated_at` は、既定の `CURRENT_TIMESTAMP`（`YYYY-MM-DD HH:MM:SS`）とアプリの ISO（`YYYY-MM-DDTHH:MM:SS.sssZ`）が混ざる。文字のまま比べると順がずれる。既存の規則も同じ書き方。
