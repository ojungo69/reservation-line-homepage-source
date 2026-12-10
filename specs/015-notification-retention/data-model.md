# Data Model: 通知の記録を 90 日で消す

表の列の追加・変更は無い。索引を 1 つ足し、日次の掃除の規則を 1 つ足す。

## notification_jobs（通知ジョブ）

| 列 | 使い方 |
|---|---|
| `id` | 主キー。`notification_logs.notification_job_id` と確認の記録（`audit_logs.target_id`）が指す。 |
| `status` | `queued`・`processing`・`retryable`（進行中）、`succeeded`（送信済み）、`failed`・`dead`（失敗）。 |
| `updated_at` | 最後の更新。送信済み・失敗にした時刻。確認の操作は変えない。既定の形と ISO の形が混ざる。 |
| `dedupe_key` | 重複を防ぐ一意の鍵。消すと空くが、古い出来事の鍵は作り直されない（research.md R5）。 |

### 消す条件（日次の掃除、90 日 = 掃除の時刻の 90 × 24 時間前）

| 状態 | 確認 | 消す条件 |
|---|---|---|
| `succeeded` | 関係なし | `updated_at` が 90 日より前 |
| `failed`・`dead` | 確認済み | `updated_at` が 90 日より前、かつ最後の確認が 90 日より前 |
| `failed`・`dead` | 未確認 | 消さない |
| `queued`・`processing`・`retryable` | 関係なし | 消さない |
| どれでも | — | `updated_at` が日時として読めないときは消さない |
| `failed`・`dead` | 確認済み | 確認の記録の `created_at` が 1 件でも日時として読めないときは消さない |
| どれでも | — | 同じ予約（`reservation_id`）に、進行中のジョブか未確認の失敗のジョブがある間は消さない |

1 回に消すのは 500 件まで（通知ジョブの数）。規則は既存のすべての規則の後に動く。

## notification_logs（送信の試行の記録）

| 列 | 使い方 |
|---|---|
| `notification_job_id` | `notification_jobs(id)` を指す。`ON DELETE CASCADE` で、ジョブと一緒に消える。 |
| `created_at`・`sent_count` | 当月の LINE の送信数の集計に使う（`idx_notification_logs_dt_sent`、`0063`）。 |

新しい索引（`0065`）:

```sql
CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(notification_job_id);
```

この表を単独で消す規則は作らない。

## audit_logs（確認の記録）

`target_type = 'notification_jobs'`、`target_id = notification_jobs.id`、`action = 'admin_sync_job_acknowledged'` の行が、失敗の確認の記録。最後の確認の時刻は `created_at`。この掃除では消さない（消したジョブを指したまま残る）。

## 切り替え

| 名前 | PR-B | PR-C |
|---|---|---|
| `isNotificationRetentionSweepEnabled(env)` | `staging`・`local` で真、`production` で偽 | `production` でも真 |

`runRetentionSweepPhase1` の入力 `notificationRetention`（既定は偽）が真のときだけ、規則を足す。
