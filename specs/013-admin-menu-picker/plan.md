# Implementation Plan: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Branch**: `013-admin-menu-picker` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/013-admin-menu-picker/spec.md`

基点: 文書は公開 main の `f946b90`（2026-12-07）の上にある。実装の基点は、公開 source の specs/011-reservation-menu-change（PR-B は公開 #127。`ServicePicker`）が入った後の公開 main。公開 source の specs/012-admin-menu-list（公開 #128。設定の応答の並びと絞り込みの規則）はマージ済み。コードの引用（行番号）は、公開 #127 の head と公開 #128 の内容に基づく（head は動くので SHA は書かない）。実装の最初の作業で、引用が基点と合うかを確かめ直す（tasks.md の T001）。この spec（公開 source の specs/013-admin-menu-picker）は、非公開の specs/013-actions-external-monitor と番号が重なるので、ほかの spec・PR は、リポジトリ名とディレクトリ名で書く。

## Summary

管理画面の 3 つのメニューの選択（予約作成パネル、メニュー変更のダイアログ、予約一覧の絞り込み）を直す。前の 2 つは、公開 #127 が作った共通の `ServicePicker` を直す。

1. **種類ごとのグループ**: お客様の予約画面と同じ規則（メンズ向けの印 → 名前の最初の「｜」の前 → 「その他」）でまとめ、グループが 2 つ以上のときだけ見出しを出す。規則は `admin-app/src/lib/service-pricing.ts` の `categoryOfName` の隣の関数 1 つにし、予約画面の規則から導いた場合の表を試験で固定する（[research.md](research.md) R1・R2）。
2. **高さ**: 内側の枠は残し、高さの上限を 192px（`max-h-48`）から `max-h-[60dvh]` に上げる。グループと見出しは枠の中。選択中の件数・合計・上限の案内は、今と同じく枠の下。2026-12-07 に手元の試作で、今の表示・枠なし・高い枠を測って決めた（R3）。
3. **予約一覧の絞り込み**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして店舗名を選べないラベルにする。`components/ui/select.tsx` に `SelectLabel` を足す（R5・R6）。

部品には、任意の prop `grouped` を 1 つと、項目の任意の `mensMenu` を足す。`grouped` を渡さない呼び出しは、今と同じ出力。作成パネルとメニュー変更のダイアログが渡す（ほかの呼び出しは無い。設計の概要の 3）。環境の切り替えは無く、新しい表示は全環境で同じ。サーバー・API・migration・データ・お客様の画面は変えない。確定で送る内容は変わらない（[contracts/picker-component.md](contracts/picker-component.md)）。本番へは、公開 source の specs/012-admin-menu-list と同じ流れ（確認用環境で確かめた後に昇格。オーナー承認済み、2026-12-06）で出す（下の I・VIII）。

## Technical Context

**Language/Version**: TypeScript 7（`tsc`）、Node 24・npm 12.2.2（`engine-strict`）

**Primary Dependencies**: 管理画面は React 19、TanStack Query 5、Radix（Select・Dialog）、Tailwind。新しい依存は足さない。

**Storage**: なし（サーバーの変更なし、保存なし）。

**Testing**: Vitest 4。管理画面は Testing Library（jsdom）。`@/test-utils/hook-mocks` のモック。`test/design-tokens-parity.test.ts` が管理画面の source 全体の色・chromatic の utility を見張る。jsdom は配置を計算しないので、配置（P1〜P3）はマージの前に手元の build で測り（R3、tasks.md T035）、試験は構造・クラス・読み上げの木で固定する。

**Target Platform**: 管理画面（iPhone・iPad・Mac・PC のブラウザ）。幅 343px とノート PC の幅が基準。

**Project Type**: SPA（`admin-app/`）の変更だけ。

**Performance Goals**: 描画はメニュー数十件の 1 回の分類（O(n)）。数の目安は置かない。

**Constraints**: 確定で送る ID の列・選択の上限（12 件・235 分）・無効のメニューの再追加不可は変えない。画面側で並べ替えない。色は意味のある token だけ。`select.tsx` は追加の export だけ。`ServicePicker` は追加の任意の prop だけ（渡さない呼び出しは今と同じ出力）。

**Scale/Scope**: 店舗あたり数十件のメニュー、作成 1 件につき選択 1 回。変更する source は 6 ファイル前後（[Source Code](#source-code-repository-root)）。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 確かめ | 結果 |
|---|---|---|
| I. 本番を壊さない | サーバーも書き込みも変えない。確定で送る内容は同じ（試験で固定）。環境の切り替えは無く、新しい表示は全環境で同じ。「新しい画面と新しい書き込みの経路は、staging だけで有効になる切り替えの後ろに置く」の MUST は、この機能に当たらない。新しい画面も書き込みの経路も無く、既存の 3 つの画面の見た目が変わるだけで、それは VIII（追加の任意の prop と、記録した承認）で扱う。配置は、マージの前に手元の build で測る（P1〜P3。tasks.md T035）。本番へ出るのは、確認用環境の読むだけの歩きの後の昇格（`gated`）で、管理画面だけの変更を確認用環境で確かめた後に本番へ出すことは、オーナーが承認済み（VIII）。お客様に届く文言・本番のデータ・費用は変わらない。メニュー変更のダイアログは、公開 source の specs/011-reservation-menu-change の切り替えの後ろ（確認用環境だけ）のまま。`gated` なので、マージの後、非公開側への採用・staging の確認・本番への昇格まで 1 つの作業にする（非公開側の作業。tasks.md の Phase 8）。 | 合格 |
| II. 計画してから作る | spec → clarify → plan → tasks の順。高さの置き方（R3）は、手元の試作の測定で先に決め、文書は 1 つの設計だけを書く。マージの前の測定（tasks.md T035）が P1〜P3 を満たさなければ、マージせず、直し方が設計を変えるなら先に spec・plan を直す。 | 合格 |
| III. 公開と非公開を分ける | 実装・試験・レビューは公開 source。非公開側は固定の SHA の採用、staging の確認、昇格。公開に店舗の値・個人情報を入れない（試験の店舗・メニューは架空）。 | 合格 |
| IV. データ・個人情報 | 書き込みなし、ログなし。試験と staging の確認は架空のメニューと、読むだけの操作（予約は作らない）。本番の管理画面は開かない。 | 合格 |
| V. migration の互換 | migration なし。 | 合格（対象外） |
| VI. 試験と証拠 | 新しい振る舞いごとに、基点（公開 #127・公開 #128 の後の main）で失敗する試験を先に書く（tasks.md の各 Tests）。既存の試験は期待値を変えず緑のまま。型検査・単体・knip・build・色の試験を関門にする。`review-changes`（commit の前は OCR・Codex・ponytail、Phase 2 の Checkpoint の commit も同じ。マージ前は全部）。非公開側の採用も、CI と同じ一式と Sonar の証拠を通す（T028）。実機の確認はオーナーの結果を tasks.md に書き、確認していなければ「未確認」。 | 合格 |
| VII. 認可と安全な書き込み | 認可・書き込みを触らない（管理画面の表示だけ）。`docs/admin-authz-matrix.md` は変わらない。 | 合格（対象外） |
| VIII. 画面の品質 | 色は `border`・`text-muted-foreground` など意味のある token。見出しの `<p>` は `pt-2 pb-1 text-xs font-medium text-muted-foreground`（contracts 2。ライト #6E6E73 と #FFFFFF で約 5.1:1、ダーク #A1A1A6 と #1C1C1E で約 6.6:1）。コントラストは今の項目と同じ token の系統で、新しい色の組ではないので、新しいコントラストの試験は足さず、見出しの `<p>` が `text-muted-foreground` と `text-xs` を持つことを試験で固定する（T008）。キーボード（Tab の順は今のまま。見出しは貼り付けないので、フォーカスした項目を隠すものが無い）、読み上げ（グループの名前、見出しは heading にしない、同じ名前の項目はチェックボックスの名前で区別できる）、動きを足さない、ダーク表示は token が追従する。文言は新しく作らない（種類の名前と店舗名だけ）。共有部品: `select.tsx` は追加の export だけ。`ServicePicker` は、追加の任意の prop `grouped` と、項目の任意の `mensMenu` だけを足し、渡さない呼び出しは今と同じ出力（1 つ目の MUST を満たす）。作成パネルとダイアログが渡すので、本番の作成パネルと予約一覧の絞り込みの見た目が変わる（グループ・見出し・高い枠、店舗のラベル）。これは、オーナーの依頼（「管理画面からメニューを選択する時に選択しずらいからそこも改善して」。2026-12-06）と、確認用環境で確かめた後に本番へ出すことの承認（公開 source の specs/012-admin-menu-list の spec.md Clarifications と plan.md が記録する承認）の範囲で、憲法 VIII の 2 つ目の文「先にオーナーに確かめる」を満たす。 | 合格（`ServicePicker` は追加の任意の prop、`select.tsx` は追加の export。2 つ目の文は記録した承認で満たす） |

Phase 1 の後の見直し: 設計（[contracts/picker-component.md](contracts/picker-component.md)）は上の表のとおり。憲法を破る点は無い。

## 設計の概要

### 1. グループ分けの部品（`admin-app/src/lib/service-pricing.ts`）

`categoryOfName`・`bodyOfName` の隣に足す（R1・R2）。

- `menuGroupOf({ name, mensMenu })`: `mensMenu` なら `"メンズ"`、そうでなければ `categoryOfName(name) ?? "その他"`。
- `nameWithoutCategory(name)`: `categoryOfName` が null なら全名、そうでなければ最初の「｜」の後ろの前後の空白を除いた部分。空になれば全名。
- `groupMenus(items)`: サーバーの並びを保ち、最初の登場順のグループの並び `{ group, items }[]` を返す。
- `groupMenusByStore(services, stores)`: 予約一覧の絞り込み用。店舗は `services` での最初の登場順（`stores` の順ではない。`stores` は店舗名の順で返り、サーバーのメニューの並びは店舗の ID の昇順なので、公開 source の specs/012-admin-menu-list が決めた今の並びを保つため）、店舗名は `stores` から引く、`stores` に無い店舗のメニューが 1 件でもあれば `null`（起きない場合の保険。呼び出し側は平らな一覧にする）。メニューを 1 件も持たない店舗は出さない。

### 2. 選択部品（`service-picker.tsx`、公開 #127 が作る）

[contracts/picker-component.md](contracts/picker-component.md) のとおり。

- 引数に任意の `grouped`、項目に任意の `mensMenu`。`grouped` が無ければ、今と同じ出力（平らな一覧、`max-h-48` の枠、全名。名前の「｜」と `mensMenu` を見ない）。`grouped` のとき、`groupMenus` の結果が 2 グループ以上なら、グループごとに `<div role="group" aria-labelledby>` と見出しの `<p id>`。「その他」以外のグループの項目の名前は `nameWithoutCategory`。前置きを除いた項目と印のある項目には、画面に出ない `<span className="sr-only">{グループ名}｜</span>` を名前の先頭に置き、読み上げの名前を「脱毛｜A (60分)」「メンズ｜A (60分)」にして、同じ本体の名前を区別する（契約の 2）。「その他」のグループ（名前が「その他｜X」のメニューを含む）は、前置きを除かず全名で、接頭辞も付けない。同じグループの中で、前置きを除いた名前が同じになる項目は、どれも全名で出し、接頭辞も付けない（契約の 2）。1 グループのときは、項目の構造と全名が今と同じ平らな DOM（枠の高さだけが変わる）。
- `grouped` のとき、一覧の枠の `max-h-48` を `max-h-[60dvh]` に替える（`overflow-y-auto` は残す）。グループと見出しは枠の中。見出しは貼り付けない（`sticky` にしない。R3）。
- 選択中の要約・上限の案内・超過の警告・利用不可の案内は、`grouped` の有無に依らず、今と同じく枠の後ろ（`fieldset` の中、通常の流れ）。`id`・`role`・文言・条件は変えない。

### 3. 呼び出し側

- `reservation-create-panel.tsx`: `<ServicePicker>` に `grouped` を渡す 1 行を足す。`storeServices` は `settings?.services` の `Service`（`mensMenu: boolean` を必ず持つ。`admin-app/src/types/api.ts`）をそのまま絞り込んで `services={storeServices}` で渡すので、`ServiceChoice` に任意の `mensMenu` を足せば印は部品に届く（試験で固定）。型が通らないときだけ、`mensMenu` を渡す 1 行も足す。パネル（Sheet）の枠は変えない。
- `reservation-menu-dialog.tsx`: `<ServicePicker>` に `grouped` を渡し、`ServiceChoice` の組み立てに `mensMenu: s.mensMenu`。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は変えない。入口は、公開 source の specs/011-reservation-menu-change の切り替えの後ろのまま。
- ほかの呼び出しは無い（公開 #127 のマージの後の公開 main で、`ServicePicker` を使うのは上の 2 つと `service-picker.test.tsx` だけ。2026-12-07 に確かめた。T001 で確かめ直す）。予約一覧の絞り込み（`pages/reservations.tsx`）は Radix の `Select` で、この部品を使わないので、`grouped` は関係しない。

### 4. 予約一覧の絞り込み（`pages/reservations.tsx`、公開 #128 が直した）

[research.md](research.md) R5・R6。選択肢（有効、または今選んでいる無効）を `groupMenusByStore` に通し、結果が店舗 2 つ以上のとき `SelectGroup` + `SelectLabel`、それ以外（1 つ、または `null`）は今と同じ平らな `SelectItem`。`components/ui/select.tsx` に `SelectLabel`（Radix の `Select.Label` の薄い包み。`pl-8` で項目の文字に揃える）を足す。

### 5. 範囲外

検索ボックス、選んだメニューのチップ、折りたたみ、種類の並びの設定、メニュー一覧の画面、お客様の予約画面、サーバー・API・migration。検索・チップ・折りたたみは、公開 source の specs/012-admin-menu-list が後の spec に回したもので、この spec は種類ごとの見出しだけを行い、残りは今は要らないと判断した（spec.md の Clarifications）。予約一覧のメニューの絞り込みを停止中（無効）のメニューで引くことは、公開 source の specs/012-admin-menu-list の FR-009 のとおり（選んでいる間だけ「 (停止中)」つきで出す）のまま変えず、別の依頼があれば別の spec にする。

## Project Structure

### Documentation (this feature)

```text
specs/013-admin-menu-picker/
├── spec.md
├── plan.md
├── research.md
├── quickstart.md
├── contracts/
│   └── picker-component.md
├── checklists/
│   └── requirements.md
└── tasks.md
```

### Source Code (repository root)

```text
admin-app/src/lib/service-pricing.ts                       # menuGroupOf・nameWithoutCategory・groupMenus・groupMenusByStore
admin-app/src/lib/service-pricing.test.ts                  # 予約画面の規則から導いた場合の表、並び、店舗のグループ
admin-app/src/components/schedule/service-picker.tsx       # grouped の prop、グループ・見出し・高い枠（公開 #127 が作る）
admin-app/src/components/schedule/service-picker.test.tsx
admin-app/src/components/schedule/reservation-create-panel.tsx        # grouped を渡す 1 行
admin-app/src/components/schedule/reservation-create-panel.test.tsx   # 印が部品に届くこと
admin-app/src/components/schedule/reservation-menu-dialog.tsx        # grouped と mensMenu を渡す
admin-app/src/components/schedule/reservation-menu-dialog.test.tsx
admin-app/src/components/ui/select.tsx                     # SelectLabel を追加（追加の export だけ）
admin-app/src/components/ui/select.test.tsx                # 新しい試験（SelectLabel）
admin-app/src/pages/reservations.tsx                       # 絞り込みの店舗のグループ（公開 #128 が直した）
admin-app/src/pages/reservations.test.tsx
```

**Structure Decision**: 今の管理画面の構成のまま。新しいファイルは `select.test.tsx` だけ（まだ無ければ）。

## 検証

- 管理画面: `npm run admin:test`、`npm run admin:typecheck`、`npm run admin:build`（build の出力を commit しない）
- ルート: `npm run test:unit`（`test/design-tokens-parity.test.ts` を含む）、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`
- 既存の試験（選択の上限、注意の文、確定で送る ID、1 グループの構造と名前）が、期待値を変えずに緑のまま（`service-picker.test.tsx` の既存の試験は `grouped` を渡さない。呼び出し側の既存の試験（`reservation-create-panel.test.tsx`・`reservation-menu-dialog.test.tsx`・`admin-app/src/pages/schedule.test.tsx`）は、メニュー名に「｜」が無く、`mensMenu: true` の service を印の無い service と混ぜず、1 グループになる。T001 で載せ直した後も確かめる）
- `git diff --check`、`git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/`、メニュー一覧の画面（`admin-app/src/pages/menu.tsx`、`admin-app/src/components/menu/`）が入っていないこと、`QUALITY_FILES`・`TOOLCHAIN_QUALITY_FILES`（`admin-app/vitest.setup.ts`、`vitest.config.ts`、`knip.jsonc`、`tsconfig` 類、`.gitignore`、CI と Sonar の workflow、`.npmrc` など。非公開の `scripts/public-source.mjs`）が差分に無いこと（サーバーとお客様の画面を変えていない。FR-013。品質の設定のファイルの変更は、公開 PR のマージで非公開の Sonar と Deploy を止める。tasks.md T024 と同じ範囲）
- 配置（P1〜P3・幅 343px）は、マージの前に手元の build で測る（[quickstart.md](quickstart.md) の 4、tasks.md T035）。

## Complexity Tracking

憲法を破る点は無い。`ServicePicker` は追加の任意の prop（`grouped`）だけで、渡さない呼び出しは今と同じ出力。

憲法の流れ 6 の一覧（オーナーの承認が要るもの）の「本番の画面が変わる共有部品の変更」は、spec.md の Clarifications のオーナーの承認済み（2026-12-06）で満たす。一覧そのものは変えない。
