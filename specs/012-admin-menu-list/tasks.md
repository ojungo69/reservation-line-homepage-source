# Tasks: 管理画面のメニュー一覧で使っていないメニューを隠し、並びを予約画面と同じにする

**Input**: Design documents from `/specs/012-admin-menu-list/`

**Prerequisites**: plan.md、spec.md、research.md、contracts/settings-service-order.md、quickstart.md、checklists/requirements.md（data-model.md は作らない。データ・列・状態の遷移が変わらない）

**Tests**: 試験を先に書く（plan.md の Constitution Check VI）。新しい振る舞いの試験は、実装の前に正しい理由で赤くなるのを見る。今の振る舞いを固定する試験（予約画面のメニューの並び、停止中を出したときの無効化・削除、利用者がパネルを閉じたときのフォーカス、作成パネルがサーバーの順のまま出すこと）は、変更の前後とも緑のまま通す。期待値は固定の値で書き、試験の中でコードと同じ計算をし直さない。店舗とメニューの名前は架空のものだけ。今のコードで緑になるはずの固定の試験は、守っている条件を一時的に外して赤になることを確かめてから戻す（公開 source の `specs/010-same-phone-notice` の T025 と同じ）。

**Organization**: 公開の PR 1 本（migration なし。Phase 1〜6）と、その非公開側への採用・確認用環境の確認・本番への昇格（Phase 7、「（非公開）」の作業）。サーバーの並び（Phase 2）は US3 のサーバー側で、画面の作業（Phase 3〜5）の前提ではないが、先に緑にして commit する。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 別のファイルを触り、終わっていない作業に依存しないので、同時に進められる
- **[Story]**: 対応するユーザーストーリー（US1〜US4。spec.md のとおり US1 = 既定で有効だけ・停止中の表示、US2 = 行が消えたときのフォーカス、US3 = 並びの共通化、US4 = 予約一覧の絞り込み）
- 「（非公開）」の付いた作業は、非公開リポジトリで行う。付いていない作業は公開 source（このリポジトリ）で行う。

## Path Conventions

- Worker: `src/`。試験は `test/`。
- 管理画面: `admin-app/src/`。試験は同じフォルダの `*.test.ts(x)`。
- node と npm は、同じコマンドの中で先に `nvm use 24` を実行する。
- 非公開側の採用の手順の正本は、非公開の `docs/PUBLIC_SOURCE_OPERATIONS.md`。昇格は非公開の `docs/ENVIRONMENT.md` の「Deploy scope and production promotion」のコマンドの塊をそのまま使う。
- レビューは作業者のレビューの決まりのとおり（commit や PR の前は `review-changes` を ocr・codex・ponytail で、マージの前はすべてのレビューで）。

---

## Phase 1: Setup

- [ ] T001 公開 source の `origin/main`（`8660f71` 以降）の作業ツリーで、今のコードのまま `npm run test:unit`・`npm run test:worker`・`npm run typecheck`（`src/worker-configuration.d.ts` が無ければ先に `npm run cf:types`）・`npm run knip`（`package.json`）と `npm run admin:test`・`npm run admin:typecheck`（`admin-app/package.json`）を一度通し、もともと落ちる試験が無いことを記録する（以後の赤が、この変更で書いた試験か、この変更が壊したものだけになるように）。負荷による時間の試験が落ちたら、単独で流し直して記録する
- [X] T002 spec の文書（`specs/012-admin-menu-list/` の spec.md・plan.md・research.md・contracts/・quickstart.md・checklists/・tasks.md）を、ブランチ `012-admin-menu-list` の最初の commit にする
  - 2026-12-06: ブランチ `012-admin-menu-list`、基点 `8660f71`。commit の SHA は本ファイルを含む commit（`git log -1 -- specs/012-admin-menu-list`）。
- [ ] T003 `/speckit-analyze` を流し、spec.md・plan.md・tasks.md の食い違いを確かめる。CRITICAL が残る間は Phase 2 に進まない（憲法の流れ 2）。結果をこの作業の下に書く

---

## Phase 2: Foundational — US3 のサーバー（並びの共通化）

**Purpose**: 管理画面の設定の応答のメニューを、予約画面と同じ並びにする（[contracts/settings-service-order.md](./contracts/settings-service-order.md)、[research.md](./research.md) R1・R2）。画面の変更（Phase 3〜5）は、この順を引き継ぐ。

**⚠️ CRITICAL**: T004〜T006 の試験を先に書いて赤（T004）と緑（T005）を確かめてから、T007 に進む。

- [ ] T004 [US3] `test/admin-settings-service-order.test.ts` を新しく書き、赤を確かめる。形は `test/booking-catalog-races.test.ts` と同じ（`createMigratedSqliteD1`、架空の店舗とメニューを `services` に直に入れる）。2 店舗以上に、脱毛（`脱毛｜…`）・メンズ向けの印のあるメニュー（`mens_menu = 1`）・フェイシャル・マッサージ・ネイル・フットケア・名前に種類の無いメニュー（管理画面から足した UUID の ID を想定）を、ID の末尾の順位の表（`%hair_removal_full_60` など）に当たるものと当たらないものの両方で、有効と無効の両方で入れる。管理画面の設定の応答（`getAdminSettingsSnapshot` を直接。HTTP の経路は `test/admin-operations.test.ts` の設定の試験が既に覆う）と、予約画面の応答（`listPublicReservationOptions({ db, env })`。使い方は `test/publication-config.test.ts` に倣う。メニューの読みは `getCached`（`src/cache/kv-cache.ts`）を通るので、KV を渡さない形で、試験の間に古い値が残らないことを確かめる）を読み、次を確かめる（FR-010・SC-003）。
  - 店舗ごとに、設定の応答の有効なメニューの ID の列 ＝ 予約画面の応答の ID の列。
  - 店舗の ID が先頭の鍵（2 店舗のメニューが混ざらない）。
  - 無効のメニューが、後ろにまとまらず、同じ規則の位置に入る（固定の期待の列を試験に直に書く）。
  - 今のコードで赤になる理由: 設定の応答は `ORDER BY store_id ASC, name ASC`（名前順。脱毛が最後）で、予約画面は種類の順位順（脱毛が先頭）。
- [ ] T005 [US3] `test/admin-settings-service-order.test.ts` に、予約画面の応答の ID の列が、試験の中に直に書いた固定の期待の列と一致する試験を足す（SC-004、FR-011 の「予約画面の並びは変えない」）。今のコードで緑で、変更の後も緑。
- [ ] T006 [US3] T005 の固定の試験が、並びの条件を守っていることを確かめる。`src/reservations/public-options.ts` の ORDER BY のメンズ向けの印の順位（`WHEN mens_menu = 1 THEN 15`）と、ID の末尾の順位の 1 行を、それぞれ一時的に外して、T005 が赤になることを見てから戻す。記録を作業の下に書く
- [ ] T007 [US3] `src/reservations/service-order.ts` を新しく作り、`store_id` の後の並びの鍵（メンズ向けの印と名前の種類の順位 → ID の末尾の順位 → 名前）を、SQL の断片の文字列の定数 1 つとして持つ。今の SQL の中のコメント（メンズ向けの印を名前の種類より先に調べる理由）も移す。`src/reservations/public-options.ts` の `fetchCatalogFromD1`（574 行〜、ORDER BY は 607〜652 行）の services の問い合わせを `ORDER BY store_id ASC, ${定数}`、`src/admin/operations.ts` の `getAdminSettingsSnapshot`（1672 行〜、services は 1775〜1776 行）も同じ形にする。`WHERE` は足さない（無効のメニューも返す。R2）。定数の使われ方が `knip` に引っかからない形にする
- [ ] T008 [US3] T004・T005 が緑、`test/booking-catalog-races.test.ts`・`test/admin-operations.test.ts`・`test/admin-settings-services.test.ts`・予約画面のメニューの `public-reservation-*.dom.test.ts` が変更なしで緑、`npm run typecheck`・`npm run knip` が通ることを確かめる。結果をこの作業の下に書く

**Checkpoint**: サーバーの並びが緑。ここで 1 回 commit する。

---

## Phase 3: User Story 1 - メニュー一覧に、使っているメニューだけが出る (Priority: P1) 🎯 MVP

**Goal**: 既定で有効なメニューだけが並び、「停止中のメニューも表示（N件）」で無効も出せる。空の状態の文が出る。

**Independent Test**: 有効 3 件・無効 2 件の店舗で「メニュー」を開くと 3 件だけが並び、操作は「（2件）」。選ぶと 5 件になり、無効に「無効」の印が付く。

### Tests for User Story 1

- [ ] T009 [US1] `admin-app/src/pages/menu.test.tsx` に試験を足し、赤を確かめる（`useServiceList` のモックの `services` を使う。今の試験の枠組みのまま）。
  - 既定: 有効 3 件・無効 2 件で、有効の 3 件の名前だけが出て、無効は出ない。「停止中のメニューも表示（2件）」の checkbox があり、選ばれていない（FR-001・FR-002）。
  - 選ぶと、無効の 2 件も出て、「無効」の印が付く。有効の 3 件の位置は変わらない。もう一度選ぶと隠れる（FR-002・FR-004）。
  - 件数 0 でも、checkbox は出ていて、押せる（`disabled` でない。「（0件）」。FR-002）。
  - 空の状態: 有効が 0 件・無効が 1 件以上で、「使っているメニューがありません。停止中のメニューを見るには、「停止中のメニューも表示」を選んでください。」が出る。メニューが 1 件も無いときは「メニューがありません」のまま（FR-005）。
  - 店舗の切り替え（`useStores` のモックの `selectedStoreId` と `useServiceList` の戻りを変えて再描画）で、選びが残り、件数が変わる（FR-003）。一度閉じて開き直す（再描画ではなくマウントし直し）と、選ばれていない状態に戻る。
  - メンズの印: 有効なメニューで、`mensMenu` の印は今どおり出る（FR-004）。
  - 今のコードで赤になる理由: 今は `serviceList` を全部出し、checkbox が無い。既存の権限の試験（`MenuPage 権限マトリクス`）は、有効なメニューだけを使うので、前後とも緑。

### Implementation for User Story 1

- [ ] T010 [US1] `admin-app/src/pages/menu.tsx` に、`showInactive`（`useState(false)`）と、`serviceList` から導く `inactiveCount` と `visibleServices` を足し、表は `visibleServices` を出す。道具の並び（見出しの行の右側、店舗の選択と「+ 追加」の並び）に、素の `<input type="checkbox">` と `<label>`（`flex min-h-11 items-center gap-2 text-sm`、`h-4 w-4 accent-primary`。`service-detail-panel.tsx` の「メンズ向けメニューにする」と同じ作り。生の色を使わない。デザイン token の試験の語の一覧に `menu` などが入っているので、新しい id・className・文字列の定数に、色に読める裸の語を使わない）で「停止中のメニューも表示（{N}件）」を置き、`ref` で持つ。空の状態の文（FR-005）を表の中に出す。`useServiceList`（`admin-app/src/hooks/use-services.ts`）と `allServices`（`useServiceList(null)`、詳細パネルと追加ダイアログへ渡す全部のメニュー）は変えない（research.md R3・R5）
- [ ] T011 [US1] T009 が緑、`npm run admin:test -- src/pages/menu.test.tsx`・`npm run admin:typecheck` が通り、`npm run test:unit -- test/design-tokens-parity.test.ts` が通ることを確かめる（FR-015）。結果をこの作業の下に書く

**Checkpoint**: 既定の一覧と停止中の表示が緑。ここで止めても、行が消えた後のフォーカスだけが未対応（Phase 4 まで出さない）。

---

## Phase 4: User Story 2 - メニューを無効にした・削除した後も、操作を見失わない (Priority: P1)

**Goal**: 選んでいた行が消えたら、パネルを閉じ、フォーカスを「停止中のメニューも表示」へ渡す。削除の確認の文を直す（FR-013）。

**Independent Test**: 既定の一覧で有効なメニューの詳細パネルから「無効化」または「削除」を押すと、行が消え、パネルが閉じ、フォーカスが「停止中のメニューも表示」にある。

### Tests for User Story 2

- [ ] T012 [US2] `admin-app/src/pages/menu.test.tsx` に試験を足し、赤を確かめる（パネルは今の stub のまま。stub が `onCloseAutoFocus` の prop を受け取って見えるようにしておく）。
  - 行を開いた後、`services` から行が消えて再描画されると（無効化・削除・読み込み直し）、パネルの stub が消え、`document.activeElement` が「停止中のメニューも表示」の checkbox になる（FR-006）。
  - 消えた後に、その ID のメニューが戻っても（停止中を出すなど）、パネルが勝手に開き直らない（`selectedServiceId` の整理。research.md R4-1）。
  - 「停止中のメニューも表示」が選ばれているときの無効化（行が `active: false` に変わっても残る）は、パネルが開いたまま（FR-008）。
  - 選びを外して、開いている無効のメニューの行が消えるときは、パネルが閉じ、フォーカスは checkbox のまま（FR-007。防御の試験で、モーダルの外の操作は実機では起きにくい。research.md R4 の注意）。
  - 行が消えたとき、`onCloseAutoFocus` が渡され、呼ぶと `preventDefault` されて checkbox にフォーカスが行く。行がまだあるときは、呼んでも何もしない（`preventDefault` しない）。
  - フォーカスがある行が消えたとき（行にフォーカスして、再描画で行を外す）、フォーカスが checkbox に行く（行の `ref` のコールバック。research.md R4-3）。フォーカスが行に無いときは、フォーカスを動かさない。同じ行の再描画（付け替え）では、フォーカスを動かさない。
  - 今のコードで赤になる理由: 行が消えても `selectedServiceId` が残り、フォーカスを動かす仕組みが無い（フォーカスの試験・開き直さない試験）。「停止中を出しているときはパネルが開いたまま」と「行が残っているときは `onCloseAutoFocus` が何もしない」は、今の動きの固定で、前後とも緑。
- [ ] T013 [P] [US2] `admin-app/src/components/menu/service-detail-panel.test.tsx` に試験を足す。`ServiceDetailPanel` に任意の prop `onCloseAutoFocus` を渡すと、パネルを閉じたときに `SheetContent` の閉じた後のフォーカスのイベントで呼ばれる（赤: 今は prop が無く、呼ばれない）。prop が無いときは、閉じたときの動きが今と同じ（前後とも緑）。
- [ ] T014 [US2] `admin-app/src/pages/menu-focus.test.tsx` を新しく書く（本物の `ServiceDetailPanel` と `Sheet`。`@/hooks/use-services` の変更用のフックと `use-settings`・`use-stores`・`use-auth` はモックで、`services` の中身を変えて再描画する）。**最初に、jsdom と Radix で、閉じた後のフォーカスの返しがどう動くか**を確かめる試験（探り）を書いて、結果をこの作業の下に書く: パネルを閉じる前のフォーカス（押した行）へ返るか、閉じるアニメーションの終わりを待つか、`onCloseAutoFocus` が呼ばれるか。その結果に合わせて、次を試験にする（赤: 今のコードでは、行が消えたあとでフォーカスが `body` に落ちる）。
  - 有効なメニューの行を開き、パネルが開いている間に `services` から行を外して再描画 → パネルが閉じ、`document.activeElement` が checkbox（`waitFor`）。
  - 行を開いて、パネルを閉じ（Esc または閉じるボタン）、行がまだあるとき → フォーカスが行へ戻る（今と同じ。前後とも緑）。
  - 削除の成功（パネルの `onClose` で閉じ、フォーカスが行へ返った後に行が消える）→ フォーカスが checkbox。
  - jsdom で閉じるアニメーションの終わりが待てず、再現できない順序は、どの層（`menu.test.tsx` の stub、実機の確認）が代わりに確かめるかを、この作業の下に書く。

### Implementation for User Story 2

- [ ] T015 [US2] `admin-app/src/components/menu/service-detail-panel.tsx` に、追加の任意の prop `onCloseAutoFocus?: (event: Event) => void` を足し、`SheetContent`（`admin-app/src/components/ui/sheet.tsx` は残りの props を Radix へ転送する。変えない）へ渡す。prop が無いときの動きは変えない（憲法 VIII の「共有の部品は任意の prop だけ」）
- [ ] T016 [US2] `admin-app/src/pages/menu.tsx` に、research.md R4 の 3 つの仕組みを足す。
  1. `selectedService` を `visibleServices` から探し、`selectedServiceId` が見つからなくなったら（読み込み中を除く）`null` に戻す。
  2. 最後に開いた行の ID を `ref` に持ち、`ServiceDetailPanel` の `onCloseAutoFocus` で、その行が `visibleServices` に無ければ `event.preventDefault()` して checkbox にフォーカスする（あれば何もしない）。
  3. 各行の `ref` のコールバックで、行が外されたとき（`null`）に、フォーカスがその行にあったかを記録し、`queueMicrotask` の中で、要素が `isConnected` でなく、`document.activeElement` が `body` なら checkbox にフォーカスする（再描画での付け替えでは動かない）。
- [ ] T017 [US2] `admin-app/src/components/menu/service-detail-panel.test.tsx` に、削除の確認の文の試験を足し、赤を確かめる（FR-013）。確認の文が、research.md R7 の文（`「{name}」を削除しますか？削除すると、お客様の予約画面とメニュー一覧（停止中を表示していないとき）に出なくなります。これまでの予約の記録は残ります。将来の予約がある場合は削除できません。`）と完全に一致する。題名「メニューを削除」とボタン「削除する」は変わらない（前後とも緑）。今のコードで赤になる理由: 今の文は `「{name}」を削除しますか？将来の予約がある場合は削除できません。` だけ。
- [ ] T018 [US2] `service-detail-panel.tsx` の `PendingConfirmDialog` の `description`（約 585〜588 行）を、research.md R7 の文にする。削除ができる条件（将来の予約が無いこと）と、`handleDelete`・`handleToggleActive` は変えない
- [ ] T019 [US2] T012・T013・T014・T017 が緑、`npm run admin:test -- src/pages/menu.test.tsx src/pages/menu-focus.test.tsx src/components/menu/service-detail-panel.test.tsx src/components/menu/service-detail-panel.category.test.tsx` と `npm run admin:typecheck` が通ることを確かめる。結果をこの作業の下に書く

**Checkpoint**: 行が消えた後のフォーカスと、削除の文が緑。ここで 1 回 commit する。

---

## Phase 5: User Story 4 - 予約一覧の絞り込み、と US3 の画面側の固定 (Priority: P2)

**Goal**: 予約一覧のメニューの絞り込みは、有効なメニューと、選択中の無効のメニューだけ。作成パネルは、サーバーの順のまま出す。

**Independent Test**: 無効のメニューがある店舗で、絞り込みを開くと有効なメニューだけがサーバーの順で出る。無効のメニューで絞っているときは、それも「（停止中）」付きで出る。

### Tests for User Story 4

- [ ] T020 [US4] `admin-app/src/pages/reservations.test.tsx` に試験を足し、赤を確かめる。設定のモックに、有効 3 件・無効 2 件のメニュー（並びの順を、設定の応答の順＝わざと名前順と違う順にして）を入れ、絞り込みを開く（FR-009・SC-006）。
  - 「全メニュー」と有効な 3 件だけが、サーバーの順のまま出る（名前順や ID 順に並べ替えない。FR-012）。
  - 無効のメニューで絞っているとき、そのメニューが「（停止中）」付きで出る。別のメニューか「全メニュー」に変えると、消える。
  - 選択中のメニューの Badge（467 行付近）は、無効のメニューでも名前が出る（今の動きの固定。前後とも緑）。
  - 今のコードで赤になる理由: 今は `settings.services` を全部出し、停止中のメニューが常に選択肢に入る。
- [ ] T021 [P] [US3] `admin-app/src/components/schedule/reservation-create-panel.test.tsx`（と `admin-app/src/lib/service-pricing.test.ts`）に、作成パネルのメニューの選択が、設定の応答の順のまま（有効で店舗が同じメニューだけ）出る試験を足す。わざと名前順と違う順の `services` を渡す。今のコードで緑で、変更の後も緑（コードは変えない。`storeServices` は並べ替えない）。固定の試験なので、`storeServices` の絞り込みの `.filter` の後に `.sort(...)` を一時的に足して赤になることを見てから戻す。記録を作業の下に書く。あわせて `admin-app/src/lib/service-pricing.test.ts` に、`prefixCandidates`・`categoryCandidates` が、入力の順（脱毛が先頭の順）の重複を除いた並びを返す試験を足す（FR-012、research.md R1。今のコードで緑。固定の試験）

### Implementation for User Story 4

- [ ] T022 [US4] `admin-app/src/pages/reservations.tsx` の絞り込み（415〜430 行）を、`settings.services` から `service.active || service.id === serviceId` のものだけにする。「（停止中）」の付け方・`displayServiceName`・項目を出す条件・選択中の Badge は変えない（research.md R6）
- [ ] T023 [US4] T020・T021 が緑、`npm run admin:test -- src/pages/reservations.test.tsx src/components/schedule/reservation-create-panel.test.tsx src/lib/service-pricing.test.ts` と `npm run admin:typecheck` が通ることを確かめる。結果をこの作業の下に書く

**Checkpoint**: 4 つのストーリーが緑。

---

## Phase 6: Polish & Cross-Cutting Concerns（公開の PR）

- [ ] T024 CI と同じ確認を通す: `npm run test:unit`、`npm run test:worker`、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`、`npm run admin:test`、`npm run admin:typecheck`、`npm run admin:build`、`git diff --check`。デザイン token の試験（`npm run test:unit -- test/design-tokens-parity.test.ts`）が通ることも、単独で確かめる（FR-015）。build の出力を commit しない。負荷による時間切れは、単独で流し直して記録する
- [ ] T025 FR-014 の確認として、`git diff --name-only origin/main` に、`public/`・`src/line/`・`migrations/`・`docs/admin-authz-matrix.md`・`.public-source.json` が入っていないことを確かめる。変更が、`src/reservations/service-order.ts`・`src/reservations/public-options.ts`・`src/admin/operations.ts`・`admin-app/src/` の 3 つのソース（`pages/menu.tsx`・`pages/reservations.tsx`・`components/menu/service-detail-panel.tsx`）・試験・`specs/012-admin-menu-list/` だけであること。`QUALITY_FILES`・`TOOLCHAIN_QUALITY_FILES`（`scripts/public-source.mjs`）に当たるファイルが入っていないことも確かめる（非公開側の採用が止まらないように）
- [ ] T026 `/speckit-converge` で、spec.md・plan.md・tasks.md と実装の差を確かめ、残りがあれば作業を足して終える（憲法の流れ 3）。FR-001〜FR-016、SC-001〜SC-006 の対応表（下）の抜けも見る
- [ ] T027 新しいセッションで、`specs/012-admin-menu-list/tasks.md` の全体に `/speckit-verify-tasks` を流し、`[X]` の作業が実装と試験で裏付けられていることを確かめる（`.specify/extensions.yml` の任意の hook。実装の文脈を持たない新しいサブエージェントで）。指摘は 1 件ずつコードで確かめて直し、結果をこの作業の下に書いて PR に含める
- [ ] T028 `review-changes` を `reviewers: ["ocr", "codex", "ponytail"]` で実行する（commit の前。`mode: "workspace"` か、commit の後なら `"range"`）。指摘は 1 件ずつコードで確かめ、妥当なものを直す。直した部分を、同じ 3 つで確かめ直す
- [ ] T029 公開の PR を出してマージする: ブランチ `012-admin-menu-list` を push し、PR（`mattpocock-skills:pr` の形。本文に、API の形が変わらないこと、migration が無いこと、本番では画面の見え方と並びだけが変わることを書く）→ CI と GitHub の CodeRabbit（head の `CodeRabbit` のチェックの題名が `Finished` になること。無ければ `@coderabbitai full review`）→ `review-changes`（すべてのレビュー）→ 指摘の対応 → 直した部分の再確認 → `gh pr merge --squash --match-head-commit <SHA> --delete-branch`（公開 source の過去の PR と同じ方法）

**Checkpoint**: 公開 main に入った（`gated` の変更。まだ本番には出ていない）。

---

## Phase 7: 非公開側への採用と確認用環境の確認・本番への昇格（非公開）

**Purpose**: 管理画面だけの変更を、確認用環境で確かめてから本番へ出す（憲法 I。オーナー承認済み、2026-12-06）。

- [ ] T030 （非公開）T029 のマージの後の公開 main を採用する（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision）。push の前に `node scripts/public-source.mjs verify <公開 source の checkout>`。採用の PR の本文に、変更が管理画面と設定の並びだけで、migration が無いことを書く
- [ ] T031 （非公開）採用の PR の CI（Sonar の「Verify pinned public source and quality」を含む）とレビュー（`review-changes` のすべてのレビュー）を通し、マージする。マージで staging に出ること（`gated` は staging まで）を、配備の run で確かめる
- [ ] T032 （非公開）確認用環境で、[quickstart.md](./quickstart.md) の「手で確かめること」を、Claude in Chrome で、読むだけで歩く（staging は Cloudflare Access の後ろなので、オーナーの Chrome のログインを使う。ログイン画面が出たら、資格情報は入れずに止めて報告する）。メニューの追加・無効化・削除・予約の作成はしない。本番の管理画面は開かない。確かめること: 既定の一覧で無効が並ばない・「停止中のメニューも表示（N件）」・並びが予約画面と同じ・予約一覧の絞り込み・作成パネルの並び・コンソールにエラーが無い。結果（日付・どの手順・何を見たか）をこの作業の下に書く。無効化・削除の後のフォーカスの移し（歩けない）は、`menu-focus.test.tsx`（T014）が代わりに確かめ、実機での VoiceOver の読み上げはオーナーの確認として残す（`[ ]` のまま、日付付きの注記）
- [ ] T033 （非公開）問題が無ければ、`docs/ENVIRONMENT.md` の「Deploy scope and production promotion」の塊をそのまま使って本番へ昇格し、返った run ID を最後まで見届ける。管理画面（`admin-app/`）の変更なので、昇格の前に、手順の「変更が触れる画面を開く」は T032 で行ったことを確かめる。配備の run の記録で、本番の配備の smoke が通ったことを確かめる（本番の管理画面は開かない）
- [ ] T034 （非公開）非公開の `CLAUDE.md` の Active feature の記述（spec 011 の進み具合と並べて、spec 012 の状態）、自動メモリ、作業の記録を更新する。spec が終わったら、`specs/012-admin-menu-list/tasks.md` の `[ ]` の残り（VoiceOver の確認など）を日付付きで書き残す

---

## Dependencies & Execution Order

- Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5 → Phase 6 → Phase 7。
- Phase 2 は、画面の作業（Phase 3〜5）に依存しない（サーバーの順は画面が引き継ぐだけ）。ただし、Phase 2 → Phase 3 の順で commit する。
- Phase 2 の中: T004・T005（試験。T004 は赤、T005 は緑）→ T006 → T007 → T008。
- Phase 3 の中: T009（赤）→ T010 → T011。
- Phase 4 の中: T012・T013（赤）・T014（探りの後に赤）・T017（赤）→ T015 → T016 → T018 → T019。T013 と T017 は同じファイル（`service-detail-panel.test.tsx`）を触るので、並べない。T012 は `menu.test.tsx`、T014 は `menu-focus.test.tsx` で別のファイル。
- Phase 5 の中: T020（赤）・T021（緑の固定）→ T022 → T023。T020 と T021 は別のファイルなので並べてよい。
- spec 011 の PR-B（共通の選択部品とメニューの変更のダイアログ）が公開 main に先に入ったときは、`reservation-create-panel.tsx` の `storeServices` が選択部品へ移っていないかを、T021 の前に確かめ、固定の試験を選択部品の側に合わせる。この機能は選択部品のマークアップに触れない。
- Phase 7 は、T029 のマージの後。T032（確認用環境の確認）の前に T033（昇格）をしない。

## Parallel Example

```bash
Task: "T013 service-detail-panel.test.tsx の onCloseAutoFocus の試験"      # Phase 4: T012・T014 と別のファイル
Task: "T021 reservation-create-panel.test.tsx のサーバーの順の固定の試験"  # Phase 5: T020 と別のファイル
```

## 要件と作業の対応

| 要件 | 作業 |
|---|---|
| FR-001・FR-002・FR-003・FR-004 | T009、T010 |
| FR-005 | T009、T010 |
| FR-006・FR-007・FR-008 | T012、T013、T014、T015、T016 |
| FR-009 | T020、T022 |
| FR-010・FR-011 | T004、T005、T006、T007 |
| FR-012 | T020、T021、T004（サーバーの順を引き継ぐ） |
| FR-013 | T017、T018 |
| FR-014 | T008（API の形・予約画面の応答の不変）、T025 |
| FR-015 | T010、T011、T024 |
| FR-016 | T009（件数の文）、T032（目視。読み上げは VoiceOver をオーナーの確認に残す） |
| SC-001 | T009 |
| SC-002 | T012、T014 |
| SC-003 | T004 |
| SC-004 | T005、T008 |
| SC-005 | T032 |
| SC-006 | T020 |

## Implementation Strategy

1. Phase 1・2: 文書を commit し、`/speckit-analyze` を通してから、サーバーの並びを緑にして commit する（並びだけの変更で、画面は今のまま。単独でも出せる）。
2. Phase 3（US1）で既定の一覧と停止中の表示まで行う。ここで止めない（行が消えた後のフォーカスが無いまま出さない。P1 の US2 がそろうまで PR を出さない）。
3. Phase 4（US2）でフォーカスと削除の文を足して commit する。
4. Phase 5（US4・US3 の画面側の固定）で絞り込みを足す。
5. Phase 6 で CI と同じ確認、`/speckit-converge`、`/speckit-verify-tasks`、レビューを通して、公開の PR 1 本をマージする。
6. Phase 7（非公開）で採用し、確認用環境で読むだけで歩いて、問題が無ければ本番へ昇格する。
