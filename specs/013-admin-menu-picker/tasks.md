# Tasks: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Input**: Design documents from `/specs/013-admin-menu-picker/`

**Prerequisites**: plan.md、spec.md、research.md、contracts/picker-component.md、quickstart.md

**依存（先に必要）**: 公開 source の PR #127（specs/011-reservation-menu-change の PR-B。`ServicePicker`、作成パネルとメニュー変更のダイアログ）と #128（specs/012-admin-menu-list。設定の応答の並びと、絞り込みの規則）が、公開 main に入っていること。この文書は、それより前に書いた（基点 `aa1428a`）。実装は T001 の載せ直しの後に始める。入っていなければ、T001 で止めて報告する。

**Tests**: 試験を先に書く（憲法 VI）。新しい振る舞いの試験は、基点（#127・#128 の後の main に載せ直した枝）で、正しい理由で赤くなるのを見てから、実装する。各試験の項に、期待する赤の理由を書く。今の振る舞いを固定する試験（選択の上限、注意の文、確定で送る ID、1 グループの DOM、無効のメニューの規則、`grouped` を渡さない・`menuChange` が偽のときの今の表示）は、変更の前後とも緑のまま通す。期待値は固定の値で書き、試験の中でコードと同じ計算をし直さない。メニューと店舗の名前は架空のものだけ。

**Organization**: 公開の PR 1 本（Phase 1〜7）と、非公開側の作業（Phase 8。オーナーの承認の後の、新しい表示を既定にする公開の PR（T035）を 1 本含む）に分ける。Phase 8 は、公開の PR のマージの後で、非公開のリポジトリで行う（公開 source の PR の範囲の外）。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 別のファイルを触り、終わっていない作業に依存しないので、同時に進められる
- **[Story]**: 対応するユーザーストーリー（US1〜US4）

## Path Conventions

- 管理画面: `admin-app/src/`。試験は同じフォルダの `*.test.ts(x)`。
- ルート: `test/`（`test/design-tokens-parity.test.ts`）。
- node と npm は、同じコマンドの中で先に `nvm use 24` を実行する。管理画面の 1 ファイルの試験: `cd admin-app && npx vitest run <ファイル>`。
- レビューは作業者のレビューの決まりのとおり（憲法 VI の MUST。commit や PR の前は `review-changes` を ocr・codex・ponytail で、マージの前はすべてのレビューで）。Phase 2 の Checkpoint の commit も同じ。

---

## Phase 1: Setup（公開）

- [ ] T001 この枝（`013-admin-menu-picker`）を、#127 と #128 が入った後の公開 main に載せ直す（`git fetch origin && git rebase origin/main`。先に両方がマージ済みかを `gh pr view 127 --json state`・`gh pr view 128 --json state` で確かめ、どちらかが入っていなければ、ここで止めて報告する）。載せ直した後、基点の SHA を記録し、次の引用が今のコードと合うことを確かめる。合わなければ、spec.md・plan.md・contracts/picker-component.md を先に直す。
  - `admin-app/src/components/schedule/service-picker.tsx` が存在し、`max-h-48 overflow-y-auto` の平らな一覧と、`ServiceChoice`（`inactive?`）を持つ。
  - `reservation-create-panel.tsx` の `storeServices` と、`reservation-menu-dialog.tsx` の `ServiceChoice` の組み立てが、`ServicePicker` に渡している。
  - `reservation-create-panel.tsx` が `useAuth()` を使い（`isPrivileged`）、`menuChange` を同じ分割代入で読めること（`providers/auth-context.ts` の `menuChange?`）。`pages/reservations.tsx` が `useAuth()` から `menuChange: menuChangeOn` を読んでいること。
  - `admin-app/src/pages/reservations.tsx` の絞り込みが、`service.active || service.id === serviceId` で選択肢を絞り、`SelectItem` を平らに並べている。
  - `admin-app/src/lib/service-pricing.ts` に `categoryOfName`・`bodyOfName`・`displayServiceName` がある。`components/ui/select.tsx` に `SelectGroup` があり、`SelectLabel` が無い。
- [ ] T002 載せ直した枝で、`npm run admin:test` と `npm run test:unit` を一度通し、もともと落ちる試験が無いことを記録する（以後の赤が、この変更で書いた試験か、この変更が壊したものだけになるように）。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。

---

## Phase 2: Foundational（グループ分けの部品と `SelectLabel`。US1・US2・US4 の前提）

**Purpose**: 3 つの選択が共有する部品（[contracts/picker-component.md](contracts/picker-component.md) の 1・5、[research.md](research.md) R1・R2・R5・R6・R7）。

**CRITICAL**: 画面の作業（Phase 3 以降）は、この段が終わってから始める。

### Tests

- [ ] T003 [P] `admin-app/src/lib/service-pricing.test.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` の試験を足し、赤を確かめる。期待する赤: 4 つの export が無い（`is not a function`）。
  - `menuGroupOf`（予約画面の規則から導いた場合。予約画面の試験にも同じ場合があるのは、メンズの印があり前置きが無い・前置きなし・最初の登場順の 3 つだけ。research.md R7）: 印があり名前に前置きが無い → `"メンズ"`、印があり別の種類の前置き（「脱毛｜…」）→ `"メンズ"`、「脱毛 ｜…」（区切りの前に空白）と「脱毛｜…」→ どちらも `"脱毛"`、前置きなし → `"その他"`、先頭が「｜」→ `"その他"`、区切りの前が空白だけ → `"その他"`、名前に「｜」が 2 つ → 最初の前だけが種類。
  - `nameWithoutCategory`: 種類あり → 後ろの前後の空白を除いた名前、種類なし → 全名、後ろが空（「脱毛｜」「脱毛｜  」）→ 全名、先頭が「｜」→ 全名、残りの「｜」は残る。
  - `groupMenus`: 最初の登場順（印のある項目が途中にあっても、その位置で「メンズ」が現れる）、グループの中は入力の順、入力を変更しない、空は空、全部が 1 グループなら長さ 1。
  - `groupMenusByStore`: 店舗は `stores` の順（入力のメニューの順に依らない）、店舗の中は入力の順、メニューの無い店舗は出ない、`stores` に無い店舗は最後の「不明な店舗」、空は空。
- [ ] T004 [P] `admin-app/src/components/ui/select.test.tsx`（新しいファイル。無ければ作る）に、`SelectLabel` の試験を足し、赤を確かめる。期待する赤: `SelectLabel` が export されていない。`Select` を開いて、`SelectGroup` の中の `SelectLabel` の文字が出ること、`role="group"` の名前になること、`role="option"` に数えられないこと（選べない）、`SelectItem` の見た目のクラスが変わらないこと。jsdom に無い `hasPointerCapture`・`releasePointerCapture`・`scrollIntoView` の代わりは、この試験のファイルの中で定義する（`external-block-create-dialog.test.tsx` と同じ）。共通の `admin-app/vitest.setup.ts` に足さない（`QUALITY_FILES` に入っており、公開 PR のマージで非公開の Sonar と Deploy が止まる。非公開の `AGENTS.md`、`scripts/public-source.mjs`）。ラベルが選べないことの保証は、本物の Radix を使うこの試験が受け持つ（T020 の素の `<select>` の mock は保証しない）。

### Implementation

- [ ] T005 `admin-app/src/lib/service-pricing.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` を足す（`categoryOfName`・`bodyOfName` の隣。契約の 1）。固定の文字列は `"メンズ"`・`"その他"`・`"不明な店舗"` だけ（research.md R9）。既存の export は変えない。
- [ ] T006 [P] `admin-app/src/components/ui/select.tsx` に `SelectLabel` を足して export する（契約の 5。追加の export だけ）。
- [ ] T007 T003・T004 が緑、既存の `service-pricing.test.ts` と `npm run admin:test` の影響する範囲が緑のままであることを確かめる。

**Checkpoint**: 部品が緑。`review-changes`（`"mode": "workspace"`、`"reviewers": ["ocr", "codex", "ponytail"]`）を通し、指摘を 1 件ずつコードで確かめて直してから、ここで 1 回 commit する。

---

## Phase 3: User Story 1 - 予約を手で入れる画面で、メニューを種類ごとに選ぶ (Priority: P1)

**Goal**: 作成パネルの選択が、種類ごとの見出しつきのグループになり、前置きを除いた名前になる。確定で送る内容は今と同じ。

**Independent Test**: 脱毛・メンズ・フェイシャル・ネイル・その他のメニューを持つ店舗で作成パネルを開く。見出しがサーバーの並びの最初の登場順に付き、項目は前置きを除いた名前と「(N分)」。選ぶと要約が今と同じに変わる。

### Tests for User Story 1

- [ ] T008 [P] [US1] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる。期待する赤: 見出しも `role="group"` も無い（平らな一覧）。以下の見出し・名前・まとまりの試験は、`grouped` を渡して描画する。`grouped` を渡さない（既定）試験は、基点でも緑（今の部品の固定）。
  - 3 種類（脱毛・フェイシャル・その他）の項目: 見出しが 3 つ（`{idPrefix}-group-0`〜`2`）、順は最初の登場順、各グループの中は入力の順、各項目は前置きを除いた名前と「(N分)」。各グループは `role="group"` で、名前が見出しの文字。
  - 印のある項目（名前に前置きなし）: 「メンズ」のグループに入る。前置きが別の種類の項目でも、印があれば「メンズ」。
  - 見出しの要素・役割は heading ではない（`getAllByRole("heading")` が 0 件）。
  - 1 グループだけ（前置きのない項目だけ、または全部が同じ種類）: 見出しも `role="group"` も出ず、項目の名前は全名（「脱毛｜… (60分)」）で、画面に出ない接頭辞も無い。項目の構造・名前・まとまりの無いことを固定する（今の振る舞いの固定。枠・帯・`scroll-mb` の変更は T017 で見る）。
  - 前置きを除くと空の名前（「脱毛｜」）: 全名のまま。
  - チェックボックスの名前（`getByRole("checkbox", { name })`）は、メンズ以外の前置きを除いた項目で「脱毛｜A (60分)」（今の全名と同じ）、印のある項目で「メンズ｜A (60分)」、「その他」のグループの項目で「名前 (N分)」。押すと `onToggle` に項目の ID が渡る。選択を変えても、グループの順と中の順は変わらない。
  - 同じ本体の名前: 印のある「A」、「脱毛｜A」、「フェイシャル｜A」を同じ一覧に置く。3 つのチェックボックスが、名前でそれぞれ 1 つに決まる（`getByRole` が重複で失敗しない）。見える文字は、見出しの下で「A (60分)」の 3 つ。見出しを出さない（1 グループ）ときは、名前は今と同じ全名。
  - `grouped` を渡さない（既定）: 2 種類以上・印のある項目を含む入力でも、見出し・`role="group"`・画面に出ない接頭辞が出ず、名前は全名で、一覧の枠に `max-h-48`・`overflow-y-auto` が残る（今の DOM の固定）。
  - 既存の試験（要約・上限の案内・超過の警告・利用不可の案内・`idPrefix`・使われていないメニュー）は、`grouped` を渡さずに、期待値を変えずに緑のまま。
- [ ] T009 [P] [US1] `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に試験を足し、赤を確かめる。期待する赤: 基点では見出しが無い（T010・T011 の後で緑になる。印が `Service` から部品に届くことと、`menuChange` の真偽での表示を固定する試験）。`useAuth` のモック（`@/test-utils/hook-mocks`）の `menuChange` が真: 印のあるメニュー（名前に前置きなし）を含む 2 種類以上の設定でパネルを開くと、「メンズ」と他の種類の見出しが出る。印のあるメニューを選んで確定すると、`createReservation` に渡る `serviceIds` が、今と同じ列（選んだ順）。店舗を切り替えると、新しい店舗のグループが出て、選択は今どおり捨てられる。`menuChange` が偽・未定義（本番）: 同じ設定でも、見出しも `role="group"` も出ず、`max-h-48` の平らな一覧（今と同じ。この部分は基点でも緑）。

### Implementation for User Story 1

- [ ] T010 [US1] `admin-app/src/components/schedule/service-picker.tsx` に、任意の `grouped`（既定は偽。偽のときは今の DOM・クラスのまま、新しい分岐は真のときだけ）と、`ServiceChoice` の任意の `mensMenu`、グループの描画を足す（契約の 2「出力の DOM」）。`grouped` が真で、`groupMenus` の結果が 2 つ以上のときだけ、`<div role="group" aria-labelledby>` と見出しの `<p id>`、項目の名前は `nameWithoutCategory`。1 つのときは今と同じ平らな DOM。見出しは heading にしない。使われていないメニューの注意の文と、無効化の規則は、変えない。
- [ ] T011 [US1] `admin-app/src/components/schedule/reservation-create-panel.tsx` で、既存の `useAuth()` の分割代入（547 行付近の `isPrivileged`）に `menuChange` を足し、`<ServicePicker … grouped={menuChange === true} />` を渡す。足すのはこの 1〜2 行だけ。`storeServices` は `settings?.services.filter(...)` の `Service`（`mensMenu: boolean` を必ず持つ。`admin-app/src/types/api.ts`）で、`services={storeServices}` のまま部品に渡るので、印は `ServiceChoice` の任意の `mensMenu` で部品に届く。T009 が T010・T011 の後で緑になることが、その確認。差分が上の 2 か所だけであること。
- [ ] T012 [US1] T008・T009 が緑、`reservation-create-panel.test.tsx`・`service-picker.test.tsx`・`schedule*.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 作成パネルの種類ごとの選択が緑。

---

## Phase 4: User Story 2 - 予約のメニュー変更でも、同じようにまとめて選ぶ (Priority: P1)

**Goal**: メニュー変更のダイアログの選択も、同じグループになり、使われていないメニューが、その種類のグループの中に注意の文つきで出る。

**Independent Test**: 使われていないメニューが付いた予約でダイアログを開く。そのメニューが、種類のグループの中に注意の文つきで、チェックされた状態で出て、外せる。

### Tests for User Story 2

- [ ] T013 [P] [US2] `admin-app/src/components/schedule/service-picker.test.tsx` に、使われていないメニューの位置の試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。T010 の後に書くと、見出しが既にあって赤にならない）。期待する赤: 見出しが無いので、グループの中という前提が成り立たない（`grouped` を渡して描画する）。2 種類以上の項目のうち、1 つが `inactive`: そのメニューの種類のグループの中（見出しの下）に、今と同じ注意の文つきで、`label` の中にある。グループの順は、`inactive` の有無で変わらない。使われていないメニューだけの種類のグループが、見出しつきで出る。外すと `onToggle` に ID が渡る（今と同じ）。
- [ ] T014 [P] [US2] `admin-app/src/components/schedule/reservation-menu-dialog.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く）。期待する赤: 見出しが無い。T010 の後も、ダイアログが `grouped` を渡すまでは見出しが出ないので、T015 まで赤が残る。T015 の後は、印のあるメニュー（名前に前置きなし）を設定に含めておくので、`mensMenu` の渡し忘れが「メンズ」の見出しに入らない赤になる。2 種類以上の設定と、使われていないメニューが付いた予約でダイアログを開く。見出しが出て（ダイアログは `grouped` を渡す）、使われていないメニューが、その種類のグループの中に、チェックされた状態と注意の文つきで出る。外すと確認の段階へ進めて、もう一度選べない（今の振る舞いの固定）。確認で送る `serviceIds` が今と同じ列。

### Implementation for User Story 2

- [ ] T015 [US2] `admin-app/src/components/schedule/reservation-menu-dialog.tsx` の `ServiceChoice` の組み立てに `mensMenu: s.mensMenu` を足し、`ServicePicker` に `grouped` を渡す（ダイアログの入口が `menuChange` の後ろなので常に）。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は、そのまま変えない。
- [ ] T016 [US2] T013・T014 が緑、`reservation-menu-dialog.test.tsx` の既存の試験が期待値を変えずに緑のままであることを確かめる。

**Checkpoint**: ダイアログの選択が緑。

---

## Phase 5: User Story 3 - 長い一覧でも、選択中の件数と上限の案内を見失わない (Priority: P1)

**Goal**: 内側の枠をやめ、要約・上限の案内・超過の警告・利用不可の案内を、固定の帯にする（[research.md](research.md) R3）。

**Independent Test**: 30 件ほどの店舗で、スクロールしても、選択中の件数と合計が見える（実機の測定は T030）。構造は試験で固定する。

### Tests for User Story 3

- [ ] T017 [US3] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。実装は T018）。期待する赤: 枠に `max-h-48` と `overflow-y-auto` が残っている、帯が無い。以下は `grouped` を渡して描画する。
  - `grouped` を渡さない（既定）: 枠に `max-h-48`・`overflow-y-auto` が残り、帯も `scroll-mb-28` も無く、要約と案内は `fieldset` の直下にある（今の DOM。基点でも緑）。
  - 一覧の枠のクラスに `max-h-48`・`overflow-y-auto` が無い。
  - 何も選んでいない・案内も無いとき、帯が無い。1 件選ぶと、帯（`sticky`・`bottom-0`・`bg-popover` のクラスを持つ要素。`bg-background` は持たない）が、`fieldset` の中の一覧の枠の後ろにあり、その中に `{idPrefix}-summary` がある。
  - 上限の案内（`{idPrefix}-limit-hint`）、超過の警告（`{idPrefix}-over-limit`、`role="alert"`）、利用不可の案内（`{idPrefix}-unavailable`、`role="status"`）が、条件が真のとき、帯の中にある。`fieldset` の `aria-describedby` は今と同じ ID の並び。
  - 各チェックボックスが `scroll-mb-28` のクラスを持つ。
  - 要約の文言（「選択中 N件・施術 合計M分」）は変わらない。

### Implementation for User Story 3

- [ ] T018 [US3] `admin-app/src/components/schedule/service-picker.tsx` の、`grouped` が真のときの一覧の枠から `max-h-48 overflow-y-auto` を外し（偽のときは今の枠のまま）、要約・上限の案内・超過の警告・利用不可の案内を、`<div className="sticky bottom-0 z-10 space-y-1 border-t bg-popover py-1">` の帯に入れる（契約の 2「固定の帯」。条件が全部偽のときは帯を置かない）。チェックボックスに `scroll-mb-28` を足す。各 `<p>` の `id`・`role`・文言・条件は変えない。生の色を使わない（`test/design-tokens-parity.test.ts`）。
- [ ] T019 [US3] T017 が緑、`service-picker.test.tsx`・`reservation-create-panel.test.tsx`・`reservation-menu-dialog.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 構造が緑。配置の測定は T030、WebKit の確認とオーナーの承認は T031（確認用環境、採用の後）。退避の条件に当たったら、spec・plan を先に直して、この Phase に戻る。

---

## Phase 6: User Story 4 - 予約一覧のメニューの絞り込みで、店舗ごとに選ぶ (Priority: P2)

**Goal**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして、店舗名を選べないラベルにする。

**Independent Test**: 2 店舗のメニューがある設定で、絞り込みを開く。店舗名のラベルの下にその店舗のメニューが並ぶ。1 店舗だけなら、今と同じ。

### Tests for User Story 4

- [ ] T020 [US4] `admin-app/src/pages/reservations.test.tsx` に試験を足し、赤を確かめる。期待する赤: 店舗のラベルが無く、平らな一覧のまま（`useAuth` のモックの `menuChange` が真のときの試験）。`menuChange` が偽・未定義: 2 店舗でもラベルが出ず、平らな一覧（今と同じ。この部分は基点でも緑）。
  - 2 店舗（同じ名前のメニューが両方にある）: 絞り込みを開くと、「全メニュー」の後に、`settings.stores` の順で、店舗名のラベルと、その下にその店舗のメニューがサーバーの並びで出る。ラベルは `option` に数えられない（選べない）。同じ名前のメニューを、2 店舗から別々に選ぶと、それぞれのメニュー ID で絞り込まれる（`useReservations` などの呼び出しの引数、または URL の絞り込みの値）。
  - 1 店舗だけ（店舗スタッフ、または 1 店舗の構成）: ラベルが出ず、選択肢は今と同じ。
  - 今選んでいる無効のメニュー: その店舗のグループの中に「 (停止中)」つきで出る。選択肢の範囲（有効、または選択中の無効）は変わらない。
  - 設定に無い店舗のメニューがある: 最後に「不明な店舗」のグループで出て、失われない。
  - 店舗のラベルの文字が、ほかの選択肢と同じ `displayServiceName` を通らない（店舗名はそのまま）。
  - 試験の素の `<select>` の mock（`vi.mock("@/components/ui/select", …)`。`Select`・`SelectTrigger`・`SelectValue`・`SelectContent`・`SelectItem` だけを定義）に、`SelectGroup` と `SelectLabel` を足す（例: `SelectGroup` を `label` つきの `<optgroup>` にし、`SelectLabel` をその `label` に使う）。足さないと、T021 の後、2 店舗の描画が `SelectGroup`・`SelectLabel` を読んで、vitest の「No "SelectLabel" export is defined on the mock」で落ちる（T020 の赤とは別の失敗）。mock の `<optgroup>` の `label` は `option` に数えられないが、これは mock の作りを確かめるだけで、製品の保証ではない。ラベルが選べないことの保証は、本物の Radix を使う T004 に任せる。

### Implementation for User Story 4

- [ ] T021 [US4] `admin-app/src/pages/reservations.tsx` の絞り込みを直す（契約の 4）。選択肢を `groupMenusByStore` に通し、ページが既に読む `menuChange`（`menuChangeOn`）が真で、かつ店舗が 2 つ以上のとき `SelectGroup`・`SelectLabel`・`SelectItem`、それ以外は今と同じ平らな `SelectItem`。項目の文言、`value`、「全メニュー」の先頭の項目、`settings.services.length > 0` の条件は変えない。
- [ ] T022 [US4] T020 が緑、`reservations.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 絞り込みが緑。

---

## Phase 7: Polish & 公開の PR（公開）

- [ ] T023 CI と同じ確認を通す: `npm run admin:typecheck`、`npm run admin:test`、`npm run admin:build`、`npm run test:unit`（`test/design-tokens-parity.test.ts` を含む。管理画面の source の生の色・chromatic の utility・色に見える裸の文字列の走査が、許可リストを変えずに通ること）、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`、`git diff --check`。build の出力を commit しない。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。
- [ ] T024 [P] 範囲を確かめる（FR-013）: `git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/`（色の試験の許可リストを含む）が入っていないこと。入っていたら、理由を書く（理由がなければ戻す）。あわせて、`QUALITY_FILES` と `TOOLCHAIN_QUALITY_FILES`（非公開の `scripts/public-source.mjs`。`admin-app/vitest.setup.ts`、`vitest.config.ts`、`knip.jsonc`、`tsconfig` 類、`.gitignore`、CI と Sonar の workflow、`.npmrc` など）が差分に無いこと（あれば、公開 PR のマージで非公開の Sonar と Deploy が止まる。非公開の `AGENTS.md`）。
- [ ] T025 `review-changes` を、`"mode": "range", "from": "origin/main", "to": "HEAD"`、`"reviewers": ["ocr", "codex", "ponytail"]` で実行する。指摘は 1 件ずつコードで確かめて直す（`code-review.md`）。
- [ ] T026 PR を開く（本文は `mattpocock-skills:pr`。公開 source の specs/013-admin-menu-picker と、#127・#128 への依存、非公開側の作業が残ることを書く）。CodeRabbit が head をレビューしているかを確かめ、していなければ手で始める。マージの前に、`review-changes` をすべてのレビューで実行し、CI とボットのレビューを待って、指摘を 1 件ずつ確かめる。マージの方法は、過去の PR と同じものを `--match-head-commit` つきで指定する。
- [ ] T027 マージの前に、`/speckit-converge` で、計画に書いたのにまだ作っていない作業を確かめ、新しい実装の文脈を持たないセッションで `/speckit-verify-tasks`（対象は `specs/013-admin-menu-picker`）を実行する。指摘は 1 件ずつコードで確かめて直し、report をこの PR に含める。

---

## Phase 8: 非公開側の作業（公開 PR のマージの後。非公開リポジトリで行う）

**Purpose**: 採用 → 確認用環境での読むだけの確認 → 採用の本番への昇格（新しい表示は `grouped` と `menuChange` の後ろなので、本番の表示は変わらない）→ オーナーの承認（本番の画面が変わる共有部品の変更。憲法 VIII）→ 新しい表示を既定にする公開の PR（T035）と、その採用・昇格（T036。憲法 I の作業の 1 単位）。この Phase のタスクは、公開 source の PR の範囲の外。それまで `[ ]` のまま、日付つきの注記に残りを書く。

- [ ] T028 非公開側への採用（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision。公開 main の固定の SHA を採用する PR。非公開の作業なので、公開 source の specs/012-admin-menu-list の T030・T031 と同じ手順で行う）。
  - この採用は、新しい表示を `grouped`（既定は偽）と `menuChange`（staging と local でだけ真）の後ろに置くので、本番の画面を変えない。T032 で、ほかの作業と同じ通常の昇格に乗せてよい（承認を待たない）。
  - 前提: 公開の #127・#128 が先に採用・昇格されていること。013 の固定の SHA に、未採用の #127・#128 のサーバーの変更（#127 のサーバー側など）が含まれるなら、その採用と昇格の範囲（T029・T032 の確かめ）も 013 の作業に入る。含まれるかを、固定の SHA の差分で確かめて、PR に書く。
  - 新しい公開ファイル `admin-app/src/components/ui/select.test.tsx` は、`admin-app/src/` の共有ファイルなので、`.public-source.json` の `lock.files` に足す（足さないと `Unowned runtime, test, helper, dependency or instance source` で止まる。`scripts/public-source.mjs`）。importer は新しいファイルを stage しないので、`git add` する（手元の `verify` は未追跡のままでも通り、CI だけが落ちる。`docs/PUBLIC_SOURCE_OPERATIONS.md`）。lock の手作業の編集は、手順書の再生成の手順で行う。
  - 手元で、`node scripts/public-source.mjs verify <公開 source の checkout>` と、CI と同じ一式（非公開の `.github/workflows/ci.yml` のとおり。`npm ci --ignore-scripts`（ルートと `--prefix admin-app`）、`npm run cf:types`、`typecheck`、`knip`、`test:unit`、`test:worker`、`test:uptime-monitor`、`test:ops`、`audit:root`・`audit:admin` の 2 つの監査、`admin:build`、`coverage:admin`）を流す（憲法 VI の MUST）。`quality` は、トークンを渡さずに流し、API の上限で止まったら、止まったと PR に書く（非公開の `AGENTS.md`）。証拠は、Sonar の workflow の「Verify pinned public source and quality」にする。品質の設定のファイルに触れていないことを確かめる。
  - 取り込んだコードへのボットの指摘（Sourcery、cubic、Greptile など）は、この repo では直接直さない。誤りは理由をスレッドに返信して解決にする。壊れる・危ない（バグ、セキュリティ、データ）妥当なものは、公開側で直して取り込み直すまで、マージせず、スレッドも解決しない。軽いものは、公開側の次の PR で直すことを返信して解決にし、作業の記録に残す。
  - CI とボットのレビューを待ち、`review-changes` をすべてのレビューで通してから、マージする（憲法 VI の MUST）。マージの後、`deploy.yml` の分類（管理画面のため `gated`）と、staging に出たことを、配備の run で確かめる。
- [ ] T029 確認用環境（Cloudflare Access の後ろ）で、`quickstart.md` の 3 を、Claude in Chrome で、オーナーのログインのまま、読むだけで歩く（予約は作らない。Access のログイン画面が出たら、資格情報を入れずに止めて報告する）。T031 でオーナーに見せる画面写し（作成パネル、予約一覧の絞り込み）も、ここで撮る。画面写しはオーナーに見せるだけにし、どちらのリポジトリにも commit しない（予約一覧の絞り込みの画面写しには店舗名のラベルが写り、公開 source に店舗固有の値を入れない憲法 III の MUST に当たるため）。作成パネル（今の予定表と新しい予定表）、メニュー変更のダイアログ（公開 source の specs/011-reservation-menu-change の切り替えがオンの確認用環境だけ。変更を確定しない）、予約一覧の絞り込み（owner または system_admin）、コンソールのエラー。結果を日付つきでここに書く（店舗名・メニュー名・staging の URL は書かない。T034 と同じ）。
- [ ] T030 `quickstart.md` の 4 の配置の測定を、確認用環境（Chrome）で行い、結果を日付つきでここに書く。Chrome のウィンドウは約 500px より狭くできない（公開 source の specs/012-admin-menu-list の T032 の記録）ので、ウィンドウの幅では測らず、`javascript_tool` で Sheet とダイアログの内容の幅を 343px に絞り（media query は効かないので、その旨を記録する）、高さ 670px に対する画面数は、要素の高さ（`scrollHeight`）から計算する。項目の複製（30 件・130 件）も `javascript_tool` の `cloneNode` で行い、保存しない。手元の build を chrome-devtools の `emulate`・`resize_page`（375×667 など）で開けるなら、それも記録する。ウィンドウの大きさを変えたときだけ、変える前の `window.outerWidth/outerHeight` を控えて、メモリの手順で戻す。research.md R3 の退避の条件 a〜d に当たったら、新しい表示を既定にする PR（T035）を出さず、公開側で spec・plan を先に直す PR を出して採用する（新しい表示は `grouped` と `menuChange` の後ろで、本番は今の表示のままなので、急がなくてよい）。条件 e は Chrome では測れないので、T031 で決める。ダーク表示と透明度を下げる設定の帯の見え方は、`bg-popover` が Sheet・ダイアログの面と同じ token であること（R3）で足りるとして、T031 のオーナーの実機の確認に回す。
- [ ] T031 オーナーの承認と実機の確認（1 回の機会にまとめる）。新しい表示を既定にする PR（T035）の前に行う。確認用環境の作成パネルと予約一覧の絞り込みの画面写し（T029・T030 で撮ったもの。オーナーに見せるだけで、本番の画面は撮らない）をオーナーに見せ、(1) 本番の作成パネルと予約一覧の見た目が変わること（グループ・見出し・内側の枠の撤去・固定の帯）を本番に出してよいか、(2) iPhone（幅 343px 付近）の作成パネル、iPad・Mac（Safari）の作成パネルとダイアログで、固定の帯、フォーカスが帯に隠れないこと、ダイアログの慣性スクロールとちらつき、VoiceOver がグループの名前と「メンズ｜…」を読むこと、ダーク表示と透明度を下げる設定での帯の見え方（`quickstart.md` の 5。research.md R3 の条件 e）を、1 回で聞く。答えを日付つきでここと spec.md の Clarifications（「本番の画面が変わる…」）に書く。承認が無ければ T035・T036 を行わず、本番は今の表示のまま（公開 source の specs/011-reservation-menu-change の本番での有効化の変更が先に来ると、その時点で作成パネルと絞り込みも本番で新しい表示になるので、その変更は、この承認を得てから出す）。実機の確認ができていなければ、「未確認」と書き、WebKit で確かめないまま本番を新しい表示にする危険（条件 e）を受け入れる旨を、オーナーの答えとして記録してから、T035 に進む。
- [ ] T032 採用（T028）の本番への昇格を、`docs/ENVIRONMENT.md` の「Deploy scope and production promotion」のコマンドブロックをそのままコピペして行い、返った run ID を最後まで見届ける（レシピを手で書き直さない）。新しい表示は `grouped` と `menuChange` の後ろで、本番の表示は変わらないので、T031 の承認は要らない。前提は、T029・T030 を歩けていること。本番の管理画面は、実際のお客様の情報が出るので開かず、画面も撮らない。昇格できない（Claude in Chrome を使えない、T029 を歩けていない）ときは、止めて、残りの手順（昇格のコマンドを含む）を報告する。
- [ ] T033 [P] 非公開の `CLAUDE.md` の Active feature の段落を、必要なら書き換える（公開側の進み具合の正本は、公開側の `specs/013-admin-menu-picker/tasks.md`）。公開 source の specs/013-admin-menu-picker は、非公開の specs/013-actions-external-monitor と番号が重なるので、repo 名とディレクトリ名で呼ぶ（008 の段落と同じ形）。あわせて、新しい表示は確認用環境と手元だけで本番は今の表示のままであること、公開 source の specs/011-reservation-menu-change を本番で有効にする変更は、013 のオーナーの承認の後に出すことを書く。

- [ ] T035 [公開] オーナーの承認（T031）が出た後に、新しい表示を既定にする公開の PR を 1 本出す。`ServicePicker` の `grouped` と、作成パネル・予約一覧の `menuChange` の判定を外し、新しい表示だけにする（今の表示の分岐と、使わなくなる `grouped` の prop を消す。作成パネルの `menuChange` の読み取りも外す）。試験を先に書き、`menuChange` が偽でも新しい表示になることが基点で赤くなるのを見てから実装する。T008・T009・T017・T020 の「`grouped` を渡さない・`menuChange` が偽のときの今の表示」の試験は、新しい既定に合わせて直し、期待値を変えた理由を PR の本文に書く。T023〜T027 と同じ確認とレビュー（`review-changes`、CodeRabbit、`/speckit-verify-tasks`）を通す。承認が出なければ、この作業は行わない。
- [ ] T036 T035 の採用と本番への昇格（非公開側）。T028（採用）・T029（確認用環境の歩き）・T032（昇格）と同じ手順で行う。管理画面を変える昇格なので、確認用環境の作成パネルと予約一覧の絞り込みを Claude in Chrome で歩いてから、`docs/ENVIRONMENT.md` のコマンドブロックをそのままコピペして昇格し、run ID を見届ける。本番の管理画面は開かず、画面も撮らない。昇格できないときは、止めて、残りの手順を報告する。
- [ ] T034 T029〜T032（承認が出たときは T035・T036 も）の結果（日付、どの手順、何を見たか、オーナーの答え、昇格の run ID）を、公開 source に文書だけの PR で書く（`specs/` は非公開側に採用されないので、非公開側では書けない。公開 source の specs/012-admin-menu-list の T035 と同じ。文書だけの変更なので、非公開側の採用は要らない）。店舗名・メニュー名・staging の URL・画面写し・非公開の run の URL は書かない（公開 source に店舗固有の値を入れない憲法 III の MUST）。結果は一般的な語で書く（例: 2 店舗のラベルが出た、帯が残った）。`[ ]` のまま残す確認（実機、VoiceOver）は、日付つきで「未確認」か結果を書く。マージは、公開側の CI と GitHub の CodeRabbit のチェックを待つ。最後（T036 の後。承認が出なければ T032 の後）に行う。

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
- Phase 8: 公開の PR のマージの後。T028 → T029 → T030 → T032（採用の昇格。本番の表示は変わらない）。T031（承認と実機の確認）は、T029・T030 の画面写しの後で、T032 と並べてよい。T031 の承認が出たら T035（公開の PR）→ T036（採用と昇格）。T031 の承認が無ければ、T035・T036 は行わず、本番は今の表示のまま。T034（結果の記録）は最後。T033 は並べてよい。

## Parallel Example: Foundational

```bash
Task: "T003 service-pricing.test.ts に menuGroupOf などの試験"
Task: "T004 select.test.tsx に SelectLabel の試験"
```

## Implementation Strategy

1. T001 で基点を確かめる。#127・#128 が入っていなければ待つ（この文書だけを先に PR にしてよい）。
2. Phase 2（部品）→ 試験（T008・T009・T013・T014・T017）を先に書いて赤を確かめる → Phase 3（US1。ここで止めても、作成パネルの種類ごとの選択は成り立つ。帯と枠は今の `max-h-48` のまま）→ Phase 4（US2）→ Phase 5（US3。枠の変更と帯は、US1・US2 と一緒に入れる。US1 だけを入れると、種類ごとの見出しが 192px の枠の中で窮屈になるため、1 つの PR で出す）→ Phase 6（US4）。
3. Phase 7 で CI と同じ確認とレビューを通して、PR を出す。
4. Phase 8 は、公開のマージの後に、非公開側で行う。測定（T030）かオーナーの実機の確認（T031）で退避の条件に当たったら、T035 を出さずに、公開側へ戻る（spec・plan を先に直す PR）。本番は今の表示のままなので、急がなくてよい。
