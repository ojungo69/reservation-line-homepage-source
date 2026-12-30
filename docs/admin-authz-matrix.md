# Admin API 認可マトリクス

`/api/admin/*` の各エンドポイントについて role × data scope × server-side ガード位置を表にした、認可の正本ドキュメント。「frontend で button を hide するだけに頼らず、server 側 (各 service 関数の最初の guard) で誰が何をできるかを確認する」ための参照。元々は Phase 0b の実装ガイドとして作られたが、現在は実装済みエンドポイントの**現状の認可を記録する生きたドキュメント**として保守する（下記の予約系の「Phase 0b 作業」列など一部に当時の作業計画が残るが、ガード自体は実装済み）。

> 2026-06-08 更新: 設定 (settings) / 店舗ログイン (store-logins, #308) / LINE友だち (line-friends, #291-292) の write 系 約19操作を追記し、旧「Phase 4 で write 系を追加時に owner+ ガード」という将来形を実装済みの現在形に置き換えた。
>
> 2026-08-09 更新: `createApp()` の登録ルートと本表の突合テスト (`test/admin-authz-matrix-sync.test.ts`) を追加し、未記載エンドポイントの追記・幽霊記載の削除・`POST/PUT/DELETE` 略記の行分割を実施した。
>
> 2026-08-26 更新: 顧客の手動登録・アーカイブ/復元・ブロック/解除を staff に開放し、店舗スコープの定義に `customers.created_store_id` を足した (specs/006)。⚠️ 突合テストはエンドポイント集合しか見ておらず role 列も前文も検査しないので、認可の変更はレビューで本表の更新を確認すること。
>
> 2026-08-30 更新: 顧客タブにオーナー承認のワンタイムコード・ゲートを追加した (specs/008)。staff は店舗スコープに**加えて**、オーナー宛メールに届く 6 桁コードを検証して得た 12 時間の承認を持たない限り顧客系 API を通れない。owner / system_admin は対象外。 (2026-10-14 撤去)
>
> 2026-10-14: 顧客タブのオーナー承認コードを撤去。staff は自店舗スコープのみ。代わりに staff の顧客一覧表示を JST の 1 日 1 行 `customer.list_view` として監査に残す (顧客データは含めない)。

## Role 定義

| role | 想定ユーザ | アクセス対象 |
|---|---|---|
| `staff` | 店舗スタッフ (iPad) | 自店舗の予約業務 (全期間 readonly + 承認/却下/完了/no-show/来店なし訂正/キャンセル/reschedule/メニュー変更)。日付制限なし・店舗 scope のみ (2026-07-14 当日ガード撤廃) |
| `owner` | オーナー | 全店舗 / 全期間 / 設定編集 |
| `system_admin` | 開発者 | owner + audit metadata 完全表示 + 同期障害対応 |

`src/admin/access.ts` で Cloudflare Access JWT により利用者を検証し、`admin_users` から現在の `AdminUser.role` を取得する。画面の表示制御だけに依存せず、各 service のガードと書き込み時の認可条件で権限を確認する。

## 認可マトリクス

2026-09-12 (specs/012): 顧客block/unblock/archive/unarchive/統合/完全削除、共通予約7アクション、設定20操作では、書込と同じD1 batch内でactorのactive・role・staff所属・店舗を再照合する。失効が先に確定した場合は部分書込を残さず、現在も失効していれば既存の403へ対応付ける。直後に同一権限へ復帰していれば既存競合エラーとなる場合がある。設定の早期昇格拒否監査も同じactor条件で書く。この時点の対象一覧は このマトリクスの該当操作。


2026-09-14: PR #704のプロフィールに続き、顧客メモ・来店施術メモ・手動顧客登録・手動来店追加/編集/削除・予約作成/日時変更・キャンセル料未納変更の9操作にも同じactor検査を適用。顧客メモは更新時の3条件の店舗紐付け、来店メモは現在の来店店舗と有効/非archive/非merge状態、予約作成の既存顧客再利用は予約INSERT前のcanonical状態と店舗紐付けを確認する。新予約自身で所属を作って権限検査を通すことはできない。日時変更は対象店舗を保持し、キャンセル料は更新時にもstaffの店舗を照合する。権限失効では全batchをrollbackする。既に成功した冪等リプレイの契約は変更しない。

2026-09-29 (specs/015): #664の残19ルート（同期・競合解消・外部ブロック・LINE友だち・顧客タブ承認・push・繰り返し作成・管理起動auto-complete）にも同じ書込時actor検査を適用する。claim、分割batch、最終監査も対象にし、権限失効後の新たな業務副作用を拒否する。失効前に完了した部分成功は保持し、自分が取得したclaimの解除や発行したchallengeの補償は失効後も行う。外部メール／push／provider読取は直前に最新actorを検査するが、DB検査と外部APIを原子的にはできないため、その間の失効raceまで消える保証ではない。Cron共有処理は管理起動時だけactorを渡し、自律処理を維持する。共通rate-limit、last_seen_at、staging診断をこの業務書込保証へ暗黙に含めない。詳細は このマトリクスの該当操作 を参照。 (うち顧客タブ承認の2ルートは2026-10-14に撤去)

2026-12-06 (specs/011): 予約のメニュー変更の確定 (`menu-change/commit`) にも同じ書込時actor検査を適用する。操作の行の claim (`started`)、`?mode=check` の `not_applied` の追加と更新は、`changeWriteAuthorization` で現在のactorと予約の店舗を条件にする。予約の更新は `adminWriteGuard` の後に置き、権限の失効は batch 全体の rollback と 403 `forbidden` にする。通常保存・`?mode=check`・replay は、結果を返す前に認可を確かめ直す。preview は読み取りだけで書込はない。切り替えがオフのとき（PR-C の後は `ENVIRONMENT` が `production`・`staging`・`local` 以外のとき）は、認可の後、同じ actor・鍵の既存行から返せる保存済みの replay・`idempotency_in_progress`・`idempotency_conflict` を返す。それ以外（`not_applied` の行を含む）は書き込まずに `feature_disabled` を返す。

PR-C（2026-12-07）で、予約のメニュー変更の切り替えに `production` を加えた。

凡例:
- ✅ 既存 server-side ガードあり (data layer or handler)
- ⚠️ 既存 server-side ガード不在 (Phase 0b で追加必要)
- ❌ アクセス不可
- 📅 スコープ制約 (当日 only 等)
- `n/a` 該当しない

### セッション / 自己情報

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `GET /api/admin/me` | ✅ 自分の email / role / staffMemberId / storeId、VAPID 公開鍵、新しい予定表の切り替え `calendarV2`（配備の設定。`ENVIRONMENT` が `production` で `"false"` 以外（未設定または `"true"`）、または `staging`・`local` で `"true"` のとき true）と直接操作の切り替え `calendarV2DirectManipulation`（`calendarV2` がオンかつ `ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED` が未設定または `"true"` のとき true）、予約のメニュー変更の切り替え `menuChange`（`ENVIRONMENT` が `production`・`staging`・`local` のときだけ true。`runtime-config.ts` の `isReservationMenuChangeEnabled` で決める）のみ。どれも role で変わらない | ✅ | ✅ | `authenticateAdmin` (access.ts)。role 分岐なし。local 環境は dev owner を返す。認可ゲートというより SPA のセッション確認用 |

### 予約 (reservations)

| Endpoint | staff | owner | system_admin | 既存ガード位置 | Phase 0b 作業 |
|---|---|---|---|---|---|
| `POST /api/admin/reservations` (手動予約) | ✅ 自店舗のみ作成可。`customerId` 指定は `staffCanAccessCustomer` を満たす自店舗スコープ顧客のみ (store 未紐付けは fail-closed 403) | ✅ 全店舗。既存 `customerId` は canonical (未アーカイブ・未統合) のみ、blocked は `customer_blocked` (role 共通の状態除外) | ✅ | `createAdminReservation` — staff store gate + customerId は `staffCanAccessCustomer` (customers.ts)。2026-07-19 staff rebook 対応: 旧「staff + customerId = 無条件 403」を自店舗スコープ判定へ緩和 (電話番号マスクのため customerId が staff 唯一の既存客予約経路)。2026-07-22 管理画面の予約作成パネルの既存顧客検索を staff にも開放 (UI のみの変更・サーバー側ガード不変。検索結果は `GET /customers?q=` と同じ自店舗スコープ + 電話マスク) | ✅ 2026-07-22 更新 |
| `GET /api/admin/reservations/pending` | ✅ 自店舗・全期間 | ✅ 全期間 | ✅ | `listPendingReservations` の staff store scope (SQL レベル)。2026-07-04 全予約承認制で staff の当日 clamp を撤廃 — 承認待ち一覧は承認業務のキューであり将来日 pending が見えないと staff が承認/却下を担えない | ✅ 2026-07-04 更新 |
| `GET /api/admin/reservations` | ✅ 自店舗・全期間 | ✅ 全期間 | ✅ | `listAdminReservations` の staff store scope (SQL レベル)。2026-07-14 に当日 clamp を撤廃 — スケジュール画面で staff も前日/翌日/週を閲覧できるよう、要求日をそのまま解決する (旧: 当日へ強制し `staff_date_locked` notice を返していた) | ✅ 2026-07-14 更新 |
| `GET /api/admin/reservations/search` | ✅ 自店舗・期間検索 | ✅ 全店舗・期間検索 | ✅ | `prepareAdminPeriodHandler` → `listAdminReservationsForPeriod` (operations.ts)。staff は `isStaff` で自店舗へ絞る | ✅ 2026-08-09 追記 |
| `GET /api/admin/reservations/month-counts` (新しい予定表の月表示の日ごとの件数。specs/008 API-32) | ✅ DB で照合した管理者の現在の `staff_members.store_id` の店舗だけ（要求の `storeId` は使わない。店舗に紐付かない staff は 403） | ✅ 全店舗の合計、または `storeId` の店舗 | ✅ | 認証の後に staff の店舗確認、続けて `isAdminCalendarV2Enabled`（オフ時は 404 `feature_disabled`）。応答は日付・件数・状態別の件数だけで、顧客・電話・メニュー・外部ブロックを含まない。成功にもエラーにも `ADMIN_PRIVATE_HEADERS` | ✅ 2026-11-30 追記 |
| `GET /api/admin/reservations/export.csv` | ✅ 自店舗・期間 CSV | ✅ 全店舗・期間 CSV | ✅ | `prepareAdminPeriodHandler` (`allowServiceToken: true`) → `listAdminReservationsForPeriod`。staff は `isStaff` で自店舗へ絞る。サービス帳票トークン（Cloudflare Access Service Token）は、staging では `STAGING_SERVICE_TOKEN_AUTH`、本番では `PRODUCTION_SERVICE_TOKEN_AUTH` が `"true"` のときだけ有効（2026-12-11 オーナー決定。一方のフラグで他方の環境は有効にならない）。staging で CSV 出力などの機械エンドポイント以外の管理API全ルートに使うには、追加で `STAGING_SERVICE_TOKEN_ADMIN_API_AUTH` を `"true"` にする必要がある（本番は `PRODUCTION_SERVICE_TOKEN_AUTH` だけで全ルート）。管理APIの全ルート共通のゲート（`access.ts` の `authenticateAdmin`）に従う | ✅ 2026-08-09 追記 |
| `GET /api/admin/reservations/available-slots` | ✅ 自店舗のみ (`storeId` 照合) | ✅ | ✅ | route で staff の `store_id !== storeId` を 403 (admin-api.ts)。空き枠は `getAvailableSlots` | ✅ 2026-08-09 追記 |
| `GET /api/admin/reservations/unpaid-cancellation-fees` | ✅ 自店舗・日付制限なし | ✅ 全店舗（絞り込みパラメータは無い。route はクエリを読まず `listUnpaidCancellationFees({db, admin})` を呼ぶだけ） | ✅ | `listUnpaidCancellationFees` の `resolveListStoreScope` (reservations.ts)。未納回収キューのため staff も自店舗全期間を見る | ✅ 2026-08-09 追記 |
| `GET /api/admin/reservations/:id` | ✅ 自店舗のみ (全期間・詳細 redaction) | ✅ | ✅ | `getAdminReservationDetail` (operations.ts) が staff を fail-closed で限定: store 未紐付けはクエリ実行前に即 `forbidden`、他店舗判定は store_id のみの最小照会で行い、PII を含む本照会 (reservationSelect / 顧客メモ) は scope 通過後にのみ実行 (本照会にも store_id 条件を再適用し TOCTOU を封じる)。route は 403 にマップするだけ。role 別 redaction (audit/notification/calendar/phone)。日付制限なし。2026-08-30 追加: 同じ顧客の直近の施術メモ 3 件 (`customerPastNotes`) も返す — staff には自店舗で記録された分だけ (`store_id` 条件は顧客履歴クエリと同じ) | ✅ 2026-08-30 更新 |
| `POST /api/admin/reservations/:id/approve` | ✅ 自店舗のみ (時間制約なし) | ✅ | ✅ | `validateAdminActionAuthorization` の store scope (reservations.ts)。日付制限なし: 承認対象は将来日の予約が本質 | ✅ 実装済み (PR#384) |
| `POST /api/admin/reservations/:id/reject` | ✅ 自店舗のみ (時間制約なし) | ✅ | ✅ | `validateAdminActionAuthorization` の store scope (reservations.ts)。対象は `pending_approval` のみ (確定済み予約には作用しない) | ✅ 2026-07-04 更新 |
| `POST /api/admin/reservations/:id/cancel` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | `validateAdminActionAuthorization` の store scope。2026-07-14 に当日ガード撤廃 | ✅ 2026-07-14 更新 |
| `POST /api/admin/reservations/:id/complete` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | 同上 | ✅ 2026-07-14 更新 |
| `POST /api/admin/reservations/:id/no-show` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | 同上 | ✅ 2026-07-14 更新 |
| `POST /api/admin/reservations/:id/correct-no-show` | ✅ 自店舗のみ | ✅ | ✅ | `authenticateAdminWithDb` + `validateAdminActionAuthorization` の店舗照合を冪等 replay より先に実施。所属店舗なしは 403 | ✅ 2026-09-12 staff 開放 |
| `POST /api/admin/reservations/:id/restore-completed` | ❌ 403 | ✅ | ✅ | `requireOwnerWithDb` (認証直後・body 読取前) + `validateCorrectionRole` でも owner+ を再確認 | ✅ 2026-08-25 追加 |
| `POST /api/admin/reservations/:id/reschedule` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | `rescheduleAdminReservation` の store scope (reservation-reschedule.ts)。2026-07-14 に当日ガード撤廃。空き枠取得は `resolveRescheduleAvailabilityContext` (admin-api.ts) で予約の店舗・状態を確認し、`getAvailableSlots` (operations.ts) で営業時間/空き判定を行う | ✅ 2026-07-14 更新 |
| `POST /api/admin/reservations/:id/reschedule/preview` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | `authenticateAdminWithDb` で認証し、`previewAdminRescheduleReservation` が対象予約の店舗を主DBで確認する。認可後に切り替えがオフなら 404 `feature_disabled`、直接操作だけがオフかつ `X-Calendar-Interaction` が `form` 以外（`direct` またはヘッダー省略の旧タブ）なら 404 `direct_manipulation_disabled`（不正値は 400 `invalid_request`）。予約変更候補の検証は読み取り専用 | ✅ 2026-12-09 更新 |
| `POST /api/admin/reservations/:id/reschedule/commit` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | `authenticateAdminWithDb` と `commitAdminRescheduleReservation` で現在の権限・店舗を照合する。通常保存・Undo・`?mode=check` に適用し、結果を返す前と、`adminWriteGuard` または操作行の条件付き書込で再確認する。既存操作の replay・競合解決および `?mode=check` 照合のあと、新規の直接操作（`X-Calendar-Interaction` が `form` 以外）かつ直接操作オフなら 404 `direct_manipulation_disabled` で拒否（`X-Calendar-Interaction: form` のフォーム・Undo と送信済み操作の `?mode=check` 照合は継続） | ✅ 2026-12-09 更新 |
| `POST /api/admin/reservations/:id/menu-change/preview` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | `authenticateAdminWithDb` で認証し、`previewAdminReservationMenuChange` が対象予約の店舗を主DBで確認する。切り替えは `/me` の `menuChange` と同じ条件。認可後にオフなら 404 `feature_disabled`。メニュー変更の検証は読み取り専用 | ✅ 2026-12-06 追加 |
| `POST /api/admin/reservations/:id/menu-change/commit` | ✅ 自店舗のみ (全期間) | ✅ | ✅ | `authenticateAdminWithDb` と `commitAdminReservationMenuChange` で現在の権限・店舗を照合する。通常保存・`?mode=check`・replay の認可を結果を返す前に確かめ直す。操作の行の `started` の確保、照合時の `not_applied` の追加と `started` → `not_applied` の更新は `changeWriteAuthorization` で現在の actor と予約の店舗を条件にし、予約の更新は `adminWriteGuard` の後に行う。切り替えは `/me` の `menuChange` と同じ条件。オフのときは、認可と要求の形の検査の後、既存の行から replay・`idempotency_conflict`・`idempotency_in_progress` を返す。ほかは書き込まずに 404 `feature_disabled` | ✅ 2026-12-06 追加 |
| `PUT /api/admin/reservations/:id/cancellation-fee` | ✅ 自店舗のみ | ✅ | ✅ | route で `isAdminPrivileged` 以外は `store_id` 照合 (admin-api.ts)。no_show 時の未納フラグ set/clear。version は増やさない | ✅ 2026-08-09 追記 |
| `POST /api/admin/reservations/auto-complete-overdue` | ❌ | ✅ | ✅ | `authenticateAdminWithDb` + `requireOwnerWithDb` (admin-api.ts)。期限超過の確定予約を一括完了する backfill (`autoCompleteReservations` graceMs=0)。日次 cron と同一の副作用・冪等・全店舗横断のため owner 限定 | ✅ 2026-07-21 追加 |

### 顧客 (customers)

スタッフは「自店舗の顧客のみ」閲覧・編集できる（自店舗 = その顧客が **自店舗に予約** を持つ OR **`status='valid'` の来店記録**を1件以上持つ OR **自店舗が手動登録した** (`customers.created_store_id`)）。顧客テーブルは store_id を持たない GLOBAL エンティティのため、店舗紐付けはこの 3 条件で判定する（`staffCanAccessCustomer` / `storeScopeMembership`、customers.ts。3 条件は `STORE_MEMBERSHIP_UNION` の 3 本の arm と 1:1）。

2026-08-26 (specs/006) にスタッフへ開放した範囲: **手動登録・アーカイブ/復元・ブロック/解除**、およびその前提となる**アーカイブ済み一覧の閲覧**と**アーカイブ済み自店舗顧客の詳細閲覧**。**統合・完全削除・来店記録の手動追加/編集/削除は引き続きオーナー限定**。注意点を 3 つ:

- `created_store_id` を書くのは手動登録経路だけ。値は**認証情報 (`admin.store_id`) からのみ**取り、リクエストボディからは受け取らない。owner / system_admin の登録では NULL のまま
- アーカイブ済み顧客は**全ロールで読み取り専用**（メモ / プロフィール / 施術メモ / 来店追加の各 API が `archived_at IS NULL` を要求する）。読める範囲だけを `includeArchived` で広げている
- ブロックとアーカイブは**全店舗共通の状態**。1 店舗のスタッフの操作が他店舗にも及ぶ（オーナーが付けたブロックをスタッフが解除できることを含む）。実行者の店舗は audit metadata の `adminStoreId` に残す

> staff の顧客系 API は管理者認証と上記の店舗スコープで制限する。予約詳細パネルからの施術メモ保存にも同じ店舗制限を適用する。owner / system_admin の権限は変更しない。

| Endpoint | staff | owner | system_admin | ガード位置 |
|---|---|---|---|---|
| `GET /api/admin/customers?q=...` (検索) | ✅ 自店舗顧客のみ。`memo` を返す | ✅ 全顧客 | ✅ | `searchAdminCustomers(storeScope)` で staff を自店舗 membership に限定 (customers.ts)。予約作成の顧客ピッカーと LINE 友だち紐付けも同じ URL を使う (LINE 友だち紐付けは `isAdminPrivileged` の owner 以上限定なので staff には関係しない)。氏名とマスク電話は `GET /reservations/search?keyword=` が元から返す範囲と同じ |
| `GET /api/admin/customers?mode=list` (一覧) | ✅ 自店舗顧客のみ・集計値も自店舗のみ。初回表示を JST の 1 日 1 行で監査 (`customer.list_view`) | ✅ 全顧客 (監査しない) | ✅ (監査しない) | `listAllCustomers(storeScope)` で行集合・visitCount/lastVisitAt/nextReservationAt を自店舗 scope (customers.ts)。staff の表示は `recordStaffCustomerListView` (customers.ts) が日付由来の id で `INSERT OR IGNORE` する。他サイト起点 (`Sec-Fetch-Site` が cross-site / same-site) の要求は別の行に記録し、当日の行を奪わせない (ヘッダーで記録を避けることもできない)。記録に失敗しても一覧は返す |
| `GET /api/admin/customers?view=archived` | ✅ 自店舗のアーカイブ済み顧客のみ | ✅ | ✅ | `listAllCustomers(storeScope)` の membership 句がそのまま効く。2026-08-26 に staff 403 を撤去 (復元の導線がここにしか無いため) |
| `GET /api/admin/customers/:id` (詳細) | ✅ 自店舗顧客のみ・来店/予約履歴も自店舗のみ。**アーカイブ済みの自店舗顧客も可** (復元用・読み取りのみ)。統合元 (merge tombstone) と対象外は 403 (forbidden) | ✅ 全顧客 (アーカイブ/統合元含む) | ✅ | `getAdminCustomerDetail(admin)` で staff store-scope gate (`includeArchived: true`) + visits/reservations を自店舗 filter (operations.ts)。顧客 SELECT でも `merged_into_id IS NULL` と自店舗 membership を再確認し、事前確認後に所属が消えた場合は 404 を返す。**2026-08-31 に顧客のメールアドレスを撤去した**ので、この応答に email は含まれない (role 別の redaction も無くなった) |
| `POST /api/admin/customers` (手動顧客登録) | ✅ 自店舗の顧客として登録 (`created_store_id = admin.store_id`)。店舗紐付けの無い staff は 403 | ✅ `created_store_id` は NULL | ✅ | `authenticateAdminWithDb` + `parseJsonObjectBody` → `createAdminCustomer` (customer-create.ts) で role 判定。紙カルテ顧客の手動登録。冪等 (requestHash に登録店舗を含む) + audit。2026-08-26 に staff 開放 |
| `POST /api/admin/customers/phone-match` (手動予約の確認画面の照会) | ✅ 自店舗のお客様だけが答えの対象 (店舗は、JWT の email と sub で照合した管理者の、今の `staff_members.store_id`。店舗紐付けの無い staff は 403) | ✅ 統合されていない全てのお客様 | ✅ | `authenticateAdminWithDb` + `staffHasStore` → `previewNewCustomerByPhone` (reservation-create.ts)。新規のお客様の電話番号 (本文のみ) で作成が使うお客様を、作成と同じ `resolveNewCustomerByPhone` / `isBookingBlocked` / `isAcceptedPhoneForWrite` で判定し、表示名だけを返す。ブロック中・アーカイブ済み・他店舗・該当なしは同じ `null`。読み取りのみ (監査・ログなし)。回数の制限は管理画面の送信の共通の制限。2026-11-30 追加 (公開 source の specs/010) |
| `PUT /api/admin/customers/:id/memo` | ✅ 自店舗顧客のみ | ✅ | ✅ | `prepareCustomerMutation` → `writeCustomerText`。actor・店舗・非archive/非mergeを同一batchで確認。optional `expectedMemo` が不一致なら409、成功時だけ監査を書く。未指定の旧UIは従来の更新を維持 |
| `PUT /api/admin/customers/:id/referrer` | ✅ 自店舗顧客のみ | ✅ | ✅ | `prepareCustomerMutation`。紹介者名は任意、期待値必須。actor検査・店舗・非archive/非merge・CASを同一batchで照合し、成功時だけ本文を含めない監査を書く |
| `PATCH /api/admin/customers/:id/profile` | ✅ 自店舗顧客のみ | ✅ | ✅ | `assertStaffCustomerStoreScope` (shared.ts) |
| `GET /api/admin/customers/:id/visits` (来店履歴の続き) | ✅ 自店舗顧客のみ・自店舗の来店のみ | ✅ 全顧客 | ✅ | `listAdminCustomerVisits(admin)` が詳細と同じ store-scope gate を通し、同じ 1 ページ分のクエリ (`selectCustomerVisitsPage`) を offset 付きで引く (operations.ts) |
| `GET /api/admin/customers/:id/reservations` (予約履歴の続き) | ✅ 自店舗顧客のみ・自店舗の予約のみ | ✅ 全顧客 | ✅ | `listAdminCustomerReservations(admin)`。店舗制限をLIMIT/OFFSET前に適用し、50件ずつ日時・IDの降順で返す。archiveは閲覧可 |
| `GET /api/admin/customers/:id/consents` (通常同意履歴の続き) | ✅ 自店舗顧客の自店舗予約に紐付く記録のみ | ✅ 全顧客 | ✅ | `authenticateAdminRoute` → `listAdminCustomerConsents`。staffは顧客所属と予約の現在customer/store一致を照合する。同意の保存元が既存統合で同一顧客と証明できる旧顧客も含めるが、無関係な所有者不一致や予約との紐付け不明な記録は返さない。50件単位でopaque記録ID・同意種別・版・日時だけを返す |
| `PUT /api/admin/customers/:id/visits/:visitId/notes` | ✅ 自店舗 visit のみ | ✅ | ✅ | routeでvisit店舗を確認し、actor・店舗・有効visit・顧客非archive/非mergeを同一batchで再確認。optional `expectedTreatmentNotes` が不一致なら409、成功時だけ監査を書く。未指定の旧UIは従来の更新を維持 |
| `POST /api/admin/customers/:id/visits` (手動来店追加) | ❌ | ✅ | ✅ | `authenticateOwnerWithJsonBody` で owner+ |
| `PATCH /api/admin/customers/:id/visits/:visitId` (手動来店の日付編集) | ❌ | ✅ | ✅ | `authenticateOwnerWithJsonBody` → `updateAdminCustomerVisit`。予約由来 visit は immutable (`reservation_linked`) |
| `DELETE /api/admin/customers/:id/visits/:visitId` (手動来店削除) | ❌ | ✅ | ✅ | `authenticateAdminRoute` + `requireOwnerWithDb` → `deleteAdminCustomerVisit`。DELETE は JSON body 無しのため owner JSON gate ではなく `requireOwnerWithDb` |
| `GET /api/admin/customers/merge-candidates` | ❌ | ✅ | ✅ | `requireOwnerWithDb` |
| `POST /api/admin/customers/:id/merge` | ❌ | ✅ | ✅ | `requireAdminContext` + merge ドメイン層 (店舗横断・破壊的のため owner 限定) |
| `POST /api/admin/customers/:id/archive` | ✅ 自店舗スコープの顧客のみ | ✅ | ✅ | `setAdminCustomerArchiveStatus` の `staffMayActOnCustomer` (customer-actions.ts)。入力検証の直後・冪等読取より前に判定 |
| `POST /api/admin/customers/:id/unarchive` | ✅ 自店舗スコープの顧客のみ (アーカイブ済みを判定対象に含む) | ✅ | ✅ | 同上。archive/unarchive の両方向で `includeArchived: true`（アーカイブ済みかどうかは authz ではなく状態。これが無いと復元も、同一冪等キーでの archive 再送も 403 になる） |
| `POST /api/admin/customers/:id/block` | ✅ 自店舗スコープの顧客のみ | ✅ | ✅ | `setAdminCustomerBlockStatus` の `staffMayActOnCustomer` (customer-actions.ts)。ブロックは全店舗に効く共通状態 |
| `POST /api/admin/customers/:id/unblock` | ✅ 自店舗スコープの顧客のみ | ✅ | ✅ | 同上。アーカイブ済み顧客は対象外 (`fetchCustomer` が `archived_at IS NULL` を要求) なので、先に復元が要る |
| `POST /api/admin/customers/:id/delete` (完全削除・不可逆) | ❌ | ✅ | ✅ | `executeAdminCustomerDelete` で staff forbidden (customer-delete.ts)。顧客と全関連行を FK 順で物理削除。**確定/未来の予約・稼働中 Google イベント・処理中 Google 同期がある場合は 409 拒否**(先にアーカイブ/取消)。通常運用はアーカイブ推奨で、これはテストデータ整理用 |

### 外部ブロック (external blocks)

| Endpoint | staff | owner | system_admin | 既存ガード位置 | Phase 0b 作業 |
|---|---|---|---|---|---|
| `GET /api/admin/external-blocks` | ✅ 自店舗のみ・未所属は空 | ✅ | ✅ | 日別の有効なミニモ予約に限り、連携端末で照合できた氏名・メニューを返す。取得前後に管理者と担当店舗・予約を確認し、追加情報は保存しない。期間と `status=active` のある読みでは、重なりのため取り込まなかった Google の予定（`memos`）も同じ範囲で返す | 読み取りのみ |
| `POST /api/admin/external-blocks` (作成) | ❌ | ✅ | ✅ | `createAdminExternalBlock` で staff forbidden (external-blocks.ts) | 変更なし |
| `POST /api/admin/external-blocks/:id/cancel` | ❌ | ✅ `admin_block` のみ | ✅ `admin_block` のみ | `cancelAdminExternalBlock` で staff forbidden。source と active 状態を事前確認し、同じ UPDATE でも照合する。Minimo/Google/system 管理ブロックは解除不可 | source 所有権ガード |

### 設定 (settings)

設定の write 系エンドポイントは実装済み（Phase 4 設定管理 shipped）。ガードは2系統ある:

- `isAdminPrivileged(role)` = owner / system_admin のみ（staff 不可）。
- `isAdminAllowedForStoreSettings(admin, storeId)` = owner / system_admin は常に可、staff は **自分の所属店舗 (`admin.store_id === storeId`) に限り可**。

「staff 自店舗可」を採用しているのは **services / closures / business-hours** の3系統。resources は owner+ のまま（予約枠の構成を決めるため。`DELETE` は行を消さず `active = 0` にするだけ。承認待ち（`pending_approval`）・確定（`confirmed`）の将来の予約がある枠は、`PUT` が稼働中の枠を停止するときと `DELETE`（停止済みの枠でも確認する）のどちらも拒否する — `settings-resources.ts` と `settings-common.ts` のコメント参照）。スタッフ CRUD は権限昇格リスクのため owner+ 固定。

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `GET /api/admin/settings` | ✅ readonly (自店舗 scope の stores/resources/services/businessHours/closures と直接操作フラグ `calendarV2DirectManipulation` の allowlist。staff/reminder 等の設定は返さない。店舗 binding なしの staff は 403) | ✅ | ✅ | `admin-api.ts` GET /settings: staff は allowlist + `staffHasStore` ガード + 自店舗 filter。owner+ は全 snapshot + `calendarV2DirectManipulation` |
| `POST /api/admin/settings/services` | ✅ 自店舗のみ | ✅ | ✅ | `isAdminAllowedForStoreSettings` (settings-services.ts)。staff は request の store_id が自店舗のとき可 |
| `PUT /api/admin/settings/services/:id` | ✅ 自店舗のみ | ✅ | ✅ | `isAdminAllowedForStoreSettings` (settings-services.ts)。対象サービスの store_id で判定 |
| `DELETE /api/admin/settings/services/:id` | ✅ 自店舗のみ | ✅ | ✅ | 同上 |
| `POST /api/admin/settings/resources` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-resources.ts) |
| `PUT /api/admin/settings/resources/:id` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-resources.ts) |
| `DELETE /api/admin/settings/resources/:id` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-resources.ts) |
| `POST /api/admin/settings/staff` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-staff.ts) |
| `PUT /api/admin/settings/staff/:id` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-staff.ts)。自身の `active: false` は `forbidden_self_deactivation` で拒否 |
| `DELETE /api/admin/settings/staff/:id` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-staff.ts) |
| `POST /api/admin/settings/closures` | ✅ 自店舗のみ | ✅ | ✅ | `isAdminAllowedForStoreSettings` (settings-closures.ts: create は request.storeId で判定) |
| `PUT /api/admin/settings/closures/:id` | ✅ 自店舗のみ | ✅ | ✅ | `isAdminAllowedForStoreSettings` (settings-closures.ts: update は DB 上の current.store_id。cross-store 移動は `guardImmutableStore` が 409) |
| `DELETE /api/admin/settings/closures/:id` | ✅ 自店舗のみ | ✅ | ✅ | 同上 (delete も current.store_id) |
| `PUT /api/admin/settings/reminder` | ❌ | ✅ | ✅ | `updateAdminReminderSettings` の `isAdminPrivileged` (settings-reminder.ts) |
| `PUT /api/admin/settings/reservation-cap` | ❌ | ✅ | ✅ | `updateAdminReservationCapSettings` の `isAdminPrivileged` (settings-reservation-cap.ts)。1顧客あたり予約上限 (#290) |
| `PUT /api/admin/settings/booking-window` | ❌ | ✅ | ✅ | `updateAdminBookingWindowSettings` の `isAdminPrivileged` (settings-booking-window.ts)。予約受付期間1..90日 (#309) |
| `PUT /api/admin/settings/customer-notice` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-customer-notice.ts)。予約ページのお客様向けお知らせ 500字上限 |
| `PUT /api/admin/settings/google-edit-mode` | ❌ | ✅ | ✅ | `isAdminPrivileged` (settings-google-edit.ts) |
| `GET /api/admin/settings/business-hours/:storeId` | ✅ 自店舗のみ | ✅ | ✅ | route 層で自店舗ガード (admin-api.ts)。営業時間0行は `configured: false` (未設定・予約受付不可)、明示的な全曜日休業は `configured: true`。未登録曜日は `closed: true` として返し、GET で営業時間を保存しない |
| `PUT /api/admin/settings/business-hours/:storeId` | ✅ 自店舗のみ | ✅ | ✅ | `putBusinessHours` の `isAdminAllowedForStoreSettings` (settings-business-hours.ts) |

### 店舗ログイン (store logins) — #308

オーナーが各店舗の共有ログイン用メールを事前登録し、スタッフ初回ログインで JWT subject を自動バインドするセルフサービス機構。route 側で `isAdminPrivileged` を即時チェック（GET）し、mutation はドメイン層 (`src/admin/settings-store-login.ts`) が `forbidden` / `forbidden_self_deactivation` を返す。

端末をなくして失効させたときは、新しいアドレスで登録し直す。同じアドレスで登録し直すと、次にログインした端末に結び付くので、なくした端末に Cloudflare Access のセッションが残っていれば、その端末がまた使える。同じアドレスを使うなら、先にその利用者の Access のセッションを失効させる。

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `GET /api/admin/store-logins` | ❌ 403 | ✅ | ✅ | route で `isAdminPrivileged(role)` 即時 403 (admin-api.ts) |
| `POST /api/admin/store-logins` (登録/更新) | ❌ | ✅ | ✅ | `upsertStoreLogin` → `isAdminPrivileged` (settings-store-login.ts:upsertStoreLogin)。email 横取り防止 (`email_in_use`→409)・自己無効化防止 (`forbidden_self_deactivation`→403)。(2026-08-30 に追加した顧客タブ承認の削除処理は、承認コードの撤去に伴い 2026-10-14 に取り除いた) |
| `DELETE /api/admin/store-logins/:storeId` (失効) | ❌ | ✅ | ✅ | `revokeStoreLogin` → `isAdminPrivileged` (settings-store-login.ts) + 自己失効防止 |

### LINE友だち紐付け (line friends) — #291-292

公式LINEの友だちを紙カルテ顧客へ手動紐付けする機構。全 mutation がドメイン層 (`src/admin/line-friends.ts`) で `isAdminPrivileged`（owner+）。

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `POST /api/admin/line-friends/sync` (友だち名簿同期) | ❌ | ✅ | ✅ | `isAdminPrivileged` (line-friends.ts) |
| `GET /api/admin/line-friends` (一覧) | ❌ | ✅ | ✅ | `isAdminPrivileged` (line-friends.ts) |
| `POST /api/admin/line-friends/:lineUserId/link` (顧客へ紐付け) | ❌ | ✅ | ✅ | `isAdminPrivileged` (line-friends.ts) |

> 脚注: 以前記載していた line-friends の ignore / unignore 操作（当時は POST …/line-friends/:lineUserId/ignore と unignore）は src にルート実装が無く、2026-08-09 のルート突合で幽霊記載として削除した。`git log -S` でも一度も存在した形跡が無い。このマトリクスは実装済みルートを対象とする。

### LINE 配信枠 (line quota)

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `GET /api/admin/line-quota` | ❌ | ✅ | ✅ | `authenticateAdminRoute` + `requireOwnerWithDb` (admin-api.ts)。当月 LINE push 利用数のスナップショット読取のみ (LINE API は叩かない) |

### 管理画面 Web Push (notifications)

全 role が自分の端末を購読できる。ペイロードは送信時に `loadStoreSubscriptions` で店舗 scope される。CSRF / Sec-Fetch-Site は route 共通 middleware、mutation rate limit は `authenticateAdminWithDb` 側。

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `POST /api/admin/notifications/push/subscriptions` | ✅ 自分の購読のみ | ✅ | ✅ | `authenticateAdminWithDb` → `savePushSubscription(admin.id, ...)` (admin-push.ts)。endpoint は push サービス allow-list で検証 |
| `POST /api/admin/notifications/push/unsubscribe` | ✅ 自分の購読のみ | ✅ | ✅ | `authenticateAdminWithDb` → `deletePushSubscription(admin.id, endpoint)`。endpoint 単独削除は不可 (他 admin 端末を黙らせない) |
| `POST /api/admin/notifications/push/test` | ✅ 自分の端末へテスト送信 | ✅ | ✅ | `authenticateAdminWithDb` → `sendAdminPushTest(..., admin.id)` |

### 監査ログ (audit logs)

| Endpoint | staff | owner | system_admin | 既存ガード位置 | Phase 0b 作業 |
|---|---|---|---|---|---|
| `GET /api/admin/audit-logs` | ❌ | ✅ | ✅ (metadata 全表示) | `listAdminAuditLogs` で staff forbidden (operations.ts)、metadata は system_admin のみ | 変更なし |

### 同期 (sync recovery)

| Endpoint | staff | owner | system_admin | 既存ガード位置 | Phase 0b 作業 |
|---|---|---|---|---|---|
| `GET /api/admin/sync/status` | ✅ readonly (自店舗の簡易警告) | ✅ 集計と許可済み2種の判断対象。staff紐付け時は有効な所属店舗、紐付けなしは全店舗 | ✅ 詳細 | `getAdminSyncStatus` でrole別のsafe projection (sync-status.ts)。ownerへprovider ID/raw snapshotは返さない | ✅ 2026-09-29 更新 |
| `GET /api/admin/sync/minimo` | ❌ | ❌ | ✅ | `getAdminMinimoStatus` の system_admin gate。店舗別の安全な状態と復旧tokenのみ。認証情報・予約payloadは返さない | Minimo 状態確認 |
| `POST /api/admin/sync/minimo/recover` | ❌ | ❌ | ✅ | `recoverAdminMinimoSync` の system_admin gate、確認・状態token・global/store lease・同一batchのactor再検証。停止解除は通信せずcooldownを維持。日別復旧はGETで再照合し枠POST・予約削除を行わない | Minimo 復旧 |
| `POST /api/admin/sync/jobs/retry` | ❌ | ❌ | ✅ | `retryAdminSyncJob` で `role !== 'system_admin'` を 403 (sync-recovery.ts) | 変更なし |
| `POST /api/admin/sync/jobs/acknowledge` | ❌ | ❌ | ✅ | `acknowledgeAdminSyncJob` で `role !== 'system_admin'` を 403。Google import dead / 通知 dead・failed の確認済み処理。通知は履歴保持・再送禁止 (sync-recovery.ts) | ✅ 2026-09-12 更新 |
| `POST /api/admin/sync/conflicts/:id/ignore` | ❌ | ❌ | ✅ | `resolveAdminGoogleConflict` → system_admin gate (sync-recovery.ts) | 変更なし |
| `POST /api/admin/sync/conflicts/:id/manual-resolve` | ❌ | ❌ | ✅ | 同上。`cancelExternalBlock` は Minimo 管理ブロックを事前確認と同一 batch 内で拒否する。事前確認後に対象 external_block が Minimo 所有 (`source = 'minimo'`) に変わった場合、または競合状態・競合 type・対象 external_block が変わった場合、競合解決・ロック解除・監査・冪等記録は全て rollback される。`source` が minimo 以外の値へ変わるだけでは rollback されない | Minimo 所有権ガード |
| `POST /api/admin/sync/all-day-candidates/:conflictId/approve` | ❌ | ✅ | ✅ | `guardConflictAction` (shared.ts) + `approveAllDayAsClosure` の `isAdminPrivileged` (conflict-resolutions.ts) | ✅ 2026-08-09 追記 |
| `POST /api/admin/sync/all-day-candidates/:conflictId/reject` | ❌ | ✅ | ✅ | `guardConflictAction` + `rejectAllDayConflict` の `isAdminPrivileged` (conflict-resolutions.ts) | ✅ 2026-08-09 追記 |
| `POST /api/admin/sync/conflicts/:conflictId/approve-cancel` | ❌ | ✅ | ✅ | `guardConflictAction` + `approveReservationDeleteAsCancel` の `isAdminPrivileged` (conflict-resolutions.ts) | ✅ 2026-08-09 追記 |
| `POST /api/admin/sync/conflicts/:conflictId/reject-delete` | ❌ | ✅ | ✅ | `guardConflictAction` + `rejectReservationDeleteConflict` の `isAdminPrivileged` (conflict-resolutions.ts) | ✅ 2026-08-09 追記 |

### 定期ブロック (recurring external blocks)

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `POST /api/admin/recurring/preview` | ❌ | ✅ | ✅ | route で `role === "staff"` を 403 (admin-api.ts)。RRULE 展開のみで DB 書込なし |
| `POST /api/admin/recurring/commit` | ❌ | ✅ | ✅ | `requireAdminContext` + `commitAdminRecurring` の `isAdminPrivileged` (recurring-commit.ts)。成功時は Google queue を kick |

### Staging 専用

本番 (`ENVIRONMENT !== "staging"`) では 404。staging でも `system_admin` のみ。

| Endpoint | staff | owner | system_admin | 既存ガード位置 |
|---|---|---|---|---|
| `POST /api/admin/staging/drift-sweep` | ❌ | ❌ | ✅ (staging のみ) | `requireStagingSystemAdmin` (staging-drift-sweep.ts)。非 staging は 404。サービス帳票トークン可 |
| `POST /api/admin/staging/sentry-test` | ❌ | ❌ | ✅ (staging のみ) | `requireStagingSystemAdmin` (staging-sentry-test.ts)。合成例外を Sentry へ送る検証用 |

### 運用者のアプリ (app) — specs/030-operator-app-api

Web の管理 API とは別の、短い一覧。端末ごとの Access Service Token と、その端末の鍵による署名の両方が要る。人の Access ログイン（ブラウザ）では、役割にかかわらず使えない。使えるのは `system_admin` に結び付いた端末だけで、環境ごとに組（`src/runtime-config.ts` の `isAppApiEnabled`）で入れる。本番は `read`・`answer`・`change`・`hold`・`adopt`。ガードは `src/app-api/auth.ts` の `authenticateDevice`、書き込みの途中の停止は `src/admin/write-authorization.ts` の `adminWriteSnapshot`。

| Endpoint | staff | owner | system_admin の端末 | ガード |
|---|---|---|---|---|
| `POST /api/admin/app/v1/pair` | ❌ | ❌ | つなぎ待ちの端末が、QR の番号と自分の公開鍵を 1 回だけ渡す。これだけでは何も使えない | `pairDevice` |
| `PUT /api/admin/app/v1/device` | ❌ | ❌ | ✅ 自分の端末の通知の宛先と、アプリの期限だけ | `authenticateDevice`（組 `read`） |
| `GET /api/admin/app/v1/desk` | ❌ | ❌ | ✅ 全店舗の 14 日前から 76 日後までの予定・空き・承認待ち・休業（`closureList`）。休業の操作可否は `closures`、登録の可否は `registers`、予約・押さえの編集は `edits`、顧客情報の編集・登録取消は `profiles`、来店操作は `visits`、予約検索・変更履歴は `finds`、店替えは `transfers`、まとめ予約は `series`、営業時間の変更は `canSetHours`、月別集計は `stats`。電話番号・メモ・施術記録の本文は含めない | `authenticateDevice`（組 `read`） |
| `GET /api/admin/app/v1/bookings/:id` | ❌ | ❌ | ✅ 1 件の中身と、お客様の電話番号・メモ、いまできる操作。`visit` が開いていれば有効な来店の施術記録と未納の状態 | `authenticateDevice`（組 `read`） |
| `POST /api/admin/app/v1/customers/search` | ❌ | ❌ | ✅ 名前・カナ・電話番号の一部で 20 件まで。電話番号は下 4 桁だけ返す。検索の言葉を記録に残さないため POST | `authenticateDevice`（組 `read`） |
| `GET /api/admin/app/v1/customers/:id` | ❌ | ❌ | ✅ 1 人の電話番号・メモ、先と過去の予約、編集・登録取消の可否。`visit` が開いていれば過去の予約に来店状態・来店番号・記録の有無 | `authenticateDevice`（組 `read`） |
| `GET /api/admin/app/v1/sent/:operation/:key` | ❌ | ❌ | ✅ 答えが届かなかった操作が済んだかを、操作の番号で聞く。`register`・`withdraw` は顧客番号、`profile` は現在の顧客詳細、`close`・`reopen` は本人の休業番号と現在の休業（取消後は `null`）を返す。来店・記録・受取・受取取消・店替え・まとめ予約も本人の番号だけ。まとめ予約は全件の現在の姿と確定時の知らせ方を返す。`hours` は本人が変えた店・曜日の現在の営業時間を返す。施術記録本文は返さない。何も変えない | `authenticateDevice`（組 `read`） |
| `POST /api/admin/app/v1/bookings/search` | ❌ | ❌ | ✅ 条件を指定して全期間の予約を 50 件ずつ読む。電話は末尾 4 桁のみ | `authenticateDevice`（組 `find`、`local`・`staging` のみ）、`searchBookings` |
| `POST /api/admin/app/v1/bookings/:id/history` | ❌ | ❌ | ✅ この予約と対応する来店の変更だけ。施術記録は欄名のみ | `authenticateDevice`（組 `find`、`local`・`staging` のみ）、`bookingHistory` |
| `POST /api/admin/app/v1/customers/:id/history` | ❌ | ❌ | ✅ 有効な顧客本人とその予約・来店の変更だけ。個人情報は欄名のみ | `authenticateDevice`（組 `find`、`local`・`staging` のみ）、`customerHistory` |
| `POST /api/admin/app/v1/customers` | ❌ | ❌ | ✅ 名前だけで登録可。同名・同じ電話番号は全候補の確認が必要。予約・通知なし | `authenticateDevice`（組 `register`、`local`・`staging` のみ）、`createAdminCustomer`、`adminWriteGuard`、`unseenCustomerGuard` |
| `POST /api/admin/app/v1/customers/:id/edit` | ❌ | ❌ | ✅ 名前・よみ・電話・メモ・アレルギーのうち、見た値のままの欄だけ。未確認の一致があれば保存しない | `authenticateDevice`（組 `profile`、`local`・`staging` のみ）、`adminWriteGuard`、`customerProfileStatements`、`unseenCustomerGuard` |
| `POST /api/admin/app/v1/customers/:id/withdraw` | ❌ | ❌ | ✅ アプリ登録から 24 時間未満で、予約・来店・LINE 連携・統合のない有効な顧客だけをアーカイブ | `authenticateDevice`（組 `profile`、`local`・`staging` のみ）、`adminWriteGuard`、`customerArchiveStatements` |
| `POST /api/admin/app/v1/series/preview` | ❌ | ❌ | ✅ 登録済みのお客様の次回以降の空きと候補を確認。枠は取らない | `authenticateDevice`（組 `series` と `answer`、`local`・`staging` のみ）、`previewSeries` |
| `POST /api/admin/app/v1/series` | ❌ | ❌ | ✅ 照合値が一致し、全件入るときだけ確定。確定の知らせはまとめて最大 1 通 | `authenticateDevice`（組 `series` と `answer`、`local`・`staging` のみ）、`adminWriteGuard`、`createSeries` |
| `POST /api/admin/app/v1/bookings` | ❌ | ❌ | ✅ 登録済みのお客様の予約だけ。`quiet` で確定の知らせを省ける | `authenticateDevice`（組 `answer`）、`createAdminReservation` |
| `POST /api/admin/app/v1/bookings/:id/approve` | ❌ | ❌ | ✅ 承認待ちだけ。`version` 必須。書き込み時も未提示の重なりを断る | `authenticateDevice`（組 `answer`）、`runAdminReservationAction` |
| `POST /api/admin/app/v1/bookings/:id/reject` | ❌ | ❌ | ✅ 承認待ちだけ。`version` 必須 | `authenticateDevice`（組 `answer`）、`runAdminReservationAction` |
| `POST /api/admin/app/v1/bookings/:id/move` | ❌ | ❌ | ✅ 確定した、これからの予約だけ。`version` 必須 | `authenticateDevice`（組 `change`）、`commitAdminRescheduleReservation` |
| `POST /api/admin/app/v1/bookings/:id/revise` | ❌ | ❌ | ✅ 来店前で開始が未来の確定予約だけ。版・開始・メニュー・施術時間が必須 | `authenticateDevice`（組 `edit`、`local`・`staging` のみ）、`commitAdminReservationEdit`、`adminWriteGuard` |
| `POST /api/admin/app/v1/bookings/:id/transfer-preview` | ❌ | ❌ | ✅ 先の確定予約の移動先、施術、空き、料金を確認。枠は取らない | `authenticateDevice`（組 `transfer` と `change`、`local`・`staging` のみ）、`previewTransfer` |
| `POST /api/admin/app/v1/bookings/:id/transfer` | ❌ | ❌ | ✅ 来店前の確定予約を別の店へ移す。版と照合値が必須。LINE は送らない | `authenticateDevice`（組 `transfer` と `change`、`local`・`staging` のみ）、`adminWriteGuard`、`transferReservation` |
| `POST /api/admin/app/v1/bookings/:id/cancel` | ❌ | ❌ | ✅ 確定した、これからの予約だけ。`version` 必須 | `authenticateDevice`（組 `change`）、`runAdminReservationAction` |
| `POST /api/admin/app/v1/blocks` | ❌ | ❌ | ✅ 店舗、時刻、題だけの「予約を受けない時間」。予定に出る範囲なら、過ぎた時刻も | `authenticateDevice`（組 `hold`）、`createAdminExternalBlock` |
| `POST /api/admin/app/v1/blocks/:id/revise` | ❌ | ❌ | ✅ 有効な `admin_block` で休業の写しを除く。表示した時刻と題が必須 | `authenticateDevice`（組 `edit`、`local`・`staging` のみ）、`editAdminExternalBlock`、`adminWriteGuard` |
| `POST /api/admin/app/v1/blocks/:id/cancel` | ❌ | ❌ | ✅ `admin_block` だけ。終日の休業の写しは消せない | `authenticateDevice`（組 `hold`）、`cancelAdminExternalBlock` |
| `POST /api/admin/app/v1/blocks/:id/book` | ❌ | ❌ | ✅ Google から取り込んだ、これから始まる枠だけ。登録済みのお客様の予約にする。Google の予定は変えない | `authenticateDevice`（組 `adopt`）、`createAdminReservation` |
| `POST /api/admin/app/v1/stores/:id/hours/read` | ❌ | ❌ | ✅ 全曜日の営業時間と指定日の休業 | `authenticateDevice`（組 `hours`、`local`・`staging` のみ）、`readHours` |
| `POST /api/admin/app/v1/stores/:id/hours` | ❌ | ❌ | ✅ 見たままの曜日だけ変更。予約が新たにはみ出す変更は不可 | `authenticateDevice`（組 `hours`、`local`・`staging` のみ）、`isAdminAllowedForStoreSettings`、`adminWriteGuard`、`setHours` |
| `POST /api/admin/app/v1/stats/month` | ❌ | ❌ | ✅ 月別・店舗別の件数、人数と時間。個人情報なし | `authenticateDevice`（組 `stats`、`local`・`staging` のみ）、`readMonthStats` |
| `POST /api/admin/app/v1/closures` | ❌ | ❌ | ✅ 1 店の通常休業。確定・承認待ちが重なるときは予約一覧を返し、休業を作らない | `authenticateDevice`（組 `closure`、`local`・`staging` のみ）、`isAdminAllowedForStoreSettings`、`adminWriteGuard`、`createClosureStatements` |
| `POST /api/admin/app/v1/closures/:id/cancel` | ❌ | ❌ | ✅ 管理画面・アプリの通常休業だけ。外部予定に連動するものは除く | `authenticateDevice`（組 `closure`、`local`・`staging` のみ）、`isAdminAllowedForStoreSettings`、`adminWriteGuard`、`deleteClosureStatements` |
| `POST /api/admin/app/v1/bookings/:id/attendance` | ❌ | ❌ | ✅ 開始後に来店なし、施術終了後に来店済み。訂正はこの 2 状態間だけ | `authenticateDevice`（組 `visit`、`local`・`staging` のみ）、`adminWriteGuard`、`attendanceStatements` |
| `POST /api/admin/app/v1/bookings/:id/visit-note` | ❌ | ❌ | ✅ 当該予約の有効な来店だけ。元の記録と予約版が必須 | `authenticateDevice`（組 `visit`、`local`・`staging` のみ）、`adminWriteGuard`、`visitNoteStatements` |
| `POST /api/admin/app/v1/fees/search` | ❌ | ❌ | ✅ 全店・全期間の未納を 200 件ずつ読む | `authenticateDevice`（組 `visit`、`local`・`staging` のみ）、`listUnpaidCancellationFees` |
| `POST /api/admin/app/v1/bookings/:id/receive` | ❌ | ❌ | ✅ 来店なしで、予約版・未納版・未納日時が一致したときだけ | `authenticateDevice`（組 `visit`、`local`・`staging` のみ）、`adminWriteGuard`、`cancellationFeeStatements` |
| `POST /api/admin/app/v1/bookings/:id/undo-receipt` | ❌ | ❌ | ✅ 本人の直前の受取だけ。元の未納日時を復元 | `authenticateDevice`（組 `visit`、`local`・`staging` のみ）、`adminWriteGuard`、`cancellationFeeStatements` |

### HTML routes

| Route | staff | owner | system_admin | 動作 |
|---|---|---|---|---|
| `GET /admin` | redirect 302 → `/admin/staff` | tab shell | tab shell | Phase 0b で実装 |
| `GET /admin/staff` | 簡易 timetable view | アクセス可 (staff モードを直接見たい時用) | アクセス可 | Phase 0b で新規追加、CSP header 付与必須 |
| `GET /admin/sync` | 301 → `/admin#sync` | 301 → `/admin#sync` | 301 → `/admin#sync` | Phase 0b で /admin に統合 |

## Phase 0b 追加 server-side guard (集中作業)

> ✅ **実装済み (PR#384)** — `validateAdminActionAuthorization` (src/admin/reservations.ts) が staff の store scope を全 action に、`canCancel` の当日 JST 制約を approve 以外の全 action に適用している。以下は当時の作業メモとして残す。
> **2026-07-04 更新 (全予約承認制)**: reject も approve と同列に当日ガード対象外へ変更した。現在 `canCancel` の当日制約が適用されるのは cancel / complete / no-show / reschedule。(check-in アクションは 2026-07-21 に撤去。checked_in_at カラム/派生ステータスは休眠温存。)

唯一の追加対象は **`runAdminReservationAction`** (src/admin/reservations.ts) の reject / complete / no-show / reschedule action。reservation.start_at が当日 JST 外 (staff role) なら 403 `forbidden` を返す。`cancel` action は既に `canCancel(role, startAt, nowMs)` で同等のチェックが入っているので、それと同じ判定関数を 4 action 共通で適用する。

sync-recovery 系 (`retrySyncJob`, `resolveAdminGoogleConflict`) は **すでに system_admin only** で適切にガード済み。Phase 0b で変更は無い。

## テスト戦略

`docs/admin-authz-matrix.md` の各行 × 各 role の組み合わせで integration test を作成 (vitest + miniflare D1)。具体的には:
- staff が他日 reservation を action リクエスト → 403 `forbidden` を期待
- staff が `/api/admin/sync/jobs/retry` リクエスト → 403
- owner / system_admin が同 endpoint → 200 / 適切な response

既存 `test/admin-create-reservation.test.ts` 等のパターンを流用、各 endpoint で role × scope の最低 2 ケースを追加。

## 注記

- `system_admin` は `owner` の superset (現状)、将来 audit metadata 以外で振る舞い差分を増やす場合は本マトリクスを更新
- frontend (admin.js + 新 module) で `data-admin-role` meta tag を読んで button を hide する既存実装は維持するが、これは UX 用であり認可の primary 防御は server-side。frontend hide のみに依存する箇所があれば Phase 0b で server guard を追加
- ルート有無の正本は `createApp().routes`。`test/admin-authz-matrix-sync.test.ts` が本表のバッククォート endpoint と実登録ルートの対称差分を検証する。新 `/api/admin/*` を足したら同 PR で本表も更新すること

## Phase 0b 完了条件

- 全 endpoint で「staff 不可」を要件とする path に data layer ガード存在
- 全 endpoint × 全 role の網羅テスト追加 (推定: 行数 23 × role 3 = 69 ケース、既存重複除く)
- 本マトリクスドキュメントが user 承認済み
