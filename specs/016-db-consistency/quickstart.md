# Quickstart: データの整合を DB で守る の確かめ方

## 1. 自動の確かめ（公開 source の手元）

```sh
nvm use 24 >/dev/null
# User Story 1（時刻の規約）
npx vitest run test/db-consistency-guards.test.ts test/google-calendar-import.test.ts test/notifications-daily-ops-summary.test.ts test/line-notifications-fifo-eligibility.test.ts test/google-calendar-sync.test.ts test/hot-path-indexes.test.ts
npx vitest run --config vitest.worker.config.ts test/hot-path-indexes.worker.test.ts
# User Story 2（メニューの正本）
npx vitest run test/migration-reservation-primary-service.test.ts test/db-consistency-guards.test.ts
# User Story 3（ロックの owner）
npx vitest run test/migration-lock-owner-integrity.test.ts
# User Story 2・3（workerd の D1 で trigger を実行）
npx vitest run --config vitest.worker.config.ts test/db-integrity-triggers.worker.test.ts
# どの PR でも
npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check
```

管理画面は変えないので、`admin:*` は CI に任せる。

- **User Story 1**: 規約の試験が、今の `src` でちょうど 9 か所で失敗し、包んだ後に通る。直した 4 つの振る舞い（カレンダーのずれの件数、日次のまとめ、LINE の通知の送る順、カレンダー同期の待ち時間）の試験が、変更前に失敗する。取り出しの問い合わせの実行計画が `status` の前置の検索を保つ（`node:sqlite` と workerd）。`0064` より後の migration（`0065`〜`0067`）の SQL が、規約を満たす。
- **User Story 2**: migration の試験が、`0066` の前に失敗する（食い違う 0 番の追加、3 つの更新の形、batch の戻り）。一覧の無い古い予約、書く順、メニュー変更の既存の経路は成功する。静的な試験が、`reservations.service_id` だけを書く書き手を足すと失敗する。
- **User Story 3**: migration の試験が、`0067` の前に失敗する（持ち主の無い追加、持ち主の書き換え、ロックが残る予約の削除）。持ち主が存在するときの `slot_unavailable` と `customer_time_conflict` は変わらない。trigger の前のデータ（持ち主の無いロック）に migration を当てても、行と schema は変わらない。
- **workerd**: 7 つの trigger（`0066` に 2 つ、`0067` に 5 つ）が、workerd の D1 で、期待どおりに動く。失敗の文言が Worker に届き、`classifyReservationWriteError` が `null` を返し、`env.DB.batch` 全体が戻り、ロックが残る予約の削除が拒まれる。
- どの新しい `LIKE`・`GLOB` のパターンも 50 バイト以下（D1 は超えると拒否する。`node:sqlite` は拒否しないので、workerd の試験で実行する）。
- 試験が、変更前のコードで失敗することを先に確かめる（憲法 VI）。

## 2. 事前の確認（非公開側。読み取りだけ）

次の 9 本を、非公開側の手順（非公開の `docs/`）で、staging、本番の順に流す。読み取りだけ、1 回に 1 文、件数だけ。個人の値と店舗名は出さない。**結果（件数）は、この公開側の文書、PR、commit に書かない。非公開の ADR と「#623（非公開）」にだけ残す。** 2026-12-10 に本番を一度、読み取りだけで数え、止める条件になる件数はすべて 0 だった（件数は非公開の ADR に残す）。昇格の直前に、PF1（US3 の前）と PF5〜PF8（US1 の前）をもう一度流す。

- PF1 は US3 の PR のマージと昇格を止める。PF2 の `slot_lock_block_not_active` は、非公開側の運用の監視を出す前に 0。PF5〜PF8 は US1 の昇格を止める。PF6 は格上げする 2 列を決める。PF3・PF4・PF9 は参考で、結果を記録する。
- ISO の形の確認は、D1 の 50 バイトの制限のため、短い `GLOB '????-??-??T??:??:??.???Z'`（24 バイト）で書く。数字 1 桁ごとの文字クラスを並べない。
- 9 本は、全部の migration を当てた空の SQLite で、構文が通ることを確かめた。

### PF1. ロックの持ち主（User Story 3 を止める）

すべて 0 でなければ、US3 の PR をマージしない。昇格の直前にも再度流す。0 でないときは、まず、持ち主の無いロックを作る書き手を見つける。ロックの解放の履歴を書いて消す修復は、本番の書き込みなので、オーナーの承認を得てから行う。

```sql
SELECT
  (SELECT COUNT(*) FROM slot_locks l WHERE l.owner_type = 'reservation' AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.id = l.owner_id)) AS slot_lock_reservation_missing,
  (SELECT COUNT(*) FROM slot_locks l WHERE l.owner_type = 'external_block' AND NOT EXISTS (SELECT 1 FROM external_blocks b WHERE b.id = l.owner_id)) AS slot_lock_block_missing,
  (SELECT COUNT(*) FROM slot_locks WHERE owner_type NOT IN ('reservation', 'external_block')) AS slot_lock_other_owner_type,
  (SELECT COUNT(*) FROM customer_time_locks l WHERE NOT EXISTS (SELECT 1 FROM reservations r WHERE r.id = l.owner_id)) AS customer_time_lock_reservation_missing;
```

### PF2. ロックの持ち主の状態のずれ（参考。運用の監視の前に確かめる）

`slot_lock_block_not_active` は、運用の監視の項目（`orphaned_block_lock`、非公開側）を出す前に 0 でなければならない。ほかは結果を非公開の ADR に残すだけ。

```sql
SELECT
  (SELECT COUNT(*) FROM slot_locks l JOIN reservations r ON r.id = l.owner_id WHERE l.owner_type = 'reservation' AND r.status NOT IN ('pending_approval', 'confirmed')) AS slot_lock_reservation_terminal,
  (SELECT COUNT(*) FROM customer_time_locks l JOIN reservations r ON r.id = l.owner_id WHERE r.status NOT IN ('pending_approval', 'confirmed')) AS customer_time_lock_reservation_terminal,
  (SELECT COUNT(*) FROM slot_locks l JOIN external_blocks b ON b.id = l.owner_id WHERE l.owner_type = 'external_block' AND b.status <> 'active') AS slot_lock_block_not_active,
  (SELECT COUNT(*) FROM customer_time_locks l JOIN reservations r ON r.id = l.owner_id WHERE r.customer_id <> l.customer_id) AS customer_time_lock_customer_mismatch,
  (SELECT COUNT(*) FROM slot_locks l JOIN reservations r ON r.id = l.owner_id WHERE l.owner_type = 'reservation' AND (l.store_id <> r.store_id OR l.resource_id <> r.resource_id)) AS slot_lock_reservation_scope_mismatch,
  (SELECT COUNT(*) FROM slot_locks WHERE owner_type = 'external_block') AS slot_lock_block_total;
```

### PF3. ほかの持ち主を指す表（参考）

trigger を付けない判断の大きさを測る。結果を非公開の ADR に残す。

```sql
SELECT
  (SELECT COUNT(*) FROM calendar_sync_jobs j WHERE j.status IN ('queued', 'processing', 'retryable') AND ((j.owner_type = 'reservation' AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.id = j.owner_id)) OR (j.owner_type = 'external_block' AND NOT EXISTS (SELECT 1 FROM external_blocks b WHERE b.id = j.owner_id)))) AS sync_job_open_owner_missing,
  (SELECT COUNT(*) FROM calendar_sync_jobs j WHERE j.status NOT IN ('queued', 'processing', 'retryable') AND ((j.owner_type = 'reservation' AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.id = j.owner_id)) OR (j.owner_type = 'external_block' AND NOT EXISTS (SELECT 1 FROM external_blocks b WHERE b.id = j.owner_id)))) AS sync_job_closed_owner_missing,
  (SELECT COUNT(*) FROM google_calendar_outbound_writes w WHERE (w.owner_type = 'reservation' AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.id = w.owner_id)) OR (w.owner_type = 'external_block' AND NOT EXISTS (SELECT 1 FROM external_blocks b WHERE b.id = w.owner_id))) AS outbound_write_owner_missing;
```

### PF4. メニューの形とずれ（参考。`0066` は 0 を要求しない）

`primary_mismatch` と `missing_row0` が 0 より大きくても、行は書き換えない（次のメニュー変更が、そのずれた行を直す。`0066` が新しいずれを止める）。手作業でメニューを直した後に、もう一度流す。

```sql
SELECT
  (SELECT COUNT(*) FROM reservations) AS reservations_total,
  (SELECT COUNT(*) FROM reservations r WHERE NOT EXISTS (SELECT 1 FROM reservation_services rs WHERE rs.reservation_id = r.id)) AS legacy_no_list,
  (SELECT COUNT(*) FROM reservations r WHERE NOT EXISTS (SELECT 1 FROM reservation_services rs WHERE rs.reservation_id = r.id) AND r.status IN ('pending_approval', 'confirmed') AND datetime(r.start_at) > datetime('now')) AS legacy_no_list_active_future,
  (SELECT COUNT(*) FROM reservations r JOIN reservation_services rs ON rs.reservation_id = r.id AND rs.display_order = 0 WHERE rs.service_id <> r.service_id) AS primary_mismatch,
  (SELECT COUNT(*) FROM (SELECT reservation_id FROM reservation_services GROUP BY reservation_id HAVING MIN(display_order) <> 0)) AS missing_row0,
  (SELECT COUNT(*) FROM (SELECT reservation_id FROM reservation_services GROUP BY reservation_id HAVING MAX(display_order) + 1 <> COUNT(*))) AS non_contiguous_order,
  (SELECT COUNT(*) FROM (SELECT reservation_id FROM reservation_services GROUP BY reservation_id HAVING COUNT(*) > 1)) AS multi_menu_reservations;
```

### PF5. 包む比較が読む時刻が、日時として読めること（User Story 1 の昇格を止める）

すべて 0 でなければ、昇格しない。読めない値は、包んだ比較から黙って外れ、その LINE やカレンダーのジョブは取り出されず、数えられない。値の修復は本番の書き込みなので、オーナーの承認を得てから行う。

```sql
SELECT
  (SELECT COUNT(*) FROM notification_jobs WHERE status IN ('queued', 'retryable', 'processing') AND available_at IS NOT NULL AND datetime(available_at) IS NULL) AS notification_available_at_unreadable,
  (SELECT COUNT(*) FROM calendar_sync_jobs WHERE status IN ('queued', 'retryable', 'processing') AND available_at IS NOT NULL AND datetime(available_at) IS NULL) AS calendar_sync_available_at_unreadable,
  (SELECT COUNT(*) FROM notification_jobs WHERE status = 'dead' AND updated_at IS NOT NULL AND datetime(updated_at) IS NULL) AS notification_dead_updated_at_unreadable,
  (SELECT COUNT(*) FROM calendar_sync_jobs WHERE status = 'dead' AND updated_at IS NOT NULL AND datetime(updated_at) IS NULL) AS calendar_sync_dead_updated_at_unreadable,
  (SELECT COUNT(*) FROM google_calendar_events WHERE last_seen_at IS NOT NULL AND datetime(last_seen_at) IS NULL) AS event_last_seen_at_unreadable,
  (SELECT COUNT(*) FROM idempotency_keys WHERE scope = 'admin_action' AND updated_at IS NOT NULL AND datetime(updated_at) IS NULL) AS admin_action_updated_at_unreadable;
```

### PF6. 格上げする 2 列の形（User Story 1 の格上げを決める）

すべて 0 でなければ、その列は格上げせず、legacy として包む（`rate_limit_events` は 60 日の保持で消えるので、待ってもよい）。形だけを確かめる（数字であることまでは見ない）。

```sql
SELECT
  (SELECT COUNT(*) FROM rate_limit_events WHERE occurred_at NOT GLOB '????-??-??T??:??:??.???Z') AS rate_limit_occurred_at_non_iso,
  (SELECT COUNT(*) FROM google_calendar_import_jobs WHERE next_run_at NOT GLOB '????-??-??T??:??:??.???Z') AS import_next_run_at_non_iso;
```

### PF7. ISO の列（予約・ブロック・ロック・休業・ジョブの期限）の形

すべて 0 でなければならない。0 でないものは障害で、二重予約を防ぐ一意の制約は、この文字の形に依る。

```sql
SELECT
  (SELECT COUNT(*) FROM reservations WHERE start_at NOT GLOB '????-??-??T??:??:??.???Z' OR end_at NOT GLOB '????-??-??T??:??:??.???Z' OR pending_expires_at NOT GLOB '????-??-??T??:??:??.???Z') AS reservation_times_non_iso,
  (SELECT COUNT(*) FROM external_blocks WHERE start_at NOT GLOB '????-??-??T??:??:??.???Z' OR end_at NOT GLOB '????-??-??T??:??:??.???Z') AS block_times_non_iso,
  (SELECT COUNT(*) FROM slot_locks WHERE slot_at NOT GLOB '????-??-??T??:??:??.???Z' OR expires_at NOT GLOB '????-??-??T??:??:??.???Z')
    + (SELECT COUNT(*) FROM customer_time_locks WHERE slot_at NOT GLOB '????-??-??T??:??:??.???Z' OR expires_at NOT GLOB '????-??-??T??:??:??.???Z') AS lock_times_non_iso,
  (SELECT COUNT(*) FROM store_closures WHERE starts_at NOT GLOB '????-??-??T??:??:??.???Z' OR ends_at NOT GLOB '????-??-??T??:??:??.???Z') AS closure_times_non_iso,
  (SELECT COUNT(*) FROM notification_jobs WHERE locked_until NOT GLOB '????-??-??T??:??:??.???Z')
    + (SELECT COUNT(*) FROM calendar_sync_jobs WHERE locked_until NOT GLOB '????-??-??T??:??:??.???Z')
    + (SELECT COUNT(*) FROM google_calendar_import_jobs WHERE locked_until NOT GLOB '????-??-??T??:??:??.???Z') AS job_locked_until_non_iso;
```

### PF8. ほかの ISO の列の形

すべて 0 でなければならない。0 でない列は、ISO の列の登録から外して legacy にし、その列の比較を包んでから US1 を出す。

```sql
SELECT
  (SELECT COUNT(*) FROM idempotency_keys WHERE expires_at NOT GLOB '????-??-??T??:??:??.???Z') AS idempotency_expires_at_non_iso,
  (SELECT COUNT(*) FROM google_calendar_outbound_writes WHERE expires_at NOT GLOB '????-??-??T??:??:??.???Z')
    + (SELECT COUNT(*) FROM auth_states WHERE expires_at NOT GLOB '????-??-??T??:??:??.???Z') AS outbound_and_auth_expires_at_non_iso,
  (SELECT COUNT(*) FROM google_calendar_channels WHERE expiration_at NOT GLOB '????-??-??T??:??:??.???Z') AS channel_expiration_at_non_iso,
  (SELECT COUNT(*) FROM google_calendar_event_history WHERE captured_at NOT GLOB '????-??-??T??:??:??.???Z') AS event_history_captured_at_non_iso,
  (SELECT COUNT(*) FROM line_identities WHERE last_friend_checked_at NOT GLOB '????-??-??T??:??:??.???Z') AS line_friend_checked_at_non_iso;
```

### PF9. 包む比較の影響と、索引の検索を失う集合の大きさ（参考）

形の割合と、待ち行列の行数を測る。結果を非公開の ADR に残す。

```sql
SELECT
  (SELECT COUNT(*) FROM google_calendar_events WHERE substr(last_seen_at, 11, 1) = 'T') AS event_last_seen_iso,
  (SELECT COUNT(*) FROM google_calendar_events WHERE substr(last_seen_at, 11, 1) = ' ') AS event_last_seen_sqlite,
  (SELECT COUNT(*) FROM notification_jobs WHERE status = 'dead' AND substr(updated_at, 11, 1) = ' ') AS dead_notification_sqlite_updated_at,
  (SELECT COUNT(*) FROM calendar_sync_jobs WHERE status = 'dead' AND substr(updated_at, 11, 1) = ' ') AS dead_calendar_sync_sqlite_updated_at,
  (SELECT COUNT(*) FROM notification_jobs WHERE status IN ('queued', 'retryable', 'processing') AND substr(available_at, 11, 1) = ' ') AS live_notification_sqlite_available_at,
  (SELECT COUNT(*) FROM calendar_sync_jobs WHERE status IN ('queued', 'retryable', 'processing') AND substr(available_at, 11, 1) = ' ') AS live_calendar_sync_sqlite_available_at,
  (SELECT COUNT(*) FROM notification_jobs WHERE status IN ('queued', 'retryable')) AS live_notification_jobs,
  (SELECT COUNT(*) FROM calendar_sync_jobs WHERE status IN ('queued', 'retryable')) AS live_calendar_sync_jobs;
```
## 3. staging の通し（User Story 2 と 3 のそれぞれで。trigger が入った状態で）

trigger は無効にできず、事前の確認の 0 件は、書き込みが通ることを示さない。US2 の trigger だけが入った staging と、US3 の trigger が入った staging（US2 は本番に昇格済み）の、それぞれで通す。

**前提**: 通す前に、staging の店舗のカレンダーが、本番のどのカレンダーとも違うことを、値を出さずに、読み取りだけで確かめる（同じなら通さない）。架空のお客様と先の日付を使う。電話番号が既存のお客様と同じだと、その方の予約になるので、使われていない番号にする。テストの予約は、非公開側の決めに従い、消さずに残す（お客様の削除の通しだけは、そのために作った架空のお客様を消す）。

staging の管理画面と公開の予約ページで、画面から、次の経路を通す。

1. 公開の予約ページで予約する（枠と、お客様の時間のロックが付く）。
2. 管理画面で予約を作る。
3. 管理画面で、その予約の日時を変更する（ロックが動く）。
4. 管理画面で、その予約のメニューを変更する（`service_id` と一覧が変わる）。
5. 管理画面で、ブロックを作り、取り消す（ブロックのロックが付き、消える）。
6. 予約を承認・取り消す（ロックの付け替えと解放）。
7. 管理画面で、そのために作った架空のお客様を削除する（ロックが先に消えてから、予約が消える）。

それぞれで、画面にエラーが出ず、Sentry に `reservation_primary_service_mismatch`、`lock_owner_missing`、`lock_owner_immutable`、`reservation_has_locks` が出ないことを確かめる。通しは、staging の管理画面を開けるブラウザで行う。ログイン画面が出たら、資格情報は入れずに止める。

## 4. 昇格の後の確認（非公開側。読み取りだけ）

- **User Story 1**: Sentry とログが静か。staging の LINE とカレンダーの待ち行列が減る。次の日次のまとめとずれの検知が、普通の値を出す。
- **User Story 2**: 読み取りの `SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'trg_reservation_services_primary_%'` が、staging と本番で 2 行を返す。
- **User Story 3**: 同じ形で `trg_slot_locks_owner_%`、`trg_customer_time_locks_owner_%`、`trg_reservations_delete_requires_released_locks` を数え、合計 5 つ。Sentry に新しい文言が出ず、次の運用の監視が緑。
- 3 つとも、既存の行が 1 行も書き換わっていない（trigger の追加だけ）。結果は非公開側に日付つきで書く（件数は公開側に書かない）。
