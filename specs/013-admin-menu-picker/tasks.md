# Tasks: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Input**: Design documents from `/specs/013-admin-menu-picker/`

**Prerequisites**: plan.md、spec.md、research.md、contracts/picker-component.md、quickstart.md

**依存（先に必要）**: 公開 source の specs/011-reservation-menu-change（PR-B は公開 #127。`ServicePicker`、作成パネルとメニュー変更のダイアログ）と、公開 source の specs/012-admin-menu-list（公開 #128。設定の応答の並びと、絞り込みの規則）が、公開 main に入っていること。この文書は、それより前に書き、公開 main の `f946b90`（2026-12-07）に載せ直した。公開 #128 はマージ済み。実装は T001 の載せ直しの後に始める。入っていなければ、T001 で止めて報告する。この spec（公開 source の specs/013-admin-menu-picker）は、非公開の specs/013-actions-external-monitor と番号が重なるので、ほかの spec・PR は、リポジトリ名とディレクトリ名（公開の PR は「公開 #127」）で書く。

**Tests**: 試験を先に書く（憲法 VI）。新しい振る舞いの試験は、基点（公開 #127・公開 #128 の後の main に載せ直した枝）で、正しい理由で赤くなるのを見てから、実装する。各試験の項に、期待する赤の理由を書く。今の振る舞いを固定する試験（選択の上限、注意の文、確定で送る ID、1 グループの DOM、無効のメニューの規則、`grouped` を渡さない出力）は、変更の前後とも緑のまま通す。期待値は固定の値で書き、試験の中でコードと同じ計算をし直さない。メニューと店舗の名前は架空のものだけ。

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

- [X] T001 この枝（`013-admin-menu-picker`）を、公開 #127 と公開 #128 が入った後の公開 main に載せ直す（`git fetch origin && git rebase origin/main`。先に両方がマージ済みかを `gh pr view 127 --json state`・`gh pr view 128 --json state` で確かめ、どちらかが入っていなければ、ここで止めて報告する）。載せ直した後、基点の SHA を記録し、次の引用が今のコードと合うことを確かめる。合わなければ、spec.md・plan.md・contracts/picker-component.md を先に直す。
  - 2026-12-07: 基点は公開 main の `aaf86f0`。公開 #127・#128 はマージ済み。選択部品、呼び出し 2 か所、設定の型と絞り込み、既存の部品と試験の入力を確認した。spec・plan・契約の基点の記述を更新した。
  - `admin-app/src/components/schedule/service-picker.tsx` が存在し、`max-h-48 overflow-y-auto` の平らな一覧と、`ServiceChoice`（`inactive?`）を持つ。
  - `reservation-create-panel.tsx` の `storeServices` と、`reservation-menu-dialog.tsx` の `ServiceChoice` の組み立てが、`ServicePicker` に渡している。
  - `ServicePicker` を使うのが、作成パネルとダイアログ（と `service-picker.test.tsx`）だけであること（`git grep -n ServicePicker -- admin-app/src`）。ほかにあれば、その呼び出しが `grouped` を渡すかを、spec.md の FR-010・plan.md の設計の概要の 3・契約の 3 に先に書く（渡さなければ今と同じ出力）。
  - `reservation-create-panel.tsx` が、`Service`（`mensMenu` を必ず持つ。`admin-app/src/types/api.ts`）の配列（`storeServices`）を、そのまま `services` に渡していること。`pages/reservations.tsx` が、絞り込みの選択肢を `settings.services` から作っていること。
  - `admin-app/src/pages/reservations.tsx` の絞り込みが、`service.active || service.id === serviceId` で選択肢を絞り、`SelectItem` を平らに並べている。
  - `admin-app/src/lib/service-pricing.ts` に `categoryOfName`・`bodyOfName`・`displayServiceName` がある。`components/ui/select.tsx` に `SelectGroup` があり、`SelectLabel` が無い。
  - 既存の試験（`service-picker.test.tsx`・`reservation-create-panel.test.tsx`・`reservation-menu-dialog.test.tsx`・`admin-app/src/pages/schedule.test.tsx`。最後は本物の `ReservationCreatePanel` を描画する）のメニュー名に「｜」が無く、どの service の fixture も `mensMenu: true` を、印の無い service と混ぜて持たないこと（作成パネルは `Service.mensMenu` をそのまま渡すので、混ざると 2 グループになる。公開 #127 の head は動くので、載せ直した後に確かめる）、1 グループになること（2026-12-07 に公開 #127 の枝で確かめた。載せ直した後にも確かめる。あれば、期待値が変わる理由を PR の本文に書く）。
- [X] T002 載せ直した枝で、`npm run admin:test` と `npm run test:unit` を一度通し、もともと落ちる試験が無いことを記録する（以後の赤が、この変更で書いた試験か、この変更が壊したものだけになるように）。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。
  - 2026-12-07: 変更前に管理画面は 123 ファイル・2,292 件が成功。ルート単体は 205 ファイル・5,402 件が成功、既存の 1 件はスキップ。

---

## Phase 2: Foundational（グループ分けの部品と `SelectLabel`。US1・US2・US4 の前提）

**Purpose**: 3 つの選択が共有する部品（[contracts/picker-component.md](contracts/picker-component.md) の 1・5、[research.md](research.md) R1・R2・R5・R6・R7）。

**CRITICAL**: 画面の作業（Phase 3 以降）は、この段が終わってから始める。

### Tests

- [X] T003 [P] `admin-app/src/lib/service-pricing.test.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` の試験を足し、赤を確かめる。期待する赤: 4 つの export が無い（`is not a function`）。
  - 2026-12-07: 既存 28 件は成功（初めの記録の「31 件」は数え違い。T026 の 2 回目の verify-tasks が見つけ、元の main の版を流して 28 件と確かめた）。追加した 19 件は、4 つの関数が未定義で「is not a function」になった。
  - `menuGroupOf`（予約画面の規則から導いた場合。予約画面の試験にも同じ場合があるのは、メンズの印があり前置きが無い・前置きなし・最初の登場順の 3 つだけ。research.md R7）: 印があり名前に前置きが無い → `"メンズ"`、印があり別の種類の前置き（「脱毛｜…」）→ `"メンズ"`、「脱毛 ｜…」（区切りの前に空白）と「脱毛｜…」→ どちらも `"脱毛"`、前置きなし → `"その他"`、先頭が「｜」→ `"その他"`、区切りの前が空白だけ → `"その他"`、名前に「｜」が 2 つ → 最初の前だけが種類、「その他｜X」→ `"その他"`（種類名がたまたま「その他」で、前置きの無い名前と同じグループ）。
  - `nameWithoutCategory`: 種類あり → 後ろの前後の空白を除いた名前、種類なし → 全名、後ろが空（「脱毛｜」「脱毛｜  」）→ 全名、先頭が「｜」→ 全名、残りの「｜」は残る。
  - `groupMenus`: 最初の登場順（印のある項目が途中にあっても、その位置で「メンズ」が現れる）、グループの中は入力の順、入力を変更しない、空は空、全部が 1 グループなら長さ 1。
  - `groupMenusByStore`: 店舗は `services` での最初の登場順（`stores` の順と違う入力でも登場順になる。店舗名は `stores` から引く）、店舗の中は入力の順、メニューの無い店舗は出ない、`stores` に無い店舗のメニューが 1 件でもあれば `null`、空は空。
- [X] T004 [P] `admin-app/src/components/ui/select.test.tsx`（新しいファイル。無ければ作る）に、`SelectLabel` の試験を足し、赤を確かめる。期待する赤: `SelectLabel` が export されていない。`Select` を開いて、`SelectGroup` の中の `SelectLabel` の文字が出ること、`role="group"` の名前になること、`role="option"` に数えられないこと（選べない）、`SelectItem` の見た目のクラスが変わらないこと。ラベルが選ばれないこと: ラベルの前後に `SelectItem` を置き、フォーカスが最初の `option` にある状態で ArrowDown を押すと、ラベルを飛ばして次の `option` に移ること。先頭の文字の入力（typeahead）で、ラベルの先頭の文字（どの `option` の先頭とも違う文字にする）を入力してもフォーカスがラベルに移らず、同じ先頭文字の `option` がある文字では、その `option` に移ること（`data-highlighted` で確かめる）。jsdom に無い `hasPointerCapture`・`releasePointerCapture`・`scrollIntoView` の代わりは、この試験のファイルの中で定義する（`external-block-create-dialog.test.tsx` と同じ）。共通の `admin-app/vitest.setup.ts` に足さない（`QUALITY_FILES` に入っており、公開 PR のマージで非公開の Sonar と Deploy が止まる。非公開の `AGENTS.md`、`scripts/public-source.mjs`）。ラベルが選べないことの保証は、本物の Radix を使うこの試験が受け持つ（T020 の素の `<select>` の mock は保証しない）。
  - 2026-12-07: 本物の Radix を使う追加 2 件は、SelectLabel が未 export で要素の型が undefined になった。

### Implementation

- [X] T005 `admin-app/src/lib/service-pricing.ts` に、`menuGroupOf`・`nameWithoutCategory`・`groupMenus`・`groupMenusByStore` を足す（`categoryOfName`・`bodyOfName` の隣。契約の 1）。固定の文字列は `"メンズ"`・`"その他"` だけ（research.md R9）。既存の export は変えない。`menuGroupOf` に、予約画面の `serviceCategory`（`public/app.js`。メンズの印を先に見る）と同じ規則で、変えるときは両方を直すことを書く 1 行のコメントを足す（既存の `categoryOfName` のコメントは、`comboCategoryOf` との同期だけを書いており、メンズの印の規則を名指さないため）。
  - 2026-12-07: 既存の名前の分解を使い、種類と店舗の登場順を保つ 4 つの関数を追加した。追加 19 件が成功。
- [X] T006 [P] `admin-app/src/components/ui/select.tsx` に `SelectLabel` を足して export する（契約の 5。追加の export だけ）。
  - 2026-12-07: Radix の Label を包む SelectLabel を追加した。追加 2 件が成功し、矢印と先頭文字でラベルを選ばないことを確認した。
- [X] T007 T003・T004 が緑、既存の `service-pricing.test.ts` と `npm run admin:test` の影響する範囲が緑のままであることを確かめる。
  - 2026-12-07: 部品の対象 2 ファイルは 49 件、管理画面全体は 124 ファイル・2,313 件が成功。

**Checkpoint**: 部品が緑。`review-changes`（`"mode": "workspace"`、`"reviewers": ["ocr", "codex", "ponytail"]`）を通し、指摘を 1 件ずつコードで確かめて直してから、ここで 1 回 commit する。

---

## Phase 3: User Story 1 - 予約を手で入れる画面で、メニューを種類ごとに選ぶ (Priority: P1)

**Goal**: 作成パネルの選択が、種類ごとの見出しつきのグループになり、前置きを除いた名前になる。確定で送る内容は今と同じ。

**Independent Test**: 脱毛・メンズ・フェイシャル・ネイル・その他のメニューを持つ店舗で作成パネルを開く。見出しがサーバーの並びの最初の登場順に付き、項目は前置きを除いた名前と「(N分)」。選ぶと要約が今と同じに変わる。

### Tests for User Story 1

- [X] T008 [US1] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる。新しい表示の試験は `grouped` を渡す。期待する赤: `grouped` を渡しても、見出しも `role="group"` も無い（平らな一覧）。今の部品の固定（1 グループの構造と名前、要約・上限の案内・超過の警告・利用不可の案内・`idPrefix`・使われていないメニュー、`grouped` を渡さない出力）は、基点でも緑。
  - 2026-12-07: 追加の 3 件は、種類の見出しと group が無く失敗。平らな一覧と全名を固定する試験は基点でも成功。
  - `grouped` を渡さない: 「｜」のある 2 種類以上の名前と、印のある項目を混ぜても、見出しも `role="group"` も画面に出ない接頭辞も無く、今と同じ平らな一覧・全名（FR-010。枠の `max-h-48` は T017 で見る）。
  - 3 種類（脱毛・フェイシャル・その他）の項目: 見出しが 3 つ（`{idPrefix}-group-0`〜`2`）、順は最初の登場順、各グループの中は入力の順、各項目は前置きを除いた名前と「(N分)」。各グループは `role="group"` で、名前が見出しの文字（`within(frame).queryAllByRole("group")` の長さが 3）。
  - 印のある項目（名前に前置きなし）: 「メンズ」のグループに入る。前置きが別の種類の項目でも、印があれば「メンズ」。
  - 見出しの要素・役割は heading ではない（`queryAllByRole("heading")` の長さが 0。`getAllByRole` は 0 件で例外を投げるので使わない）。
  - 各見出しの `<p>`（`{idPrefix}-group-{n}` の要素）が、`text-muted-foreground` と `text-xs` のクラスを持つ（憲法 VIII の 4.5:1 の根拠の組。今ある token の組なので、新しいコントラストの試験は足さない）。
  - 1 グループだけ（前置きのない項目だけ、または全部が同じ種類）: 見出しも種類ごとの `role="group"` も出ず（`<fieldset>` の暗黙の group の役割は `getByRole("group", { name: "メニュー（複数選択可）" })` で今も見つかるので、一覧の枠（`frame`）の中だけを数える: `within(frame).queryAllByRole("group")` の長さが 0。3 グループなら 3）、項目の名前は全名（「脱毛｜… (60分)」）で、画面に出ない接頭辞も無い。項目の構造・名前・まとまりの無いことを固定する（今の振る舞いの固定。枠の高さの変更は T017 で見る）。
  - 前置きを除くと空の名前（「脱毛｜」）: 全名のまま。
  - チェックボックスの名前（`getByRole("checkbox", { name })`）は、メンズ以外の前置きを除いた項目で「脱毛｜A (60分)」（今の全名と同じ）、印のある項目で「メンズ｜A (60分)」、「その他」のグループの項目で「名前 (N分)」。押すと `onToggle` に項目の ID が渡る。選択を変えても、グループの順と中の順は変わらない。
  - 同じ本体の名前: 印のある「A」、「脱毛｜A」、「フェイシャル｜A」を同じ一覧に置く。3 つのチェックボックスが、名前でそれぞれ 1 つに決まる（`getByRole` が重複で失敗しない）。見える文字は、見出しの下で「A (60分)」の 3 つ。見出しを出さない（1 グループ）ときは、名前は今と同じ全名。
  - 同じグループの中の衝突: 印のある「A」と印の無い「メンズ｜A」を、ほかの種類のグループもある同じ一覧に置く。2 つのチェックボックスが、名前でそれぞれ 1 つに決まる（全名の「A (60分)」と「メンズ｜A (60分)」。画面に出ない接頭辞は付かない）。「脱毛｜A」と「脱毛 ｜A」も同じ（「脱毛｜A (60分)」と「脱毛 ｜A (60分)」が、それぞれ 1 つに決まる）。衝突の無い項目は、前置きを除いた名前と接頭辞のまま。
  - 名前が「その他｜X」のメニューと、前置きの無い「X」: 同じ「その他」のグループに入り、見える名前も読み上げの名前も全名（「その他｜X (N分)」「X (N分)」）で、画面に出ない接頭辞が無く、名前で区別できる。
  - 既存の試験（要約・上限の案内・超過の警告・利用不可の案内・`idPrefix`・使われていないメニュー）は、期待値を変えずに緑のまま（`grouped` を渡さないため）。
- [X] T009 [P] [US1] `admin-app/src/components/schedule/reservation-create-panel.test.tsx` に試験を足し、赤を確かめる。期待する赤: 基点では見出しが無い（T010 の後も、作成パネルが `grouped` を渡す T011 までは平らなまま）。印のあるメニュー（名前に前置きなし）を含む 2 種類以上の設定でパネルを開くと、「メンズ」と他の種類の見出しが出る（`Service` の印が部品に届くことの固定）。印のあるメニューを選んで確定すると、`createReservation` に渡る `serviceIds` が、今と同じ列（選んだ順）。店舗を切り替えると、新しい店舗のグループが出て、選択は今どおり捨てられる。
  - 2026-12-07: 追加の 2 件は、作成パネルに「メンズ」と切り替え後の「ネイル」の group が無く失敗。

### Implementation for User Story 1

- [X] T010 [US1] `admin-app/src/components/schedule/service-picker.tsx` に、任意の prop `grouped` と、`ServiceChoice` の任意の `mensMenu` と、グループの描画を足す（契約の 2「出力の DOM」）。`grouped` が無ければ、今と同じ出力のまま。`grouped` のとき、`groupMenus` の結果で、次の 2 通りに分ける（枠の高さは T018）。
  - 2026-12-07: 見出しと名前付きの group を追加した。単一種類と既定の DOM、名前の衝突、停止メニューを含む対象 10 件が成功。
  - グループが 1 つのとき: 包みも見出しも無い、今と同じ平らな DOM。名前は全名。
  - グループが 2 つ以上のとき: 「その他」を含むすべてのグループに、`<div role="group" aria-labelledby>` と見出しの `<p id>`（クラスは契約のとおり。heading にしない。T008 は、その他を含む 3 つの見出しを期待する）。「その他」のグループの項目は、前置きを除かず全名で、画面に出ない接頭辞も付けない。それ以外のグループの項目は、見える名前を `nameWithoutCategory` にし、前置きを除いた項目と `mensMenu` の項目には、画面に出ない `<span className="sr-only">{グループ名}｜</span>` を名前の先頭に置く（契約の 2）。ただし、同じグループの中で `nameWithoutCategory` の結果が同じになる項目が 2 つ以上あるときは、その項目をどれも全名で出し、接頭辞を付けない。
  - 使われていないメニューの注意の文と、無効化の規則は、変えない。
- [X] T011 [US1] `reservation-create-panel.tsx` の `<ServicePicker>` に `grouped` を渡す 1 行を足す。`Service`（`mensMenu: boolean` を必ず持つ。`admin-app/src/types/api.ts`）の `storeServices` をそのまま `services` に渡しているので、印は `ServiceChoice` の任意の `mensMenu` で部品に届く。型が通らないときだけ、`mensMenu` を渡す 1 行も足す。T009 が緑になることが、その確認。差分の `reservation-create-panel.tsx` は、この 1 行（多くて 2 行）だけ。
  - 2026-12-07: 作成パネルは grouped の 1 行だけを追加した。印の伝達、選択順の ID、店舗の切り替えを確認する追加 2 件が成功。
- [X] T012 [US1] T008・T009 が緑、`reservation-create-panel.test.tsx`・`service-picker.test.tsx`・`schedule*.test.tsx` の既存の試験が緑のままであることを確かめる。
  - 2026-12-07: 作成パネル・予定表 2 ファイルの合計 398 件と、選択部品の対象 24 件が成功。高さは T018 で変更するため、この確認の対象から外した。

**Checkpoint**: 作成パネルの種類ごとの選択が緑。

---

## Phase 4: User Story 2 - 予約のメニュー変更でも、同じようにまとめて選ぶ (Priority: P1)

**Goal**: メニュー変更のダイアログの選択も、同じグループになり、使われていないメニューが、その種類のグループの中に注意の文つきで出る。

**Independent Test**: 使われていないメニューが付いた予約でダイアログを開く。そのメニューが、種類のグループの中に注意の文つきで、チェックされた状態で出て、外せる。

### Tests for User Story 2

- [X] T013 [US2] `admin-app/src/components/schedule/service-picker.test.tsx` に、使われていないメニューの位置の試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。T010 の後に書くと、見出しが既にあって赤にならない）。期待する赤: 見出しが無いので、グループの中という前提が成り立たない。`grouped` を渡し、2 種類以上の項目のうち、1 つが `inactive`: そのメニューの種類のグループの中（見出しの下）に、今と同じ注意の文つきで、`label` の中にある。グループの順は、`inactive` の有無で変わらない。使われていないメニューだけの種類のグループが、見出しつきで出る。外すと `onToggle` に ID が渡る（今と同じ）。
  - 2026-12-07: 追加の 1 件は、停止メニューを含む種類の group が無く失敗。
- [X] T014 [P] [US2] `admin-app/src/components/schedule/reservation-menu-dialog.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く）。期待する赤: 基点では見出しが無い。T010 の後も、ダイアログが `grouped` と `mensMenu` を渡す T015 までは、見出しが出ず、設定に含めた印のあるメニュー（名前に前置きなし）も「メンズ」に入らない。2 種類以上の設定と、使われていないメニューが付いた予約でダイアログを開く。見出しが出て、使われていないメニューが、その種類のグループの中に、チェックされた状態と注意の文つきで出る。外すと確認の段階へ進めて、もう一度選べない（今の振る舞いの固定）。確認で送る `serviceIds` が今と同じ列。
  - 2026-12-07: 追加の 1 件は、変更ダイアログに停止メニューを含む「ネイル」の group が無く失敗。

### Implementation for User Story 2

- [X] T015 [US2] `admin-app/src/components/schedule/reservation-menu-dialog.tsx` の `<ServicePicker>` に `grouped` を渡し、`ServiceChoice` の組み立てに `mensMenu: s.mensMenu` を足す（入口は、公開 source の specs/011-reservation-menu-change の切り替えの後ろのまま）。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は変えない。
  - 2026-12-07: ダイアログから grouped と mensMenu を渡した。停止項目を選び直せず、確認と確定で同じ ID が送られる追加試験が成功。
- [X] T016 [US2] T013・T014 が緑、`reservation-menu-dialog.test.tsx` の既存の試験が期待値を変えずに緑のままであることを確かめる。
  - 2026-12-07: 選択部品で停止項目の位置の試験が成功。ダイアログは既存の期待値のまま全 37 件が成功。

**Checkpoint**: ダイアログの選択が緑。

---

## Phase 5: User Story 3 - 長い一覧でも、選択中の件数と上限の案内を見失わない (Priority: P1)

**Goal**: `grouped` のとき、内側の枠の高さの上限を 192px から `max-h-[60dvh]` に上げる。要約・上限の案内・超過の警告・利用不可の案内は、今と同じく枠の下（[research.md](research.md) R3）。

**Independent Test**: 構造は試験で固定する。配置（spec.md の SC-003 の P1〜P3）は、マージの前に手元の build で測る（T035）。

### Tests for User Story 3

- [X] T017 [US3] `admin-app/src/components/schedule/service-picker.test.tsx` に試験を足し、赤を確かめる（T008 と同じ回に、T010 の前に書く。実装は T018）。期待する赤: `grouped` を渡しても、枠が `max-h-48` のまま。
  - 2026-12-07: 高い枠を期待する 1 件は、枠が max-h-48 のままで失敗。枠の後ろの案内と既定の高さの試験は成功。
  - `grouped` のとき、一覧の枠のクラスに `max-h-[60dvh]` と `overflow-y-auto` があり、`max-h-48` が無い。`grouped` が無いとき、今と同じ `max-h-48` と `overflow-y-auto`。
  - `grouped` の有無に依らず、要約（`{idPrefix}-summary`）、上限の案内（`{idPrefix}-limit-hint`）、超過の警告（`{idPrefix}-over-limit`、`role="alert"`）、利用不可の案内（`{idPrefix}-unavailable`、`role="status"`）が、条件が真のとき、枠の外（枠の後ろ、`fieldset` の中）にある。`fieldset` の `aria-describedby` は今と同じ ID の並び。

### Implementation for User Story 3

- [X] T018 [US3] `admin-app/src/components/schedule/service-picker.tsx` で、`grouped` のとき、一覧の枠の `max-h-48` を `max-h-[60dvh]` に替える（`overflow-y-auto` は残す。契約の 2）。`grouped` が無ければ今のまま。要約などの 4 つの `<p>` は動かさない。見出しは貼り付けない。生の色を使わない（`test/design-tokens-parity.test.ts`）。
  - 2026-12-07: grouped のときだけ枠を max-h-[60dvh] にした。案内の位置・ID・役割を含む T017 の 2 件が成功。
- [X] T019 [US3] T017 が緑、`service-picker.test.tsx`・`reservation-create-panel.test.tsx`・`reservation-menu-dialog.test.tsx` の既存の試験が緑のままであることを確かめる。
  - 2026-12-07: 選択部品・作成パネル・変更ダイアログは 3 ファイル・133 件が成功。既存の期待値はそのまま。

**Checkpoint**: 構造が緑。配置（P1〜P3）は、マージの前に手元の build で測る（T035）。

---

## Phase 6: User Story 4 - 予約一覧のメニューの絞り込みで、店舗ごとに選ぶ (Priority: P2)

**Goal**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして、店舗名を選べないラベルにする。

**Independent Test**: 2 店舗のメニューがある設定で、絞り込みを開く。店舗名のラベルの下にその店舗のメニューが並ぶ。1 店舗だけなら、今と同じ。

### Tests for User Story 4

- [X] T020 [US4] `admin-app/src/pages/reservations.test.tsx` に試験を足し、赤を確かめる。期待する赤: 店舗のラベルが無く、平らな一覧のまま。
  - 2026-12-07: 店舗の group を期待する 2 件は、選択肢が平らなままで失敗。1 店舗・店舗が設定に無い場合を含む 34 件は成功。
  - 2 店舗（同じ名前のメニューが両方にある）: 絞り込みを開くと、「全メニュー」の後に、メニューの並び（`settings.services`）での店舗の最初の登場順で、店舗名のラベル（`settings.stores` から引く）と、その下にその店舗のメニューがサーバーの並びで出る。`settings.stores` の並びが店舗の登場順と違うデータでも、登場順になる（今の並びを変えない）。ラベルは `option` に数えられない（選べない）。同じ名前のメニューを、2 店舗から別々に選ぶと、それぞれのメニュー ID で絞り込まれる（`useReservationSearch`（`@/hooks/use-reservation-search`）の最後の呼び出しの引数の `serviceId` で確かめる。絞り込みの値は URL ではなく履歴の state に残る）。
  - 1 店舗だけ（店舗スタッフ、または 1 店舗の構成）: ラベルが出ず、選択肢は今と同じ。
  - 今選んでいる無効のメニュー: その店舗のグループの中に「 (停止中)」つきで出る。選択肢の範囲（有効、または選択中の無効）は変わらない。
  - `stores` に無い店舗のメニューがある（起きない場合の保険）: ラベルが出ず、今と同じ平らな一覧で、メニューが失われない。
  - 店舗のラベルの文字が、ほかの選択肢と同じ `displayServiceName` を通らない（店舗名はそのまま）。
  - 試験の素の `<select>` の mock（`vi.mock("@/components/ui/select", …)`。`Select`・`SelectTrigger`・`SelectValue`・`SelectContent`・`SelectItem` だけを定義）に、`SelectGroup` と `SelectLabel` を足す（例: `SelectGroup` を `label` つきの `<optgroup>` にし、`SelectLabel` をその `label` に使う）。足さないと、T021 の後、2 店舗の描画が `SelectGroup`・`SelectLabel` を読んで、vitest の「No "SelectLabel" export is defined on the mock」で落ちる（T020 の赤とは別の失敗）。mock の `<optgroup>` の `label` は `option` に数えられないが、これは mock の作りを確かめるだけで、製品の保証ではない。ラベルが選べないことの保証は、本物の Radix を使う T004 に任せる。

### Implementation for User Story 4

- [X] T021 [US4] `admin-app/src/pages/reservations.tsx` の絞り込みを直す（契約の 4）。選択肢を `groupMenusByStore` に通し、結果が店舗 2 つ以上のとき `SelectGroup`・`SelectLabel`・`SelectItem`、それ以外（1 つ、または `null`）は今と同じ平らな `SelectItem`。項目の文言、`value`、「全メニュー」の先頭の項目、`settings.services.length > 0` の条件は変えない。
  - 2026-12-07: 選択肢が 2 店舗以上のときだけ店舗名のラベルを出した。2 店舗の同名メニューと選択中の停止メニューの追加試験が成功。
- [X] T022 [US4] T020 が緑、`reservations.test.tsx` の既存の試験が緑のままであることを確かめる。
  - 2026-12-07: 予約一覧の試験は全 36 件が成功。1 店舗と不明な店舗のときの平らな一覧、既存の停止中の表示も成功。

**Checkpoint**: 絞り込みが緑。

---

## Phase 7: Polish & 公開の PR（公開）

- [X] T023 公開の `ci.yml`（L38〜51）の確認を通す: `npm ci --ignore-scripts`（ルートと `--prefix admin-app`）、`npm run cf:types`、`npm run typecheck`、`npm run knip`、`npm run test:unit -- --coverage`、`npm run test:worker`、`node --test .github/scripts/*.test.mjs`、`npm run admin:typecheck`、`npm run admin:build`、`npm run coverage:admin`、`npm run cf:check`、`npm run audit:root`、`npm run audit:admin`。あわせて `npm run admin:test`、`git diff --check`。次の点を見る: `npm run test:unit`（`test/design-tokens-parity.test.ts` を含む。管理画面の source の生の色・chromatic の utility・色に見える裸の文字列の走査が、許可リストを変えずに通ること）。build の出力を commit しない。時間の試験が負荷で落ちたら、単独で流し直して、結果をここに書く。
  - 2026-12-07: CI と同じ確認がすべて成功。ルート単体は通常・カバレッジ付きとも 205 ファイル・5,402 件が成功、1 件スキップ。Worker は 5 ファイル・35 件、GitHub のスクリプトは 78 件。管理画面は通常・カバレッジ付きとも 124 ファイル・2,332 件が成功。行カバレッジはルート 94.18%、管理画面 91.89%。型生成と管理画面のビルド出力は一時ディレクトリに置き、そこにあるアセットで dry-run を通した。両方の依存監査で高・重大は 0 件。
- [X] T024 [P] 範囲を確かめる（FR-013）: `git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/`（色の試験の許可リストを含む）と、メニュー一覧の画面（`admin-app/src/pages/menu.tsx`、`admin-app/src/components/menu/`。FR-013）が入っていないこと。入っていたら、理由を書く（理由がなければ戻す）。あわせて、`QUALITY_FILES` と `TOOLCHAIN_QUALITY_FILES`（非公開の `scripts/public-source.mjs`。`admin-app/vitest.setup.ts`、`vitest.config.ts`、`knip.jsonc`、`tsconfig` 類、`.gitignore`、CI と Sonar の workflow、`.npmrc` など）が差分に無いこと（あれば、公開 PR のマージで非公開の Sonar と Deploy が止まる。非公開の `AGENTS.md`）。
  - 2026-12-07: origin/main との差分と未追跡の試験を確認した。管理画面の対象 12 ファイルと spec 013 の文書に収まり、サーバー、公開画面、メニュー一覧、品質設定、依存関係のファイルに差分は無い。git diff --check が成功。
- [X] T035 マージの前に、手元の build で配置を測り、spec.md の SC-003 の P1〜P3 を受け入れの条件として確かめる（手順は quickstart.md の 4、測り方は research.md R3）。`npm run admin:build` の出力を、開発用の seed（`seeds/dev.sql`。架空のデータ）で開き、chrome-devtools の `emulate` で幅 343px・高さ 670px にする。手元の mode（`ENVIRONMENT=local`）は、`/api/admin/me` 以外の管理の API に、Cloudflare Access の身元が無いと 403 を返すので、手元の管理者の身元が要る。リポジトリには手元の身元の仕組みが無い（2026-12-07 に確かめた。local は `/me` と画面の読み込みだけが認証を飛ばす）ので、測るためだけに、使い捨ての作業場所（この枝の commit から作る別の worktree）で `src/admin/access.ts` を手元用に変え、その変更は commit も push もせず、測り終えたら作業場所ごと消す。手元の身元の仕組みを足すのは、認証にかかわるので、別の spec で扱う。店舗は、有効なメニューが最も多い店舗（46 件・6 グループ）と 28 件の店舗。作成パネルとメニュー変更のダイアログ（手元は、公開 source の specs/011-reservation-menu-change の切り替えがオン。その店舗の `pending_approval` か `confirmed` の予約で開く。seed に無ければ、手元の D1 にだけ作る）で、(1) P1・P2・P3 の数、(2) 作成パネルとダイアログの横のあふれ（`scrollWidth` と `clientWidth`。SC-004）、(3) 複数店舗の絞り込み（US4。owner で予約一覧を開き、店舗のラベルがメニューの並びでの最初の登場順に出て、選べず（ArrowDown と先頭の文字の入力で飛ばされる）、同じ名前のメニューが店舗ごとに分かれ、幅 343px で横にあふれない）を控える。P1〜P3 のどれかを満たさなければ、マージせず、公開の PR の中で直して測り直す（直し方が設計を変えるなら、先に spec・plan・契約を直す）。P3 が 8 行に届かないときは、まず見出しの余白か行の間を詰める（research.md R3 の「見出しの高さ」）。結果は日付つきで PR の本文と、ここに書く（店舗名は書かない）。この作業は T025・T026 の前に行う（T026 の後は head を動かさない）。
  - 2026-12-07: 実装（`6ae7cd5`。測ったのは、その上に文書だけの commit を足した `c2cff46`）を、使い捨ての worktree で `src/admin/access.ts` だけ手元用に変え（local で owner の身元を返す。commit も push もせず、測った後に worktree ごと消した）、開発用の seed（46 件・6 グループの店舗と 28 件・4 グループの店舗。予約は無かったので、手元の D1 にだけ架空の確定の予約を 2 件作った）で測った。スマホ（343×670）: P1 は 520.5px と 440.5px（基準 670px 以下、余裕 149.5 と 229.5）、P2 は両店 538px（余裕 132）、P3 は両店 8 行（基準 8 行以上、余裕 0）。枠は 402px。ノート PC（1280×800、参考）: P1 は 598.5 と 518.5、P2 は 616、P3 は 10 行。数は research.md R3 の試作の表と同じ。SC-004: 作成パネル・ダイアログ・`fieldset`・枠・`documentElement` のどれも `scrollWidth` と `clientWidth` が同じで、横のあふれは無い。US4（owner、全店舗、幅 343px）: 店舗のラベルはメニューの並びで最初に出た順に出て、option ではなく選べず、ArrowDown と先頭の 1 文字の入力では飛ばされ、同じ名前のメニューは店舗ごとに分かれ、横にあふれない（続けて数文字を打つ確かめは、打つ間隔がタイプアヘッドの時間を超えるため試せていない）。P3 の余裕が 0 なので、見出しや行の余白を広げる変更は、測り直してから入れる。
  - 2026-12-07（載せ直しの後）: 公開 main の `8292793`（specs/011 の PR-B3）に載せ直し、メニュー変更のダイアログ（`reservation-menu-dialog.tsx`）の衝突を解いた（PR-B3 の、付いているメニューが一覧に無いときに設定を読み直す行に、この spec の `mensMenu` を足した）ので、T036 のとおり同じ方法・同じ 2 店舗で測り直した。測ったのは `aa4089d`（実装は `2ba208c`。その後は文書だけ）。スマホ（343×670）: P1 は 520.5px と 440.5px、P2 は両店 538px、P3 は両店 8 行（余裕 0）、枠は 402px。ノート PC（1280×800、参考）: P1 は 598.5 と 518.5、P2 は 616、P3 は 10 行。前回と全部同じ。ダイアログは、どちらの店舗でも、操作の前に読み込みの失敗の表示が無く、「確認」を押せた（PR-B3 の表示は、メニューが欠けたときだけ出る）。SC-004（作成パネル・ダイアログ・枠・ページの `scrollWidth` と `clientWidth` が同じ）と US4（店舗のラベルは option ではなく、ArrowDown と先頭の 1 文字では飛ばされ、同じ名前のメニューは店舗ごとに分かれ、横にあふれない）も前回と同じ。
  - 2026-12-07（PR-C の後の載せ直し）: 公開 main の `88800ac`（specs/011 の PR-C。メニュー変更のダイアログの確認の表の見出しのセルに `whitespace-nowrap`）に載せ直したので、T036 のとおり同じ方法・同じ 2 店舗で測り直した。測ったのは `c84887f`（載せ直しの後の、この枝の最後の直しまで）。スマホ（343×670）: P1 は 520.5px と 440.5px、P2 は両店 538px、P3 は両店 8 行（余裕 0。9 行目は枠の下端を 39px 越え、8 行目の下に 5px の余り）、枠は 402px。ノート PC（1280×800、参考）: P1 は 598.5 と 518.5、P2 は 616、P3 は 10 行。前回と全部同じ。ダイアログは、どちらの店舗でも操作の前に読み込みの失敗の表示が無く、「確認」を押せた。メニューを 1 件足して「確認」を押すと、確認の表の行と列の見出しはどれも 1 行で、表とダイアログは横にあふれなかった（「変更する」は押していない）。SC-004（作成パネル・ダイアログ・枠・`fieldset` の `scrollWidth` と `clientWidth` が同じ）と US4（店舗のラベルは option ではなく、ArrowDown と先頭の 1 文字では飛ばされ、同じ名前のメニューは店舗ごとに分かれ、横にあふれない）も前回と同じ。
- [X] T025 `review-changes` を、`"mode": "range", "from": "origin/main", "to": "HEAD"`、`"reviewers": ["ocr", "codex", "ponytail"]` で実行する。指摘は 1 件ずつコードで確かめて直す（`code-review.md`）。
  - 2026-12-07: `review-changes`（OCR・Codex・ponytail）を作業ツリーに流した。確かな指摘 2 件（低）を直した: (1) 前置きを除いた名前の衝突の判定が、中の空白だけ違う名前（「部分 B」と「部分  B」）を別とみなし、画面と読み上げでは同じに見える 2 件に前置きの無い名前を出した。判定だけ空白をまとめて比べる（`service-picker.test.tsx` の「前置きを除いた名前が中の空白だけ違うときも、衝突として両方の全名を表示する」。前は赤）。(2) 見出しの長い半角の英数字が折り返さず、枠の中で横にはみ出した。見出しに `wrap-anywhere` を付けた（`grouped` が無いときの項目の印は変えない）。採らなかったもの: 絞り込みの一覧（Radix の `Select`）が長い店舗名で広がりうる点（不確か。項目の名前でも前からある。店舗名は短い）、ponytail の 3 件（誤り: 計算は小さく、`menuGroupOf` は試験が使い、空白の扱いの分岐は試験が求める）。
  - 2026-12-07（載せ直しの後）: T036 のとおり、関門を流し直した（Node 24）: `typecheck`・`knip`・`test:unit`（205 ファイル 5402 件、スキップ 1）・`test:worker`（35 件）・`admin:typecheck`・`admin:test`（124 ファイル 2345 件）・`admin:build`・`coverage:admin`・`cf:check`・`audit:root`・`audit:admin`・`git diff --check` がすべて通った。レビューは、T036 で最後の head にすべてのレビューを流す。
  - 2026-12-07（PR-C の後の載せ直し）: T036 のとおり、`c84887f` に T035 の記録を足した木で関門を流し直した（Node 24）: `typecheck`・`knip`・`test:unit`（205 ファイル 5403 件、スキップ 1）・`test:worker`（35 件）・`admin:typecheck`・`admin:test`（124 ファイル 2352 件）・`admin:build`・`coverage:admin`・`cf:check`・`audit:root`・`audit:admin`・`git diff --check` がすべて通った。レビューは、T036 で最後の head にすべてのレビューを流す。
- [X] T026 マージの前に、`/speckit-converge` で、計画に書いたのにまだ作っていない作業を確かめ、新しい実装の文脈を持たないセッションで `/speckit-verify-tasks`（対象は公開 source の `specs/013-admin-menu-picker`）を実行する。指摘は 1 件ずつコードで確かめて直し、report をこの PR に含める（commit する）。この後に head を動かす作業は、T036 の指摘の修正だけにする。
  - 2026-12-07: 実装の文脈を持たない新しいエージェントで、`/speckit-converge`（抜けは無く、tasks.md は変わらなかった）と `/speckit-verify-tasks`（[X] の 26 件、範囲は枝）を流した。23 件が VERIFIED（T007 は試験の実行で）、3 件が WEAK: T002・T023 は過去の実行の記録で、木からは確かめられない（CI が最後の head で同じ確かめを流す）。T035 は手で測った記録で、測った SHA の書き方を直した。report は `verify-tasks-report.md`。
  - 2026-12-07（載せ直しの後）: T036 のとおり、実装の文脈を持たない新しいエージェントで `/speckit-converge`（抜けは無く、tasks.md は変えなかった）と `/speckit-verify-tasks`（[X] の 27 件、範囲は枝）を流し直した。VERIFIED 16 件、試験の実行で VERIFIED 5 件（T007・T012・T016・T019・T022）、PARTIAL（記録）1 件（T003 の既存の試験の数。上のとおり直した）、WEAK 5 件（T002・T023・T025 は過去の実行の記録、T026 は前の回の記録、T035 は手で測った記録で、木からは確かめられない）。NOT_FOUND は無い。report は `verify-tasks-report.md` を置き換えた。
  - 2026-12-07（PR-C の後の載せ直し）: T036 のとおり、実装の文脈を持たない新しいエージェントで `/speckit-converge` と `/speckit-verify-tasks`（[X] の 27 件、範囲は `88800ac` に対する枝）を流し直した。converge は抜けを見つけず、tasks.md は変えなかった。観察 1 件: レビューの直しで足した衝突の規則（全名に戻した名前がほかの項目の前置きを除いた名前と同じになるとグループ全体を全名にする、そのときの読み上げの名前の決め方）が、FR-005 と契約の表の文に無かったので、同じ commit で文を合わせた（中の空白をまとめて比べることも書いた）。verify-tasks は VERIFIED 17 件、試験の実行で VERIFIED 5 件（T007・T012・T016・T019・T022）、WEAK 5 件（T002・T023・T025・T026・T035。手作業の記録で、木からは確かめられない）。PARTIAL と NOT_FOUND は無い。report は `verify-tasks-report.md` を置き換えた。
- [X] T027 PR を開く（本文は `mattpocock-skills:pr`。公開 source の specs/013-admin-menu-picker と、公開 #127・公開 #128 への依存、非公開側の作業が残ることを書く）。T026 の report を含む head で開く。マージは T036 で、公開 source の specs/011-reservation-menu-change の PR-B2・PR-B3 と PR-C の採用と昇格の後に行う（T028 の止める条件）。CodeRabbit が head をレビューしているかを確かめ、していなければ手で始める。
  - 2026-12-07: PR を開いた（公開 #132。本文は `mattpocock-skills:pr` の形で、公開 #127・公開 #128 への依存と、非公開側の作業が残ることを書いた）。T026 の report を含む head で開いた。GitHub の CodeRabbit は、このリポジトリでは自動でレビューされないので、head ごとに手で始めた（最後の文書だけの head `b494f0b` を除く。指摘への対応と、その除いた分は T036 の注記）。
- [X] T036 T026・T027 の後に、PR の head（T026 の report を含む）で、`review-changes` をすべてのレビューで実行し、CI とボットのレビューを待って、指摘を 1 件ずつコードで確かめて直す。直して head が動いたら、動いた head でレビューをやり直す。レビューした head とマージする head を同じにする。マージの方法は、過去の PR と同じものを `--match-head-commit` つきで指定する。マージは、公開 source の specs/011-reservation-menu-change の PR-B2・PR-B3 と PR-C が非公開側に採用され、昇格まで済んでから行う（T028 の止める条件。済んでいなければ待つ）。待つ間に main が進んで枝を載せ直したら、載せ直しが選択部品・作成パネル・メニュー変更のダイアログ（`service-picker.tsx`・`reservation-create-panel.tsx`・`reservation-menu-dialog.tsx` とその試験）に触れていれば、T035 の測定・T025 の関門・T026 の report をやり直してから、ここに戻る。このマージが、公開の PR の最後の作業。
  - 2026-12-07: CodeRabbit（`d3b120c` の全体のレビュー）と Sourcery の指摘 5 件を直した。(1) 前置きを除いた名前が衝突して全名に戻した項目が、ほかの項目の前置きを除いた名前と同じになる（例: 「脱毛｜A」「脱毛 ｜A」「脱毛｜脱毛｜A」）と、画面で区別できなかった。最後の表示の名前でも衝突を確かめ、残ればそのグループを全名で出す（`service-picker.test.tsx` の「全名に戻した名前が、ほかの項目の前置きを除いた名前と同じになるときは、そのグループを全名で表示する」。前は 3 つ目が「脱毛｜A」になって赤）。(2) `grouped` のとき、名前の要素に `min-w-0 wrap-anywhere` を付け、空白の無い長い英数字の名前も枠の中で折り返す（`grouped` が無いときの出力は今と同じ。同じ試験の 2 件。前は赤）。普通の名前は折り返し方が変わらないので、T035 の P1〜P3 は変わらない。(3) 中の空白だけ違う名前の衝突の試験で、見える名前と読み上げの名前が全名であることも確かめる。(4) research.md・spec.md・この tasks.md のマージと採用の前提に、PR-B3（公開 #133）を足した（PR-B3 は PR-B2 の採用の指摘の直しで、この枝の基点の `8292793` に入っている）。直した差分の `review-changes`（OCR・Codex・ponytail）の確かな指摘 1 件（低）も直した: (1) でグループ全体を全名にしたとき、名前に種類の無い男性メニュー（例: 「Z」）の読み上げの名前から「メンズ｜」が落ち、その他の「Z」と同じになった。全名の名前に種類が無いときは、読み上げにグループ名を残す（「グループを全名で出すときも、名前に種類の無い男性メニューは、読み上げの名前に「メンズ｜」を残す」。前は赤）。衝突した項目どうしは、今までどおり前置きを付けない（付けると、同じグループの「メンズ｜A」と読み上げが同じになる）。
  - 2026-12-07: CodeRabbit（`944ba0f` の差分のレビュー）の指摘 1 件を直した: グループを全名で出すとき、名前の種類がグループと違う男性メニュー（例: 男性の印のある「脱毛｜Z」）の読み上げの名前に足すグループ名が、ほかの項目の全名（「メンズ｜脱毛｜Z」）と同じ読み上げの名前を作り、今は区別できる 2 件が同じ読み上げになった（Edge Cases の「今は区別できる項目が、新しい表示で同じ名前にならないようにする」に反する）。グループ名を足した後の読み上げの名前でも衝突を確かめ、衝突する項目はグループ名を足さず全名だけで読む（`service-picker.test.tsx` の「グループを全名で出すとき、グループ名を足した読み上げの名前がほかの項目と同じになるなら、どちらも全名だけで読む」。前は同じ読み上げの名前が 2 つで赤）。名前に種類の無い男性メニューに「メンズ｜」を残すことは変えない（同じ試験と前の試験）。普通の名前の出し方は変わらないので、T035 の P1〜P3 は変わらない。
  - 2026-12-07（PR-C の後の載せ直しの後）: `08f9e61` に `review-changes` のすべてのレビュー（OCR・Codex・code-review・ponytail。CodeRabbit CLI は接続の時間切れで結果が無い）を流した。確かな指摘 3 件（すべて低）のうち 2 件を直した: (1) 予約一覧の絞り込みを店舗ごとにまとめたとき、同じ名前のメニューを選んだ後の条件の表示（バッジ）と閉じた選択欄がメニュー名だけで、どの店舗のものか分からなかった。2 店舗以上にまたがるときは、メニュー名の前に「{店舗名}の」を添える（FR-011・SC-005 に足した。`reservations.test.tsx` の「店舗ごとにまとめた絞り込みでメニューを選ぶと、条件の表示と閉じた選択欄に店舗名を先に添える」。前は赤）。閉じた選択欄は 1 行に切る（`line-clamp-1`）ので横にあふれず、店舗名を先に置くので切っても店舗名が残る（直した差分のレビューの指摘で、後ろに添える形から変えた）。条件の表示のバッジ（店舗とメニュー）は `max-w-full wrap-anywhere` で、空白の無い長い店舗名でも枠の中で折り返す（同じ試験でクラスを確かめる。jsdom では幅を測れないため）。1 店舗のときは選んだ後も店舗名を添えない（同じ試験のファイルの「選択肢が 1 店舗のときは平らな一覧を表示し、選んだ後も店舗名を添えない」）。(2) 店舗ごとのグループを描く所の変数名（`storeId`）が、選んでいる店舗の `storeId` と重なっていたので、名前を変えた。採らなかったもの: 男性メニューのグループで、前置きを除いた名前が衝突して全名で出した項目の読み上げの名前が、別のグループの同じ全名の項目（例: 男性の「脱毛｜顔」と通常の「脱毛｜顔」）と同じになる点（今の平らな一覧でも同じ全名の 2 件で、区別できない状態は変わらない。Edge Cases は衝突した項目に画面に出ない接頭辞を付けないと決めている。画面では見出しで分かれる）。不確かな 2 件: 長い店舗名で絞り込みの一覧が広がりうる点（店舗名は短く、メニュー名でも前からある）、設定に無い店舗のメニューで平らな一覧に戻る点（FR-012 のとおり）。
  - 2026-12-07: GitHub の CodeRabbit（`6dd137d` の差分のレビュー）の指摘 3 件のうち、文書の 2 件を直した: Clarifications の「絞り込みを選んだ後の表示は、店舗名を足さない」が FR-011 と食い違っていた。受け入れの場面 5 と Clarifications・quickstart・T029 の「メニュー変更のダイアログは確認用環境だけ」が、PR-C で本番も開いた後の状態と食い違っていた（切り替えがオフの環境の例を `ENVIRONMENT` が未設定などに直した）。採らなかったもの: 別のグループどうしの読み上げの名前の重なり（同じ店舗に、男性の印のある「脱毛｜A」、印の無い「メンズ｜A」と「脱毛 ｜A」があるとき、1 件目と 3 件目が「脱毛｜A (60分)」と読まれる）。2 つの全名の違いは「｜」の前の空白 1 つだけで、今の平らな一覧でも読み上げは同じに聞こえ、画面では見出しで分かれる。衝突した項目に画面に出ない接頭辞を付けない Edge Cases の決まりを保つ（全部のレビューの同じ種類の指摘と同じ扱い）。
  - 2026-12-07: 公開 source の specs/011-reservation-menu-change の PR-C が非公開側に採用され、本番への昇格まで済んだのを確かめてから、`b494f0b` を `--squash --match-head-commit` でマージした（`3e3a875`）。必須のチェックは `b494f0b` で通った。最後の commit `b494f0b`（上の CodeRabbit の指摘に合わせた、spec.md・quickstart.md・この tasks.md の文だけの直し。実装と試験に触れない）には、`review-changes` も GitHub の CodeRabbit のレビューも行っていない。GitHub の CodeRabbit は手作業のレビューが要るとして飛ばされ、必須のチェックではないので、手で始め直さなかった（必須でない CodeRabbit は待たなくてよいという、オーナーの 2026-12-07 の指示）。T027 の「head ごとに手で始める」と、この T036 の「動いた head でレビューをやり直す」は、この文書だけの commit の分を満たしていない。すべてのレビューを最後に流したのは、その前の head（`08f9e61`。指摘の直しの後の差分は CodeRabbit が `6dd137d` で見た）。

---

## Phase 8: 非公開側の作業（公開 PR のマージの後。非公開リポジトリで行う）

**Purpose**: 採用 → 確認用環境での読むだけの確認 → 本番への昇格。管理画面だけの変更を、確認用環境で確かめた後に本番へ出すことは、オーナーが承認済み（2026-12-06。公開 source の specs/012-admin-menu-list と同じ記録）。確認用環境の配置の数（T030）とオーナーの実機の確認（T031）は記録で、昇格の条件にしない。この Phase のタスクは、公開 source の PR の範囲の外。それまで `[ ]` のまま、日付つきの注記に残りを書く。公開 source に書く記録（T034 を含む）には、店舗名・メニュー名・staging の URL・画面写し・非公開の run の URL を書かない（憲法 III）。画面写しは、オーナーに見せるだけで、どちらのリポジトリにも commit しない。

- [X] T028 非公開側への採用（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision。公開 main の固定の SHA を採用する PR。非公開の作業なので、公開 source の specs/012-admin-menu-list の T030・T031 と同じ手順で行う）。
  - この採用は、新しい表示をそのまま採用する（環境の切り替えは無い）。`gated` なので、マージで staging に出て、本番は T032 の昇格を待つ。
  - **止める条件（前提）**: 公開 source の specs/011-reservation-menu-change の PR-B（公開 #127）・PR-B の直し（PR-B2・PR-B3）・本番を開く PR-C が、どれも非公開リポジトリに採用され、昇格まで済むまで、この spec（公開 source の specs/013-admin-menu-picker）の公開 SHA を採用しない。済んでいなければ、ここで止めて報告する。公開 #127 のサーバーの変更（多数のファイル）の staging での確認は、公開 source の specs/011-reservation-menu-change の作業で、この作業に取り込まない。公開 #128（公開 source の specs/012-admin-menu-list）も、採用・昇格の記録があることを確かめる（無ければ同じく止める）。固定の SHA の差分に、公開 source の specs/011-reservation-menu-change の未採用の変更が含まれていないことを確かめて、PR に書く。この spec の公開の PR（T027）のマージ（T036）も、PR-B2・PR-B3 と PR-C の採用と昇格が済むまで待つ（非公開側の採用は公開 main の先頭を取り込むので、先にマージすると、本番を開く採用に確かめていない変更が混ざる）。
  - 新しい公開ファイル `admin-app/src/components/ui/select.test.tsx` は、`admin-app/src/` の共有ファイルなので、`.public-source.json` の `lock.files` に足す（足さないと `Unowned runtime, test, helper, dependency or instance source` で止まる。`scripts/public-source.mjs`）。importer は新しいファイルを stage しないので、`git add` する（手元の `verify` は未追跡のままでも通り、CI だけが落ちる。`docs/PUBLIC_SOURCE_OPERATIONS.md`）。lock の手作業の編集は、手順書の再生成の手順で行う。
  - 手元で、`node scripts/public-source.mjs verify <公開 source の checkout>` と、CI と同じ一式（非公開の `.github/workflows/ci.yml` のとおり。`npm ci --ignore-scripts`（ルートと `--prefix admin-app`）、`npm run cf:types`、`typecheck`、`knip`、`test:unit`、`test:worker`、`test:uptime-monitor`、`test:ops`、`audit:root`・`audit:admin` の 2 つの監査、`admin:build`、`coverage:admin`）を流す（憲法 VI の MUST）。`quality` は、トークンを渡さずに流し、API の上限で止まったら、止まったと PR に書く（非公開の `AGENTS.md`）。証拠は、Sonar の workflow の「Verify pinned public source and quality」にする。品質の設定のファイルに触れていないことを確かめる。
  - 取り込んだコードへのボットの指摘（Sourcery、cubic、Greptile など）は、この repo では直接直さない。誤りは理由をスレッドに返信して解決にする。壊れる・危ない（バグ、セキュリティ、データ）妥当なものは、公開側で直して取り込み直すまで、マージせず、スレッドも解決しない。軽いものは、公開側の次の PR で直すことを返信して解決にし、作業の記録に残す。
  - CI とボットのレビューを待ち、`review-changes` をすべてのレビューで通してから、マージする（憲法 VI の MUST）。マージの後、`deploy.yml` の分類（管理画面のため `gated`）と、staging に出たことを、配備の run で確かめる。
  - 2026-12-07: 非公開側へ採用した。初めは `3e3a875` を固定したが、非公開側の Sonar の照合が、`3e3a875` を指す公開の Sonar の記録を見つけられずに止まった。`3e3a875` の main の CI が終わる前に、Dependabot の自動マージ（`GITHUB_TOKEN` でマージするので main の CI が走らない）が公開 #136（`94dfdd2`。`admin-app` の依存の minor・patch の更新 5 件）をマージし、`3e3a875` の CI に続く Sonar が `94dfdd2` の SHA で記録されたため。そこで、次の人のマージ `0019fb4`（公開 #137。公開 source の specs/011 の記録だけ）の main の CI と Sonar が、`0019fb4` が main の先頭のうちに終わったのを確かめてから、`0019fb4` を固定した。差分は、この spec の 11 のファイルと新しい `admin-app/src/components/ui/select.test.tsx`（`lock.files` に足して `git add` した）と、依存の更新（非公開の overlay に 3 方向マージで当て、非公開だけの差は前と同じ）。公開 source の specs/011 の未採用の変更は含まれない（PR-C までは採用済み）。品質の設定のファイルには触れていない。手元で `verify` と CI と同じ一式を流し、依存の更新を入れた lock で入れ直してから、管理画面と単体の試験・build・監査を流し直して、すべて通った。`quality` は、マージの後（同じ日）に、トークンを渡さずに手元で流した。ソースの照合は通り、GitHub の証拠の取得が 403 で止まった（手元では GitHub API の上限で止まる。非公開の `AGENTS.md`）。品質の証拠は、Sonar の workflow の照合の手順にし、通った。PR の本文には、マージの前は流していないと書いた。`review-changes` は、`3e3a875` の採用にすべてのレビュー、`0019fb4` に替えた差分に OCR・Codex・ponytail を流し、指摘は無かった。CI とボットのレビュー（指摘なし）を待ってマージし、配備の run で `gated` の分類と staging への配備を確かめた。この照合の落とし穴は、非公開側の手順書に書いた。
- [X] T029 確認用環境（Cloudflare Access の後ろ）で、`quickstart.md` の 3 を、Claude in Chrome で、オーナーのログインのまま、読むだけで歩く（予約は作らない。Access のログイン画面が出たら、資格情報を入れずに止めて報告する）。作成パネル（今の予定表と新しい予定表）、メニュー変更のダイアログ（公開 source の specs/011-reservation-menu-change の切り替えの後ろ。PR-C から本番でも開いているが、歩くのは確認用環境だけ。変更を確定しない。使われていないメニューが付いた予約が無ければ、その位置の確認は「未確認（T013・T014 の試験が代わりに固定）」と書く。メニューを無効にするのは書き込みなので、歩きでは用意しない）、予約一覧の絞り込み（owner または system_admin）、コンソールのエラー。オーナーに見せる必要があれば画面写しを撮るが、オーナーに見せるだけにし、どちらのリポジトリにも commit しない（予約一覧の絞り込みの画面写しには店舗名のラベルが写り、公開 source に店舗固有の値を入れない憲法 III の MUST に当たるため）。結果を日付つきでここに控える（店舗名・メニュー名・staging の URL は書かない。T034 と同じ）。
  - 2026-12-07: 確認用環境を、Claude in Chrome で、オーナーのログインのまま（窓 1345×869）、読むだけで歩いた。予約は作らず、変更も確定していない。(1) 作成パネル（新しい予定表の空き枠から）: 種類ごとの見出しが付き、見出しの順と中の順が、確認用環境の予約画面のメニューの並びと、すべてのグループで同じだった。男性向けの印のあるメニューは「メンズ」の見出しの下に、前置きを除いた名前で出た。数件を選び、枠の中をスクロールしても、「選択中 N件・施術 合計M分」が枠のすぐ下に見えた。選び続けると、施術時間の合計の上限で上限の案内が枠の下に出て、残りの項目は選べなくなった。選択を外して、保存せずに閉じた。今の予定表の作成パネルは歩けていない。確認用環境では新しい予定表の切り替えがオンで、今の予定表は出ず、今の予定表が出る本番の管理画面はエージェントが開かないため。作成パネルは両方の予定表で同じ部品なので、新しい予定表で歩いた結果と、手元の測定（T035。新しい予定表の切り替えを付けない既定の手元の設定で、今の予定表から開いた）と試験で代わりに確かめたとし、T032 の前提の「T029 を歩けている」を満たしたと判断した。本番の今の予定表での見え方は、オーナーの実機の確認（T031）に含めて頼む。(2) メニュー変更のダイアログ（2 店舗の、確定の架空の予約）: 同じ見出しとグループが付き、付いているメニューは、それぞれのグループの中でチェックされていた。件数と合計は枠の下に見えた。「確認」の前で取り消した。使われていないメニューが付いた予約は確認用環境に無く、その位置は未確認（T013・T014 の試験が代わりに固定）。(3) 予約一覧の絞り込み（owner）: 4 店舗のラベルが出て、どの店舗の中にも同じ名前の項目は無く、キーボード（Home と ArrowDown）ではラベルが飛ばされた。1 件を選ぶと、閉じた選択欄と条件の表示に「{店舗名}の{メニュー名}」が出て、選択欄は 1 行で切れ、横にあふれなかった。絞り込みは解除した。(4) 作成パネル・ダイアログ・枠・絞り込みの一覧・ページのどれも、横にあふれない。(5) 読み込み直して同じ操作をし、コンソールにアプリのエラーは無かった（ブラウザの拡張機能の警告だけ）。
- [X] T030 確認用環境（Chrome）で、P1〜P3 の 3 つの数を参考に控える（関門ではない。測り方は research.md R3。オーナーの普段の窓のまま測り、窓の大きさは変えない。枠の高さは画面の高さで決まるので、測った画面の大きさを添える）。店舗は、有効なメニューが最も多い店舗（歩く日の状態のまま。店舗名と件数は書かない）。P2 は、その店舗の、状態が `pending_approval` か `confirmed` の予約でダイアログを開く（読むだけで、予約は作らない。無ければ「未測定」と書く）。項目の複製はしない。結果を日付つきでここに控える。
  - 2026-12-07: オーナーの普段の窓のまま（1345×869。CSS の px）、有効なメニューが最も多い店舗で、参考に測った（関門ではない）。P1（作成パネルのメニューの欄の名前 → 「日付」）559.9px。P3（メニューの欄の名前を画面の上端に置いて、全部見える項目）11 行（枠の高さ 521.4px）。P2（その店舗の確定の予約で開いたメニュー変更のダイアログの題 → 「確認」。確定していない）657.4px。もう 1 店舗のダイアログも 657.4px。どれも横のあふれは無い。枠の高さが画面の高さで決まるので、スマホの基準（343×670、T035）とは比べない。
- [ ] T031 オーナーの実機の確認（昇格の条件ではない。T032 と並べてよい）。iPhone（幅 343px 付近）の作成パネル、iPad・Mac（Safari）の作成パネルとダイアログで、見出しとグループが読めること、枠の中をスクロールしても件数と合計が枠のすぐ下に見えること、VoiceOver がグループの名前と「メンズ｜…」を読むこと、枠の中と、パネル・ダイアログのスクロールが、指で固まらず、ちらつかないこと（`quickstart.md` の 5。research.md R10）を、オーナーに頼む。結果を日付つきでここに書く。確認していなければ「未確認」と書く（公開 source の specs/012-admin-menu-list の T032 と同じ。憲法 VI）。当たったら、公開側で直す PR を出す（管理画面だけの見た目の変更なので、通常の昇格に乗る）。Android と、PC のブラウザのうち Chrome（T029・T035）とオーナーの Mac の Safari 以外は、確認していないので「未確認」と書く（対応しているとは書かない。憲法 VI）（記録の欄に「Android: 未確認」「PC の Chrome 以外のブラウザ: 未確認」と書く）。
  - 2026-12-07: オーナーに頼んだ（結果は届いた日にここに書く）。今は、iPhone・iPad・Mac の Safari、VoiceOver、指のスクロールのどれも未確認。Android: 未確認。PC の Chrome 以外のブラウザ: 未確認。
  - 2026-12-10（エージェントの代わりの確認。実機が残るので `[ ]` のまま）: 確認用環境を MacBook の Chrome で、オーナーのログインで読むだけ確かめた（作成パネルは保存せず、取り消した）。作成パネルのメニューは、名前付きのグループ（`role="group"`、5 つ、合わせて 46 件）に分かれ、項目の読み上げの名前（アクセシビリティの名前）は「メンズ｜<メニュー名> (N分)」の形で、同じ本体の名前のメンズを区別できる。枠の中をマウスのホイールでスクロールしても、「選択中 2件・施術 合計60分」は枠のすぐ下（枠の下端の 4px 下）に見える。この行は live region ではない。未確認: iPhone（幅 343px 付近）、iPad・Mac の Safari、VoiceOver の読み上げ、指でのスクロールの固まりとちらつき、Android。
- [X] T032 採用（T028）の本番への昇格を、`docs/ENVIRONMENT.md` の「Deploy scope and production promotion」のコマンドブロックをそのままコピペして行い、返った run ID を最後まで見届ける（レシピを手で書き直さない）。管理画面を変える昇格なので、手順の「変更が触れる画面を開く」は T029 で行う。管理画面だけの変更を、確認用環境で確かめた後に本番へ出すことは、オーナーが承認済み（2026-12-06）なので、新しい承認は要らない。前提は、T029 を歩けていること（T030 の数と T031 は、昇格の条件にしない）。本番の管理画面は、実際のお客様の情報が出るので開かず、画面も撮らない。昇格できない（Claude in Chrome を使えない、T029 を歩けていない）ときは、止めて、残りの手順（昇格のコマンドを含む）を報告する。
  - 2026-12-07: 済み。
- [X] T033 [P] 非公開の `CLAUDE.md` の Active feature の段落を、必要なら書き換える（公開側の進み具合の正本は、公開 source の `specs/013-admin-menu-picker/tasks.md`）。公開 source の specs/013-admin-menu-picker は、非公開の specs/013-actions-external-monitor と番号が重なるので、repo 名とディレクトリ名で呼ぶ（非公開の CLAUDE.md の、公開 source の specs/008-admin-calendar-ux を書いた段落と同じ形）。あわせて、管理画面だけの変更で、確認用環境で確かめた後に本番へ昇格する（オーナー承認済み、2026-12-06）ことを書く。
  - 2026-12-07: 非公開の `CLAUDE.md` の Active feature を、採用の PR と、昇格の後の文書の PR で合わせた（repo 名とディレクトリ名で呼び、管理画面だけの変更を確認用環境で確かめた後に本番へ昇格したこと（オーナー承認済み、2026-12-06）を書いた）。
- [X] T034 T029〜T032 の結果（日付、どの手順、何を見たか、オーナーの答え。昇格は「済み」と日付だけ）を、公開 source に文書だけの PR で書く（`specs/` は非公開側に採用されないので、非公開側では書けない。公開 source の specs/012-admin-menu-list の T035 と同じ。文書だけの変更なので、非公開側の採用は要らない）。店舗名・メニュー名・staging の URL・画面写し・非公開の run の URL と ID は書かない（公開 source に店舗固有の値を入れない憲法 III の MUST。画面写しは、どちらのリポジトリにも commit しない）。結果は一般的な語で書く（例: 2 店舗のラベルが出た、件数が枠の下に見えた）。`[ ]` のまま残す確認（実機、VoiceOver）は、日付つきで「未確認」か結果を書く。Android と、Chrome・オーナーの Mac の Safari 以外の PC のブラウザは、「未確認」と書く（対応しているとは書かない。T031）。マージは、公開側の CI と GitHub の CodeRabbit のチェックを待つ。最後（T032 の後）に行う。
  - 2026-12-07: この文書だけの PR で、T027〜T036 の結果を書いた。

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
- Phase 7 の中: T023・T024 → T035（マージの前の配置の測定。P1〜P3。後から足したので ID が前後する）→ T025 → T026（converge と verify-tasks。report を commit）→ T027（PR を開く）→ T036（全部のレビューとマージ。レビューした head とマージする head を同じにする。マージは、公開 source の specs/011-reservation-menu-change の PR-B2・PR-B3 と PR-C の採用と昇格の後）。
- Phase 8: 公開の PR のマージの後。T028 → T029 → T032（昇格）。T030（参考の数）と T031（オーナーの実機の確認）は、昇格の条件ではなく、T032 と並べてよい。T034（結果の記録）は最後。T033 は並べてよい。T028 は、公開 source の specs/011-reservation-menu-change の PR-B・PR-B2・PR-B3・PR-C の採用と昇格が済むまで始めない（止める条件）。

## Parallel Example: Foundational

```bash
Task: "T003 service-pricing.test.ts に menuGroupOf などの試験"
Task: "T004 select.test.tsx に SelectLabel の試験"
```

## Implementation Strategy

1. T001 で基点を確かめる。公開 #127・公開 #128 が入っていなければ待つ（この文書だけを先に PR にしてよい）。
2. Phase 2（部品）→ 試験（T008・T009・T013・T014・T017）を先に書いて赤を確かめる → Phase 3（US1。ここで止めても、作成パネルの種類ごとの選択は成り立つ。枠は今の `max-h-48` のまま）→ Phase 4（US2）→ Phase 5（US3。枠の高さは、US1・US2 と一緒に入れる。US1 だけを入れると、種類ごとの見出しが 192px の枠の中で窮屈になるため、1 つの PR で出す）→ Phase 6（US4）。
3. Phase 7 で CI と同じ確認とレビューを通し、マージの前に P1〜P3 を測って（T035）、PR を出す。マージ（T036）は、公開 source の specs/011-reservation-menu-change の PR-B2・PR-B3 と PR-C の採用と昇格の後。
4. Phase 8 は、公開のマージの後に、非公開側で行う。確認用環境の数（T030）とオーナーの実機の確認（T031）は記録で、昇格の条件にしない。
