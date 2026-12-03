# Tasks: 同じ電話番号のお客様の予約になることを確認画面で知らせる

**Input**: Design documents from `/specs/010-same-phone-notice/`

**Prerequisites**: plan.md、spec.md、research.md、data-model.md、contracts/phone-match-api.md、contracts/ui-confirmation.md、quickstart.md

**Tests**: 試験を先に書く（plan.md の Constitution Check VI）。新しい振る舞いの試験は、実装の前に正しい理由で赤くなるのを見る。今の振る舞いを固定する試験（作成の既存の試験、ブロック中の番号の作成が今どおり失敗すること、確定で送る本文が今と同じこと）は、変更の前後とも緑のまま通す。期待値は固定の値で書き、試験の中でコードと同じ計算をし直さない。番号と名前は架空のものだけ。

**Organization**: 1 つの PR。サーバーの照会（Phase 2）は US1 と US3 の前提で、US3 のサーバー側の要件（FR-004・FR-010〜014）は T003 の試験で固定する。画面は US1（一致の表示）→ US2（照会中・失敗・開き直し）の順。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 別のファイルを触り、終わっていない作業に依存しないので、同時に進められる
- **[Story]**: 対応するユーザーストーリー（US1〜US3）

## Path Conventions

- Worker: `src/`。試験は `test/`。
- 管理画面: `admin-app/src/`。試験は同じフォルダの `*.test.ts(x)`。
- node と npm は、同じコマンドの中で先に `nvm use 24` を実行する。

---

## Phase 1: Setup

- [X] T001 依存を入れた作業ツリーで、今のコードのまま `npm run test:unit`（`package.json`）と `npm run admin:test`（`admin-app/package.json`）を一度通し、もともと落ちる試験が無いことを記録する（以後の赤が、この変更で書いた試験か、この変更が壊したものだけになるように）
  - 2026-11-30: 全体の実行で、マシンの負荷による時間の試験が 2 件落ちた（`test/logging.test.ts` の「handles very long strings without runaway CPU」が 130ms > 100ms、`admin-app` の `customer-detail-panel.test.tsx` の 1 件が 5 秒の時間切れ）。どちらもファイル単独の再実行で緑（97 件・66 件）。この変更と無関係。ほかは root 4426 件・admin 1655 件が緑。
  - 2026-11-30（verify-tasks）: WEAK。過去の実行の記録で、後から確かめ直せない（phantom ではない）。今のコードでの全体の実行は T027。

---

## Phase 2: Foundational（サーバーの照会。US1・US3 の前提）

**Purpose**: 作成と同じ判定で答える `POST /api/admin/customers/phone-match`（[contracts/phone-match-api.md](./contracts/phone-match-api.md)、[research.md](./research.md) R1〜R6）。

**⚠️ CRITICAL**: 画面の作業（US1・US2）は、この段が終わってから始める。

- [X] T002 `src/admin/reservation-create.ts` の判定を、作成と照会で共有できる形に整える（振る舞いは変えない）。
  - `resolveNewCustomerByPhone(db, phone, admin)`: 引数を電話番号の文字列にする。施錠に使う `phoneHash` の導出（見つかった行の `phone_hash`、無ければ入力の番号の要約値）を `resolveAdminCreateCustomer` から中に移し、`{ existingCustomer, normalizedPhone, phoneHash }` を返す。
  - `getCustomerByPhoneHash` と `findOwnStoreCustomerByPhoneHash` は `display_name` も読む（data-model.md の「照会の答え」`existingCustomer.displayName` の元）。
  - `isBookingBlocked(db, existingCustomer, phoneHash)`: 作成の 2 つのブロックの判定（見つかった行がブロック中、または `isPhoneHashBlocked`）を 1 つにまとめ、`createAdminReservation` の今の位置（冪等の再送の判定の後）で呼ぶ。返す理由は今と同じ `customer_blocked`。今のコメントは残す。
  - 証拠: `test/admin-create-reservation.test.ts` が変更の前後とも緑（前: T001 の全体の実行、後: 2026-11-30 の単独の実行で `test/logging.test.ts` と合わせて 233 件が緑）。
- [X] T003 `test/admin-customer-phone-match.test.ts` を新しく書き、赤（経路が無いので 404）を確かめる。形は `test/admin-create-reservation.test.ts` と同じ（sqlite の D1、Access JWT、`createApp().request`、`kyoto`・`osaka` の店舗）。
  - 答え（US1、FR-001〜003）: owner と system_admin は、有効なお客様の名前を受け取る。kyoto の staff は、kyoto に予約のあるお客様の名前を受け取る。統合元（統合の印でブロック中）と統合先が同じ番号のときは、統合先の名前を受け取る。
  - 答えなし（FR-004）: kyoto の staff にとって osaka だけのお客様、アーカイブ済み（ブロックなし）、ブロック中、ブロック中と有効の 2 行、該当なし。ブロック中と該当なしは、状態コードと本文が同じ。
  - 作成との一致（FR-002、SC-001）: 上の各場合で、照会の後に同じ電話番号で `POST /api/admin/reservations` を作る。名前を受け取った場合は、予約がそのお客様に入り、お客様の数と名前が変わらない。受け取らなかった場合は、新しいお客様に入るか、ブロック中なら今と同じ `400 customer_blocked`（この作成の結果は今の振る舞いの固定）。
  - 入力（FR-004・FR-010）: `phone` が無い・文字列でない・33 文字以上・読み替えられない形・作成が受け付けない形は `400 invalid_request`。本文が JSON でないと `400 invalid_json`。電話番号をクエリだけで渡すと `400`（クエリを読まない）。
  - 権限（FR-011）: 店舗に紐付いていない staff は `403 forbidden`。
  - 回数の制限（FR-014）: 同じ管理者の送信の制限（`isAdminMutationRateLimited`）を上限まで使った後の照会は `429 rate_limited`。
  - 漏らさない（FR-012・FR-013）: 応答の項目は `ok` と `existingCustomer` だけで、`existingCustomer` の項目は `displayName` だけ。`Cache-Control: no-store`。照会の前後で `customers`・`reservations`・`audit_logs`・`idempotency_keys`・`notification_jobs` の行数が同じ。照会の間の console の出力に、電話番号・その要約値・名前が出ない。
- [X] T004 `src/admin/reservation-create.ts` に `previewNewCustomerByPhone(db, admin, phone)` を足す。`isNonEmptyString(phone, 32)`（作成と同じ）→ `resolveNewCustomerByPhone` → `isAcceptedPhoneForWrite`（作成と同じ）→ `isBookingBlocked` の順に通し、作成がそのお客様を使うときだけ `{ ok: true, existingCustomer: { displayName } }`、使わないときは `{ ok: true, existingCustomer: null }`、入力の誤りは `{ ok: false, reason: "invalid_request" }` を返す（data-model.md の「照会の答え」`existingCustomer`）。何も書き込まない。
- [X] T005 `src/routes/admin-api.ts` に `POST /customers/phone-match` を足す。`authenticateAdminWithDb(c, ADMIN_PRIVATE_HEADERS)`（認証と回数の制限）→ `staffHasStore` でなければ `403 FORBIDDEN_BODY` → `parseJsonObjectBody` → `previewNewCustomerByPhone`。成功は 200、失敗は 400、どれも `ADMIN_PRIVATE_HEADERS`。ログを書かない。
- [X] T006 [P] `src/sentry-path-templates.ts` の customers の静的な経路に `/api/admin/customers/phone-match` を足す（`:id` の前。`test/sentry-traces-sampler-path-normalize.test.ts` の全経路の確かめが通るように）。
- [X] T007 [P] `docs/admin-authz-matrix.md` の顧客の表に `POST /api/admin/customers/phone-match` の行を足す（staff は自店舗のお客様だけ・店舗なしは 403、owner と system_admin は統合されていない全てのお客様、ガード位置、読むだけ・監査なし・回数の制限は共通の送信の制限）。
- [X] T008 T003 の試験が緑になるのを確かめる。あわせて `test/admin-create-reservation.test.ts`、`test/admin-authz-matrix-sync.test.ts`、`test/sentry-traces-sampler-path-normalize.test.ts` が緑。
  - 2026-11-30: 赤は、経路を一時的に外した状態で T003 の 24 件がすべて失敗（404）。緑は 4 ファイル 231 件。`npm run typecheck` と `npm run knip` も通る。

**Checkpoint**: サーバーの照会が緑。ここで 1 回 commit する。

---

## Phase 3: User Story 1 - 確認画面で、誰の予約になるかが分かる (Priority: P1) 🎯 MVP

**Goal**: 一致したとき、確認画面の「お客様」がそのお客様の名前になり、「同じ電話番号の〇〇様の予約になります」が出る。確定で送る内容は今と同じ。

**Independent Test**: 照会のフックを一致の答えにして作成パネルを描き、新規のお客様で確認画面を開く。名前と行が説明の中にあり、確定で入力した内容が送られる。

### Tests for User Story 1

- [X] T009 [P] [US1] `admin-app/src/hooks/use-customers.test.tsx` に `useCustomerPhoneMatch` の試験を足し、赤（フックが無い）を確かめる。電話番号を渡すと `api.post("/api/admin/customers/phone-match", { phone })` を 1 回呼び、答えを返す（宛先は固定の文字列で、電話番号を含まない。FR-010）。`null` では呼ばない（FR-007）。
  - 2026-11-30: 赤（`useCustomerPhoneMatch is not a function`）→ T011 の後に緑。
- [X] T010 [P] [US1] `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に試験を足し、赤を確かめる。`@/hooks/use-customers` のモックに、電話番号ごとに答えを返す `useCustomerPhoneMatch` を足す（渡された電話番号を記録する）。
  - 一致: 新規のお客様で確認画面を開くと、説明（`aria-describedby` の要素）に「お客様：{表示名} 様」と「同じ電話番号の{表示名}様の予約になります」があり、その行は確認画面の中の status（`<output>`）にある。確定すると、`createReservation` に入力した `customer`（名前・カナ・電話番号）がそのまま渡る（FR-003・FR-006・FR-009）。
  - 一致しない: 入力した名前が出て、status は空（FR-004）。
  - 既存のお客様: フックに電話番号が渡らない（FR-007）。
  - 2026-11-30: 一致・一致しないは赤（名前が差し替わらない、status が無い）→ T012 の後に緑。既存のお客様の試験は今の振る舞いの固定で、前後とも緑。

### Implementation for User Story 1

- [X] T011 [US1] `admin-app/src/types/api.ts` に `CustomerPhoneMatchResponse`（`{ ok: true; existingCustomer: { displayName: string } | null }`、data-model.md の「照会の答え」`existingCustomer`）を足し、`admin-app/src/hooks/use-customers.ts` に `useCustomerPhoneMatch(phone: string | null)` を足す（`useQuery`、キー `["customer-phone-match", phone]`、`enabled: phone !== null`）。
- [X] T012 [US1] `admin-app/src/components/schedule/reservation-create-panel.tsx` で、確認画面が新規のお客様の送る内容を持つ間だけ `pendingPayload.customer.phone` をフックに渡し、`confirmationCustomerName` を名前と行を返す形に変える。一致なら名前を差し替えて行を出し、それ以外は入力した名前と空の行。行は `ReservationConfirmationDialog` の説明の「お客様」のすぐ後の `<output>`（新規のお客様のときだけ置く）。送る内容（`pendingPayload`）は変えない。今の予定表と新しい予定表はこのパネルをそのまま使うので、ページは変えない（FR-015）。
- [X] T013 [US1] `admin-app/src/pages/schedule.test.tsx` の `@/hooks/use-customers` のモックに、答えの無い `useCustomerPhoneMatch` を足す（本物の作成パネルを描く試験があるため）。
- [X] T014 [US1] T009・T010 が緑、`npm run admin:test` の全体が緑になるのを確かめる。
  - 2026-11-30: T009・T010 は緑。`npm run admin:test` の全体は T017 の後に 1 回まとめて流した（T018 の注記）。

**Checkpoint**: 一致の表示が緑。

---

## Phase 4: User Story 2 - 照会が終わらない・失敗しても、今どおり作成できる (Priority: P1)

**Goal**: 照会中・失敗の間も一致を言わず、確定できる。閉じて開き直したら前の答えを出さない。

**Independent Test**: フックを照会中・失敗にして確認画面を開くと、入力した名前と短い説明の行が出て、確定で今と同じ内容が送られる。

### Tests for User Story 2

- [X] T015 [P] [US2] `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に試験を足し、赤を確かめる。
  - 照会中: 入力した名前と「同じ電話番号のお客様がいるか確認しています…」。「この内容で予約」を押せて、入力した内容で送る（FR-005）。
  - 失敗: 入力した名前と「同じ電話番号のお客様がいるか確認できませんでした。登録済みの番号なら、そのお客様の予約になることがあります。」。押せて、入力した内容で送る（FR-005）。
  - 開き直し: 番号 A（一致）で開いて「戻る」で閉じ、番号を B（一致しない）に直して開くと、B の答え（入力した名前、空の行）だけが出る（FR-008）。
  - 2026-11-30: T010 と一緒に、パネルを変える前に書いた。照会中・失敗は赤（status が無い）のまま T012 を越え、T017 の後に緑。開き直しは、パネルが送る内容の電話番号を渡すようになった T012 の後に緑。
- [X] T016 [P] [US2] `admin-app/src/hooks/use-customers.test.tsx` に試験を足し、赤を確かめる。照会が失敗してもトースト（`toast.error`・`showErrorToast`）を出さない（FR-005）。答えを受け取った後に `null` に戻すと、その電話番号の答えはキャッシュから消え、同じ電話番号でもう一度渡すと、前の答えを出さずに照会し直す（FR-008）。
  - 2026-11-30: T009 と一緒に、フックを書く前に書いた。トーストの試験は今の振る舞いの固定（`useQuery` はトーストを出さない）で、T011 から緑。キャッシュの試験は T011 の後も赤（既定の `gcTime` で答えが残る）、T017 の後に緑。

### Implementation for User Story 2

- [X] T017 [US2] `admin-app/src/components/schedule/reservation-create-panel.tsx` に照会中と失敗の行を足す（[research.md](./research.md) R9 の文）。`admin-app/src/hooks/use-customers.ts` のフックに `retry: false`・`gcTime: 0` を足す。
  - 2026-11-30: 照会中の判定は `isPending`（確かめた答えがまだ無い）にした。`isFetching` だと、通信が止まって照会が待ちになった間に行が空になり、照会していることが伝わらないため。
- [X] T018 [US2] T015・T016 が緑、`npm run admin:test` の全体が緑になるのを確かめる。
  - 2026-11-30: 3 ファイル（フック・パネル・`schedule.test.tsx`）144 件が緑。全体（110 ファイル 1666 件）では、ほかの試験と同時に流した負荷で 6 ファイル 12 件が 5 秒の時間切れになった（`schedule.test.tsx` の 1 件と `schedule-v2.test.tsx` の 5 件を含む）。6 ファイルを単独で流し直して 323 件が緑。

**Checkpoint**: 照会中・失敗・開き直しが緑。

---

## Phase 5: Polish & Cross-Cutting Concerns

- [X] T019 CI と同じ確認を通す: `npm run test:unit`、`npm run test:worker`、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`、`npm run admin:typecheck`、`npm run admin:build`、`git diff --check`。build の出力を commit しない。`git diff --name-only origin/main` に、お客様向けの画面（`public/`）と LINE の通知の文面（`src/line/`）が入っていないことを確かめる（FR-016）。
  - 2026-11-30: `test:worker`（35 件）・`typecheck`（先に `cf:types`）・`knip`・`admin:typecheck`・`admin:build`・`git diff --check` が通った。`test:unit` は 194 ファイル 4451 件のうち、負荷による時間の試験が 3 件落ちた（`admin-customer-actions` の 5 秒の時間切れ、`logging` と `sentry-pii-filter` の CPU 時間の上限）。3 ファイルを単独で流し直して 240 件が緑。新しい試験は全体の実行でも緑。build の出力は git の対象外。変更したファイルに `public/` と `src/line/` は無い（FR-016）。
- [ ] T020 [P] 手で確かめる手順（[quickstart.md](./quickstart.md) の「手で確かめること」）を、非公開側への採用の後に確認用環境で行い、結果をこの tasks.md に日付付きで書く（公開 source の PR の範囲の外。それまで `[ ]` のまま）。行が 1 秒以内に変わること（SC-004）と、VoiceOver での読み上げ（FR-009）も、ここで確かめる。
  - 2026-11-30（確認用環境、非公開 `264bea6` で公開 `831acbf` を採用した後。Mac の Chrome、system_admin）: 新しい予定表の空き枠（名古屋駅前店）から作成画面を開いて確かめた。手順 1・4: 架空のテストのお客様と同じ電話番号を「新規のお客様」に入れて確認画面を開くと、「同じ電話番号のお客様がいるか確認しています…」の後、確認画面のお客様の名前がそのお客様に替わり、「同じ電話番号の〇〇様の予約になります」が、開いてから 0.2 秒で出た（照会は 177ms。SC-004）。手順 2: 登録の無い架空の番号では、入力した名前が出て、行は出なかった（照会は 131ms）。行は `<output>`（暗黙の role は status）で、確認画面の `aria-describedby` の中にあり、開いたときのフォーカスは「戻る」だった。どちらも作成せずに閉じた。残り: 手順 3（店舗スタッフで、他店舗だけのお客様の番号）は歩いていない（staff の店舗の絞り込みは `test/admin-customer-phone-match.test.ts` が確かめている）。手順 5（VoiceOver での実際の読み上げ）はオーナーの実機で確かめる。それまで `[ ]` のまま。

---

## Phase 6: レビューとチェックリストの指摘への対応（2026-11-30）

**Purpose**: 4 つのレビュー（OCR・code-review・CodeRabbit・ponytail）でコードと照らして確かめた指摘、セキュリティのチェックリストの未達 4 件（CHK005・CHK008・CHK016・CHK023）、verify-tasks の結果に対応する。間違いと判定された指摘と、spec のとおりの振る舞いへの指摘は直さない。

- [X] T021 [US2] 照会中に確認画面を閉じたら照会を取り消し、同じ番号で開き直したら照会し直す。`admin-app/src/lib/api-client.ts` の `api.post` が `{ signal, read }` を受け取り、`useCustomerPhoneMatch` は TanStack Query の `signal` と `read: true` を渡す。読むだけの POST なので、読み込みの 15 秒の時間切れにし、届かなかった応答を「結果が分からない書き込み」（`ApiOutcomeUnknownError`）にしない。
  - 2026-11-30: 試験を先に書き、赤を見た。`api-client.test.ts` の「gives a read-only POST the caller's signal and the read deadline, without the unknown-outcome wrap」は、呼び出し側の signal が無視されて待ちのまま。`use-customers.test.tsx` の「照会中に閉じると照会を止め、同じ番号で開き直すと照会し直す」は、閉じても照会がキャッシュに残る。「電話番号は本文だけで送り、宛先は固定の経路にする」は、`{ signal, read: true }` の引数が無い。変更の後はどれも緑。
- [X] T022 [US2] 答えが届いた後は、確認画面を開いている間に照会し直さない（フックの `staleTime: Infinity`）。確認画面は、開いた時点の答えを出す（spec の Edge Cases と Assumptions）。答えの無いまま失敗した照会は、通信が戻るともう一度照会し、届いた答えを出す（TanStack Query の既定の `refetchOnReconnect`）。ただし 400（作成自身が断る番号への答え）は、照会し直さない（`refetchOnReconnect` で 400 を除く）。
  - 2026-11-30: `use-customers.test.tsx` の「答えが届いた後は、開いている間に通信が戻っても照会し直さない」は、変更の前は通信が戻ったときに 2 回目の照会をした（赤）。変更の後は 1 回だけ（緑）。これで、開いている間の照会し直しが失敗して、前の一致の名前が残る道も無くなった（OCR の指摘で、レビューでは確かめきれなかったもの）。「照会が失敗した後は、通信が戻ると照会し直し、届いた答えを出す」は、`staleTime: Infinity` が答えの無い照会を止めないことの固定（緑）。初めは「開いている間は照会し直さない」とだけ書いていたので、文書とフックのコメントをこの範囲に直した。
- [X] T023 [US3] 作成が受け付けない形の電話番号では、お客様を探す前に `400 invalid_request` を返す（`src/admin/reservation-create.ts` の `previewNewCustomerByPhone`）。答えは変わらない。作成はこの確かめを冪等の再送の判定の後に行うので、`resolveNewCustomerByPhone` の中には入れない。
  - 2026-11-30: `test/admin-customer-phone-match.test.ts` の「作成が受け付けない形の番号では、お客様の行を読まない」は、変更の前は `customers` を読んだ（赤）。変更の後は緑。
- [X] T024 [US1] 試験の表に「staff・自店舗のアーカイブ済みのお客様と、他店舗の有効なお客様」を足す。照会と作成の一致を、`findOwnStoreCustomerByPhoneHash` のアーカイブの条件だけが守る場合（FR-002・SC-001）。
  - 2026-11-30: 今のコードで緑。その条件を一時的に外すと、照会がアーカイブ済みのお客様の名前を答えて赤になることを確かめ、元に戻した。
- [X] T025 [US3] 「照会は何も書き込まず、電話番号・要約値・名前を出力しない」で確かめる値に、入力した形の電話番号と、3 つの番号すべての要約値を足す（FR-013・SC-005）。
  - 2026-11-30: 今のコードで緑。経路で入力の電話番号を一時的に出力すると、前の値の一覧の試験は緑のまま、新しい一覧の試験は赤になることを確かめ、元に戻した。
- [X] T026 文書を直す。spec.md の Clarifications 3（店舗スタッフの顧客一覧の監査との関係。CHK023）、Edge Cases（照会と確定の間の役割・店舗・所属の変化。CHK005）、SC-005（要約値・名前と確かめ方。CHK008）。data-model.md と research.md R2（照会に含めない判定。メニューを含む。CHK016）。research.md R7・contracts・plan.md・quickstart.md を T021〜T023 の振る舞いに合わせる。`checklists/security.md` の 4 件に印と証拠を付ける。
- [X] T027 CI と同じ確認を通し直す（T019 と同じ一式）。
  - 2026-11-30: T021〜T025 の後のコードで、`test:unit`（194 ファイル 4453 件）・`test:worker`（5 ファイル 35 件）・`typecheck`・`knip`・`admin:test`（110 ファイル 1669 件）・`admin:typecheck`・`admin:build`・`git diff --check` が、負荷による時間切れなしに 1 回で通った。T022 に失敗の後の再接続の試験を足した後、`admin:test`（110 ファイル 1670 件）・`admin:typecheck`・`admin:build`・`git diff --check` を通し直した。2026-11-30（レビューの指摘の後）: 400 の答えを再接続で照会し直さない修正と、重複していた試験の行の削除の後に、`test:unit`（194 ファイル 4452 件）・`typecheck`・`knip`・`admin:test`（110 ファイル 1673 件）・`admin:typecheck`・`admin:build`・`git diff --check` が通った。build の出力は git の対象外。`git diff --name-only origin/main` に `public/` と `src/line/` は無い（FR-016）。
- [X] T028 [US2] 照会が 400（作成自身が断る形の電話番号）で答えたときは、確認画面に失敗の行を出さない（親セッションのスタッフ向け文言の決定。その番号では誰の予約にもならず、作成が自分の誤りを伝えるため）。入力した名前は出し、「この内容で予約」は押せて、同じ要求を送る。通信の失敗など 400 以外の失敗は、今までどおり失敗の行を出す。`reservation-create-panel.tsx` の `unconfirmedPhoneMatchText` が `ApiError` の status 400 のときだけ空にする。spec.md（US2 の 2、Edge Cases、FR-005）と contracts/ui-confirmation.md を直した。
  - 2026-11-30: `reservation-create-panel.test.tsx` に 400 の試験（行が空・名前・確定できる・同じ要求）と 500 の試験（失敗の行）を先に足し、赤（`ApiError` が未解決で失敗）を確かめ、実装の後に緑。`reservation-create-panel.test.tsx` と `use-customers.test.tsx` は 116 件が緑、`npm run admin:typecheck` と `git diff --check` も通る。

---

## Dependencies & Execution Order

- Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5 → Phase 6。
- Phase 6 の中: T021〜T025 は試験を先に書く。T026 はその後、T027 は最後。
- Phase 2 の中: T002 → T003（赤）→ T004 → T005 → T008。T006・T007 は T005 と並べてよい。
- Phase 3 の中: T009・T010（赤）→ T011 → T012 → T013 → T014。
- Phase 4 の中: T015・T016（赤）→ T017 → T018。
- US3 のサーバー側は Phase 2、画面側の FR-010（宛先に入れない）は T009 で固定する。

## Parallel Example: User Story 1

```bash
Task: "T009 use-customers.test.tsx に useCustomerPhoneMatch の試験"
Task: "T010 reservation-create-panel.test.tsx に一致・一致しない・既存のお客様の試験"
```

## Implementation Strategy

1. Phase 1・2 でサーバーの照会を緑にして commit する。
2. Phase 3（US1）で一致の表示まで行う。ここで止めても、照会中・失敗のときは今の確認画面と同じ表示になり、作成は止まらない。
3. Phase 4（US2）で照会中・失敗・開き直しを足して commit する。
4. Phase 5 で CI と同じ確認を通す。手で確かめる T020 は、非公開側への採用の後。
