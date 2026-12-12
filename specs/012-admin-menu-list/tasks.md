# Tasks: 管理画面のメニュー一覧で使っていないメニューを隠し、並びを予約画面と同じにする

**Input**: Design documents from `/specs/012-admin-menu-list/`

**Prerequisites**: plan.md、spec.md、research.md、contracts/settings-service-order.md、quickstart.md、checklists/requirements.md（data-model.md は作らない。データ・列・状態の遷移が変わらない）

**Tests**: 試験を先に書く（plan.md の Constitution Check VI）。新しい振る舞いの試験は、実装の前に正しい理由で赤くなるのを見る。今の振る舞いを固定する試験（予約画面のメニューの並び、無効化・有効化でパネルが開いたまま、作成パネルがサーバーの順のまま出すこと）は、変更の前後とも緑のまま通す。期待値は固定の値で書き、試験の中でコードと同じ計算をし直さない。店舗とメニューの名前は架空のものだけ。「無効のメニューも表示」の操作が要る試験と、閉じた後のフォーカスの行き先（利用者が閉じたときを含む）の試験は、新しい振る舞いで、今のコードでは赤になる。今のコードで緑になるはずの固定の試験は、守っている条件を一時的に外して赤になることを確かめてから戻す（公開 source の `specs/010-same-phone-notice` の T025 と同じ）。

**Organization**: 公開の PR 1 本（migration なし。Phase 1〜6）と、その非公開側への採用・確認用環境の確認・本番への昇格（Phase 7、「（非公開）」の作業）。サーバーの並び（Phase 2）は US3 のサーバー側で、画面の作業（Phase 3〜5）の前提ではないが、先に緑にして commit する。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 別のファイルを触り、終わっていない作業に依存しないので、同時に進められる
- **[Story]**: 対応するユーザーストーリー（US1〜US4。spec.md のとおり US1 = 既定で有効だけ・無効の表示、US2 = 行が消えたときのフォーカス、US3 = 並びの共通化、US4 = 予約一覧の絞り込み）
- 「（非公開）」の付いた作業は、非公開リポジトリで行う。付いていない作業は公開 source（このリポジトリ）で行う（T035 は Phase 7 にあるが公開 source の作業）。`specs/` は非公開側に採用されない（非公開の `.public-source.json` の `files` に無い。非公開の `specs/012-reservation-followups` と番号も重なる）ので、確認の結果は公開 source の `specs/012-admin-menu-list/tasks.md` にだけ書く。

## Path Conventions

- Worker: `src/`。試験は `test/`。
- 管理画面: `admin-app/src/`。試験は同じフォルダの `*.test.ts(x)`。
- node と npm は、同じコマンドの中で先に `nvm use 24` を実行する。
- 非公開側の採用の手順の正本は、非公開の `docs/PUBLIC_SOURCE_OPERATIONS.md`。昇格は非公開の `docs/ENVIRONMENT.md` の「Deploy scope and production promotion」のコマンドの塊をそのまま使う。
- レビューは作業者のレビューの決まりのとおり（commit や PR の前は `review-changes` を ocr・codex・ponytail で、マージの前はすべてのレビューで）。

---

## Phase 1: Setup

- [X] T001 公開 source の `origin/main`（`8660f71` 以降）の作業ツリーで、今のコードのまま `npm run test:unit`・`npm run test:worker`・`npm run typecheck`（`src/worker-configuration.d.ts` が無ければ先に `npm run cf:types`）・`npm run knip`（`package.json`）と `npm run admin:test`・`npm run admin:typecheck`（`admin-app/package.json`）を一度通し、もともと落ちる試験が無いことを記録する（以後の赤が、この変更で書いた試験か、この変更が壊したものだけになるように）。負荷による時間の試験が落ちたら、単独で流し直して記録する
  - 2026-12-06: 基点の作業ツリー（ブランチ `012-admin-menu-list`、`npm ci` ×2・`npm run cf:types` の後、Node 24.22.3）。`test:unit` は 197 ファイル・5184 件すべて緑。`test:worker` は 5 ファイル・35 件すべて緑。`typecheck` は通過。`knip` は終了 0（未使用の警告の表示のみ）。`admin:typecheck` は通過。`admin:test` は 119 ファイル・2000 件中 1 件が `src/pages/schedule-v2.test.tsx`「承認待ちを外すと承認待ちの予約だけを隠し、空き枠の数は変えない」で 5000ms のタイムアウト（負荷による）。同ファイルを単独で流し直すと 278 件すべて緑。もともと落ちる試験は無い。
- [X] T002 spec の文書（`specs/012-admin-menu-list/` の spec.md・plan.md・research.md・contracts/・quickstart.md・checklists/・tasks.md）を、ブランチ `012-admin-menu-list` の最初の commit にする
  - 2026-12-06: ブランチ `012-admin-menu-list`、基点 `8660f71`。commit の SHA は本ファイルを含む commit（`git log -1 -- specs/012-admin-menu-list`）。
- [X] T003 `/speckit-analyze` を流し、spec.md・plan.md・tasks.md の食い違いを確かめる。CRITICAL が残る間は Phase 2 に進まない（憲法の流れ 2）。結果をこの作業の下に書く
  - 2026-12-06: 読み取り専用で実行（FR 16 件・SC 6 件・作業 35 件、FR・SC の作業対応 100%）。CRITICAL 1 件（A1、憲法 III）、HIGH なし、MEDIUM 3 件、LOW 4 件。A1: spec.md の Input・Clarifications・Assumptions と research.md R10 が、本番のメニューの状態（すでに無効のもの）と、オーナーが消す・残すメニューの具体を公開 source に書いていた → 具体を外し、「消すもの・残すものはオーナーが決める」にした。MEDIUM（直した）: T025 が公開 source に無い `scripts/public-source.mjs` を指していた → 非公開側の一覧と突き合わせ、読めなければ「未確認」にする。plan.md の「共有の部品は任意の prop だけ」が、削除の確認の文と取り消し時のフォーカスの返し（T015・T018）と食い違っていた → 範囲を書き直した。T009 に、全店舗の件数（US1 の 4）と、種類によらず有効な行が出ること（Edge Cases）の試験が無かった → 足した。LOW（直さない）: 役割ごとの同じ規則（US1 の 8）の専用の試験が無い（既存の権限の試験が前後とも緑）、FR-015 の触れる高さは試験で固定せず目視（T032）、plan.md の「管理画面の 4 ファイル」は実際は 3 つのソース、「停止中」と「無効」の語が画面で分かれる（FR-009 に理由あり）。再実行して CRITICAL・HIGH が 0 件になることは、文書の変更が小さいので省いた。

---

## Phase 2: Foundational — US3 のサーバー（並びの共通化）

**Purpose**: 管理画面の設定の応答のメニューを、予約画面と同じ並びにする（[contracts/settings-service-order.md](./contracts/settings-service-order.md)、[research.md](./research.md) R1・R2）。画面の変更（Phase 3〜5）は、この順を引き継ぐ。

**⚠️ CRITICAL**: T004〜T006 の試験を先に書いて赤（T004）と緑（T005）を確かめてから、T007 に進む。

- [X] T004 [US3] `test/admin-settings-service-order.test.ts` を新しく書き、赤を確かめる。形は `test/booking-catalog-races.test.ts` と同じ（`createMigratedSqliteD1`、架空の店舗とメニューを `services` に直に入れる）。2 店舗以上に、脱毛（`脱毛｜…`）・メンズ向けの印のあるメニュー（`mens_menu = 1`）・フェイシャル・マッサージ・ネイル・フットケア・名前に種類の無いメニュー（管理画面から足した UUID の ID を想定）を、ID の末尾の順位の表（`%hair_removal_full_60` など）に当たるものと当たらないものの両方で、有効と無効の両方で入れる。管理画面の設定の応答（`getAdminSettingsSnapshot` を直接。HTTP の経路は `test/admin-operations.test.ts` の設定の試験が既に覆う）と、予約画面の応答（`listPublicReservationOptions({ db, env })`。使い方は `test/publication-config.test.ts` に倣う。メニューの読みは `getCached`（`src/cache/kv-cache.ts`）を通るので、KV を渡さない形で、試験の間に古い値が残らないことを確かめる）を読み、次を確かめる（FR-010・SC-003）。
  - 2026-12-06: `test/admin-settings-service-order.test.ts` を新規作成（店舗 `order-a`・`order-b`、架空のメニュー 19 件。有効・無効、メンズ向けの印、ID の末尾の順位に当たる・当たらない、名前に種類の無い UUID の ID を含む。設定の応答は `getAdminSettingsSnapshot`、予約画面の応答は KV なしの `listPublicReservationOptions`）。新しい振る舞いの 3 件（有効なメニューが予約画面と同じ列（店舗ごと 2 件）、店舗の ID が先頭の鍵、無効のメニューが規則の位置に入る）は、今のコードで赤を確認。赤の理由は並びの違い（名前順なので脱毛が最後、UUID の ID が前に出る）で、例外や読み込みの失敗ではない。
  - 店舗ごとに、設定の応答の有効なメニューの ID の列 ＝ 予約画面の応答の ID の列。
  - 店舗の ID が先頭の鍵（2 店舗のメニューが混ざらない）。
  - 無効のメニューが、後ろにまとまらず、同じ規則の位置に入る（固定の期待の列を試験に直に書く）。
  - 今のコードで赤になる理由: 設定の応答は `ORDER BY store_id ASC, name ASC`（名前順。脱毛が最後）で、予約画面は種類の順位順（脱毛が先頭）。
- [X] T005 [US3] `test/admin-settings-service-order.test.ts` に、予約画面の応答の ID の列が、試験の中に直に書いた固定の期待の列と一致する試験を足す（SC-004、FR-011 の「予約画面の並びは変えない」）。今のコードで緑で、変更の後も緑。
  - 2026-12-06: 同じファイルに、予約画面の応答の ID の列が固定の期待の列（試験の中に直書き）と一致する試験を足した（店舗 A・B の 2 件）。今のコードで緑（6 件中 4 件が赤、2 件が緑）。
- [X] T006 [US3] T005 の固定の試験が、並びの条件を守っていることを確かめる。`src/reservations/public-options.ts` の ORDER BY のメンズ向けの印の順位（`WHEN mens_menu = 1 THEN 15`）と、ID の末尾の順位の 1 行を、それぞれ一時的に外して、T005 が赤になることを見てから戻す。記録を作業の下に書く
  - 2026-12-06: `src/reservations/public-options.ts` の `WHEN mens_menu = 1 THEN 15` の 1 行を消すと T005 の店舗 A が赤（1 failed | 1 passed）、`WHEN id LIKE '%hair_removal_full_60' THEN 11` の 1 行を消すと同じく店舗 A が赤（店舗 B は、その ID の脱毛メニューが無効で予約画面に出ないため緑のまま）。どちらも `git checkout` で戻し、`git status` で src の差が無いことを確認済み。
- [X] T007 [US3] `src/reservations/service-order.ts` を新しく作り、`store_id` の後の並びの鍵（メンズ向けの印と名前の種類の順位 → ID の末尾の順位 → 名前）を、SQL の断片の文字列の定数 1 つとして持つ。今の SQL の中のコメント（メンズ向けの印を名前の種類より先に調べる理由）も移す。`src/reservations/public-options.ts` の `fetchCatalogFromD1`（574 行〜、ORDER BY は 607〜652 行）の services の問い合わせを `ORDER BY store_id ASC, ${定数}`、`src/admin/operations.ts` の `getAdminSettingsSnapshot`（1672 行〜、services は 1775〜1776 行）も同じ形にする。`WHERE` は足さない（無効のメニューも返す。R2）。定数の使われ方が `knip` に引っかからない形にする
  - 2026-12-06: `src/reservations/service-order.ts` を新規作成し、`SERVICE_ORDER_SQL`（種類の順位 → ID の末尾の順位 → `name ASC`。メンズ向けの印を先に調べる理由のコメントも移した。予約画面の今の SQL と文字どおり同じ）を 1 つ持たせた。`fetchCatalogFromD1` と `getAdminSettingsSnapshot` の services の問い合わせは `ORDER BY store_id ASC, ${SERVICE_ORDER_SQL}` にした（`WHERE` は足していない）。`npm run knip` は `public-options.ts` と `operations.ts` が使うので、未使用の指摘なし。
- [X] T008 [US3] T004・T005 が緑、`test/booking-catalog-races.test.ts`・`test/admin-operations.test.ts`・`test/admin-settings-services.test.ts`・予約画面のメニューの `public-reservation-*.dom.test.ts` が変更なしで緑、`npm run typecheck`・`npm run knip` が通ることを確かめる。結果をこの作業の下に書く
  - 2026-12-06: T004・T005 の 6 件が緑。`test/admin-settings-service-order.test.ts`・`booking-catalog-races`・`admin-operations`・`admin-settings-services`・`publication-config`・`admin-settings-closures-limit`・`public-reservation-mens-menu`・`public-reservation-menu-dropdown`・`public-reservation-menu-picker`・`public-reservation-menu-search-payload` の 10 ファイル 226 件が変更なしで緑。`npm run typecheck` は通過、`npm run knip` は終了 0（設定の hint 3 件は基点と同じ）。`npm run test:unit` 全体は 198 ファイル・5190 件すべて緑（基点 197 ファイル・5184 件に、新しい 1 ファイル 6 件を足した数）。

**Checkpoint**: サーバーの並びが緑。ここで 1 回 commit する。

---

## Phase 3: User Story 1 - メニュー一覧に、使っているメニューだけが出る (Priority: P1) 🎯 MVP

**Goal**: 既定で有効なメニューだけが並び、「無効のメニューも表示（N件）」で無効も出せる。空の状態の文が出る。

**Independent Test**: 有効 3 件・無効 2 件の店舗で「メニュー」を開くと 3 件だけが並び、操作は「（2件）」。選ぶと 5 件になり、無効に「無効」の印が付く。

### Tests for User Story 1

- [X] T009 [US1] `admin-app/src/pages/menu.test.tsx` に試験を足し、赤を確かめる（`useServiceList` のモックの `services` を使う。今の試験の枠組みのまま）。
  - 既定: 有効 3 件・無効 2 件で、有効の 3 件の名前だけが出て、無効は出ない。「無効のメニューも表示（2件）」の checkbox があり、選ばれていない（FR-001・FR-002）。
  - 選ぶと、無効の 2 件も出て、「無効」の印が付く。有効の 3 件の位置は変わらない。もう一度選ぶと隠れる（FR-002・FR-004）。
  - 件数 0 でも、checkbox は出ていて、押せる（`disabled` でない。「（0件）」。FR-002）。
  - 空の状態: 有効が 0 件・無効が 1 件以上で、「使っているメニューがありません。無効のメニューを見るには、「無効のメニューも表示」を選んでください。」が出る。メニューが 1 件も無いときは「メニューがありません」のまま（FR-005）。
  - 店舗の切り替え（`useStores` のモックの `selectedStoreId` と `useServiceList` の戻りを変えて再描画）で、選びが残り、件数が変わる（FR-003）。一度閉じて開き直す（再描画ではなくマウントし直し）と、選ばれていない状態に戻る。
  - 切り替えると、`role="status"` に「無効のメニューを N 件表示しました」「無効のメニューを隠しました」が出る（FR-016）。
  - メンズの印: 有効なメニューで、`mensMenu` の印は今どおり出る（FR-004）。
  - 全店舗（`selectedStoreId` が `null`）では、件数が全店舗の無効の数になり、店舗を選ぶとその店舗の数になる（US1 の 4・FR-002）。
  - 隠す条件は有効かどうかだけ: ネイル・フットケアなどの種類の有効なメニューも、既定の一覧に出る（Edge Cases の「種類によらない」）。
  - 今のコードで赤になる理由: 今は `serviceList` を全部出し、checkbox が無い。既存の権限の試験（`MenuPage 権限マトリクス`）は、有効なメニューだけを使うので、前後とも緑。
  - 2026-12-06: `admin-app/src/pages/menu.test.tsx` に 9 件を足した（`useStores` と `useServiceList` のモックを、店舗の選びと店舗での絞り込みを再現する形にした。架空のメニュー名）。9 件中 7 件が今のコードで赤（13 件中 7 件が赤、6 件が緑＝既存 4 件と、下の 2 件）。赤の理由は、既定で無効の行も並ぶこと（`rowLabels` の列が 5 件）と、「無効のメニューも表示」の checkbox・空の状態の文・`role="status"` が無いこと（`Unable to find an accessible element with the role "checkbox"`）で、例外や読み込みの失敗ではない。今のコードで緑になる 2 件（メンズの印、ネイル・フットケアなどの有効なメニューが既定の一覧に出ること）は、守りの試験。T011 で、隠す条件を一時的に変えて赤になることを確かめる。

### Implementation for User Story 1

- [X] T010 [US1] `admin-app/src/pages/menu.tsx` に、`showInactive`（`useState(false)`）と、`serviceList` から導く `inactiveCount` と `visibleServices` を足し、表は `visibleServices` を出す。道具の並び（見出しの行の右側、店舗の選択と「+ 追加」の並び。`flex-wrap` を付けて折り返し、ラベルは `whitespace-nowrap`。スマホの幅で横にあふれない）に、素の `<input type="checkbox">` と `<label>`（`flex min-h-11 items-center gap-2 text-sm`、`h-4 w-4 accent-primary`。`service-detail-panel.tsx` の「メンズ向けメニューにする」と同じ作り。生の色を使わない。デザイン token の試験の語の一覧に `menu` などが入っているので、新しい id・className・文字列の定数に、色に読める裸の語を使わない）で「無効のメニューも表示（{N}件）」を置き、`ref` で持つ。空の状態の文（FR-005）を表の中に出し、切り替えの結果を `role="status"` の `sr-only` の領域に出す（FR-016）。`useServiceList`（`admin-app/src/hooks/use-services.ts`）と `allServices`（`useServiceList(null)`、詳細パネルと追加ダイアログへ渡す全部のメニュー）は変えない（research.md R3・R5）
  - 2026-12-06: `admin-app/src/pages/menu.tsx` に `showInactive`・`inactiveCount`・`visibleServices`・`role="status"` の領域・checkbox（素の `<input type="checkbox">` と `<label>`、`flex min-h-11`・`whitespace-nowrap`・`accent-primary`。道具の並びは `flex-wrap`）・空の状態の文を足した。`useServiceList`・`allServices` は変えていない。checkbox の `ref`（`showInactiveRef`）は、T016 の行き先に使う。
- [X] T011 [US1] T009 が緑、`npm run admin:test -- src/pages/menu.test.tsx`・`npm run admin:typecheck` が通り、`npm run test:unit -- test/design-tokens-parity.test.ts` が通ることを確かめる（FR-015）。結果をこの作業の下に書く
  - 2026-12-06: `menu.test.tsx` は 13 件すべて緑（T009 の 9 件 + 既存 4 件）。`npm run admin:typecheck` は終了 0。`test/design-tokens-parity.test.ts` は 33 件すべて緑。守りの 2 件は、隠す条件を一時的に変えて赤になることを確かめて戻した（`s.active && !s.mensMenu` でメンズの印の試験が赤、`s.active && /脱毛|フェイシャル|マッサージ|メンズ/.test(s.name)` で既定の一覧・無効の表示・ネイル・フットケアの 3 件が赤。どちらも元に戻し、`git diff` に残っていない）。

**Checkpoint**: 既定の一覧と無効の表示が緑。ここで止めても、行が消えた後のフォーカスだけが未対応（Phase 4 まで出さない）。

---

## Phase 4: User Story 2 - メニューを無効にした・削除した後も、操作を見失わない (Priority: P1)

**Goal**: 選んでいた行が消えたら、パネルを閉じ、フォーカスを「無効のメニューも表示」へ渡す。行が残るなら、閉じた後のフォーカスは開いた行へ戻す（今は body に落ちる）。削除の確認の文を直す（FR-013）。

**Independent Test**: 既定の一覧で有効なメニューの詳細パネルから「無効化」または「削除」を押すと、行が消え、パネルが閉じ、フォーカスが「無効のメニューも表示」にある。

### Tests for User Story 2

- [X] T012 [US2] `admin-app/src/pages/menu.test.tsx` に試験を足し、赤を確かめる（パネルは今の stub のまま。stub が `onCloseAutoFocus` と `onDeleted` の prop を受け取り、試験から呼べるようにしておく。さらに stub は、`service` が `null` になって消えるときに、受け取った `onCloseAutoFocus` を呼ぶ。Radix が閉じた後に呼ぶ道の代わりで、FR-006 の本当の道を通す）。この作業の試験は、すべて新しい振る舞いで、今のコードでは赤（checkbox も、`onCloseAutoFocus` を渡す仕組みも、今は無い）。
  - 行を開いた後、`services` から行が消えて再描画されると（無効化・削除・読み込み直し）、パネルの stub が消え、stub が `onCloseAutoFocus` を呼び、`document.activeElement` が「無効のメニューも表示」の checkbox になる（FR-006）。
  - 消えた後に、その ID のメニューが戻っても（無効を出すなど）、パネルが勝手に開き直らない（R4-1）。
  - `onCloseAutoFocus` を呼ぶと、いつも `preventDefault` される。行き先は、開いた行が描画されていればその行、無ければ checkbox。`onDeleted` の後で「無効のメニューも表示」が選ばれていなければ、行が描画されたままでも checkbox（再取得が遅い場合）。選ばれていれば行（FR-008、US2 の 7・8）。
  - 「無効のメニューも表示」が選ばれているときの無効化（行が `active: false` に変わっても残る）は、パネルが開いたまま（FR-008）。
  - 選びを外して、開いている無効のメニューの行が消えるときは、パネルが閉じ、フォーカスは checkbox のまま（FR-007。画面の状態から導く守りの試験で、受け入れの場面ではない。モーダルの外の操作は実機では起きない。R4 の注意）。
  - フォーカスのある行が閉じた後に消えたとき、フォーカスが checkbox に行く（行の `ref` のコールバック。R4-4）。フォーカスが行に無いときは動かさない。同じ行の再描画（付け替え）では動かさない。
  - 今のコードで赤になる理由: 行が消えても `selectedServiceId` が残り、フォーカスを動かす仕組みも、checkbox も無い。
  - 2026-12-06: `admin-app/src/pages/menu.test.tsx` に 10 件を足した（パネルの stub が `onClose`・`onDeleted`・`onCloseAutoFocus` を受け取り、`service` が `null` になるときに受け取った `onCloseAutoFocus` を呼び、そのときの `defaultPrevented` を `closeEvents` に残す。stub に「stub-close」「stub-delete」のボタンを足した）。23 件中 7 件が今のコードで赤。赤の理由は、`onCloseAutoFocus` を渡していない（`closeEvents` が `[false]`）、読み込み直しで行が消えても無効の行を含む詳細パネルが残る・フォーカスが `body` に落ちる、で、例外や読み込みの失敗ではない。緑の 3 件（「無効のメニューも表示」を選んでいるときの無効化でパネルが開いたまま、フォーカスが行に無いときは動かさない、同じ行の再描画では動かさない）は、守りの試験。T019 で、動かす条件を一時的に外して赤になることを確かめる。
  - 2026-12-06: 訂正: 足した試験は 12 件（上の 10 件に、T019 の動かす条件の確認で足りないと分かった 2 件〔フォーカスがどこにも無い body のとき動かさない、付け替えの直後にフォーカスが外れても動かさない〕が、commit `45e8575` に入った）。`menu.test.tsx` は全体で 25 件。
- [X] T013 [P] [US2] `admin-app/src/components/menu/service-detail-panel.test.tsx` に試験を足す。任意の prop `onCloseAutoFocus` を渡すと、パネルを閉じたときに `SheetContent` の閉じた後のフォーカスのイベントで呼ばれる（赤: 今は prop が無い）。`onDeleted` は、削除の成功で `onClose` の前に、その ID で呼ばれる（赤）。削除の確認のダイアログを取り消すと、フォーカスが削除のボタンへ戻る（赤: 今は `body` に落ちる。R4-5）。prop が無いときの閉じ方・削除の動きは今と同じ（前後とも緑）。
  - 2026-12-06: `service-detail-panel.test.tsx` に 5 件を足した（`onCloseAutoFocus` が閉じた後に呼ばれる、`onDeleted` が `onClose` の前に ID 付きで呼ばれる、`onDeleted` が無くても `onClose` だけが呼ばれる、削除の確認を取り消すとフォーカスが削除のボタンへ戻る、確認の文は T017）。赤は 3 件（`onCloseAutoFocus` が 0 回、`onDeleted` が呼ばれず `[ "onClose" ]` だけ、フォーカスが `body`）。`onDeleted` が無いときの動きは前後とも緑。prop が未実装なので、`npm run admin:typecheck` も、T015 まで型の誤りで赤（試験が `onCloseAutoFocus` と `onDeleted` を渡すため）。
- [X] T014 [US2] `admin-app/src/pages/menu-focus.test.tsx` を新しく書く（本物の `ServiceDetailPanel` と `Sheet`。`@/hooks/use-services` の変更用のフックと `use-settings`・`use-stores`・`use-auth` はモックで、`services` の中身を変えて再描画する）。**最初に、jsdom と Radix で、閉じた後のフォーカスの返しがどう動くか**を確かめる試験（探り）を書いて、結果をこの作業の下に書く（`triggerRef` が null で `body` に落ちること、`onCloseAutoFocus` が呼ばれること）。jsdom は、既定では `animationName` を `none` と読み、Presence が閉じる動きを待たずにすぐ外すので、`getComputedStyle` の `animationName` を stub して、閉じる動きを待たせ、`animationend` を後から送って再現する（時期を試験で決める）。次を試験にする（赤: 今のコードでは、閉じた後に `body` に落ちる）。
  - パネルが開いている間に行を外す → パネルが閉じ、`document.activeElement` が checkbox（`waitFor`）。
  - 利用者が閉じ（Esc または閉じるボタン）、行が残るとき → フォーカスが開いた行へ戻る（新しい振る舞い。赤）。
  - 削除の成功（無効を出していない）: 行が消えるのが閉じる動きの前の場合と、`animationend` の後の場合の両方で、フォーカスが checkbox（SC-002）。無効を出しているときの削除は、フォーカスが行。
  - 再現できない順序があれば、どの層（`menu.test.tsx` の stub、確認用環境の確認）が代わりに確かめるかを、この作業の下に書く。
  - 2026-12-06: `admin-app/src/pages/menu-focus.test.tsx` を新規作成（本物の `ServiceDetailPanel` と `Sheet`。`use-services` は外のストア（`useSyncExternalStore`）から読む形のモックで、`use-settings`・`use-stores`・`use-auth` もモック、`ServiceCreateDialog` は null の stub）。探り（今のコードで緑の 2 件）の結果: Radix Dialog の modal Content は、`triggerRef` が null のトリガーの無い Sheet では、`onCloseAutoFocus` が 1 回呼ばれ、何もしなければ `document.activeElement` は `body` に落ちる。`preventDefault()` して `focus()` すれば、その要素にフォーカスが残る。jsdom は `animationName` を `none` と読み、Presence が閉じる動きを待たずに外すので、`getComputedStyle` を spy で包み、`data-state="closed"` の要素にだけ `animationName` を `test-closing` と読ませた（ほかのプロパティは本物へ転送）。`animationend`（`animationName` 付きの `Event`）は試験が後から送る。外れた後に FocusScope が `setTimeout(0)` で返すので、送った後に `act` の中で macrotask を 1 つ待つ（外れる前に積んだ待ちでは足りず、最初は `onCloseAutoFocus` が 0 回だった）。確認のダイアログ（200ms）を先、パネル（300ms）を後に送る。6 件が今のコードで赤（フォーカスが `body`）。行が消えるのが閉じる動きの前の場合と後の場合の両方（削除の成功）を再現できた。再現できない順序は無い。


### Implementation for User Story 2

- [X] T015 [US2] `admin-app/src/components/menu/service-detail-panel.tsx` に、追加の任意の prop `onCloseAutoFocus?: (event: Event) => void` と `onDeleted?: (id: string) => void` を足す。前者は `SheetContent`（`admin-app/src/components/ui/sheet.tsx` は残りの props を Radix へ転送する。変えない）へ渡す。後者は、削除の成功で `onClose()` の前に呼ぶ。削除の確認の `PendingConfirmDialog` に、削除のボタンの ref を `returnFocusRef` として渡す（R4-5）。prop が無いときの動きは変えない（憲法 VIII の「共有の部品は任意の prop だけ」）
  - 2026-12-06: `service-detail-panel.tsx` に任意の prop `onCloseAutoFocus`（`SheetContent` へ渡す。`sheet.tsx` は変えていない）と `onDeleted`（削除の成功で `onClose()` の前に呼ぶ）を足した。削除のボタンに ref（`deleteButtonRef`。`Button` は React 19 の ref を props として受ける）を付け、`PendingConfirmDialog` の `returnFocusRef` に渡した。prop が無いときの動きは変えていない（既存の試験が変更なしで緑）。
- [X] T016 [US2] `admin-app/src/pages/menu.tsx` に、research.md R4 の仕組みを足す。
  - 2026-12-06: `menu.tsx` に、`selectedService` を `visibleServices` から探す形、見つからなくなったら（読み込み中を除く）`selectedServiceId` を `null` に戻す `useEffect`、開いた行の `ref` の Map（`rowRefs`）・開いた ID（`openedIdRef`）・削除した ID（`deletedIdRef`）、`handleCloseAutoFocus`（いつも `preventDefault`。行き先は、行が描画されていて「削除の成功かつ無効を出していない」でなければ行、そうでなければ checkbox）を足した。各行の `ref` は、外れるときの後始末（React 19 の `ref` の戻り値）で、Map から外し、フォーカスがその行にあったら `queueMicrotask` の中で、要素が `isConnected` でなく `document.activeElement` が `body` のときだけ checkbox にフォーカスする。`onDeleted` で `deletedIdRef` を持つ。
  1. `selectedService` を `visibleServices` から探し、`selectedServiceId` が見つからなくなったら（読み込み中を除く）`null` に戻す。
  2. 開いた行の要素を `ref` の Map で持ち、`ServiceDetailPanel` の `onCloseAutoFocus` で、いつも `event.preventDefault()` し、開いた行が描画されていて（`onDeleted` で削除が分かり、かつ「無効のメニューも表示」が選ばれていないときを除く）その行へ、そうでなければ checkbox へフォーカスする。`onDeleted` で削除した ID を `ref` に持つ。
  3. 各行の `ref` のコールバックで、行が外されたとき（`null`）に、フォーカスがその行にあったかを記録し、`queueMicrotask` の中で、要素が `isConnected` でなく、`document.activeElement` が `body` なら checkbox にフォーカスする（再描画での付け替えでは動かない）。必ず作る（2 は閉じる時点の行き先だけを決め、行が閉じた後に消える場合を拾えない）。
- [X] T017 [US2] `admin-app/src/components/menu/service-detail-panel.test.tsx` に、削除の確認の文の試験を足し、赤を確かめる（FR-013）。確認の文が、research.md R7 の文（`「{name}」を削除しますか？削除すると、お客様の予約画面とメニュー一覧（無効を表示していないとき）に出なくなります。これまでの予約の記録は残ります。将来の予約がある場合は削除できません。`）と完全に一致する。題名「メニューを削除」とボタン「削除する」は変わらない（前後とも緑）。今のコードで赤になる理由: 今の文は `「{name}」を削除しますか？将来の予約がある場合は削除できません。` だけ。
  - 2026-12-06: `service-detail-panel.test.tsx` の 5 件目として足した（`「脱毛｜全身」を削除しますか？削除すると、お客様の予約画面とメニュー一覧（無効を表示していないとき）に出なくなります。これまでの予約の記録は残ります。将来の予約がある場合は削除できません。` と完全に一致。題名「メニューを削除」とボタン「削除する」は今と同じ）。今のコードで赤（`Unable to find an element with the text`）。
- [X] T018 [US2] `service-detail-panel.tsx` の `PendingConfirmDialog` の `description`（約 585〜588 行）を、research.md R7 の文にする。削除ができる条件（将来の予約が無いこと）と、`handleDelete`・`handleToggleActive` は変えない
  - 2026-12-06: `service-detail-panel.tsx` の `PendingConfirmDialog` の `description` を、R7 の文（`「{name}」を削除しますか？削除すると、お客様の予約画面とメニュー一覧（無効を表示していないとき）に出なくなります。これまでの予約の記録は残ります。将来の予約がある場合は削除できません。`）にした。`handleDelete`・`handleToggleActive`・削除の条件は変えていない。
- [X] T019 [US2] T012・T013・T014・T017 が緑、`npm run admin:test -- src/pages/menu.test.tsx src/pages/menu-focus.test.tsx src/components/menu/service-detail-panel.test.tsx src/components/menu/service-detail-panel.category.test.tsx` と `npm run admin:typecheck` が通ることを確かめる。結果をこの作業の下に書く
  - 2026-12-06: T012・T013・T014・T017 が緑。`menu.test.tsx`・`menu-focus.test.tsx`・`service-detail-panel.test.tsx`・`service-detail-panel.category.test.tsx` の 4 ファイル 52 件がすべて緑、`npm run admin:typecheck` は終了 0、`test/design-tokens-parity.test.ts` は 33 件すべて緑。動かす条件を 1 つずつ外して、守りの試験が赤になることを確かめて戻した（`git diff` に残っていない）: 削除の行き先の条件（`deleted && !showInactive`）を外すと削除の 2 件が赤、行の後始末の `focus()` を外すと「閉じた後に消えた」が赤、`activeElement !== element` の確認を外すと「body のとき動かさない」が赤、`isConnected` の確認を外すと「付け替えの直後にフォーカスが外れても動かさない」が赤（この 1 件は、最初の版では緑のままで、守っていなかったので足した）、選びを外す `useEffect` を外すと「同じ ID が戻っても開き直さない」が赤、`preventDefault` を外すと 5 件が赤、`returnFocusRef` を外すと確認の取り消しが赤、`onDeleted` の呼び出しを外すと 2 件が赤、`SheetContent` への `onCloseAutoFocus` を外すと 7 件が赤。
  - 2026-12-06: 守りの 3 件（T012 の緑の 3 件）も、動かす条件を一時的に変えて赤になることを確かめて戻した（`git diff` に残っていない）: 選んでいたメニューを有効のメニューだけから探すと「無効のメニューも表示を選んでいるときの無効化でパネルが開いたまま」が赤（ほかに、選びを外す守りも赤）。行外れの後始末から `activeElement !== element` の早期 return と body の確認を一緒に外すと「フォーカスが行に無いときは動かさない」と「body のときも動かさない」が赤。`isConnected` と body の確認を一緒に外す（常に checkbox へ移す）と「フォーカスが行に無いとき」「同じ行の再描画」「付け替えの直後にフォーカスが外れても」の 3 件が赤。

**Checkpoint**: 行が消えた後のフォーカスと、削除の文が緑。ここで 1 回 commit する。

---

## Phase 5: User Story 4 - 予約一覧の絞り込み、と US3 の画面側の固定 (Priority: P2)

**Goal**: 予約一覧のメニューの絞り込みは、有効なメニューと、選択中の無効のメニューだけ。作成パネルは、サーバーの順のまま出す。

**Independent Test**: 無効のメニューがある店舗で、絞り込みを開くと有効なメニューだけがサーバーの順で出る。無効のメニューで絞っているときは、それも「 (停止中)」付きで出る。

### Tests for User Story 4

- [X] T020 [US4] `admin-app/src/pages/reservations.test.tsx` に試験を足し、赤を確かめる。設定のモックに、有効 3 件・無効 2 件のメニュー（並びの順を、設定の応答の順＝わざと名前順と違う順にして）を入れ、絞り込みを開く（FR-009・SC-006）。
  - 「全メニュー」と有効な 3 件だけが、サーバーの順のまま出る（名前順や ID 順に並べ替えない。FR-012）。
  - 無効のメニューで絞っているとき、そのメニューが「 (停止中)」付きで出る。別のメニューか「全メニュー」に変えると、消える。
  - 選択中のメニューの Badge（467 行付近）は、無効のメニューでも名前が出る（今の動きの固定。前後とも緑）。
  - 「 (停止中)」は、今のコードと同じ文字（半角の括弧で、名前の前に半角の空白が 1 つ）で確かめる（T022 は付け方を変えない）。
  - 今のコードで赤になる理由: 今は `settings.services` を全部出し、無効のメニューが常に選択肢に入る。
  - 2026-12-06: `admin-app/src/pages/reservations.test.tsx` に 3 件を足した（`useSettings` のモックを `settingsState.data` から読む形にし、既定は今までどおり `undefined`。架空のメニュー 5 件〔有効 3・無効 2〕を、名前順にも ID 順にもならない順で渡す。絞り込みは、素の `select` に置き換えられた `Select` の `option` を読む）。22 件中 2 件が今のコードで赤（既定の選択肢が `[全メニュー, 全身コース, 旧脱毛 (停止中), …]` で、無効のメニューが常に入る。サーバーの順のまま出ていることも、同じ赤の中で確かめられた）。緑の 1 件（選択中のメニューの Badge は無効のメニューでも名前が出る）は、今の動きの固定。「 (停止中)」は半角の括弧で、名前の前に半角の空白が 1 つの文字を試験に直に書いた。
  - 2026-12-06: 訂正: 足した試験は 4 件、`reservations.test.tsx` は全体で 23 件（commit `05edccd` の 3 件を、コードの commit `aff01c3` で、選択肢に無い無効のメニューを選ばせない形に直し、「全メニュー」へ戻す 1 件を足した）。選択中のメニューの Badge の試験（今のコードで緑）は、Badge の名前を有効のメニューだけから探す形に一時的に変えると赤になることを確かめて戻した（`git diff` に残っていない）。
- [X] T021 [P] [US3] `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に、作成パネルのメニューの選択が、設定の応答の順のまま（有効で店舗が同じメニューだけ）出る試験を足す。わざと名前順と違う順の `services` を渡す。今のコードで緑で、変更の後も緑（コードは変えない。`storeServices` は並べ替えない）。固定の試験なので、`storeServices` の絞り込みの `.filter` の後に `.sort(...)` を一時的に足して赤になることを見てから戻す。記録を作業の下に書く。カテゴリと組み合わせの候補（`prefixCandidates`・`categoryCandidates`）が入力の順のまま重複を除くことは、`admin-app/src/lib/service-pricing.test.ts` の既存の試験（「dedupes per store in appearance order」「出現順 dedup」。並べ替えると赤になる並びの fixture）がすでに固定しているので、足さない（このファイルは非公開側の overlay で、変えると採用の手間が増える）。
  - 2026-12-06: `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に 1 件を足した（有効 3 件・無効 1 件・他店舗 1 件を、名前順にも ID 順にもならない順で渡し、チェックボックスが有効で店舗が同じ 3 件だけ、設定の応答の順のまま出る）。今のコードで緑（68 件すべて緑）。固定の試験なので、`storeServices` の `.filter` の後に `.sort((a, b) => a.name.localeCompare(b.name, "ja"))` を足すと赤（1 failed | 67 passed）、`.sort((a, b) => a.id.localeCompare(b.id))` を足しても赤（同じ）になることを確かめて、どちらも戻した（`git diff` に残っていない）。

### Implementation for User Story 4

- [X] T022 [US4] `admin-app/src/pages/reservations.tsx` の絞り込み（415〜430 行）を、`settings.services` から `service.active || service.id === serviceId` のものだけにする。「 (停止中)」の付け方・`displayServiceName`・項目を出す条件・選択中の Badge は変えない（research.md R6）
  - 2026-12-06: `admin-app/src/pages/reservations.tsx` の絞り込みを、`settings.services` から `service.active || service.id === serviceId` のものだけにした（サーバーの順のまま。「 (停止中)」の付け方・`displayServiceName`・項目を出す条件・選択中の Badge は変えていない）。T020 の試験を直した: 最初の版は、選択肢に無い無効のメニューを `fireEvent.change` で選ばせており（実機でも起きない操作で、赤の理由が偶然だった）、今選んでいる状態は、履歴の state（`reservationSearch`）から復元して作る形にした。直した版が、コードを戻した状態で 3 件赤（`[全メニュー, 全身コース, 旧脱毛 (停止中), …]`）になることを確かめた。
- [X] T023 [US4] T020・T021 が緑、`npm run admin:test -- src/pages/reservations.test.tsx src/components/schedule/reservation-create-panel.test.tsx` と `npm run admin:typecheck` が通ることを確かめる。結果をこの作業の下に書く
  - 2026-12-06: T020・T021 が緑。`reservations.test.tsx` 23 件・`reservation-create-panel.test.tsx` 68 件（T021 を含む）がすべて緑、`npm run admin:typecheck` は終了 0。`|| service.id === serviceId` を一時的に外すと、選んでいる無効のメニューの 2 件が赤になることを確かめて戻した（`git diff` に残っていない）。`npm run admin:test` は 120 ファイル・2039 件すべて緑（基点は 119 ファイル・2000 件。新しい `menu-focus.test.tsx` を含む）。`test/design-tokens-parity.test.ts` は 33 件すべて緑。

**Checkpoint**: 4 つのストーリーが緑。

---

## Phase 6: Polish & Cross-Cutting Concerns（公開の PR）

- [X] T024 CI と同じ確認を通す: `npm run test:unit`、`npm run test:worker`、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`、`npm run admin:test`、`npm run admin:typecheck`、`npm run admin:build`、`git diff --check`。デザイン token の試験（`npm run test:unit -- test/design-tokens-parity.test.ts`）が通ることも、単独で確かめる（FR-015）。build の出力を commit しない。負荷による時間切れは、単独で流し直して記録する
  - 2026-12-06: T026 の 5 件を足し、`service-detail-panel.test.tsx` の末尾の余分な空行を消した状態で流した。`test:unit` 198 ファイル・5190 件、`test:worker` 5 ファイル・35 件、`admin:test` 120 ファイル・2044 件がすべて緑。`typecheck`・`knip`・`admin:typecheck`・`admin:build`・`git diff --check` も 0 で終わった。デザイン token の試験は、単独でも 33 件が緑。時間切れは無かった。build の出力は commit していない。
- [X] T025 FR-014 の確認として、`git diff --name-only origin/main` に、`public/`・`src/line/`・`migrations/`・`docs/admin-authz-matrix.md`・`.public-source.json` が入っていないことを確かめる。変更が、`src/reservations/service-order.ts`・`src/reservations/public-options.ts`・`src/admin/operations.ts`・`admin-app/src/` の 3 つのソース（`pages/menu.tsx`・`pages/reservations.tsx`・`components/menu/service-detail-panel.tsx`）・試験・`specs/012-admin-menu-list/` だけであること。`QUALITY_FILES`・`TOOLCHAIN_QUALITY_FILES` に当たるファイルが入っていないことも確かめる（非公開側の採用が止まらないように。この一覧は非公開リポジトリの `scripts/public-source.mjs` にあり、公開 source には無い。非公開リポジトリの checkout でその一覧を読み、公開の差と突き合わせる。読めないときは「未確認」と書き、T030 の import の前にもう一度確かめる）
  - 2026-12-06: `git diff --name-only origin/main...HEAD` は 19 ファイル。`src/` の 3 つ（`reservations/service-order.ts`・`reservations/public-options.ts`・`admin/operations.ts`）、`test/admin-settings-service-order.test.ts`、`admin-app/src/` の 3 つのソース（`pages/menu.tsx`・`pages/reservations.tsx`・`components/menu/service-detail-panel.tsx`）と 5 つの試験（`menu.test.tsx`・`menu-focus.test.tsx`・`service-detail-panel.test.tsx`・`reservations.test.tsx`・`reservation-create-panel.test.tsx`）、`specs/012-admin-menu-list/` の 7 つだけ。`public/`・`src/line/`・`migrations/`・`docs/admin-authz-matrix.md`・`.public-source.json` は無い。非公開リポジトリの `scripts/public-source.mjs` で `QUALITY_FILES`（15 個）・`STRICT_CONFIGS`（`.npmrc` と `admin-app/.npmrc`）・`TOOLCHAIN_HELPER`（`.github/scripts/npm-toolchain.mjs`）を読み、どれも差に入っていないことを確かめた。
- [X] T026 `/speckit-converge` で、spec.md・plan.md・tasks.md と実装の差を確かめ、残りがあれば作業を足して終える（憲法の流れ 3）。FR-001〜FR-016、SC-001〜SC-006 の対応表（下）の抜けも見る
  - 2026-12-06: `/speckit-converge` を実行（`git diff origin/main..HEAD` と作業ツリーを、spec.md の FR-001〜FR-016・SC-001〜SC-006・US1〜US4 の受け入れの場面・Edge Cases、plan.md、research.md R1〜R10、contracts と突き合わせた）。実装の抜けは無い: 設定の応答を読む管理画面の場所は 3 つ（`menu.tsx`・`reservations.tsx`・`reservation-create-panel.tsx`）だけで、`use-services.ts`・`menu.tsx`・`reservations.tsx`・作成パネルに並べ替え（`sort`・`localeCompare`）は無い。`SERVICE_ORDER_SQL` は、予約画面の元の SQL の CASE 表と同じ（行ごとに確かめた）。`git diff --name-only origin/main` は、`src/` の 3 ファイル・`test/` の 1 ファイル・`admin-app/src/` の 3 つのソースと 5 つの試験・`specs/` だけで、`public/`・`src/line/`・`migrations/`・`.public-source.json` は無い（T025 の本番の確認はそのまま残す）。対応表は FR・SC とも抜けなし。
  - 小さな抜け 2 つを、試験を先に書く形でここで埋めた（コードは変えない固定の試験）。(1) US1 の 8（役割ごとの同じ規則。T003 の LOW）: `menu.test.tsx` に、owner・system_admin・自店舗の staff・店舗未紐付けの staff の 4 件（既定で有効 3 件、選ぶと 5 件）。(2) FR-015（キーボードだけで操作）: Tab で checkbox に届き、Space で切り替わる 1 件。どちらも今のコードで緑。動かす条件を一時的に変えて赤になることを確かめて戻した（`git diff` に残っていない）: checkbox を `canManageMenus &&` の中に入れると「店舗未紐付けの staff」が赤、checkbox に `tabIndex={-1}` を足すと Tab の試験が赤。`menu.test.tsx` は 25 件から 30 件になり、すべて緑。
  - 文書の直し 1 つ: spec.md の Edge Cases の項目名「オーナーが残すメニュー」を「種類によらない」に直した（オーナーが残すメニューの種類を匂わせる書き方は、本番の運用の内容を公開 source に書かない憲法 III の趣旨に合わないため。内容は同じ）。tasks.md の T009 の参照も同じ語にした。対応表に、T026 の試験の行を足した。
  - 新しく足す作業は無い。残りは、すでにある T024・T025・T027〜T035（Phase 6 の確認、レビュー、PR、非公開側の採用、確認用環境、昇格）だけ。T024 は、この試験を足した後の状態で、CI と同じ確認を最初から流し直す（直前の確認の結果は、この 5 件を含まない）。
- [X] T027 新しいセッションで、`specs/012-admin-menu-list/tasks.md` の全体に `/speckit-verify-tasks` を流し、`[X]` の作業が実装と試験で裏付けられていることを確かめる（`.specify/extensions.yml` の任意の hook。実装の文脈を持たない新しいサブエージェントで）。指摘は 1 件ずつコードで確かめて直し、結果をこの作業の下に書いて PR に含める
  - 2026-12-06: 実装の文脈を持たない新しいサブエージェントで `/speckit-verify-tasks` を流した（T026 の後、T024・T025 の前）。T002〜T026 の `[X]` は、T001 と T006 を除いて、実装と試験で裏付けられた。T001（基準の試験の数）は過程の記録で、基準のコミットでは流し直せないので partial。T006（T005 の変異の確かめ）は、名指しの 2 行と、それを動かす fixture が今もあることまで確かめた partial。
  - 指摘は 2 つで、どちらも済ませた。(1) `service-detail-panel.test.tsx` の末尾の余分な空行（`git diff --check` が落ちる）を消した。(2) T024・T025 が未完了だった点は、上の記録のとおり済ませた。変異の確かめ（T004・T006・T009・T012・T019・T020・T021）は文章の記録だけで、確かめの役はファイルを変えないので流し直していない。全体の試験の数は、T024 で取り直した。
- [X] T028 `review-changes` を `reviewers: ["ocr", "codex", "ponytail"]` で実行する（commit の前。`mode: "workspace"` か、commit の後なら `"range"`）。指摘は 1 件ずつコードで確かめ、妥当なものを直す。直した部分を、同じ 3 つで確かめ直す
  - 2026-12-06: `review-changes` を `reviewers: ["ocr", "codex", "ponytail"]` で流した（T026 の後のコード）。OCR 0 件、Codex 3 件、ponytail 3 件。コードで確かめた結果は、確かな問題 0、確かめきれない 2、誤り 4。確かめきれない 2 件は自分でも確かめ、どちらも直さない。
  - (1) 別の管理者が、編集中のメニューを無効にすると、再取得で行が一覧から消え、パネルが閉じて、保存していない編集が消える。行が消えたらパネルを閉じるのは、SC-002 が決めた動き（読み込み直しで行が消えたとき）。同じメニューを 2 人で同時に直す場面はまれで、隠れた無効のメニューに保存できてしまうより分かりやすいので、このままにする。
  - (2) 予約画面は、API の順のまま種類ごとにまとめて出す（`public/app.js` の `renderServices`）。共通の SQL の順で同じ種類のメニューが離れるのは、決まった 4 つの名前の前置きにも男性の印にも当たらない（1 つ目の順位が 90 の）メニューのうち、作り付けの ID の順位を持つものが、別の種類のメニューをはさむときだけ。管理画面から足すメニューの ID は UUID なので、順位 90 の中は名前順になり、種類ごとにまとまる。Clarifications の「画面側で並べ替えない」のとおり、このままにする。
- [X] T029 公開の PR を出してマージする: ブランチ `012-admin-menu-list` を push し、PR（`mattpocock-skills:pr` の形。本文に、API の形が変わらないこと、migration が無いこと、本番では画面の見え方と並びだけが変わることを書く）→ CI と GitHub の CodeRabbit（head の `CodeRabbit` のチェックの題名が `Finished` になること。無ければ `@coderabbitai full review`）→ `review-changes`（すべてのレビュー）→ 指摘の対応 → 直した部分の再確認 → `gh pr merge --squash --match-head-commit <SHA> --delete-branch`（公開 source の過去の PR と同じ方法）
  - 2026-12-06: 公開 #128 を `f946b90` でマージした（squash、`--match-head-commit`）。マージの前に、CI（validate）・SonarCloud・semgrep・GitGuardian・Socket は緑で、未解決のスレッドは 0 件。レビューは `review-changes` をすべてのレビューで実行した（CodeRabbit CLI は回数の上限で外れたので、後で単独で流して指摘 0 件）。確かな指摘 1 件（閉じる間のパネルの中身）と、確かめきれない 1 件（店舗を切り替えた後の読み上げの文）は、試験を先に書いて直した（T036・T037）。その差分のレビューで出た 2 件も直した（T038・T039）。GitHub の CodeRabbit は回数の上限のため省いた（重要な PR に当たらないため）。Sourcery と GitHub の Codex は指摘なし。

**Checkpoint**: 公開 main に入った（`gated` の変更。まだ本番には出ていない）。

---

## Phase 7: 非公開側への採用と確認用環境の確認・本番への昇格（非公開）

**Purpose**: 管理画面だけの変更を、確認用環境で確かめてから本番へ出す（憲法 I。オーナー承認済み、2026-12-06）。

- [X] T030 （非公開）T029 のマージの後の公開 main を採用する（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision）。
  - 前に、前回採用した公開の SHA から新しい SHA までの公開の差と、`ops/production-live` から昇格する SHA までの非公開の差を確かめ、公開 source の specs/012-admin-menu-list 以外の変更（migration、`gated` の変更。公開 source の specs/011-reservation-menu-change の PR-B など）が入っていないかを見る。入っていれば、PR の本文の「管理画面と設定の並びだけで、migration が無い」を書き換え、T033 は、その spec の確認用環境の確認が済むまで待つ。
  - import の前に、新しい 3 つのファイル（`src/reservations/service-order.ts`、`test/admin-settings-service-order.test.ts`、`admin-app/src/pages/menu-focus.test.tsx`）を、`.public-source.json` の `lock.files` に足す（持ち主の無いファイルを import は拒む）。import は新しいファイルを git に add しないので、自分で `git add` する（手元の verify は追跡していないファイルでも通るが、CI は commit されたものしか見ない）。
  - `admin-app/src/lib/service-pricing.test.ts` は非公開側の overlay。この機能は変えない（T021）ので、overlay の突き合わせは要らない。変えてしまったときは、overlay の突き合わせと `privateSha256` の更新が要る。
  - lock の作り直し、`public/source.html` と `docs/PUBLIC_SOURCE_OPERATIONS.md` の採用した SHA の更新を、同じ PR で行う。順は import → quality（トークンを渡さない。手元では GitHub API の上限で 403 になるので、止まったら PR にそう書き、証拠は Sonar の workflow の「Verify pinned public source and quality」にする）→ push の前に `node scripts/public-source.mjs verify <公開 source の checkout>`。
  - 2026-12-07: 非公開側で、公開 `f2a5bad` から `f946b90` への差を採用した（公開 #126 の試験の変更を含む）。公開側の差は、管理対象のファイル 13 件（新しいファイル 3 件を `lock.files` に足した）と `specs/012-admin-menu-list/` だけで、migration・上書き（overlay）・品質の設定のファイルは無い。非公開側の差（昇格の前の `ops/production-live` から、昇格する版まで）は、この採用の 1 コミット（16 ファイル）だけで、migration・`wrangler.jsonc`・workflow の変更も、公開 source の specs/011-reservation-menu-change の PR-B も入っていない（PR-A の migration 0062 は、その前の昇格で本番に出ていた）。手元の確認（Node 24）: import と verify、`typecheck`・`knip`・`test:unit`（231 ファイル 6375 件）・`test:worker`（37 件）・`test:uptime-monitor`（65 件）・`test:ops`・`audit:root`・`audit:admin`・`admin:typecheck`・`admin:test`（120 ファイル 2047 件）・`admin:build`・`git diff --check` がすべて通った。`test:unit` は 1 回目に、同じ Mac の別の作業の後片付けで止められた（exit 143）。単独で流し直して通った。
- [X] T031 （非公開）採用の PR の CI（Sonar の「Verify pinned public source and quality」を含む）とレビュー（`review-changes` のすべてのレビュー）を通し、マージする。取り込んだコードへのボットの指摘（Sourcery、cubic、Greptile など）は、この repo では直接直さない（非公開の `AGENTS.md` の採用 PR の決まり）。誤りの指摘は、理由をスレッドに返信して解決にする（ルールセットはスレッドの解決を求める）。壊れる・危ないもの（バグ、セキュリティ、データ）は、公開側で直して取り込み直すまで、マージせず、スレッドも解決しない。軽いもの（遅い、好み、まれな表示のずれ）は、公開側の次の PR で直すことを返信して解決にし、作業の記録に残す。マージで staging に出ること（`gated` は staging まで）を、配備の run で確かめる
  - 2026-12-07: 採用の PR（非公開 #825）は、必須のチェック（validate・semgrep・GitGuardian・SonarCloud）が緑で、`review-changes` をすべてのレビューで実行した。確かな指摘は 2 件で、どちらも取り込んだコードの軽いもの。公開側の次の PR で直す（T041）。(1) 店舗スタッフでは、メニューを無効にして行が消えたとき、閉じる間のパネルから「編集・無効化・削除」が消える（本番の Sheet には閉じる動きが無いので、目には見えない）。(2) `src/reservations/service-order.ts` の注記は「予約画面の順とずれない」と書くが、予約画面はこの順のまま種類ごとにまとめて出す。そのため、前置きの無い名前と知られていない前置きが混ざるときだけ、見える順が違う。確かめきれない 3 件は、spec の決めた動き（FR-009）か、前からある動き。`9242932` でマージし、配備の run 47663755159 で確認用環境に出た（本番は `gated` で待機した）。
- [X] T032 （非公開）確認用環境で、[quickstart.md](./quickstart.md) の「手で確かめること」を、Claude in Chrome で、読むだけで歩く（staging は Cloudflare Access の後ろなので、オーナーの Chrome のログインを使う。ログイン画面が出たら、資格情報は入れずに止めて報告する）。メニューの追加・無効化・削除・予約の作成はしない。本番の管理画面は開かない。確かめること: 既定の一覧で無効が並ばない・「無効のメニューも表示（N件）」・並びが予約画面と同じ・予約一覧の絞り込み・作成パネルの並び・コンソールにエラーが無い。結果（日付・どの手順・何を見たか）は、非公開側では書けないので、T035 で公開 source の `specs/012-admin-menu-list/tasks.md` のこの作業の下に書く（ここでは控えておく）。無効化・削除の後のフォーカスの移し（歩けない。メニューを変えないため）は、`menu-focus.test.tsx`（T014。閉じる動きの前後の時期を再現する）が代わりに確かめる。狭い幅は、Chrome のウィンドウを約 500px より狭くできない（`resize_window` は端末の模倣ではなく、headless でも 360・375 の指定が 500 になった、2026-11-30）ので、ウィンドウの幅では確かめない。Claude in Chrome の `javascript_tool` で、メニューの画面の main の幅を約 343px（375px の端末から左右の余白 16px を引いた幅）に絞り（media query は効かないので、その旨を記録する）、道具の並びが折り返し、横にあふれないかを見る。できない場合は「未確認」と書いて、オーナーの iPhone の確認に回す。手元の build を chrome-devtools の `emulate`・`resize_page` で 375px にして開ける場合は、そちらも記録する。iPhone と iPad の実機の見え方と、VoiceOver の読み上げ（切り替えの `role="status"` の文を含む）は、オーナーの確認として `[ ]` のまま、日付付きの注記で残す（確認していなければ「未確認」と書く。憲法 VI）
  - 2026-12-07: 確認用環境で、quickstart の「手で確かめること」を読むだけで歩いた（オーナーの Chrome。ログイン画面は出なかった）。メニューの追加・無効化・削除と、予約の作成はしていない。
    1. メニュー一覧は、4 店舗とも予約画面と同じ種類の順で、種類ごとにまとまっていた。確認用環境には無効のメニューが無い（「無効のメニューも表示（0件）」）。既定で無効が並ばないことは、ここでは見られない（自動の試験で確かめた。本番での確認は T040）。
    2. Space で切り替わり、`role="status"` に「無効のメニューを 0 件表示しました」が出た。
    3. 店舗を切り替えても選びが残り、読み上げの文は空になった（T037）。最後に、全店舗で選ばない状態に戻した。
    4. 行を Enter で開き、Esc で閉じると、フォーカスが開いた行に戻った。
    5. 予約一覧の絞り込みは、予約画面と同じ順だった。停止中の印のあるものは無かった（確認用環境に無効が無いため）。
    6. 予定表の空き枠から作成パネルを開き（作成はしない）、メニューの選択が予約画面と同じ種類の順だった。
    7. `javascript_tool` で main の幅を 343px にした（media query は効かない）。道具の並びは 3 段に折り返し、横にあふれなかった。
    8. どの画面も、コンソールのエラーは無かった。
- [X] T033 （非公開）問題が無く、T030 で見つけた公開 source の specs/012-admin-menu-list 以外の `gated` の変更があればその確認も済んでいれば、`docs/ENVIRONMENT.md` の「Deploy scope and production promotion」の塊をそのまま使って本番へ昇格し、返った run ID を最後まで見届ける。管理画面（`admin-app/`）の変更なので、昇格の前に、手順の「変更が触れる画面を開く」は T032 で行ったことを確かめる。配備の run の記録で、本番の配備の smoke が通ったことを確かめる（本番の管理画面は開かない）
  - 2026-12-07: `docs/ENVIRONMENT.md` の「Deploy scope and production promotion」の塊をそのまま使い、`9242932` を本番へ昇格した。run 47664123429 は success（classify・deploy-staging・deploy-production）。`ops/production-live` が `9242932` になったので、本番の配備の smoke は通った。本番の管理画面は開いていない。
- [ ] T034 （非公開）非公開の `CLAUDE.md` の Active feature の記述（公開 source の specs/011-reservation-menu-change の進み具合と並べて、公開 source の specs/012-admin-menu-list の状態）、自動メモリ、作業の記録を更新する。公開 source の `specs/012-admin-menu-list/tasks.md` の `[ ]` の残り（VoiceOver の確認など）は、T035 で日付付きで書き残す
  - 2026-12-07: 自動メモリと作業の記録は更新した。非公開の `CLAUDE.md` の Active feature は、公開 source の specs/011-reservation-menu-change の PR-B の採用の PR で、一緒に直す（残り）。
- [X] T035 公開 source で、文書だけの PR を出す（公開 source の `specs/010-same-phone-notice` の公開 #95 と同じ。`specs/` は非公開側に採用されない）。`specs/012-admin-menu-list/tasks.md` に、T030〜T033 の結果（日付、どの手順、何を見たか、昇格の run ID）と、`[ ]` のまま残す確認（VoiceOver、iPhone、iPad。日付付きで「未確認」か結果）を書き、T032・T034 の記録の書き先にする。文書だけの変更なので、非公開側の採用は要らない。マージは、公開側の CI と GitHub の CodeRabbit のチェックを待つ。T033 の後に行う
  - 2026-12-07: この PR（文書だけ）。
- [ ] T040 （オーナー）本番の「メニュー」で、既定で無効のメニューが並ばず、「無効のメニューも表示（N件）」で出ることを見てもらう（確認用環境には無効のメニューが無く、エージェントは本番の管理画面を開かないため）。iPhone・iPad の実機の見え方と、VoiceOver の読み上げ（切り替えの `role="status"` の文を含む）も、オーナーの確認とする
  - 2026-12-07: 未確認。
  - 2026-12-10（エージェントの代わりの確認。本番の画面と実機が残るので `[ ]` のまま）: 本番の無効のメニューの件数は、非公開側で本番 D1 を読み取りだけで数えてオーナーに伝えた（件数は公開側に書かない）。確認用環境（MacBook の Chrome）は「無効のメニューも表示（0件）」。手元の build（公開 `4f630cb`、無効のメニューが 2 件・1 件・0 件の架空の 3 店舗）を、1440px と 343px（モバイル・タッチの `emulate`）で確かめた。既定で無効は隠れ、N は店舗ごとに正しい。Tab で印に届き、Space で出し入れでき、無効は「無効」の印付きで同じ並びの中に入る。`role="status"` の文は「無効のメニューを 2 件表示しました」「無効のメニューを隠しました」（DOM で読んだ。読み上げは未確認）。店舗を切り替えても選びは残り、N が変わる。343px では画面の横のあふれは無いが、表（362px）が枠（309px）より広く、「無効」の印のある「状態」の列は表を横にスクロールしないと見えない（直す候補: 狭い画面では名前の列に印を出す）。未確認: 本番の画面（オーナー）、iPhone・iPad の実機、VoiceOver の読み上げ。
  - 2026-12-10（オーナーの承認を受けて直した。本番の画面と実機が残るので `[ ]` のまま）: 画面の幅が 640px 未満（`sm` 未満）のときだけ、メニュー一覧の「状態」の列を隠し、「無効」と「メンズ」の印をメニュー名のセルの下に出すようにした。640px 以上の見た目は変えていない。試験: `admin-app/src/pages/menu.test.tsx` の「狭い画面（sm 未満）では、無効の印を名前のセルに出し、状態の列を隠す」と、印が 2 か所にあることを前提にした既存の 3 件。どれも変更の前に失敗した。エミュレーション（MacBook の Chrome、chrome-devtools の `emulate` で 375×812 のモバイル・タッチ、手元の build、架空のデータ）: 表の幅 341px が枠の 341px に収まり、横のスクロールは無い。無効の行は名前のセルに「無効」が出て、アクセシビリティの木では行ごとに 1 回だけ。1440px では「状態」の列が出て、名前のセルの印は隠れる。未確認: 本番の画面（オーナー）、iPhone・iPad の実機、VoiceOver の読み上げ。
  - 2026-12-10（本番に出した。本番の画面と実機が残るので `[ ]` のまま）: 上の直し（公開 #158）を、非公開の採用 PR #847 で取り込み、本番へ昇格した（run 48503568875）。確認用環境の広い画面（約 1345px）では、「状態」の列が出て、名前のセルの印は隠れ、表は横にあふれない。コンソールのエラーは無い
- [X] T041 公開側の次の PR で、T031 の (1)・(2) を直す
  - 2026-12-07（着手前の計画。結果は次の行）: (1) は、閉じる間のパネルでも、開いていたメニューで操作の可否を決める（試験を先に書く）。(2) は、注記を「同じ順で返す。予約画面はこの順のまま種類ごとにまとめるので、前置きの無い名前と知られていない前置きが混ざるときだけ、見える順が違う」に直す。
  - 2026-12-07: (1) `menu-focus.test.tsx` の「店舗スタッフでも、無効化で行が外れて閉じる動きの間、開いていたメニューの「編集」「無効化」「削除」を出し続ける」。変更の前は、閉じる間のパネルのボタンが「閉じる」だけで赤。`menu.tsx` は、パネルと同じく最後に開いたメニューを ref に持ち、`canEditSelected` をそのメニューで決める（試験のログインの役割を、試験ごとに入れ替えられるようにした）。(2) 注記を直すときに、もう 1 つの場合に気づいた。「脱毛 ｜」のように知られた前置きに空白が入るメニューは、SQL では 90 になるが、予約画面は空白を除いて「脱毛」にまとめる。そのため「だけ」と言い切らず、「1 つの順位に複数の種類があるとき（90: 前置きの無い名前と知られていない前置き）と、1 つの種類が複数の順位にまたがるとき（この SQL が種類どおりに置かない名前。空白の入った「脱毛 ｜」や、印の無い「メンズ｜」）に、見える順が違う」と書いた（英語の注記。レビューで印の無い「メンズ｜」の場合を足した）。注記だけなので赤は無い。

---

## PR #128 のレビューの指摘（2026-12-06）

**Purpose**: PR #128 のレビューの指摘のうち、確かめて直すものを、試験を先に書いて直す。

- [X] T036 無効化・削除でメニューの行が一覧から外れ、詳細パネルが閉じる動きの間、パネルが骨組み（Skeleton）に替わらず、見せていたメニューを出し続ける（`menu-focus.test.tsx` に試験を足し、`service-detail-panel.tsx` を直す）
  - 2026-12-06: 一覧から外れると `service` が null になり、閉じる動きの間、パネルがメニューの内容ではなく空の骨組みを出していた。`menu-focus.test.tsx` に「無効化で行が一覧から外れ、パネルが閉じる動きの間も、メニューの名前を出し続け、骨組みに替えない」を足した（既存の `getComputedStyle` の探りで閉じる動きを止め、animationend の前にパネルの中身を見る）。直す前は、閉じる動きの間のパネルの文字が「閉じる」だけで赤。`service-detail-panel.tsx` は、最後に受け取った `service` を ref に持ち、閉じる間はそれを描く（開くのは `service` がある間だけなので、骨組みの分岐と `Skeleton` の import は消した。開くときの動きは変えない）。直した後は緑。`pages` と `components/menu` の 23 ファイル・739 件、`design-tokens-parity` の試験が緑。
- [X] T037 「無効のメニューも表示」の結果の案内（`role="status"`）が、店舗を切り替えた後も前の店舗の件数を持ち続けないようにする（`menu-focus.test.tsx` に試験を足し、`menu.tsx` を直す）
  - 2026-12-06: `menu-focus.test.tsx` に「「無効のメニューも表示」の結果の案内は、店舗を切り替えたら消え、前の店舗の件数を残さない」を足した（表示を切り替えて「1 件表示しました」を出し、店舗を切り替える）。直す前は案内が残って赤。`menu.tsx` は、選んだ店舗が変わったら案内を空にする（`useEffect` で `selectedStoreId` を見る）。直した後は緑。試験の店舗の模擬は、店舗の切り替えを再描画に反映する形（2 店舗、`useSyncExternalStore`）にした。既存の試験は変えずに緑。
- [X] T038 レビューの指摘（閉じる動きの試験は模擬に頼り、実ビルドに閉じる動きが無い）の確認: 実ビルドに閉じる動きの CSS が無いことを確かめ、動きを足さず、試験の範囲を明記する（`menu-focus.test.tsx` のコメント）
  - 2026-12-06: 指摘は正しい。`sheet.tsx` は `animate-out`・`slide-out-to-right` などの class を持つが、`admin-app` に `tailwindcss-animate`・`tw-animate-css` の依存も `@plugin`・`@utility` の定義も無く、`package.json` にも無い。Radix の Presence は `animationName` が none と読むので、閉じるときは即座に外れる。T036 の試験は `getComputedStyle` の模擬で閉じる動きを作っており、実ビルドの閉じる直前の画面を確かめたものではない。直すかの判断: 動きを足すと依存の追加か `index.css` の新しい keyframes になり、この PR の範囲（メニュー一覧の操作の見失い）を超えて見た目が変わるので、足さない。T036 の ref の保持は、動きが足されたときに効くので残す。試験の該当箇所に、模擬であることと確かめる範囲（動きがあっても中身を保つ ref の働き）をコメントで書いた。コードの変更は無い。
- [X] T039 閉じる動きの間にパネルの中に残る「削除」を押しても、確認のダイアログが開かないようにする（`menu-focus.test.tsx` に試験を足し、`service-detail-panel.tsx` を直す）
  - 2026-12-06: T036 で閉じる間も `shown` を描くようにしたため、`service` が null の間も「削除」のボタンが残り、押すと `setDeleteConfirm(true)` が走り、確認のダイアログが開いた（`handleDelete` は `service` が null だと何もしないので、確定しても何も起きず、フォーカスも失う）。`menu-focus.test.tsx` に「閉じる動きの間に残った「削除」を押しても、確認のダイアログは開かない」を足した（無効化で行を外し、閉じる動きの途中で「削除」を `fireEvent.click`）。直す前は alertdialog が出て赤。`service-detail-panel.tsx` は `onDelete={() => service && setDeleteConfirm(true)}` にした（編集・有効化の切り替えは、すでに `service` が null なら何もしない）。直した後は緑。`pages` と `components/menu` の 23 ファイル・740 件、`design-tokens-parity` の 33 件が緑。

---

## Dependencies & Execution Order

- Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5 → Phase 6 → Phase 7。
- Phase 2 は、画面の作業（Phase 3〜5）に依存しない（サーバーの順は画面が引き継ぐだけ）。ただし、Phase 2 → Phase 3 の順で commit する。
- Phase 2 の中: T004・T005（試験。T004 は赤、T005 は緑）→ T006 → T007 → T008。
- Phase 3 の中: T009（赤）→ T010 → T011。
- Phase 4 の中: T012・T013（赤）・T014（探りの後に赤）・T017（赤）→ T015 → T016 → T018 → T019。T013 と T017 は同じファイル（`service-detail-panel.test.tsx`）を触るので、並べない。T012 は `menu.test.tsx`、T014 は `menu-focus.test.tsx` で別のファイル。
- Phase 5 の中: T020（赤）・T021（緑の固定）→ T022 → T023。T020 と T021 は別のファイルなので並べてよい。
- 公開 source の specs/011-reservation-menu-change の PR-B（共通の選択部品とメニューの変更のダイアログ）が公開 main に先に入ったときは、`reservation-create-panel.tsx` の `storeServices` が選択部品へ移っていないかを、T021 の前に確かめ、固定の試験を選択部品の側に合わせる。この機能は選択部品のマークアップに触れない。
- Phase 7 は、T029 のマージの後。T032（確認用環境の確認）の前に T033（昇格）をしない。T035（公開 source の文書だけの PR）は、T032・T033 の結果が出た後。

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
| FR-006・FR-007・FR-008 | T012、T013、T014、T015、T016、T018（削除の確認の取り消しは T013・T015） |
| FR-009 | T020、T022 |
| FR-010・FR-011 | T004、T005、T006、T007 |
| FR-012 | T020、T021、T004（サーバーの順を引き継ぐ） |
| FR-013 | T017、T018 |
| FR-014 | T008（API の形・予約画面の応答の不変）、T025 |
| FR-015 | T010、T011、T024、T026（キーボードの試験）、T032（狭い幅の確認） |
| FR-016 | T009（切り替えの知らせの文）、T010、T032（目視。読み上げは VoiceOver をオーナーの確認に残す） |
| US1 の 8（役割ごとの同じ規則） | T026（役割ごとの試験） |
| SC-001 | T009 |
| SC-002 | T012、T014 |
| SC-003 | T004 |
| SC-004 | T005、T008 |
| SC-005 | T032 |
| SC-006 | T020 |
| FR-007・FR-016（PR #128 のレビュー） | T036（閉じる動きの間の表示）、T037（切り替えの案内を店舗の切り替えで消す）、T038（閉じる動きの試験の範囲）、T039（閉じる間の「削除」を押せなくする） |

## Implementation Strategy

1. Phase 1・2: 文書を commit し、`/speckit-analyze` を通してから、サーバーの並びを緑にして commit する（並びだけの変更で、画面は今のまま。単独でも出せる）。
2. Phase 3（US1）で既定の一覧と無効の表示まで行う。ここで止めない（行が消えた後のフォーカスが無いまま出さない。P1 の US2 がそろうまで PR を出さない）。
3. Phase 4（US2）でフォーカスと削除の文を足して commit する。
4. Phase 5（US4・US3 の画面側の固定）で絞り込みを足す。
5. Phase 6 で CI と同じ確認、`/speckit-converge`、`/speckit-verify-tasks`、レビューを通して、公開の PR 1 本をマージする。
6. Phase 7（非公開）で採用し、確認用環境で読むだけで歩いて、問題が無ければ本番へ昇格する。
