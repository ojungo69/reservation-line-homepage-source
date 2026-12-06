# Tasks: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Input**: Design documents from `/specs/013-admin-menu-picker/`

**Prerequisites**: plan.md、spec.md、research.md、contracts/picker-component.md、quickstart.md

**依存（先に必要）**: 公開 PR #127（spec 011 の PR-B。`ServicePicker`、作成パネルとメニュー変更のダイアログ）と #128（spec 012。設定の応答の並びと、絞り込みの規則）が、公開 main に入っていること。この文書は、それより前に書いた（基点 `aa1428a`）。実装は T001 の載せ直しの後に始める。入っていなければ、T001 で止めて報告する。

**Tests**: 試験を先に書く（憲法 VI）。新しい振る舞いの試験は、基点（#127・#128 の後の main に載せ直した枝）で、正しい理由で赤くなるのを見てから、実装する。各試験の項に、期待する赤の理由を書く。今の振る舞いを固定する試験（選択の上限、注意の文、確定で送る ID、1 グループの DOM、無効のメニューの規則）は、変更の前後とも緑のまま通す。期待値は固定の値で書き、試験の中でコードと同じ計算をし直さない。メニューと店舗の名前は架空のものだけ。

**Organization**: 公開の PR 1 本（Phase 1〜7）と、非公開側の作業（Phase 8）に分ける。Phase 8 は、公開の PR のマージの後で、非公開のリポジトリで行う（公開 source の PR の範囲の外）。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 別のファイルを触り、終わっていない作業に依存しないので、同時に進められる
- **[Story]**: 対応するユーザーストーリー（US1〜US4）

## Path Conventions

- 管理画面: `admin-app/src/`。試験は同じフォルダの `*.test.ts(x)`。
- ルート: `test/`（`test/design-tokens-parity.test.ts`）。
- node と npm は、同じコマンドの中で先に `nvm use 24` を実行する。管理画面の 1 ファイルの試験: `cd admin-app && npx vitest run <ファイル>`。

---

## Phase 1: Setup（公開）

- [ ] T001 この枝（`013-admin-menu-picker`）を、#127 と #128 が入った後の公開 main に載せ直す（`git fetch origin && git rebase origin/main`。先に両方がマージ済みかを `gh pr view 127 --json state`・`gh pr view 128 --json state` で確かめ、どちらかが入っていなければ、ここで止めて報告する）。載せ直した後、基点の SHA を記録し、次の引用が今のコードと合うことを確かめる。合わなければ、spec.md・plan.md・contracts/picker-component.md を先に直す。
  - `admin-app/src/components/schedule/service-picker.tsx` が存在し、`max-h-48 overflow-y-auto` の平らな一覧と、`ServiceChoice`（`inactive?`）を持つ。
  - `reservation-create-panel.tsx` の `storeServices` と、`reservation-menu-dialog.tsx` の `ServiceChoice` の組み立てが、`ServicePicker` に渡している。
  - `admin-app/src/pages/reservations.tsx` の絞り込みが、`service.active || service.id === serviceId` で選択肢を絞り、`SelectItem` を平らに並べている。
  - `admin-app/src/lib/service-pricing.ts` に `categoryOfName`・`bodyOfName`・`displayServiceName` がある。`components/ui/select.tsx` に `SelectGroup` があり、`SelectLabel` が無い。
- [ ] T002 載せ直した枝で、`npm run admin:test` と `npm run test:unit` を一度通し、もともと落ちる試験が無いことを記録する（以後の赤が、この変更で書いた試験か、この変更が壊したものだけになるように）。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。

---

## Phase 2: Foundational（グループ分けの部品と `SelectLabel`。US1・US2・US4 の前提）

**Purpose**: 3 つの選択が共有する部品（[contracts/picker-component.md](contracts/picker-component.md) の 1・5、[research.md](research.md) R1・R2・R5・R6・R7）。

**CRITICAL**: 画面の作業（Phase 3 以降）は、この段が終わってから始める。

### Tests

- [ ] T003 [P] `admin-app/src/lib/service-pricing.test.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` の試験を足し、赤を確かめる。期待する赤: 4 つの export が無い（`is not a function`）。
  - `menuGroupOf`（予約画面の試験と同じ場合。research.md R7）: 印があり名前に前置きが無い → `"メンズ"`、印があり別の種類の前置き（「脱毛｜…」）→ `"メンズ"`、「脱毛 ｜…」（区切りの前に空白）と「脱毛｜…」→ どちらも `"脱毛"`、前置きなし → `"その他"`、先頭が「｜」→ `"その他"`、区切りの前が空白だけ → `"その他"`、名前に「｜」が 2 つ → 最初の前だけが種類。
  - `nameWithoutCategory`: 種類あり → 後ろの前後の空白を除いた名前、種類なし → 全名、後ろが空（「脱毛｜」「脱毛｜  」）→ 全名、先頭が「｜」→ 全名、残りの「｜」は残る。
  - `groupMenus`: 最初の登場順（印のある項目が途中にあっても、その位置で「メンズ」が現れる）、グループの中は入力の順、入力を変更しない、空は空、全部が 1 グループなら長さ 1。
  - `groupMenusByStore`: 店舗は `stores` の順（入力のメニューの順に依らない）、店舗の中は入力の順、メニューの無い店舗は出ない、`stores` に無い店舗は最後の「不明な店舗」、空は空。
- [ ] T004 [P] `admin-app/src/components/ui/select.test.tsx`（新しいファイル。無ければ作る）に、`SelectLabel` の試験を足し、赤を確かめる。期待する赤: `SelectLabel` が export されていない。`Select` を開いて、`SelectGroup` の中の `SelectLabel` の文字が出ること、`role="group"` の名前になること、`role="option"` に数えられないこと（選べない）、`SelectItem` の見た目のクラスが変わらないこと。

### Implementation

- [ ] T005 `admin-app/src/lib/service-pricing.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` を足す（`categoryOfName`・`bodyOfName` の隣。契約の 1）。固定の文字列は `"メンズ"`・`"その他"`・`"不明な店舗"` だけ（research.md R9）。既存の export は変えない。
- [ ] T006 [P] `admin-app/src/components/ui/select.tsx` に `SelectLabel` を足して export する（契約の 5。追加の export だけ）。
- [ ] T007 T003・T004 が緑、既存の `service-pricing.test.ts` と `npm run admin:test` の影響する範囲が緑のままであることを確かめる。

**Checkpoint**: 部品が緑。ここで 1 回 commit する。

---

## Phase 3: User Story 1 - 予約を手で入れる画面で、メニューを種類ごとに選ぶ (Priority: P1)

**Goal**: 作成パネルの選択が、種類ごとの見出しつきのグループになり、前置きを除いた名前になる。確定で送る内容は今と同じ。

**Independent Test**: 脱毛・メンズ・フェイシャル・ネイル・その他のメニューを持つ店舗で作成パネルを開く。見出しがサーバーの並びの最初の登場順に付き、項目は前置きを除いた名前と「(N分)」。選ぶと要約が今と同じに変わる。

### Tests for User Story 1

- [ ] T008 [P] [US1] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる。期待する赤: 見出しも `role="group"` も無い（平らな一覧）。
  - 3 種類（脱毛・フェイシャル・その他）の項目: 見出しが 3 つ（`{idPrefix}-group-0`〜`2`）、順は最初の登場順、各グループの中は入力の順、各項目は前置きを除いた名前と「(N分)」。各グループは `role="group"` で、名前が見出しの文字。
  - 印のある項目（名前に前置きなし）: 「メンズ」のグループに入る。前置きが別の種類の項目でも、印があれば「メンズ」。
  - 見出しの要素・役割は heading ではない（`getAllByRole("heading")` が 0 件）。
  - 1 グループだけ（前置きのない項目だけ、または全部が同じ種類）: 見出しも `role="group"` も出ず、項目の名前は全名（「脱毛｜… (60分)」）。今の DOM と同じ形（今の振る舞いの固定。`max-h-48` の有無だけ、T017 で見る）。
  - 前置きを除くと空の名前（「脱毛｜」）: 全名のまま。
  - チェックボックスの名前（`getByRole("checkbox", { name })`）は「名前 (N分)」で、押すと `onToggle` に項目の ID が渡る。選択を変えても、グループの順と中の順は変わらない。
  - 既存の試験（要約・上限の案内・超過の警告・利用不可の案内・`idPrefix`・使われていないメニュー）は、期待値を変えずに緑のまま。
- [ ] T009 [P] [US1] `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に試験を足し、赤を確かめる。期待する赤: 印のあるメニューが「メンズ」の見出しに入らない（`mensMenu` が部品に渡らない）。印のあるメニュー（名前に前置きなし）を含む 2 種類以上の設定で、パネルを開く。「メンズ」と他の種類の見出しが出る。印のあるメニューを選んで確定すると、`createReservation` に渡る `serviceIds` が、今と同じ列（選んだ順）。店舗を切り替えると、新しい店舗のグループが出て、選択は今どおり捨てられる。

### Implementation for User Story 1

- [ ] T010 [US1] `admin-app/src/components/schedule/service-picker.tsx` に、`ServiceChoice` の任意の `mensMenu` と、グループの描画を足す（契約の 2「出力の DOM」）。`groupMenus` の結果が 2 つ以上のときだけ、`<div role="group" aria-labelledby>` と見出しの `<p id>`、項目の名前は `nameWithoutCategory`。1 つのときは今と同じ平らな DOM。見出しは heading にしない。使われていないメニューの注意の文と、無効化の規則は、変えない。
- [ ] T011 [US1] `admin-app/src/components/schedule/reservation-create-panel.tsx` の `storeServices` の各項目に `mensMenu: service.mensMenu` を渡す（1 行。それ以外は変えない）。
- [ ] T012 [US1] T008・T009 が緑、`reservation-create-panel.test.tsx`・`service-picker.test.tsx`・`schedule*.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 作成パネルの種類ごとの選択が緑。

---

## Phase 4: User Story 2 - 予約のメニュー変更でも、同じようにまとめて選ぶ (Priority: P1)

**Goal**: メニュー変更のダイアログの選択も、同じグループになり、使われていないメニューが、その種類のグループの中に注意の文つきで出る。

**Independent Test**: 使われていないメニューが付いた予約でダイアログを開く。そのメニューが、種類のグループの中に注意の文つきで、チェックされた状態で出て、外せる。

### Tests for User Story 2

- [ ] T013 [P] [US2] `admin-app/src/components/schedule/service-picker.test.tsx` に、使われていないメニューの位置の試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。T010 の後に書くと、見出しが既にあって赤にならない）。期待する赤: 見出しが無いので、グループの中という前提が成り立たない。2 種類以上の項目のうち、1 つが `inactive`: そのメニューの種類のグループの中（見出しの下）に、今と同じ注意の文つきで、`label` の中にある。グループの順は、`inactive` の有無で変わらない。使われていないメニューだけの種類のグループが、見出しつきで出る。外すと `onToggle` に ID が渡る（今と同じ）。
- [ ] T014 [P] [US2] `admin-app/src/components/schedule/reservation-menu-dialog.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く）。期待する赤: 見出しが無い。T010 の後も、印のあるメニュー（名前に前置きなし）を設定に含めるので、T015 まで赤が残る（印のあるメニューが「メンズ」の見出しに入らない）。2 種類以上の設定と、使われていないメニューが付いた予約でダイアログを開く。見出しが出て、使われていないメニューが、その種類のグループの中に、チェックされた状態と注意の文つきで出る。外すと確認の段階へ進めて、もう一度選べない（今の振る舞いの固定）。確認で送る `serviceIds` が今と同じ列。

### Implementation for User Story 2

- [ ] T015 [US2] `admin-app/src/components/schedule/reservation-menu-dialog.tsx` の `ServiceChoice` の組み立てに `mensMenu: s.mensMenu` を足す（1 行）。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は、そのまま変えない。
- [ ] T016 [US2] T013・T014 が緑、`reservation-menu-dialog.test.tsx` の既存の試験が期待値を変えずに緑のままであることを確かめる。

**Checkpoint**: ダイアログの選択が緑。

---

## Phase 5: User Story 3 - 長い一覧でも、選択中の件数と上限の案内を見失わない (Priority: P1)

**Goal**: 内側の枠をやめ、要約・上限の案内・超過の警告・利用不可の案内を、固定の帯にする（[research.md](research.md) R3）。

**Independent Test**: 30 件ほどの店舗で、スクロールしても、選択中の件数と合計が見える（実機の測定は T030）。構造は試験で固定する。

### Tests for User Story 3

- [ ] T017 [US3] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。実装は T018）。期待する赤: 枠に `max-h-48` と `overflow-y-auto` が残っている、帯が無い。
  - 一覧の枠のクラスに `max-h-48`・`overflow-y-auto` が無い。
  - 何も選んでいない・案内も無いとき、帯が無い。1 件選ぶと、帯（`sticky`・`bottom-0`・`bg-background` のクラスを持つ要素）が、`fieldset` の中の一覧の枠の後ろにあり、その中に `{idPrefix}-summary` がある。
  - 上限の案内（`{idPrefix}-limit-hint`）、超過の警告（`{idPrefix}-over-limit`、`role="alert"`）、利用不可の案内（`{idPrefix}-unavailable`、`role="status"`）が、条件が真のとき、帯の中にある。`fieldset` の `aria-describedby` は今と同じ ID の並び。
  - 各チェックボックスが `scroll-mb-28` のクラスを持つ。
  - 要約の文言（「選択中 N件・施術 合計M分」）は変わらない。

### Implementation for User Story 3

- [ ] T018 [US3] `admin-app/src/components/schedule/service-picker.tsx` の一覧の枠から `max-h-48 overflow-y-auto` を外し、要約・上限の案内・超過の警告・利用不可の案内を、`<div className="sticky bottom-0 z-10 space-y-1 border-t bg-background py-1">` の帯に入れる（契約の 2「固定の帯」。条件が全部偽のときは帯を置かない）。チェックボックスに `scroll-mb-28` を足す。各 `<p>` の `id`・`role`・文言・条件は変えない。生の色を使わない（`test/design-tokens-parity.test.ts`）。
- [ ] T019 [US3] T017 が緑、`service-picker.test.tsx`・`reservation-create-panel.test.tsx`・`reservation-menu-dialog.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 構造が緑。配置の測定は T030（確認用環境、採用の後）。測定で退避の条件に当たったら、spec・plan を先に直して、この Phase に戻る。

---

## Phase 6: User Story 4 - 予約一覧のメニューの絞り込みで、店舗ごとに選ぶ (Priority: P2)

**Goal**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして、店舗名を選べないラベルにする。

**Independent Test**: 2 店舗のメニューがある設定で、絞り込みを開く。店舗名のラベルの下にその店舗のメニューが並ぶ。1 店舗だけなら、今と同じ。

### Tests for User Story 4

- [ ] T020 [US4] `admin-app/src/pages/reservations.test.tsx` に試験を足し、赤を確かめる。期待する赤: 店舗のラベルが無く、平らな一覧のまま。
  - 2 店舗（同じ名前のメニューが両方にある）: 絞り込みを開くと、「全メニュー」の後に、`settings.stores` の順で、店舗名のラベルと、その下にその店舗のメニューがサーバーの並びで出る。ラベルは `option` に数えられない（選べない）。同じ名前のメニューを、2 店舗から別々に選ぶと、それぞれのメニュー ID で絞り込まれる（`useReservations` などの呼び出しの引数、または URL の絞り込みの値）。
  - 1 店舗だけ（店舗スタッフ、または 1 店舗の構成）: ラベルが出ず、選択肢は今と同じ。
  - 今選んでいる無効のメニュー: その店舗のグループの中に「 (停止中)」つきで出る。選択肢の範囲（有効、または選択中の無効）は変わらない。
  - 設定に無い店舗のメニューがある: 最後に「不明な店舗」のグループで出て、失われない。
  - 店舗のラベルの文字が、ほかの選択肢と同じ `displayServiceName` を通らない（店舗名はそのまま）。

### Implementation for User Story 4

- [ ] T021 [US4] `admin-app/src/pages/reservations.tsx` の絞り込みを直す（契約の 4）。選択肢を `groupMenusByStore` に通し、店舗が 2 つ以上のとき `SelectGroup`・`SelectLabel`・`SelectItem`、1 つ以下のとき今と同じ平らな `SelectItem`。項目の文言、`value`、「全メニュー」の先頭の項目、`settings.services.length > 0` の条件は変えない。
- [ ] T022 [US4] T020 が緑、`reservations.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 絞り込みが緑。

---

## Phase 7: Polish & 公開の PR（公開）

- [ ] T023 CI と同じ確認を通す: `npm run admin:typecheck`、`npm run admin:test`、`npm run admin:build`、`npm run test:unit`（`test/design-tokens-parity.test.ts` を含む。管理画面の source の生の色・chromatic の utility・色に見える裸の文字列の走査が、許可リストを変えずに通ること）、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`、`git diff --check`。build の出力を commit しない。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。
- [ ] T024 [P] 範囲を確かめる（FR-013）: `git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/`（色の試験の許可リストを含む）が入っていないこと。入っていたら、理由を書く（理由がなければ戻す）。
- [ ] T025 `review-changes` を、`"mode": "range", "from": "origin/main", "to": "HEAD"`、`"reviewers": ["ocr", "codex", "ponytail"]` で実行する。指摘は 1 件ずつコードで確かめて直す（`code-review.md`）。
- [ ] T026 PR を開く（本文は `mattpocock-skills:pr`。spec 013 と、#127・#128 への依存、非公開側の作業が残ることを書く）。CodeRabbit が head をレビューしているかを確かめ、していなければ手で始める。マージの前に、`review-changes` をすべてのレビューで実行し、CI とボットのレビューを待って、指摘を 1 件ずつ確かめる。マージの方法は、過去の PR と同じものを `--match-head-commit` つきで指定する。
- [ ] T027 マージの前に、`/speckit-converge` で、計画に書いたのにまだ作っていない作業を確かめ、新しい実装の文脈を持たないセッションで `/speckit-verify-tasks`（対象は `specs/013-admin-menu-picker`）を実行する。指摘は 1 件ずつコードで確かめて直し、report をこの PR に含める。

---

## Phase 8: 非公開側の作業（公開 PR のマージの後。非公開リポジトリで行う）

**Purpose**: 採用 → 確認用環境での読むだけの確認 → 本番への昇格（憲法 I の作業の 1 単位）。この Phase のタスクは、公開 source の PR の範囲の外。それまで `[ ]` のまま、日付つきの注記に残りを書く。

- [ ] T028 非公開側への採用（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision。公開 main の固定の SHA を採用する PR）。手元では `node scripts/public-source.mjs verify <公開 source の checkout>` を流し、`quality` は流さない（トークンを渡さない。API の上限で止まったと PR に書く）。品質の設定のファイルに触れていないことを確かめる。マージの後、`deploy.yml` の分類（管理画面のため `gated`）を確かめる。
- [ ] T029 確認用環境（Cloudflare Access の後ろ）で、`quickstart.md` の 3 を、Claude in Chrome で、オーナーのログインのまま、読むだけで歩く（予約は作らない。Access のログイン画面が出たら、資格情報を入れずに止めて報告する）。作成パネル（今の予定表と新しい予定表）、メニュー変更のダイアログ（spec 011 の切り替えがオンの確認用環境だけ。変更を確定しない）、予約一覧の絞り込み（owner または system_admin）、コンソールのエラー。結果を日付つきでここに書く。
- [ ] T030 `quickstart.md` の 4 の配置の測定を、確認用環境で行い、結果を日付つきでここに書く。research.md R3 の退避の条件 a〜c に当たったら、昇格せずに止め、公開側で spec・plan を先に直す新しい PR へ戻る。
- [ ] T031 本番への昇格を、`docs/ENVIRONMENT.md` の「Deploy scope and production promotion」のコマンドブロックをそのままコピペして行い、返った run ID を最後まで見届ける（レシピを手で書き直さない）。本番の管理画面は、実際のお客様の情報が出るので開かず、画面も撮らない。昇格できない（Claude in Chrome を使えない、T029・T030 を歩けていない）ときは、止めて、残りの手順（昇格のコマンドを含む）を報告する。
- [ ] T032 [P] オーナーの実機の確認（iPhone 幅 343px 付近の作成パネル、iPad・Mac の作成パネルとダイアログ、VoiceOver でグループの名前が読まれること。`quickstart.md` の 5）。結果を日付つきでここに書く。確認していなければ「未確認」と書き、`[ ]` のまま。
- [ ] T033 [P] 非公開の `CLAUDE.md` の Active feature の段落を、必要なら書き換える（公開側の spec 013 の進み具合の正本は、公開側の `specs/013-admin-menu-picker/tasks.md`）。

---

## Dependencies & Execution Order

- Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5 → Phase 6 → Phase 7 → Phase 8。実装は Phase 3〜5 が同じ `service-picker.tsx` を触るので、この順で行う。Phase 6 は Phase 2 の後ならいつでもよい（別のファイル）。
- Phase 1: T001（載せ直し）が全部の前提。#127・#128 が入っていなければ、T001 で止まる。
- Phase 2 の中: T003・T004（赤）→ T005・T006 → T007。T003 と T004 は並べてよい。
- Phase 3 の中: T008・T009（赤）→ T010 → T011 → T012。
- 試験の書く順: Phase 3〜5 の試験（T008・T009・T013・T014・T017）は、どれも基点で赤くなる必要があるので、T010 の前にまとめて書いて、赤を確かめる。T008・T013・T017 は同じファイルなので、続けて書く。実装は Phase の順（T010 → T011、T015、T018）。
- Phase 4 の中: T015 → T016。
- Phase 5 の中: T018 → T019。
- Phase 6 の中: T020（赤）→ T021 → T022。
- Phase 7 の中: T023・T024 → T025 → T026 → T027（マージの前）。
- Phase 8: 公開の PR のマージの後。T028 → T029 → T030 → T031。T032・T033 は並べてよい。

## Parallel Example: Foundational

```bash
Task: "T003 service-pricing.test.ts に menuGroupOf などの試験"
Task: "T004 select.test.tsx に SelectLabel の試験"
```

## Implementation Strategy

1. T001 で基点を確かめる。#127・#128 が入っていなければ待つ（この文書だけを先に PR にしてよい）。
2. Phase 2（部品）→ 試験（T008・T009・T013・T014・T017）を先に書いて赤を確かめる → Phase 3（US1。ここで止めても、作成パネルの種類ごとの選択は成り立つ。帯と枠は今の `max-h-48` のまま）→ Phase 4（US2）→ Phase 5（US3。枠の変更と帯は、US1・US2 と一緒に入れる。US1 だけを入れると、種類ごとの見出しが 192px の枠の中で窮屈になるため、1 つの PR で出す）→ Phase 6（US4）。
3. Phase 7 で CI と同じ確認とレビューを通して、PR を出す。
4. Phase 8 は、公開のマージの後に、非公開側で行う。測定（T030）で退避の条件に当たったら、昇格せずに、公開側へ戻る。
