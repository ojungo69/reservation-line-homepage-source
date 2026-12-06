# Implementation Plan: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Branch**: `013-admin-menu-picker` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/013-admin-menu-picker/spec.md`

基点: 文書は公開 main の `aa1428a`（2026-12-06）の上で書いた。実装の基点は、公開 PR #127（spec 011 の PR-B。`ServicePicker`）と #128（spec 012。設定の応答の並びと絞り込みの規則）が入った後の公開 main。コードの引用（行番号）は、#127 の枝（`011-pr-b`）と #128 の枝（`012-admin-menu-list`）の今の内容に基づく。実装の最初の作業で、引用が基点と合うかを確かめ直す（tasks.md の T001）。

## Summary

管理画面の 3 つのメニューの選択（予約作成パネル、メニュー変更のダイアログ、予約一覧の絞り込み）を直す。前の 2 つは、#127 が作った共通の `ServicePicker` を直す。

1. **種類ごとのグループ**: お客様の予約画面と同じ規則（メンズの印 → 名前の最初の「｜」の前 → 「その他」）でまとめ、グループが 2 つ以上のときだけ見出しを出す。規則は `admin-app/src/lib/service-pricing.ts` の `categoryOfName` の隣の関数 1 つにし、予約画面の試験の場合と同じ場合を試験で固定する（[research.md](research.md) R1・R2）。
2. **高さ**: 高さ 192px の内側の枠をやめる。選択中の件数・合計・上限の案内は、`position: sticky` の下端の帯にして、一覧が長くても見える位置に残す（R3）。
3. **予約一覧の絞り込み**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして店舗名を選べないラベルにする。`components/ui/select.tsx` に `SelectLabel` を足す（R5・R6）。

部品の引数は、項目に任意の `mensMenu` を足すだけ。サーバー・API・migration・データ・お客様の画面は変えない。確定で送る内容は変わらない（[contracts/picker-component.md](contracts/picker-component.md)）。

## Technical Context

**Language/Version**: TypeScript 7（`tsc`）、Node 24・npm 12.2.2（`engine-strict`）

**Primary Dependencies**: 管理画面は React 19、TanStack Query 5、Radix（Select・Dialog）、Tailwind。新しい依存は足さない。

**Storage**: なし（サーバーの変更なし、保存なし）。

**Testing**: Vitest 4。管理画面は Testing Library（jsdom）。`@/test-utils/hook-mocks` のモック。`test/design-tokens-parity.test.ts` が管理画面の source 全体の色・chromatic の utility を見張る。jsdom は配置（高さ・sticky の位置）を計算しないので、配置は実機の測定（R3）で確かめ、試験は構造・クラス・読み上げの木で固定する。

**Target Platform**: 管理画面（iPhone・iPad・Mac・PC のブラウザ）。幅 343px とノート PC の幅が基準。

**Project Type**: SPA（`admin-app/`）の変更だけ。

**Performance Goals**: 描画はメニュー数十件の 1 回の分類（O(n)）。数の目安は置かない。

**Constraints**: 確定で送る ID の列・選択の上限（12 件・235 分）・無効のメニューの再追加不可は変えない。画面側で並べ替えない。色は意味のある token だけ。`select.tsx`・`pending-dialog.tsx` など共有部品は、追加の export だけにする。

**Scale/Scope**: 店舗あたり数十件のメニュー、作成 1 件につき選択 1 回。変更する source は 5 ファイル前後（[Source Code](#source-code-repository-root)）。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 確かめ | 結果 |
|---|---|---|
| I. 本番を壊さない | サーバーも書き込みも変えない。確定で送る内容は同じ（試験で固定）。作成パネルと絞り込みは本番の画面も変わるが、お客様に届く文言・本番のデータ・費用は変わらない（Clarifications）。メニュー変更のダイアログは、spec 011 の切り替えの後ろ（確認用環境だけ）のまま。`gated` なので、マージの後、非公開側への採用・staging の確認・本番への昇格まで 1 つの作業にする（非公開側の作業。tasks.md の Phase 8）。 | 合格 |
| II. 計画してから作る | spec → clarify → plan → tasks の順。高さの置き方（R3）は、実機の測定で崩れたら、先に spec の FR-008・SC-003 と plan を直してから実装する。 | 合格 |
| III. 公開と非公開を分ける | 実装・試験・レビューは公開 source。非公開側は固定の SHA の採用、staging の確認、昇格。公開に店舗の値・個人情報を入れない（試験の店舗・メニューは架空）。 | 合格 |
| IV. データ・個人情報 | 書き込みなし、ログなし。試験と staging の確認は架空のメニューと、読むだけの操作（予約は作らない）。本番の管理画面は開かない。 | 合格 |
| V. migration の互換 | migration なし。 | 合格（対象外） |
| VI. 試験と証拠 | 新しい振る舞いごとに、基点（#127・#128 の後の main）で失敗する試験を先に書く（tasks.md の各 Tests）。既存の試験は期待値を変えず緑のまま。型検査・単体・knip・build・色の試験を関門にする。`review-changes`（OCR・Codex・ponytail、マージ前は全部）。実機の確認はオーナーの結果を tasks.md に書き、確認していなければ「未確認」。 | 合格 |
| VII. 認可と安全な書き込み | 認可・書き込みを触らない（管理画面の表示だけ）。`docs/admin-authz-matrix.md` は変わらない。 | 合格（対象外） |
| VIII. 画面の品質 | 色は `bg-background`・`border`・`text-muted-foreground` など意味のある token。コントラストは今の項目と同じ token の組。キーボード（Tab の順は今のまま、固定の帯にフォーカスが隠れない: `scroll-mb`）、読み上げ（グループの名前、見出しは heading にしない）、動きを足さない、ダーク表示は token が追従する。文言は新しく作らない（種類の名前と店舗名だけ）。共有部品（`ServicePicker`、`select.tsx`）は任意の prop・追加の export だけで、見出しを出さない（1 グループ）ときの DOM は今と同じにする（試験で固定）。 | 合格 |

Phase 1 の後の見直し: 設計（[contracts/picker-component.md](contracts/picker-component.md)）は上の表のとおりで、破る点は無い。

## 設計の概要

### 1. グループ分けの部品（`admin-app/src/lib/service-pricing.ts`）

`categoryOfName`・`bodyOfName` の隣に足す（R1・R2）。

- `menuGroupOf({ name, mensMenu })`: `mensMenu` なら `"メンズ"`、そうでなければ `categoryOfName(name) ?? "その他"`。
- `nameWithoutCategory(name)`: `categoryOfName` が null なら全名、そうでなければ最初の「｜」の後ろの前後の空白を除いた部分。空になれば全名。
- `groupMenus(items)`: サーバーの並びを保ち、最初の登場順のグループの並び `{ group, items }[]` を返す。
- `groupMenusByStore(services, stores)`: 予約一覧の絞り込み用。店舗は `stores` の順、設定に無い店舗は最後の「不明な店舗」。メニューを 1 件も持たない店舗は出さない。

### 2. 選択部品（`service-picker.tsx`、#127 が作る）

[contracts/picker-component.md](contracts/picker-component.md) のとおり。

- 項目に任意の `mensMenu`。`groupMenus` の結果が 2 グループ以上のとき、グループごとに `<div role="group" aria-labelledby>` と見出しの `<p id>`、項目の名前は `nameWithoutCategory`。1 グループのときは、今と同じ平らな DOM と全名。
- 一覧の枠は `max-h-48 overflow-y-auto` をやめ、`space-y-0.5 rounded-md border p-2` だけ。
- 選択中の要約・上限の案内・超過の警告・利用不可の案内は、1 つの `sticky bottom-0 bg-background` の帯（`<div>`）に入れる。帯の中の各 `<p>` の `id`・`role`・文言は変えない。要約が無く案内も無いときは、帯を置かない。
- 項目のチェックボックスに `scroll-mb-28`（帯にフォーカスが隠れない。FR-010）。

### 3. 呼び出し側

- `reservation-create-panel.tsx`: `storeServices` の項目に `mensMenu` を渡す（1 行）。パネル（Sheet）の枠は変えない。
- `reservation-menu-dialog.tsx`: `ServiceChoice` の組み立てに `mensMenu: s.mensMenu`（1 行）。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は、そのまま唯一のスクロール。

### 4. 予約一覧の絞り込み（`pages/reservations.tsx`、#128 が直す）

[research.md](research.md) R5・R6。選択肢（有効、または今選んでいる無効）を `groupMenusByStore` に通し、店舗が 2 つ以上のとき `SelectGroup` + `SelectLabel`、1 つのときは今と同じ平らな `SelectItem`。`components/ui/select.tsx` に `SelectLabel`（Radix の `Select.Label` の薄い包み。`pl-8` で項目の文字に揃える）を足す。

### 5. 範囲外

検索ボックス、チップ、折りたたみ、種類の並びの設定、メニュー一覧の画面、お客様の予約画面、サーバー・API・migration。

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
admin-app/src/lib/service-pricing.test.ts                  # 予約画面の試験の場合と同じ場合、並び、店舗のグループ
admin-app/src/components/schedule/service-picker.tsx       # グループ・見出し・sticky の帯（#127 が作る）
admin-app/src/components/schedule/service-picker.test.tsx
admin-app/src/components/schedule/reservation-create-panel.tsx       # mensMenu を渡す
admin-app/src/components/schedule/reservation-create-panel.test.tsx
admin-app/src/components/schedule/reservation-menu-dialog.tsx        # mensMenu を渡す
admin-app/src/components/schedule/reservation-menu-dialog.test.tsx
admin-app/src/components/ui/select.tsx                     # SelectLabel を追加（追加の export だけ）
admin-app/src/components/ui/select.test.tsx                # 新しい試験（SelectLabel）
admin-app/src/pages/reservations.tsx                       # 絞り込みの店舗のグループ（#128 が直す）
admin-app/src/pages/reservations.test.tsx
```

**Structure Decision**: 今の管理画面の構成のまま。新しいファイルは `select.test.tsx` だけ（まだ無ければ）。

## 検証

- 管理画面: `npm run admin:test`、`npm run admin:typecheck`、`npm run admin:build`（build の出力を commit しない）
- ルート: `npm run test:unit`（`test/design-tokens-parity.test.ts` を含む）、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`
- `git diff --check`、`git diff --name-only origin/main` に `src/`・`migrations/`・`public/` が入っていないこと（サーバーとお客様の画面を変えていない。FR-013）
- 配置（高さ・固定の帯・幅 343px）は、[quickstart.md](quickstart.md) の測定で確かめる。手順と期待する結果は同じ文書。

## Complexity Tracking

違反なし。
