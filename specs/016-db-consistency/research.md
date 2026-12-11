# Research: データの整合を DB で守る

## R1. 時刻の列の分類と、比べ方の規約

- **Decision**: 時刻の列を ISO の列と legacy の列に分け、分類は、すべての migration を当てた schema から試験が作る（`test/db-consistency-guards.test.ts`）。ISO の列は、既定値の無い列と、格上げした 2 列。legacy の列は、`DEFAULT CURRENT_TIMESTAMP` の列と、既定値が無くても legacy の値が入る 4 列。legacy の列は両辺を `datetime()` で包んで比べる。
- **Rationale**: 全アプリの書き手は `toIso()`（ミリ秒と `Z` の 24 文字）で書くが、`DEFAULT CURRENT_TIMESTAMP` の列は、書き手が値を渡さないと `YYYY-MM-DD HH:MM:SS` になる。1 つの表に両方が入る列があり（`notification_jobs.available_at` と `notification_jobs.updated_at`、`google_calendar_events.last_seen_at` など）、文字のまま比べると、空白（0x20）が `T`（0x54）より小さいので、同じ UTC の日の中で順が逆になる。試験が schema から分類を作れば、新しい列が分類なしで入らない。
- **Alternatives considered**: (a) 列の一覧を手で持つ → 新しい列が漏れる。(b) 値を epoch にする → 全部の列と読み手を変える。(c) 全部の列を `datetime()` で包む → ISO の列（予約の時刻、ロックの時刻）の範囲の索引の検索を失い、二重予約の一意の制約が前提にする文字の形も曖昧にする。

## R2. DB の既定値は変えない

- **Decision**: `DEFAULT CURRENT_TIMESTAMP` は変えない。新しい表と列には、`CURRENT_TIMESTAMP` の既定値を付けず、アプリが ISO を書く（`0061`・`0062` と同じ形）。既定値が要るときは、`CREATE TABLE` の `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))` だけを使う。
- **Rationale**: SQLite は、列の既定値を変えるのに表の作り直しが要る。`ALTER TABLE ADD COLUMN` は定数でない既定値を受け付けない。D1 は外部キーを常に有効にするので、子の行を持つ表（店舗、顧客、予約など）を作り直すと、連鎖の削除が子の行を消す。これまで、子の行を持つ表を作り直した migration は無い。
- **legacy の列を ISO の列に移す道**: expand（`src` と trigger のすべての書き手が ISO を書く。`0060` の trigger は新しい migration で作り直す）→ migrate（古い形式の行が掃除で消えたことを本番の読み取りで確かめる。backfill はオーナーが決める）→ contract（試験の分類を移す）。この spec は expand の前までで、migration を持たない。

## R3. 格上げは 2 列だけ、`calendar_sync_jobs.available_at` は legacy のまま

- **Decision**: ISO の列に格上げするのは `rate_limit_events.occurred_at` と `google_calendar_import_jobs.next_run_at`。`calendar_sync_jobs.available_at` は legacy のままで、`src/google/calendar-sync.ts` の 2 か所（取り出しの SELECT と UPDATE）を同時に包む。
- **Rationale**: 2 列は、trigger を含むすべての書き手が ISO を書き、どの migration もこの 2 つの表に書かない（`migrations/` を検索して確かめた）。試験に、この 2 つの表に書く migration が無いことの確認（tripwire）を足す。一方、`0060` の `trg_store_closures_cancel_linked_block` は、`calendar_sync_jobs` の行を足すとき、`available_at` に legacy の形の値を写す。格上げすると、その行が取り出しの比較で、同じ日の ISO の行と順が逆になる。設計の検証で、取り消した連動のブロックの後に legacy の形の値が残ることを再現した。
- **格上げの事前の確認**: 本番の 2 列がすべて ISO の形であること（`quickstart.md` の PF6）。0 でなければ、その列を格上げせず、legacy として包む。`rate_limit_events` は 60 日の保持で消えるので、待つ道もある。
- **Alternatives considered**: `0060` の trigger を新しい migration で作り直し、`available_at` を ISO で書かせる → trigger の書き換えで、この spec の範囲が増える。legacy のまま包むほうが小さい。

## R4. 包んだ比較の実行計画

- **Decision**: 包んだ後も、待ち行列の取り出し（`notification_jobs` と `calendar_sync_jobs` の、`status` と `available_at` の索引）が、`status` の前置の検索を保つことを、実行計画の試験で固定する。`test/helpers/hot-path-indexes.ts` の問い合わせの一覧に、2 つの取り出しの問い合わせを足し、`status=?` の検索を確かめる。
- **Rationale**: `datetime(列)` の比較は、列の範囲の検索を失い、`status` の前置の検索だけが残る。設計の検証で、カレンダー同期の取り出しの実行計画が `status=?` の複数索引の検索になることを見た。待ち行列の `queued`・`retryable` の行は少ないので、`status` で絞れば十分。逆に、`status` の検索も失うと、表の全体を読む。包みの結果が重くなったら、式の索引（`0063` と同じ形）か、ISO の列への移行（R2）で戻す。
- **既存の問い合わせ**: `Q9 recent dead notification jobs`（`test/helpers/hot-path-indexes.ts`）は、包んだ後の本番の問い合わせに合わせて直す。取り出しの問い合わせの試験は、今は無い（足す）。
- **統計との関係**: D1 は既定では統計の表（`sqlite_stat1` など）を持たず、その間は、包んだ通知の取り出しの計画が、どちらの枝も `status=?` の索引の検索になる（包む前は `status=? AND available_at<?` の範囲の検索。非公開側で読み取りの `EXPLAIN QUERY PLAN` で確かめ、記録は非公開の ADR に残す）。統計が入ると、計画が表の全体の読み取りに変わりうる（D1 の読み取りの件数に響く）。式の索引を足す条件は、(a) 待ち行列の `queued`・`retryable` の行が大きく増えたとき、(b) `ANALYZE` か `PRAGMA optimize` を流すとき（その前に足す）。足すなら `CREATE INDEX IF NOT EXISTS ... ON notification_jobs(status, datetime(available_at))`（`calendar_sync_jobs` も同じ）で、比べ方と同じ関数を使う。別の migration の PR にする（US1 には migration を入れない）。
- **その後（T051、2026-12-11）**: `0068` で、上の形の式の索引を足した。Q10・Q11 は `(status=? AND <expr><?)` の検索を期待し、`ANALYZE` の後も同じ索引を使うことを、`node:sqlite` と D1 の試験で固定した。

## R5. `src/admin/recurring-commit.ts` の包みの証拠

- **Decision**: この比較（`idempotency_keys.updated_at` と束縛の ISO の値）も、規約のために包む。専用の振る舞いの試験は付けず、規約の試験の `src` の走査（今のコードで失敗する）を、変更前に失敗する証拠とする。二重の commit が起きるとは書かない。包む関数は `julianday()` にする。アプリはリースの切れをミリ秒で判定するので、`datetime()` で秒に丸めると、同じ秒の中で SQL とアプリの判定が食い違う。比べ方もアプリに合わせ、`julianday(updated_at) IS NULL OR julianday(updated_at) <= julianday(?)` にする（アプリは、`Date.parse()` で読めない値と、`now - updated_at` がリースにちょうど等しいときも期限切れとする。2026-12-10 のレビューで、それぞれ試験を足した）。同じ秒の中の境（`updated_at` が `…T10:00:00.900Z`、期限が `…T10:00:00.950Z`）で取れることの試験を足し、`datetime()` に戻すと失敗するようにする（変更前の文字の比較でも通るので、変更前に失敗する証拠は走査の試験のまま）。
- **Rationale**: 古い版は、実行環境の時間帯が UTC でないときだけ、legacy の形の `updated_at` を、ISO の値と同じ UTC の日の中で誤って比べうる。UTC の試験は変更前でも通るので、専用の試験は、変更前に失敗しない（憲法 VI の「変更前に失敗する試験」を満たさない）。走査の試験は変更前に失敗する。

## R6. メニュー（User Story 2）の読み手と書き手

- **書き手**（`reservation_services` を書く）: `src/reservations/public-submit.ts`（予約の追加）、`src/admin/reservation-create.ts`（予約の追加）、`src/admin/reservation-menu-change.ts`（一覧を消して書き直す。先に `reservations.service_id` を更新する）。`reservations.service_id` を書くのも、この 3 つ。
- **読み手**: `src/admin/operations.ts`、`src/admin/reservation-create.ts`、`src/admin/reservation-menu-change.ts`、`src/admin/reservations.ts`、`src/admin/settings-services.ts`、`src/google/calendar-sync.ts`、`src/reservations/my-reservations.ts`、`src/reservations/public-submit.ts`。一覧の無い古い予約は、読み手が `services.name` で埋める。カレンダーの題名だけは「メニュー未登録」になる（この spec は直さない）。
- **Decision**: 正本は `reservation_services`、`reservations.service_id` は 0 番の写し。`0066` は、`reservation_services` の追加と更新の AFTER trigger だけ。
- **Rationale**: メニュー変更は、先に `service_id` を更新してから一覧を書き直すので、`reservations` 側に trigger を付けると、変更の途中で失敗する。同じ理由で、`reservation_services` の削除（一覧を全部消す）にも付けない。AFTER にすると、`0056` の店舗の検査と、一意・外部キーの失敗の文言は変わらない。`service_id` は、サービスの削除と無効化の守り（`ON DELETE RESTRICT`）にも使うので、列を消せない。
- **Alternatives considered**: (a) 一覧の無い予約に一覧を作る backfill → 本番の書き込みで、写しを作り出し、`current` の印が消え、カレンダーの文言が変わる。(b) 運用の監視に、食い違いの項目を足す → 表示のずれだけで、直す手段が本番の書き込みしか無く、監視が赤のまま残る。(c) `service_id` を nullable にして消す → 表の作り直し（R2）。
- **残る穴**: アプリの外の `UPDATE reservations SET service_id` と、0 番の無い一覧は止まらない。`src` の書き手は、静的な試験（`reservations.service_id` を書くファイルは `reservation_services` も書く）で止める。

## R7. ロック（User Story 3）の書き手と、持ち主の種類

- **書き手**（`slot_locks` と `customer_time_locks` を追加・更新・削除する `src` のファイル）: `src/reservations/transitions.ts`、`src/reservations/public-submit.ts`、`src/reservations/expiration.ts`、`src/reservations/auto-complete.ts`、`src/google/import-sync.ts`、`src/admin/reservation-create.ts`、`src/admin/reservations.ts`、`src/admin/external-blocks.ts`、`src/admin/sync-recovery.ts`、`src/admin/customer-merge.ts`、`src/admin/customer-delete.ts`、`src/admin/conflict-resolutions.ts`、`src/routes/admin-api.ts`、`src/retention-sweep.ts`。どの書き手も、持ち主の行を同じ batch でロックより先に書き、ロックを予約の削除より先に消す（設計の検証と、`quickstart.md` の通しで確かめる）。
- **Decision**: `0067` は、5 つの trigger だけ（`data-model.md`）。表の作り直しも、専用の nullable な外部キーへの分離もしない。
- **Rationale**: 専用の外部キーに分けるには、列の追加、本番の行の backfill、INSERT の書き換え、「どれか 1 つ」の `CHECK` のための、ロックの表（ホットな表）の作り直し、2 段の公開が要る。trigger なら、書き手を変えずに同じ保証が付く。見直す条件は、持ち主の種類を足すとき、ロックの表を別の理由で作り直すとき、trigger の検査が D1 の CPU や遅さに出たとき（非公開の ADR に残す）。
- **`external_blocks` の削除に guard を付けない**: 店舗や資源の削除の連鎖が、ブロックをロックより先に消すことがあり、guard が連鎖を止める。
- **ほかの持ち主を指す表**: `calendar_sync_jobs` と `google_calendar_outbound_writes` には trigger を付けない（書き手が多く、取り出しが持ち主を join するので、持ち主の無いジョブは Google に書かない）。`slot_lock_history`、`audit_logs`、`idempotency_keys` は、対象が消えても残す記録。件数は、非公開側の事前の確認（PF3）で記録する。
- **文言**: `lock_owner_missing`、`lock_owner_immutable`、`reservation_has_locks`。`src/reservations/write-error.ts` は、文言に `store_closed`、`slot_locks`、`customer_time_locks` が含まれるかで分類するので、含めない。分類されない失敗は、500 になって Sentry に出る（予約の書き込みの失敗を黙らせない）。

## R8. D1 の `LIKE`・`GLOB` の長さの制限

- **Decision**: 新しい SQL（migration、trigger、試験の SQL、事前の確認）は、workerd の D1（`test/*.worker.test.ts`）で実行する。`LIKE`・`GLOB` のパターンは 50 バイト以下にする。ISO の形の確認は `GLOB '????-??-??T??:??:??.???Z'`（24 バイト）。
- **Rationale**: D1 は、50 バイトを超える `LIKE`・`GLOB` のパターンを「LIKE or GLOB pattern too complex」で拒否する。workerd の D1 も同じ。`node:sqlite` は拒否しないので、手元の試験だけでは見つからない。数字 1 桁ごとの文字クラスを並べた ISO の形の確認は、この制限を超える。
- **限界**: `GLOB '????-??-??T??:??:??.???Z'` は、形（長さ、`-`、`T`、`:`、`.`、`Z` の位置）だけを確かめ、数字であることまでは確かめない。形が崩れた値（空白の区切り、ミリ秒なし）は検出できる。

## R9. staging の通し（trigger は無効にできない）

- **Decision**: US2 と US3 のそれぞれで、trigger が入った staging の管理画面と公開の予約ページで、全部の書き込みの経路を、架空のお客様と先の日付で通す（`quickstart.md` の 3）。
- **Rationale**: trigger は切り替えの後ろに置けず、事前の確認の 0 件は、書き込みが通ることを示さない（既存のロックや行を見ているだけ）。書き込みの経路の通しだけが、trigger と実際の書き手の組み合わせを確かめる。staging のテスト予約は、非公開側の決めに従い、架空の顧客と先の日付にして、オーナーの実機の確認のために消さずに残す。保存は、その店舗の Google カレンダーへ書き出されるので、通す前に、staging の店舗のカレンダーが本番のどのカレンダーとも違うことを、値を出さずに読み取りだけで確かめる。

## R10. 順番と番号

- **Decision**: 公開側は、spec の PR（文書だけ）→ US1 時刻の PR → US2 メニューの PR（`0066`）→ US3 ロックの PR（`0067`）。非公開側の採用は、公開の merge commit を 1 つずつ、merge の順に。採用が migration を持つときは、`src` を持たない。
- **Rationale**: US1 のガードが、`0064` より後の migration を調べるので、US2 と US3 の SQL を先に調べられる。US2 は止まる条件が無い。US3 は事前の確認がすべて 0 であること、staging の通し、運用の監視の用意（非公開側）が条件。1 つの PR に migration を 1 つ（憲法 V）。番号は main の最新の次。T051 の索引が `0068` を使うので、公開 #38（draft）は `0069` 以降へ番号を変える。
- **競合の見込み**: 公開 #151（spec 015 の掃除の PR）は、US3 が直す `test/retention-sweep.test.ts` を変える。US3 の PR は、#151 の merge の後に rebase する。

## R11. 事前の確認の SQL（`quickstart.md`）

- **Decision**: 9 本（PF1〜PF9）。どれも読み取りだけ、1 回に 1 文、複合の `SELECT`（`UNION` など）を使わない。ISO の形は R8 の短い `GLOB`。
- **Rationale**: 結果は件数だけにする。PF1・PF2（ロック）、PF5〜PF8（時刻）が本番への昇格の条件で、PF3・PF4・PF9 は参考。結果は非公開の ADR と非公開の issue にだけ残す。

## R12. この文書の時点で確かめていないこと

- 本番と staging の件数（非公開側で確かめる）、実際の D1 での migration の適用（`0056`・`0060`・`0064` が先例）、公開側の `knip`・型検査・Sonar の、新しいファイルでの結果、非公開側の `public-source verify`、非公開側だけの試験の fixture の修正（US3 の PR の前に scratch で数える）、self-hosted のランナーの時間帯。
