# Tasks: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Input**: Design documents from `/specs/013-admin-menu-picker/`

**Prerequisites**: plan.md、spec.md、research.md、contracts/picker-component.md、quickstart.md

**依存（先に必要）**: 公開 source の specs/011-reservation-menu-change（PR-B は公開 #127。`ServicePicker`、作成パネルとメニュー変更のダイアログ）と、公開 source の specs/012-admin-menu-list（公開 #128。設定の応答の並びと、絞り込みの規則）が、公開 main に入っていること。この文書は、それより前に書き、公開 main の `f946b90`（2026-12-07）に載せ直した。公開 #128 はマージ済み。実装は T001 の載せ直しの後に始める。入っていなければ、T001 で止めて報告する。この spec（公開 source の specs/013-admin-menu-picker）は、非公開の specs/013-actions-external-monitor と番号が重なるので、ほかの spec・PR は、リポジトリ名とディレクトリ名（公開の PR は「公開 #127」）で書く。

**Tests**: 試験を先に書く（憲法 VI）。新しい振る舞いの試験は、基点（公開 #127・公開 #128 の後の main に載せ直した枝）で、正しい理由で赤くなるのを見てから、実装する。各試験の項に、期待する赤の理由を書く。今の振る舞いを固定する試験（選択の上限、注意の文、確定で送る ID、1 グループの DOM、無効のメニューの規則）は、変更の前後とも緑のまま通す。期待値は固定の値で書き、試験の中でコードと同じ計算をし直さない。メニューと店舗の名前は架空のものだけ。

**Organization**: 公開の PR 1 本（Phase 1〜7）と、非公開側の作業（Phase 8）に分ける。Phase 8 は、公開の PR のマージの後で、非公開のリポジトリで行う（公開 source の PR の範囲の外）。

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

- [ ] T001 この枝（`013-admin-menu-picker`）を、公開 #127 と公開 #128 が入った後の公開 main に載せ直す（`git fetch origin && git rebase origin/main`。先に両方がマージ済みかを `gh pr view 127 --json state`・`gh pr view 128 --json state` で確かめ、どちらかが入っていなければ、ここで止めて報告する）。載せ直した後、基点の SHA を記録し、次の引用が今のコードと合うことを確かめる。合わなければ、spec.md・plan.md・contracts/picker-component.md を先に直す。
  - `admin-app/src/components/schedule/service-picker.tsx` が存在し、`max-h-48 overflow-y-auto` の平らな一覧と、`ServiceChoice`（`inactive?`）を持つ。
  - `reservation-create-panel.tsx` の `storeServices` と、`reservation-menu-dialog.tsx` の `ServiceChoice` の組み立てが、`ServicePicker` に渡している。
  - `reservation-create-panel.tsx` が、`Service`（`mensMenu` を必ず持つ。`admin-app/src/types/api.ts`）の配列（`storeServices`）を、そのまま `services` に渡していること。`pages/reservations.tsx` が、絞り込みの選択肢を `settings.services` から作っていること。
  - `admin-app/src/pages/reservations.tsx` の絞り込みが、`service.active || service.id === serviceId` で選択肢を絞り、`SelectItem` を平らに並べている。
  - `admin-app/src/lib/service-pricing.ts` に `categoryOfName`・`bodyOfName`・`displayServiceName` がある。`components/ui/select.tsx` に `SelectGroup` があり、`SelectLabel` が無い。
  - 既存の試験（`service-picker.test.tsx`・`reservation-create-panel.test.tsx`・`reservation-menu-dialog.test.tsx`・`admin-app/src/pages/schedule.test.tsx`。最後は本物の `ReservationCreatePanel` を描画する）のメニュー名に「｜」が無く、どの service の fixture も `mensMenu: true` を、印の無い service と混ぜて持たないこと（作成パネルは `Service.mensMenu` をそのまま渡すので、混ざると 2 グループになる。公開 #127 の head は動くので、載せ直した後に確かめる）、1 グループになること（2026-12-07 に公開 #127 の枝で確かめた。載せ直した後にも確かめる。あれば、期待値が変わる理由を PR の本文に書く）。
- [ ] T002 載せ直した枝で、`npm run admin:test` と `npm run test:unit` を一度通し、もともと落ちる試験が無いことを記録する（以後の赤が、この変更で書いた試験か、この変更が壊したものだけになるように）。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。

---

## Phase 2: Foundational（グループ分けの部品と `SelectLabel`。US1・US2・US4 の前提）

**Purpose**: 3 つの選択が共有する部品（[contracts/picker-component.md](contracts/picker-component.md) の 1・5、[research.md](research.md) R1・R2・R5・R6・R7）。

**CRITICAL**: 画面の作業（Phase 3 以降）は、この段が終わってから始める。

### Tests

- [ ] T003 [P] `admin-app/src/lib/service-pricing.test.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` の試験を足し、赤を確かめる。期待する赤: 4 つの export が無い（`is not a function`）。
  - `menuGroupOf`（予約画面の規則から導いた場合。予約画面の試験にも同じ場合があるのは、メンズの印があり前置きが無い・前置きなし・最初の登場順の 3 つだけ。research.md R7）: 印があり名前に前置きが無い → `"メンズ"`、印があり別の種類の前置き（「脱毛｜…」）→ `"メンズ"`、「脱毛 ｜…」（区切りの前に空白）と「脱毛｜…」→ どちらも `"脱毛"`、前置きなし → `"その他"`、先頭が「｜」→ `"その他"`、区切りの前が空白だけ → `"その他"`、名前に「｜」が 2 つ → 最初の前だけが種類、「その他｜X」→ `"その他"`（種類名がたまたま「その他」で、前置きの無い名前と同じグループ）。
  - `nameWithoutCategory`: 種類あり → 後ろの前後の空白を除いた名前、種類なし → 全名、後ろが空（「脱毛｜」「脱毛｜  」）→ 全名、先頭が「｜」→ 全名、残りの「｜」は残る。
  - `groupMenus`: 最初の登場順（印のある項目が途中にあっても、その位置で「メンズ」が現れる）、グループの中は入力の順、入力を変更しない、空は空、全部が 1 グループなら長さ 1。
  - `groupMenusByStore`: 店舗は `services` での最初の登場順（`stores` の順と違う入力でも登場順になる。店舗名は `stores` から引く）、店舗の中は入力の順、メニューの無い店舗は出ない、`stores` に無い店舗のメニューが 1 件でもあれば `null`、空は空。
- [ ] T004 [P] `admin-app/src/components/ui/select.test.tsx`（新しいファイル。無ければ作る）に、`SelectLabel` の試験を足し、赤を確かめる。期待する赤: `SelectLabel` が export されていない。`Select` を開いて、`SelectGroup` の中の `SelectLabel` の文字が出ること、`role="group"` の名前になること、`role="option"` に数えられないこと（選べない）、`SelectItem` の見た目のクラスが変わらないこと。ラベルが選ばれないこと: ラベルの前後に `SelectItem` を置き、フォーカスが最初の `option` にある状態で ArrowDown を押すと、ラベルを飛ばして次の `option` に移ること。先頭の文字の入力（typeahead）で、ラベルの先頭の文字（どの `option` の先頭とも違う文字にする）を入力してもフォーカスがラベルに移らず、同じ先頭文字の `option` がある文字では、その `option` に移ること（`data-highlighted` で確かめる）。jsdom に無い `hasPointerCapture`・`releasePointerCapture`・`scrollIntoView` の代わりは、この試験のファイルの中で定義する（`external-block-create-dialog.test.tsx` と同じ）。共通の `admin-app/vitest.setup.ts` に足さない（`QUALITY_FILES` に入っており、公開 PR のマージで非公開の Sonar と Deploy が止まる。非公開の `AGENTS.md`、`scripts/public-source.mjs`）。ラベルが選べないことの保証は、本物の Radix を使うこの試験が受け持つ（T020 の素の `<select>` の mock は保証しない）。

### Implementation

- [ ] T005 `admin-app/src/lib/service-pricing.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` を足す（`categoryOfName`・`bodyOfName` の隣。契約の 1）。固定の文字列は `"メンズ"`・`"その他"` だけ（research.md R9）。既存の export は変えない。`menuGroupOf` に、予約画面の `serviceCategory`（`public/app.js`。メンズの印を先に見る）と同じ規則で、変えるときは両方を直すことを書く 1 行のコメントを足す（既存の `categoryOfName` のコメントは、`comboCategoryOf` との同期だけを書いており、メンズの印の規則を名指さないため）。
- [ ] T006 [P] `admin-app/src/components/ui/select.tsx` に `SelectLabel` を足して export する（契約の 5。追加の export だけ）。
- [ ] T007 T003・T004 が緑、既存の `service-pricing.test.ts` と `npm run admin:test` の影響する範囲が緑のままであることを確かめる。

**Checkpoint**: 部品が緑。`review-changes`（`"mode": "workspace"`、`"reviewers": ["ocr", "codex", "ponytail"]`）を通し、指摘を 1 件ずつコードで確かめて直してから、ここで 1 回 commit する。

---

## Phase 3: User Story 1 - 予約を手で入れる画面で、メニューを種類ごとに選ぶ (Priority: P1)

**Goal**: 作成パネルの選択が、種類ごとの見出しつきのグループになり、前置きを除いた名前になる。確定で送る内容は今と同じ。

**Independent Test**: 脱毛・メンズ・フェイシャル・ネイル・その他のメニューを持つ店舗で作成パネルを開く。見出しがサーバーの並びの最初の登場順に付き、項目は前置きを除いた名前と「(N分)」。選ぶと要約が今と同じに変わる。

### Tests for User Story 1

- [ ] T008 [US1] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる。期待する赤: 見出しも `role="group"` も無い（平らな一覧）。今の部品の固定（1 グループの構造と名前、要約・上限の案内・超過の警告・利用不可の案内・`idPrefix`・使われていないメニュー）は、基点でも緑。
  - 3 種類（脱毛・フェイシャル・その他）の項目: 見出しが 3 つ（`{idPrefix}-group-0`〜`2`）、順は最初の登場順、各グループの中は入力の順、各項目は前置きを除いた名前と「(N分)」。各グループは `role="group"` で、名前が見出しの文字（`within(frame).queryAllByRole("group")` の長さが 3）。
  - 印のある項目（名前に前置きなし）: 「メンズ」のグループに入る。前置きが別の種類の項目でも、印があれば「メンズ」。
  - 見出しの要素・役割は heading ではない（`queryAllByRole("heading")` の長さが 0。`getAllByRole` は 0 件で例外を投げるので使わない）。
  - 各見出しの `<p>`（`{idPrefix}-group-{n}` の要素）が、`text-muted-foreground` と `text-xs` のクラスを持つ（憲法 VIII の 4.5:1 の根拠の組。今ある token の組なので、新しいコントラストの試験は足さない）。
  - 1 グループだけ（前置きのない項目だけ、または全部が同じ種類）: 見出しも種類ごとの `role="group"` も出ず（`<fieldset>` の暗黙の group の役割は `getByRole("group", { name: "メニュー（複数選択可）" })` で今も見つかるので、一覧の枠（`frame`）の中だけを数える: `within(frame).queryAllByRole("group")` の長さが 0。3 グループなら 3）、項目の名前は全名（「脱毛｜… (60分)」）で、画面に出ない接頭辞も無い。項目の構造・名前・まとまりの無いことを固定する（今の振る舞いの固定。枠・帯・`scroll-mb` の変更は T017 で見る）。
  - 前置きを除くと空の名前（「脱毛｜」）: 全名のまま。
  - チェックボックスの名前（`getByRole("checkbox", { name })`）は、メンズ以外の前置きを除いた項目で「脱毛｜A (60分)」（今の全名と同じ）、印のある項目で「メンズ｜A (60分)」、「その他」のグループの項目で「名前 (N分)」。押すと `onToggle` に項目の ID が渡る。選択を変えても、グループの順と中の順は変わらない。
  - 同じ本体の名前: 印のある「A」、「脱毛｜A」、「フェイシャル｜A」を同じ一覧に置く。3 つのチェックボックスが、名前でそれぞれ 1 つに決まる（`getByRole` が重複で失敗しない）。見える文字は、見出しの下で「A (60分)」の 3 つ。見出しを出さない（1 グループ）ときは、名前は今と同じ全名。
  - 同じグループの中の衝突: 印のある「A」と印の無い「メンズ｜A」を、ほかの種類のグループもある同じ一覧に置く。2 つのチェックボックスが、名前でそれぞれ 1 つに決まる（全名の「A (60分)」と「メンズ｜A (60分)」。画面に出ない接頭辞は付かない）。「脱毛｜A」と「脱毛 ｜A」も同じ（「脱毛｜A (60分)」と「脱毛 ｜A (60分)」が、それぞれ 1 つに決まる）。衝突の無い項目は、前置きを除いた名前と接頭辞のまま。
  - 名前が「その他｜X」のメニューと、前置きの無い「X」: 同じ「その他」のグループに入り、見える名前も読み上げの名前も全名（「その他｜X (N分)」「X (N分)」）で、画面に出ない接頭辞が無く、名前で区別できる。
  - 既存の試験（要約・上限の案内・超過の警告・利用不可の案内・`idPrefix`・使われていないメニュー）は、期待値を変えずに緑のまま（メニュー名に「｜」が無く、1 グループになるため）。
- [ ] T009 [P] [US1] `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に試験を足し、赤を確かめる。作成パネルの source は変えないので、この試験は T010 の後で緑になる（印が `Service` から部品に届くことの固定）。期待する赤: 基点では見出しが無い。印のあるメニュー（名前に前置きなし）を含む 2 種類以上の設定でパネルを開くと、「メンズ」と他の種類の見出しが出る。印のあるメニューを選んで確定すると、`createReservation` に渡る `serviceIds` が、今と同じ列（選んだ順）。店舗を切り替えると、新しい店舗のグループが出て、選択は今どおり捨てられる。

### Implementation for User Story 1

- [ ] T010 [US1] `admin-app/src/components/schedule/service-picker.tsx` に、`ServiceChoice` の任意の `mensMenu` と、グループの描画を足す（契約の 2「出力の DOM」。新しい prop は足さない）。`groupMenus` の結果で、次の 2 通りに分ける。
  - グループが 1 つのとき: 包みも見出しも無い、今と同じ平らな DOM。名前は全名。
  - グループが 2 つ以上のとき: 「その他」を含むすべてのグループに、`<div role="group" aria-labelledby>` と見出しの `<p id>`（クラスは契約のとおり。heading にしない。T008 は、その他を含む 3 つの見出しを期待する）。「その他」のグループの項目は、前置きを除かず全名で、画面に出ない接頭辞も付けない。それ以外のグループの項目は、見える名前を `nameWithoutCategory` にし、前置きを除いた項目と `mensMenu` の項目には、画面に出ない `<span className="sr-only">{グループ名}｜</span>` を名前の先頭に置く（契約の 2）。ただし、同じグループの中で `nameWithoutCategory` の結果が同じになる項目が 2 つ以上あるときは、その項目をどれも全名で出し、接頭辞を付けない。
  - 使われていないメニューの注意の文と、無効化の規則は、変えない。
- [ ] T011 [US1] 作成パネルの source を変えないことを確かめる。`reservation-create-panel.tsx` は `Service`（`mensMenu: boolean` を必ず持つ。`admin-app/src/types/api.ts`）の `storeServices` をそのまま `services` に渡しているので、印は `ServiceChoice` の任意の `mensMenu` で部品に届く。型が通らないときだけ、`mensMenu` を渡す 1 行を足す。T009 が T010 の後で緑になることが、その確認。差分に `reservation-create-panel.tsx` が入らない（入るなら 1 行だけ）こと。
- [ ] T012 [US1] T008・T009 が緑、`reservation-create-panel.test.tsx`・`service-picker.test.tsx`・`schedule*.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 作成パネルの種類ごとの選択が緑。

---

## Phase 4: User Story 2 - 予約のメニュー変更でも、同じようにまとめて選ぶ (Priority: P1)

**Goal**: メニュー変更のダイアログの選択も、同じグループになり、使われていないメニューが、その種類のグループの中に注意の文つきで出る。

**Independent Test**: 使われていないメニューが付いた予約でダイアログを開く。そのメニューが、種類のグループの中に注意の文つきで、チェックされた状態で出て、外せる。

### Tests for User Story 2

- [ ] T013 [US2] `admin-app/src/components/schedule/service-picker.test.tsx` に、使われていないメニューの位置の試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。T010 の後に書くと、見出しが既にあって赤にならない）。期待する赤: 見出しが無いので、グループの中という前提が成り立たない。2 種類以上の項目のうち、1 つが `inactive`: そのメニューの種類のグループの中（見出しの下）に、今と同じ注意の文つきで、`label` の中にある。グループの順は、`inactive` の有無で変わらない。使われていないメニューだけの種類のグループが、見出しつきで出る。外すと `onToggle` に ID が渡る（今と同じ）。
- [ ] T014 [P] [US2] `admin-app/src/components/schedule/reservation-menu-dialog.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く）。期待する赤: 基点では見出しが無い。T010 の後も、ダイアログが `mensMenu` を渡すまでは、設定に含めた印のあるメニュー（名前に前置きなし）が「メンズ」の見出しに入らない赤が残る（T015 まで）。2 種類以上の設定と、使われていないメニューが付いた予約でダイアログを開く。見出しが出て、使われていないメニューが、その種類のグループの中に、チェックされた状態と注意の文つきで出る。外すと確認の段階へ進めて、もう一度選べない（今の振る舞いの固定）。確認で送る `serviceIds` が今と同じ列。

### Implementation for User Story 2

- [ ] T015 [US2] `admin-app/src/components/schedule/reservation-menu-dialog.tsx` の `ServiceChoice` の組み立てに `mensMenu: s.mensMenu` を足す（入口は、公開 source の specs/011-reservation-menu-change の切り替えの後ろのまま）。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は、そのまま変えない（退避の案を採るときは、この文を含む文書を先に直す。research.md R3）。
- [ ] T016 [US2] T013・T014 が緑、`reservation-menu-dialog.test.tsx` の既存の試験が期待値を変えずに緑のままであることを確かめる。

**Checkpoint**: ダイアログの選択が緑。

---

## Phase 5: User Story 3 - 長い一覧でも、選択中の件数と上限の案内を見失わない (Priority: P1)

**Goal**: 内側の枠をやめ、要約・上限の案内・超過の警告・利用不可の案内を、固定の帯にする（[research.md](research.md) R3）。

**Independent Test**: 確認用環境の、有効なメニューが最も多い店舗（約 46 件）で、スクロールしても、選択中の件数と合計が見える（実機の測定は T030）。構造は試験で固定する。

### Tests for User Story 3

- [ ] T017 [US3] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。実装は T018）。期待する赤: 枠に `max-h-48` と `overflow-y-auto` が残っている、帯が無い。
  - 一覧の枠のクラスに `max-h-48`・`overflow-y-auto` が無い。
  - 何も選んでいない・案内も無いとき、帯が無い。1 件選ぶと、帯（`sticky`・`bottom-0`・`bg-popover` のクラスを持つ要素。`bg-background` は持たない）が、`fieldset` の中の一覧の枠の後ろにあり、その中に `{idPrefix}-summary` がある。
  - 上限の案内（`{idPrefix}-limit-hint`）、超過の警告（`{idPrefix}-over-limit`、`role="alert"`）、利用不可の案内（`{idPrefix}-unavailable`、`role="status"`）が、条件が真のとき、帯の中にある。`fieldset` の `aria-describedby` は今と同じ ID の並び。
  - 各チェックボックスが `scroll-mb-32` のクラスを持つ。
  - `services` が空で `unavailableNotice` がある（再予約で、店舗にメニューが無い状態）: 見出しは無く、`role="status"` の案内が帯の中にある。`fieldset` の `aria-describedby` の ID が、すべて画面の要素に届く。
  - 要約の文言（「選択中 N件・施術 合計M分」）は変わらない。

### Implementation for User Story 3

- [ ] T018 [US3] `admin-app/src/components/schedule/service-picker.tsx` の一覧の枠から `max-h-48 overflow-y-auto` を外し（枠は `space-y-0.5 rounded-md border p-2`）、要約・上限の案内・超過の警告・利用不可の案内を、`<div className="sticky bottom-0 z-10 space-y-1 border-t bg-popover py-1">` の帯に入れる（契約の 2「固定の帯」。条件が全部偽のときは帯を置かない）。チェックボックスに `scroll-mb-32` を足す。各 `<p>` の `id`・`role`・文言・条件は変えない。生の色を使わない（`test/design-tokens-parity.test.ts`）。
- [ ] T019 [US3] T017 が緑、`service-picker.test.tsx`・`reservation-create-panel.test.tsx`・`reservation-menu-dialog.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 構造が緑。配置の測定は T030、WebKit の確認（昇格の条件ではない）は T031（確認用環境、採用の後）。退避の条件 (a)(b)(d)（research.md R3）に当たったら、spec・contract・tasks・quickstart の、内側の枠が無いことを前提にした文のすべてと plan を先に直して（既知の場所と範囲は research.md R3）、この Phase に戻る。

---

## Phase 6: User Story 4 - 予約一覧のメニューの絞り込みで、店舗ごとに選ぶ (Priority: P2)

**Goal**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして、店舗名を選べないラベルにする。

**Independent Test**: 2 店舗のメニューがある設定で、絞り込みを開く。店舗名のラベルの下にその店舗のメニューが並ぶ。1 店舗だけなら、今と同じ。

### Tests for User Story 4

- [ ] T020 [US4] `admin-app/src/pages/reservations.test.tsx` に試験を足し、赤を確かめる。期待する赤: 店舗のラベルが無く、平らな一覧のまま。
  - 2 店舗（同じ名前のメニューが両方にある）: 絞り込みを開くと、「全メニュー」の後に、メニューの並び（`settings.services`）での店舗の最初の登場順で、店舗名のラベル（`settings.stores` から引く）と、その下にその店舗のメニューがサーバーの並びで出る。`settings.stores` の並びが店舗の登場順と違うデータでも、登場順になる（今の並びを変えない）。ラベルは `option` に数えられない（選べない）。同じ名前のメニューを、2 店舗から別々に選ぶと、それぞれのメニュー ID で絞り込まれる（`useReservationSearch`（`@/hooks/use-reservation-search`）の最後の呼び出しの引数の `serviceId` で確かめる。絞り込みの値は URL ではなく履歴の state に残る）。
  - 1 店舗だけ（店舗スタッフ、または 1 店舗の構成）: ラベルが出ず、選択肢は今と同じ。
  - 今選んでいる無効のメニュー: その店舗のグループの中に「 (停止中)」つきで出る。選択肢の範囲（有効、または選択中の無効）は変わらない。
  - `stores` に無い店舗のメニューがある（起きない場合の保険）: ラベルが出ず、今と同じ平らな一覧で、メニューが失われない。
  - 店舗のラベルの文字が、ほかの選択肢と同じ `displayServiceName` を通らない（店舗名はそのまま）。
  - 試験の素の `<select>` の mock（`vi.mock("@/components/ui/select", …)`。`Select`・`SelectTrigger`・`SelectValue`・`SelectContent`・`SelectItem` だけを定義）に、`SelectGroup` と `SelectLabel` を足す（例: `SelectGroup` を `label` つきの `<optgroup>` にし、`SelectLabel` をその `label` に使う）。足さないと、T021 の後、2 店舗の描画が `SelectGroup`・`SelectLabel` を読んで、vitest の「No "SelectLabel" export is defined on the mock」で落ちる（T020 の赤とは別の失敗）。mock の `<optgroup>` の `label` は `option` に数えられないが、これは mock の作りを確かめるだけで、製品の保証ではない。ラベルが選べないことの保証は、本物の Radix を使う T004 に任せる。

### Implementation for User Story 4

- [ ] T021 [US4] `admin-app/src/pages/reservations.tsx` の絞り込みを直す（契約の 4）。選択肢を `groupMenusByStore` に通し、結果が店舗 2 つ以上のとき `SelectGroup`・`SelectLabel`・`SelectItem`、それ以外（1 つ、または `null`）は今と同じ平らな `SelectItem`。項目の文言、`value`、「全メニュー」の先頭の項目、`settings.services.length > 0` の条件は変えない。
- [ ] T022 [US4] T020 が緑、`reservations.test.tsx` の既存の試験が緑のままであることを確かめる。

**Checkpoint**: 絞り込みが緑。

---

## Phase 7: Polish & 公開の PR（公開）

- [ ] T023 公開の `ci.yml`（L38〜51）の確認を通す: `npm ci --ignore-scripts`（ルートと `--prefix admin-app`）、`npm run cf:types`、`npm run typecheck`、`npm run knip`、`npm run test:unit -- --coverage`、`npm run test:worker`、`node --test .github/scripts/*.test.mjs`、`npm run admin:typecheck`、`npm run admin:build`、`npm run coverage:admin`、`npm run cf:check`、`npm run audit:root`、`npm run audit:admin`。あわせて `npm run admin:test`、`git diff --check`。次の点を見る: `npm run test:unit`（`test/design-tokens-parity.test.ts` を含む。管理画面の source の生の色・chromatic の utility・色に見える裸の文字列の走査が、許可リストを変えずに通ること）。build の出力を commit しない。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。
- [ ] T024 [P] 範囲を確かめる（FR-013）: `git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/`（色の試験の許可リストを含む）と、メニュー一覧の画面（`admin-app/src/pages/menu.tsx`、`admin-app/src/components/menu/`。FR-013）が入っていないこと。入っていたら、理由を書く（理由がなければ戻す）。あわせて、`QUALITY_FILES` と `TOOLCHAIN_QUALITY_FILES`（非公開の `scripts/public-source.mjs`。`admin-app/vitest.setup.ts`、`vitest.config.ts`、`knip.jsonc`、`tsconfig` 類、`.gitignore`、CI と Sonar の workflow、`.npmrc` など）が差分に無いこと（あれば、公開 PR のマージで非公開の Sonar と Deploy が止まる。非公開の `AGENTS.md`）。
- [ ] T035 マージの前に、手元の build の配置を測る（条件 (b) を採用の前に見つけるためと、(a)(d) の距離を関門ではない参考値として先に読むため。関門は、T030 の実データの測定のまま）。手元の開発用の seed（`seeds/dev.sql`。4 店舗の架空の fixture）は、店舗 `kyoto` が有効 45 件（メンズの印が 18 件、5 グループ）、ほかの 3 店舗が 28 件（4 グループ）で、`kyoto` は確認用環境の最大の店舗（約 46 件）とほぼ同じ大きさ。`npm run admin:build` の出力を、この seed で開き、chrome-devtools の `emulate` で幅 343px・高さ 670px にして、作成パネルとメニュー変更のダイアログ（手元は公開 source の specs/011-reservation-menu-change の切り替えがオン）を開く。控える: (1) 帯が項目を隠さない（Tab で項目を進め、フォーカスした項目が帯に重ならない）、固定の帯が `fieldset` の中で効く（スクロールの途中で見える）、(2) 項目の行ごとと見出しごとの高さ（research.md R3 の見積もり 46px・約 28px との差）、(3) 作成パネルとダイアログの横のあふれ（`scrollWidth` と `clientWidth`）、(4) 帯の最悪の高さ。手元の D1 で、再予約の既定値が上限を超え、無効のメニューを含む予約を作って開き、超過の警告と利用不可の案内が同時に出る状態で、`getBoundingClientRect().height` を測る。128px を超えたら、`scroll-mb` を直す。(5) 参考値: `kyoto` で、条件 (d)（作成パネルのメニュー欄の先頭から「日付」の欄まで）と条件 (a)（`kyoto` の `pending_approval` か `confirmed` の予約でメニュー変更のダイアログを開き、`DialogTitle` の上端から「確認」ボタンの上端まで）の距離と画面数を、research.md R3 の「測り方（共通）」の式で読み、R3 の見積もり（約 3.5 画面）と比べる。該当する予約が seed に無ければ、手元の D1 に作る（架空のデータ）。参考値は関門ではない。3 画面を超えたら、PR の本文に書き、マージの前に、退避の案に直すかを決める（直すなら、research.md R3 の文書の範囲を先に直してから、この Phase に戻る）。(6) 複数店舗の絞り込み（US4）: owner で予約一覧を開き、メニューの絞り込みを開く。店舗のラベルが、メニューの並びでの最初の登場順に出て、ラベルが選べず（ArrowDown と先頭の文字の入力で飛ばされる）、同じ名前のメニューが店舗ごとに分かれ、幅 343px で横にあふれないこと。(b) に当たったら（帯が項目を隠す、固定の帯が効かない）、公開の PR の中で直してから進む。結果は日付つきで PR の本文と、ここに書く（店舗・メニューは開発用の seed の架空のもの）。この作業は、T026 の前に行う（T026 の後は head を動かさない）。
- [ ] T025 `review-changes` を、`"mode": "range", "from": "origin/main", "to": "HEAD"`、`"reviewers": ["ocr", "codex", "ponytail"]` で実行する。指摘は 1 件ずつコードで確かめて直す（`code-review.md`）。
- [ ] T026 マージの前に、`/speckit-converge` で、計画に書いたのにまだ作っていない作業を確かめ、新しい実装の文脈を持たないセッションで `/speckit-verify-tasks`（対象は公開 source の `specs/013-admin-menu-picker`）を実行する。指摘は 1 件ずつコードで確かめて直し、report をこの PR に含める（commit する）。この後に head を動かす作業は、T036 の指摘の修正だけにする。
- [ ] T027 PR を開く（本文は `mattpocock-skills:pr`。公開 source の specs/013-admin-menu-picker と、公開 #127・公開 #128 への依存、非公開側の作業が残ることを書く）。T026 の report を含む head で開く。CodeRabbit が head をレビューしているかを確かめ、していなければ手で始める。
- [ ] T036 T026・T027 の後に、PR の head（T026 の report を含む）で、`review-changes` をすべてのレビューで実行し、CI とボットのレビューを待って、指摘を 1 件ずつコードで確かめて直す。直して head が動いたら、動いた head でレビューをやり直す。レビューした head とマージする head を同じにする。マージの方法は、過去の PR と同じものを `--match-head-commit` つきで指定する。このマージが、公開の PR の最後の作業。

---

## Phase 8: 非公開側の作業（公開 PR のマージの後。非公開リポジトリで行う）

**Purpose**: 採用 → 確認用環境での読むだけの確認と配置の測定 → 退避の条件 (a)(b)(d) に当たらなければ本番への昇格。管理画面だけの変更を、確認用環境で確かめた後に本番へ出すことは、オーナーが承認済み（2026-12-06。公開 source の specs/012-admin-menu-list と同じ記録）。オーナーの実機の確認（T031）は、昇格の条件にしない。この Phase のタスクは、公開 source の PR の範囲の外。それまで `[ ]` のまま、日付つきの注記に残りを書く。公開 source に書く記録（T034 を含む）には、店舗名・メニュー名・staging の URL・画面写し・非公開の run の URL を書かない（憲法 III）。画面写しは、オーナーに見せるだけで、どちらのリポジトリにも commit しない。

- [ ] T028 非公開側への採用（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision。公開 main の固定の SHA を採用する PR。非公開の作業なので、公開 source の specs/012-admin-menu-list の T030・T031 と同じ手順で行う）。
  - この採用は、新しい表示をそのまま採用する（切り替えは無い）。`gated` なので、マージで staging に出て、本番は T032 の昇格を待つ。昇格は、T029・T030 の後で、退避の条件 (a)(b)(d) に当たっていないこと。
  - **止める条件（前提）**: 公開 source の specs/011-reservation-menu-change の PR-B（公開 #127）・PR-B の直し（PR-B2）・本番を開く PR-C が、どれも非公開リポジトリに採用され、昇格まで済むまで、この spec（公開 source の specs/013-admin-menu-picker）の公開 SHA を採用しない。済んでいなければ、ここで止めて報告する。公開 #127 のサーバーの変更（多数のファイル）の staging での確認は、公開 source の specs/011-reservation-menu-change の作業で、この作業に取り込まない。公開 #128（公開 source の specs/012-admin-menu-list）も、採用・昇格の記録があることを確かめる（無ければ同じく止める）。固定の SHA の差分に、公開 source の specs/011-reservation-menu-change の未採用の変更が含まれていないことを確かめて、PR に書く。この spec の公開の PR（T027）のマージも、PR-C の採用と昇格が済むまで待つ（非公開側の採用は公開 main の先頭を取り込むので、先にマージすると、本番を開く採用に確かめていない変更が混ざる）。
  - 新しい公開ファイル `admin-app/src/components/ui/select.test.tsx` は、`admin-app/src/` の共有ファイルなので、`.public-source.json` の `lock.files` に足す（足さないと `Unowned runtime, test, helper, dependency or instance source` で止まる。`scripts/public-source.mjs`）。importer は新しいファイルを stage しないので、`git add` する（手元の `verify` は未追跡のままでも通り、CI だけが落ちる。`docs/PUBLIC_SOURCE_OPERATIONS.md`）。lock の手作業の編集は、手順書の再生成の手順で行う。
  - 手元で、`node scripts/public-source.mjs verify <公開 source の checkout>` と、CI と同じ一式（非公開の `.github/workflows/ci.yml` のとおり。`npm ci --ignore-scripts`（ルートと `--prefix admin-app`）、`npm run cf:types`、`typecheck`、`knip`、`test:unit`、`test:worker`、`test:uptime-monitor`、`test:ops`、`audit:root`・`audit:admin` の 2 つの監査、`admin:build`、`coverage:admin`）を流す（憲法 VI の MUST）。`quality` は、トークンを渡さずに流し、API の上限で止まったら、止まったと PR に書く（非公開の `AGENTS.md`）。証拠は、Sonar の workflow の「Verify pinned public source and quality」にする。品質の設定のファイルに触れていないことを確かめる。
  - 取り込んだコードへのボットの指摘（Sourcery、cubic、Greptile など）は、この repo では直接直さない。誤りは理由をスレッドに返信して解決にする。壊れる・危ない（バグ、セキュリティ、データ）妥当なものは、公開側で直して取り込み直すまで、マージせず、スレッドも解決しない。軽いものは、公開側の次の PR で直すことを返信して解決にし、作業の記録に残す。
  - CI とボットのレビューを待ち、`review-changes` をすべてのレビューで通してから、マージする（憲法 VI の MUST）。マージの後、`deploy.yml` の分類（管理画面のため `gated`）と、staging に出たことを、配備の run で確かめる。
- [ ] T029 確認用環境（Cloudflare Access の後ろ）で、`quickstart.md` の 3 を、Claude in Chrome で、オーナーのログインのまま、読むだけで歩く（予約は作らない。Access のログイン画面が出たら、資格情報を入れずに止めて報告する）。作成パネル（今の予定表と新しい予定表）、メニュー変更のダイアログ（公開 source の specs/011-reservation-menu-change の切り替えがオンの確認用環境だけ。変更を確定しない。使われていないメニューが付いた予約が無ければ、その位置の確認は「未確認（T013・T014 の試験が代わりに固定）」と書く。メニューを無効にするのは書き込みなので、歩きでは用意しない）、予約一覧の絞り込み（owner または system_admin）、コンソールのエラー。オーナーに見せる必要があれば画面写しを撮るが、オーナーに見せるだけにし、どちらのリポジトリにも commit しない（予約一覧の絞り込みの画面写しには店舗名のラベルが写り、公開 source に店舗固有の値を入れない憲法 III の MUST に当たるため）。結果を日付つきでここに控える（店舗名・メニュー名・staging の URL は書かない。T034 と同じ）。
- [ ] T030 `quickstart.md` の 4 の配置の測定を、確認用環境（Chrome）の実データ（有効なメニューが最も多い店舗。歩く日の状態のまま。店舗名は書かない）で行い、結果を日付つきでここに控える。Chrome のウィンドウは約 500px より狭くできない（公開 source の specs/012-admin-menu-list の T032 の記録。`resize_window` は端末の模倣ではなく、headless でも 360・375 の指定が 500 になった、2026-11-30）ので、ウィンドウの幅では測らず、`javascript_tool` で Sheet とダイアログの内容の幅を 343px に絞り（media query は効かないので、その旨を記録する）、画面数は research.md R3 の「測り方（共通）」の式（`getBoundingClientRect().top` の差 ÷ 670。3 画面で当たり）で計算し、式はここに書き直さない。`scrollHeight` は使わず、項目の複製もしない。条件 (a) は、有効なメニューが最も多い店舗の、状態が `pending_approval` か `confirmed` の予約（どれでもよい。「メニューを変更」のボタンは、`canChangeReservationMenu` がこの 2 つの状態だけに出すので、完了・キャンセルの予約ではダイアログを開けない。読むだけで、予約は作らない）でメニュー変更のダイアログを開き、ダイアログの上端ではなく `DialogTitle` の上端から「確認」ボタンの上端までを測る（ダイアログ自身がスクロールの容器で、上端が動かないため。research.md R3 の「測り方（共通）」）。その店舗にそのような予約が無ければ、(a) は「未測定」と控え、T032 を止めて報告する。控えるのは、条件 (a)(d) の距離と画面数、歩きで測った帯の高さ（典型の高さとして控える。128px 以下か。条件 b。最悪の高さは T035 の手元の build の値で 128px を確かめる）、横のあふれ（作成パネルとダイアログの `scrollWidth` と `clientWidth`。SC-004）、スクロールの途中で帯が見えたか、条件 (c) の最大のグループの高さ（関門ではない。3 画面を超えたら、検索・目次の別の spec の合図として控える）。手元の build の測定は、公開の PR のマージの前に T035 で行う（ここでは行わない）。ウィンドウの大きさを変えたときだけ、変える前の `window.outerWidth/outerHeight`（オーナーの普段の窓は 2164×1089）を控える。`resize_window` は、タブを閉じて新しいタブを開くまで反映されず、頼んだ大きさより小さく出るので、終わったら、幅 +約 56px、高さ +約 103px を頼み、タブを閉じて開き直して、数を確かめる。research.md R3 の退避の条件 (a)(b)(d) に当たったら、本番へ昇格せず（T032 を止め）、公開側で spec・contract・tasks・quickstart の、内側の枠が無いことを前提にした文のすべてと plan を先に直す PR を出して採用する（既知の場所は research.md R3）。条件 e は Chrome では測れないので、T031 のオーナーの実機の確認に回す（昇格の関門にしない）。ダーク表示と透明度を下げる設定の帯の見え方は、`bg-popover` が Sheet・ダイアログの面と同じ token であること（R3）で足りるとして、T031 に回す。
- [ ] T031 オーナーの実機の確認（昇格の条件ではない。T032 と並べてよい）。iPhone（幅 343px 付近）の作成パネル、iPad・Mac（Safari）の作成パネルとダイアログで、固定の帯、フォーカスが帯に隠れないこと、ダイアログの慣性スクロールとちらつき、VoiceOver がグループの名前と「メンズ｜…」を読むこと、ダーク表示と透明度を下げる設定での帯の見え方（`quickstart.md` の 5。research.md R3 の条件 e）を、オーナーに頼む。結果を日付つきでここに書く。確認していなければ「未確認」と書く（公開 source の specs/012-admin-menu-list の T032 と同じ。憲法 VI）。条件 e に当たったら、先に research.md R3 の退避の案と同じ文書（ダイアログの直しでは FR-013・plan の設計の概要の 3・contract の 3・T015 を含む）を直してから、公開側で直す PR を出す（管理画面だけの見た目の変更なので、通常の昇格に乗る）。昇格の後にしか決まらない危険は、plan.md の Complexity Tracking に記録した。Android と、PC のブラウザのうち Chrome（T030 の測定）とオーナーの Mac の Safari 以外は、確認していないので「未確認」と書く（対応しているとは書かない。憲法 VI）（記録の欄に「Android: 未確認」「PC の Chrome 以外のブラウザ: 未確認」と書く）。
- [ ] T032 採用（T028）の本番への昇格を、`docs/ENVIRONMENT.md` の「Deploy scope and production promotion」のコマンドブロックをそのままコピペして行い、返った run ID を最後まで見届ける（レシピを手で書き直さない）。管理画面を変える昇格なので、手順の「変更が触れる画面を開く」は T029 で行う。管理画面だけの変更を、確認用環境で確かめた後に本番へ出すことは、オーナーが承認済み（2026-12-06）なので、新しい承認は要らない。前提は、T029・T030 を歩けていて、退避の条件 a・b・d に当たっていないこと。本番の管理画面は、実際のお客様の情報が出るので開かず、画面も撮らない。昇格できない（Claude in Chrome を使えない、T029 を歩けていない）ときは、止めて、残りの手順（昇格のコマンドを含む）を報告する。
- [ ] T033 [P] 非公開の `CLAUDE.md` の Active feature の段落を、必要なら書き換える（公開側の進み具合の正本は、公開 source の `specs/013-admin-menu-picker/tasks.md`）。公開 source の specs/013-admin-menu-picker は、非公開の specs/013-actions-external-monitor と番号が重なるので、repo 名とディレクトリ名で呼ぶ（非公開の CLAUDE.md の、公開 source の specs/008-admin-calendar-ux を書いた段落と同じ形）。あわせて、管理画面だけの変更で、確認用環境で確かめた後に本番へ昇格する（オーナー承認済み、2026-12-06）ことを書く。
- [ ] T034 T029〜T032 の結果（日付、どの手順、何を見たか、オーナーの答え。昇格は「済み」と日付だけ）を、公開 source に文書だけの PR で書く（`specs/` は非公開側に採用されないので、非公開側では書けない。公開 source の specs/012-admin-menu-list の T035 と同じ。文書だけの変更なので、非公開側の採用は要らない）。店舗名・メニュー名・staging の URL・画面写し・非公開の run の URL と ID は書かない（公開 source に店舗固有の値を入れない憲法 III の MUST。画面写しは、どちらのリポジトリにも commit しない）。結果は一般的な語で書く（例: 2 店舗のラベルが出た、帯が残った）。`[ ]` のまま残す確認（実機、VoiceOver）は、日付つきで「未確認」か結果を書く。Android と、Chrome・オーナーの Mac の Safari 以外の PC のブラウザは、「未確認」と書く（対応しているとは書かない。T031）。マージは、公開側の CI と GitHub の CodeRabbit のチェックを待つ。最後（T032 の後）に行う。

---

## Dependencies & Execution Order

- Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5 → Phase 6 → Phase 7 → Phase 8。実装は Phase 3〜5 が同じ `service-picker.tsx` を触るので、この順で行う。Phase 6 は Phase 2 の後ならいつでもよい（別のファイル）。
- Phase 1: T001（載せ直し）が全部の前提。公開 #127・公開 #128 が入っていなければ、T001 で止まる。
- Phase 2 の中: T003・T004（赤）→ T005・T006 → T007。T003 と T004 は並べてよい。
- Phase 3 の中: T008・T009（赤）→ T010 → T011 → T012。
- 試験の書く順: Phase 3〜5 の試験（T008・T009・T013・T014・T017）は、どれも基点で赤くなる必要があるので、T010 の前にまとめて書いて、赤を確かめる。T008・T013・T017 は同じファイルなので、続けて書く。実装は Phase の順（T010 → T011、T015、T018）。
- Phase 4 の中: T015 → T016。
- Phase 5 の中: T018 → T019。
- Phase 6 の中: T020（赤）→ T021 → T022。
- Phase 7 の中: T023・T024 → T035（手元の build の測定。後から足したので ID が前後する）→ T025 → T026（converge と verify-tasks。report を commit）→ T027（PR を開く）→ T036（全部のレビューとマージ。レビューした head とマージする head を同じにする）。
- Phase 8: 公開の PR のマージの後。T028 → T029 → T030 → T032（昇格。退避の条件 (a)(b)(d) に当たっていないこと）。T031（オーナーの実機の確認。昇格の条件ではない）は、T032 と並べてよい。T034（結果の記録）は最後。T033 は並べてよい。T028 は、公開 #127 の採用と昇格が済むまで始めない（止める条件）。

## Parallel Example: Foundational

```bash
Task: "T003 service-pricing.test.ts に menuGroupOf などの試験"
Task: "T004 select.test.tsx に SelectLabel の試験"
```

## Implementation Strategy

1. T001 で基点を確かめる。公開 #127・公開 #128 が入っていなければ待つ（この文書だけを先に PR にしてよい）。
2. Phase 2（部品）→ 試験（T008・T009・T013・T014・T017）を先に書いて赤を確かめる → Phase 3（US1。ここで止めても、作成パネルの種類ごとの選択は成り立つ。帯と枠は今の `max-h-48` のまま）→ Phase 4（US2）→ Phase 5（US3。枠の変更と帯は、US1・US2 と一緒に入れる。US1 だけを入れると、種類ごとの見出しが 192px の枠の中で窮屈になるため、1 つの PR で出す）→ Phase 6（US4）。
3. Phase 7 で CI と同じ確認とレビューを通して、PR を出す。
4. Phase 8 は、公開のマージの後に、非公開側で行う。測定（T030）で退避の条件 a・b・d に当たったら、昇格せず、公開側へ戻る（spec・plan を先に直す PR）。条件 e は、オーナーの実機の確認（T031）で当たったら、先に文書を直してから、公開側で直す PR を出す。
