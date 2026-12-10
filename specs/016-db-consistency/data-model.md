# Data Model: データの整合を DB で守る

表の列の追加・変更は無い。trigger を 7 つ足す（`0066` に 2 つ、`0067` に 5 つ）。時刻の列の分類は、試験が schema から作る。

## 時刻の列の分類（User Story 1、migration なし）

| 分類 | 列 | 書き方と比べ方 |
|---|---|---|
| ISO の列 | 既定値の無い時刻の列（`reservations.start_at`、`reservations.end_at`、`reservations.pending_expires_at`、`external_blocks.start_at`、`external_blocks.end_at`、`slot_locks.slot_at`、`slot_locks.expires_at`、`customer_time_locks.slot_at`、`customer_time_locks.expires_at`、`idempotency_keys.expires_at`、`notification_jobs.locked_until`、`calendar_sync_jobs.locked_until` など） | アプリが `toIso()` の ISO（24 文字）で書く。ISO の束縛の値や ISO の `strftime` と文字のまま比べてよい（索引の範囲の検索が効く）。 |
| ISO の列（格上げ） | `rate_limit_events.occurred_at`、`google_calendar_import_jobs.next_run_at` | 既定値は `CURRENT_TIMESTAMP` のままだが、trigger を含むすべての書き手が ISO を書く。どの migration もこの 2 つの表に書かない（試験で固定）。 |
| legacy の列 | `DEFAULT CURRENT_TIMESTAMP` の列（`notification_jobs.available_at`、`notification_jobs.updated_at`、`calendar_sync_jobs.available_at`、`calendar_sync_jobs.updated_at`、`google_calendar_events.last_seen_at` など） | 形式が混ざる。両辺を同じ関数で包んで比べる。 |
| legacy の列（既定値なし） | `google_calendar_events.last_imported_at`、`google_calendar_events.google_updated_at`、`google_calendar_event_history.google_updated_at`、`google_calendar_import_jobs.resume_time_min` | 既定値は無いが、legacy の値か提供元の文字列が入る。legacy と同じに扱う。 |
| 瞬間でない列 | `customer_visits.visited_at`（日付だけの値もある）、`store_business_hours.opens_at`、`store_business_hours.closes_at`、バックアップの表の `old_visited_at` | 比べ方の規約の対象外。 |

`calendar_sync_jobs.available_at` は legacy のままにする。`0060` の trigger（`trg_store_closures_cancel_linked_block`）は、`calendar_sync_jobs` に行を足すとき、`available_at` に `external_blocks.updated_at` の値を写す。同じ trigger が、その直前に `updated_at` を `CURRENT_TIMESTAMP` で書くので、値は legacy の形になる。格上げすると、legacy の形の値が ISO の列に入る。

### 比べ方の規約

| 左辺 | 右辺 | 書き方 |
|---|---|---|
| ISO の列 | ISO の束縛の値、ISO の `strftime` | そのまま比べる。 |
| legacy の列 | 束縛の値、時刻の関数、別の列 | `datetime(列) <op> datetime(右辺)`（ミリ秒の順が要るときは `julianday()`）。 |
| どちらでも | `datetime()` の結果と ISO の値 | 混ぜない。 |
| 既定値だけで書かれる legacy の列 | 同じ列（別の行） | そのまま比べてよい（形が 1 つ）。`notification_jobs.created_at` と `google_calendar_import_jobs.created_at` の行の並び。 |

`datetime()` は読めない値に NULL を返す。NULL の行は、包んだ比較から外れる。

### 包む 9 か所（`src`）

| 場所 | 列 | 対象の問い合わせ |
|---|---|---|
| `src/google/import-sync.ts` | `google_calendar_events.last_seen_at` | カレンダーのずれの件数 |
| `src/notifications/daily-ops-summary.ts`（2 か所） | `notification_jobs.updated_at`、`calendar_sync_jobs.updated_at` | 24 時間の窓の失敗（`dead`）の件数 |
| `src/line/notifications.ts`（3 か所） | `notification_jobs.available_at` | 待ち行列の取り出しの 2 つの枝と、取り出しの UPDATE（3 つを同時に変える） |
| `src/admin/recurring-commit.ts` | `idempotency_keys.updated_at` | 失敗・開始済みの鍵の再取得 |
| `src/google/calendar-sync.ts`（2 か所） | `calendar_sync_jobs.available_at` | 取り出しの SELECT と UPDATE（2 つを同時に変える） |

## reservations と reservation_services（User Story 2、migration `0066`）

| 列 | 使い方 |
|---|---|
| `reservations.service_id` | `NOT NULL`、`services(id)` を `ON DELETE RESTRICT` で指す。`reservation_services` の 0 番の写し。一覧の無い古い予約の唯一のメニュー。API の `serviceId`、サービスの削除と無効化の守りにも使う。 |
| `reservation_services.display_order` | `INTEGER`、`CHECK (display_order >= 0)`。昇順が並び。0 が主のメニュー。`UNIQUE (reservation_id, display_order)`。 |
| `reservation_services.service_id` | `NOT NULL`、`services(id)` を `ON DELETE RESTRICT` で指す。`PRIMARY KEY (reservation_id, service_id)`。 |
| `reservation_services.reservation_id` | `NOT NULL`、`reservations(id)` を `ON DELETE CASCADE` で指す。 |

### trigger（`0066`）

| 名前 | 起きるとき | 条件 | 結果 |
|---|---|---|---|
| `trg_reservation_services_primary_insert` | `reservation_services` の追加の後 | `display_order = 0` で、同じ予約の `reservations.service_id` が新しい行の `service_id` と違う | `RAISE(ABORT, 'reservation_primary_service_mismatch')` |
| `trg_reservation_services_primary_update` | `reservation_id`・`service_id`・`display_order` の更新の後 | 同じ | 同じ |

- `reservations` と、`reservation_services` の削除には、trigger を付けない。メニュー変更は、`service_id` を先に更新し、一覧を全部消してから書き直す。
- 一覧の行が 1 つも無い予約（0006 より前）は、有効のまま。検査も backfill も無い。

### 不変条件

| 状態 | 条件 |
|---|---|
| 一覧がある予約 | 0 番の行の `service_id` が、`reservations.service_id` と同じ（DB が、これからの書き込みで守る） |
| 一覧がない予約 | `reservations.service_id` が唯一のメニュー |
| 書く順 | 同じ batch で、`reservations` の `service_id` を先に、0 番の行を後に |

## slot_locks、customer_time_locks、reservations（User Story 3、migration `0067`）

| 列 | 使い方 |
|---|---|
| `slot_locks.owner_type` | `CHECK (owner_type IN ('reservation', 'external_block', 'admin_hold'))`。持ち主の種類。 |
| `slot_locks.owner_id` | 持ち主の id。外部キーは無い。 |
| `customer_time_locks.owner_type` | 持ち主の種類（実際の値は `reservation`）。 |
| `customer_time_locks.owner_id` | 持ち主の予約の id。外部キーは無い。 |

### trigger（`0067`）

| 名前 | 起きるとき | 条件 | 文言 |
|---|---|---|---|
| `trg_slot_locks_owner_insert` | `slot_locks` の追加の前 | 持ち主が `reservation` なら `reservations`、`external_block` なら `external_blocks` に行が無い（`admin_hold` は常に） | `lock_owner_missing` |
| `trg_customer_time_locks_owner_insert` | `customer_time_locks` の追加の前 | `reservations` に `owner_id` の行が無い | `lock_owner_missing` |
| `trg_slot_locks_owner_immutable` | `owner_type`・`owner_id` の更新の前 | 値が変わる | `lock_owner_immutable` |
| `trg_customer_time_locks_owner_immutable` | 同じ | 値が変わる | `lock_owner_immutable` |
| `trg_reservations_delete_requires_released_locks` | `reservations` の削除の前 | 2 つのロックの表のどちらかに、その予約が持ち主のロックが残る | `reservation_has_locks` |

- 文言は `slot_locks`、`customer_time_locks`、`store_closed` を含まない（書き込みの失敗の分類は部分一致で決まる）。
- `external_blocks` の削除には guard を付けない。店舗や資源の削除の連鎖は、ブロックをロックより先に消すことがあり、guard が連鎖を止める。
- 外部キーの連鎖は、`reservations` の削除を起こさないので、直接の `DELETE` だけがこの trigger を動かす。お客様の削除は、ロックを同じ batch の前の方で消す。

### 持ち主の種類ごとの不変条件

| 持ち主の種類 | 条件 | DB が守る |
|---|---|---|
| `reservation` | 持ち主の行がある | 守る（`0067`） |
| `reservation` | 予約が `pending_approval` か `confirmed` の間だけロックがある。終端にする batch が消す。日次の掃除が 1 日の猶予の後に解放する | 守らない（掃除と監視） |
| `reservation` | `store_id`・`resource_id` は予約と同じ。`slot_at` は `[start_at, end_at)` の 5 分刻み。お客様の時間のロックの `customer_id` は予約の `customer_id` と同じ | 守らない（書き手が守る） |
| `external_block` | 持ち主の行がある | 守る（`0067`） |
| `external_block` | ブロックが `active` の間だけロックがある。取り消しは同じ transaction でロックを消す | 守らない（非公開側の運用の監視） |
| `admin_hold` | 使わない。持ち主の表も書き手も無い。`CHECK` の値は表の作り直しが要るので残す | 常に拒む（`0067`） |
