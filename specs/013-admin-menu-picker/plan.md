# Implementation Plan: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Branch**: `013-admin-menu-picker` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/013-admin-menu-picker/spec.md`

基点: 文書は公開 main の `aa1428a`（2026-12-06）の上で書いた。実装の基点は、公開 source の PR #127（specs/011-reservation-menu-change の PR-B。`ServicePicker`）と #128（specs/012-admin-menu-list。設定の応答の並びと絞り込みの規則）が入った後の公開 main。コードの引用（行番号）は、#127 の枝（`011-pr-b`）と #128 の枝（`012-admin-menu-list`）の今の内容に基づく。実装の最初の作業で、引用が基点と合うかを確かめ直す（tasks.md の T001）。

## Summary

管理画面の 3 つのメニューの選択（予約作成パネル、メニュー変更のダイアログ、予約一覧の絞り込み）を直す。前の 2 つは、#127 が作った共通の `ServicePicker` を直す。

以下の 1〜3 は、新しい表示（`grouped` が真。予約一覧は `menuChange` が真）のとき。

1. **種類ごとのグループ**: お客様の予約画面と同じ規則（メンズの印 → 名前の最初の「｜」の前 → 「その他」）でまとめ、グループが 2 つ以上のときだけ見出しを出す。規則は `admin-app/src/lib/service-pricing.ts` の `categoryOfName` の隣の関数 1 つにし、予約画面の規則から導いた場合の表を試験で固定する（[research.md](research.md) R1・R2）。
2. **高さ**: 高さ 192px の内側の枠をやめる。選択中の件数・合計・上限の案内は、`position: sticky` の下端の帯（`bg-popover`）にして、一覧が長くても見える位置に残す（R3）。
3. **予約一覧の絞り込み**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして店舗名を選べないラベルにする。`components/ui/select.tsx` に `SelectLabel` を足す（R5・R6）。

部品の引数は、項目に任意の `mensMenu` と、部品に任意の `grouped`（既定は偽。偽のときは今の表示のまま）を足すだけ。呼び出し側は、既存の印 `useAuth().menuChange`（staging と local でだけ真）が真のときだけ新しい表示にする。本番は今の表示のままなので、採用の昇格が未承認の見た目を出さない（下の I・VIII）。サーバー・API・migration・データ・お客様の画面は変えない。確定で送る内容は変わらない（[contracts/picker-component.md](contracts/picker-component.md)）。

## Technical Context

**Language/Version**: TypeScript 7（`tsc`）、Node 24・npm 12.2.2（`engine-strict`）

**Primary Dependencies**: 管理画面は React 19、TanStack Query 5、Radix（Select・Dialog）、Tailwind。新しい依存は足さない。

**Storage**: なし（サーバーの変更なし、保存なし）。

**Testing**: Vitest 4。管理画面は Testing Library（jsdom）。`@/test-utils/hook-mocks` のモック。`test/design-tokens-parity.test.ts` が管理画面の source 全体の色・chromatic の utility を見張る。jsdom は配置（高さ・sticky の位置）を計算しないので、配置は実機の測定（R3）で確かめ、試験は構造・クラス・読み上げの木で固定する。

**Target Platform**: 管理画面（iPhone・iPad・Mac・PC のブラウザ）。幅 343px とノート PC の幅が基準。

**Project Type**: SPA（`admin-app/`）の変更だけ。

**Performance Goals**: 描画はメニュー数十件の 1 回の分類（O(n)）。数の目安は置かない。

**Constraints**: 確定で送る ID の列・選択の上限（12 件・235 分）・無効のメニューの再追加不可は変えない。画面側で並べ替えない。色は意味のある token だけ。`select.tsx`・`pending-dialog.tsx` など共有部品は、追加の export だけにする。

**Scale/Scope**: 店舗あたり数十件のメニュー、作成 1 件につき選択 1 回。変更する source は 6 ファイル前後（[Source Code](#source-code-repository-root)）。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 確かめ | 結果 |
|---|---|---|
| I. 本番を壊さない | サーバーも書き込みも変えない。確定で送る内容は同じ（試験で固定）。新しい表示は、任意の prop `grouped`（既定は偽）と既存の `menuChange` の印（staging と local でだけ真）の後ろなので、採用の昇格は本番の画面を変えない。本番で新しい表示にするのは、オーナーの承認（VIII、tasks.md T031）の後の、新しい表示を既定にする別の PR（T035）だけ。お客様に届く文言・本番のデータ・費用は変わらない。メニュー変更のダイアログは、公開 source の specs/011-reservation-menu-change の切り替えの後ろ（確認用環境だけ）のまま。`gated` なので、マージの後、非公開側への採用・staging の確認・本番への昇格（本番の表示は変わらない）まで 1 つの作業にし、承認の後の切り替えの採用と昇格（T036）も同じ作業の続きにする（非公開側の作業。tasks.md の Phase 8）。 | 合格 |
| II. 計画してから作る | spec → clarify → plan → tasks の順。高さの置き方（R3）は、実機の測定で崩れたら、先に spec の FR-008・SC-003 と plan を直してから実装する。 | 合格 |
| III. 公開と非公開を分ける | 実装・試験・レビューは公開 source。非公開側は固定の SHA の採用、staging の確認、昇格。公開に店舗の値・個人情報を入れない（試験の店舗・メニューは架空）。 | 合格 |
| IV. データ・個人情報 | 書き込みなし、ログなし。試験と staging の確認は架空のメニューと、読むだけの操作（予約は作らない）。本番の管理画面は開かない。 | 合格 |
| V. migration の互換 | migration なし。 | 合格（対象外） |
| VI. 試験と証拠 | 新しい振る舞いごとに、基点（#127・#128 の後の main）で失敗する試験を先に書く（tasks.md の各 Tests）。既存の試験は期待値を変えず緑のまま。型検査・単体・knip・build・色の試験を関門にする。`review-changes`（commit の前は OCR・Codex・ponytail、Phase 2 の Checkpoint の commit も同じ。マージ前は全部）。非公開側の採用も、CI と同じ一式と Sonar の証拠を通す（T028）。実機の確認はオーナーの結果を tasks.md に書き、確認していなければ「未確認」。 | 合格 |
| VII. 認可と安全な書き込み | 認可・書き込みを触らない（管理画面の表示だけ）。`docs/admin-authz-matrix.md` は変わらない。 | 合格（対象外） |
| VIII. 画面の品質 | 色は `bg-popover`・`border`・`text-muted-foreground` など意味のある token（`bg-popover` は `--mg-active-paper-elevated`。Sheet・Dialog の `glass-modal` の面が、透明度を下げる・ぼかしに対応しない設定で使う token と同じで、通常は 95% の不透明の同系色）。コントラストは今の項目と同じ token の組。キーボード（Tab の順は今のまま、固定の帯にフォーカスが隠れない: `scroll-mb`）、読み上げ（グループの名前、見出しは heading にしない、同じ名前の項目はチェックボックスの名前で区別できる）、動きを足さない、ダーク表示は token が追従する。文言は新しく作らない（種類の名前と店舗名だけ）。共有部品: `select.tsx` は追加の export だけ。`ServicePicker` は、任意の prop `grouped`（既定は偽。偽のときの DOM・クラス・見た目は今と同じ）で切り分ける。グループ・見出し・内側の枠の撤去・固定の帯・`scroll-mb` は `grouped` が真のときだけ効く（1 グループのときも、真なら枠・帯・`scroll-mb` は変わり、項目の構造・名前・まとまりの無いことだけが今と同じ）。呼び出し側は `useAuth().menuChange`（staging と local でだけ真）が真のときだけ渡すので、本番は今の表示のまま。本番の作成パネルと予約一覧を新しい表示にするには、オーナーの承認が要る（MUST）。承認の後の別の PR（T035）で既定を切り替える。 | 合格（共有部品は追加の任意の prop だけ。本番で新しい表示にするのは、承認の後。Complexity Tracking の危険、tasks.md T031） |

Phase 1 の後の見直し: 設計（[contracts/picker-component.md](contracts/picker-component.md)）は上の表のとおり。憲法を破る点は無い（共有部品は追加の任意の prop だけ）。本番で新しい表示にする段階（T035）だけが、オーナーの承認を前提にする。

## 設計の概要

### 1. グループ分けの部品（`admin-app/src/lib/service-pricing.ts`）

`categoryOfName`・`bodyOfName` の隣に足す（R1・R2）。

- `menuGroupOf({ name, mensMenu })`: `mensMenu` なら `"メンズ"`、そうでなければ `categoryOfName(name) ?? "その他"`。
- `nameWithoutCategory(name)`: `categoryOfName` が null なら全名、そうでなければ最初の「｜」の後ろの前後の空白を除いた部分。空になれば全名。
- `groupMenus(items)`: サーバーの並びを保ち、最初の登場順のグループの並び `{ group, items }[]` を返す。
- `groupMenusByStore(services, stores)`: 予約一覧の絞り込み用。店舗は `stores` の順、設定に無い店舗は最後の「不明な店舗」。メニューを 1 件も持たない店舗は出さない。

### 2. 選択部品（`service-picker.tsx`、#127 が作る）

[contracts/picker-component.md](contracts/picker-component.md) のとおり。

- 任意の prop `grouped`（既定は偽。偽のときは、今の部品の DOM・クラスのまま。以下の描画は真のときだけ）と、項目に任意の `mensMenu`。`groupMenus` の結果が 2 グループ以上のとき、グループごとに `<div role="group" aria-labelledby>` と見出しの `<p id>`、項目の名前は `nameWithoutCategory`。前置きを除いた項目と印のある項目には、画面に出ない `<span className="sr-only">{グループ名}｜</span>` を名前の先頭に置き、読み上げの名前を「脱毛｜A (60分)」「メンズ｜A (60分)」にして、同じ本体の名前を区別する（契約の 2）。1 グループのときは、項目の構造と全名が今と同じ平らな DOM（枠・帯・`scroll-mb` は、見出しの有無に依らず変わる）。
- 一覧の枠は `max-h-48 overflow-y-auto` をやめ、`space-y-0.5 rounded-md border p-2` だけ。
- 選択中の要約・上限の案内・超過の警告・利用不可の案内は、1 つの `sticky bottom-0 bg-popover` の帯（`<div>`）に入れる。帯の中の各 `<p>` の `id`・`role`・文言は変えない。要約が無く案内も無いときは、帯を置かない。
- 項目のチェックボックスに `scroll-mb-28`（帯にフォーカスが隠れない。FR-010）。

### 3. 呼び出し側

- `reservation-create-panel.tsx`: 既に `useAuth()` を使っている（547 行付近の `isPrivileged`）。ここで `menuChange` も読み、`<ServicePicker … grouped={menuChange === true} />` を渡す（足すのはこの 1〜2 行だけ）。`storeServices` は `settings?.services` の `Service`（`mensMenu: boolean` を必ず持つ。`admin-app/src/types/api.ts`）をそのまま絞り込んで `services={storeServices}` で渡すので、`ServiceChoice` に任意の `mensMenu` を足せば印は部品に届く。パネル（Sheet）の枠は変えない。
- `reservation-menu-dialog.tsx`: `ServiceChoice` の組み立てに `mensMenu: s.mensMenu`、`ServicePicker` に `grouped`（入口が `menuChange` の後ろなので常に渡す）。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は、そのまま唯一のスクロール。

### 4. 予約一覧の絞り込み（`pages/reservations.tsx`、#128 が直す）

[research.md](research.md) R5・R6。選択肢（有効、または今選んでいる無効）を `groupMenusByStore` に通し、ページが既に `useAuth()` から読む `menuChange`（`menuChangeOn`）が真で、かつ店舗が 2 つ以上のとき `SelectGroup` + `SelectLabel`、それ以外は今と同じ平らな `SelectItem`。`components/ui/select.tsx` に `SelectLabel`（Radix の `Select.Label` の薄い包み。`pl-8` で項目の文字に揃える）を足す。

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
admin-app/src/lib/service-pricing.test.ts                  # 予約画面の規則から導いた場合の表、並び、店舗のグループ
admin-app/src/components/schedule/service-picker.tsx       # グループ・見出し・sticky の帯（#127 が作る）
admin-app/src/components/schedule/service-picker.test.tsx
admin-app/src/components/schedule/reservation-create-panel.tsx        # menuChange を読んで grouped を渡す（1〜2 行）
admin-app/src/components/schedule/reservation-create-panel.test.tsx   # 印が部品に届くこと、menuChange の真偽での表示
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
- 既定（`grouped` を渡さない、`menuChange` が偽）の表示は、既存の試験が期待値を変えずに緑のままで固定する
- `git diff --check`、`git diff --name-only origin/main` に `src/`・`migrations/`・`public/` が入っていないこと（サーバーとお客様の画面を変えていない。FR-013）
- 配置（高さ・固定の帯・幅 343px）は、[quickstart.md](quickstart.md) の測定で確かめる。手順と期待する結果は同じ文書。

## Complexity Tracking

憲法の違反は無い（VIII の共有部品は、追加の任意の prop に留める）。次の危険と手間を、記録として残す。

| 内容 | 理由 | 対処 |
|---|---|---|
| 新しい表示の切り分けに、公開 source の specs/011-reservation-menu-change の印（`useAuth().menuChange`）を借りる | 本番を今の表示のままにするには、サーバーが staging と local でだけ真にする既存の印が使え、サーバー・API の変更が要らない（FR-013）。 | 公開 source の specs/011-reservation-menu-change が本番で有効になる（`isReservationMenuChangeEnabled` が本番で真になる）と、その時点で作成パネルと絞り込みも本番で新しい表示になる。その変更は、この機能のオーナーの承認の後に出す。承認の前に 011 を有効にするなら、その変更で、新しい表示の判定を別の印に分けてから出す。tasks.md の T031・T033 に書く。 |
| 承認の後に、新しい表示を既定にする PR（T035）と、その採用・昇格（T036）が増える | 承認の前に、未承認の見た目の変更を本番に出さないため。`main` の昇格は SHA までの変更を全部出し（手動の dispatch は判定に関係なく両方の環境へ配備する）、承認の間、ほかの昇格を止めると、24 時間後に `promotion-overdue` の issue が開く。 | 承認を先に得る案は、確認用環境の画面写しが採用の後にしか撮れないので採らない。承認の間 `main` の昇格を止める案は、止める人がいないので採らない。 |

憲法の流れ 6 の一覧（オーナーの承認が要るもの）には「本番の画面が変わる共有部品の変更」があり、この spec の T035 はそれに当たる。一覧そのものは変えない。
