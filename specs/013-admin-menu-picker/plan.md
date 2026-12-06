# Implementation Plan: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Branch**: `013-admin-menu-picker` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/013-admin-menu-picker/spec.md`

基点: 文書は公開 main の `aa1428a`（2026-12-06）の上で書いた。実装の基点は、公開 source の specs/011-reservation-menu-change（PR-B は公開 #127。`ServicePicker`）と、公開 source の specs/012-admin-menu-list（公開 #128。設定の応答の並びと絞り込みの規則）が入った後の公開 main。コードの引用（行番号）は、公開 #127 の枝（`011-pr-b`）と公開 #128 の枝（`012-admin-menu-list`）の今の内容に基づく。実装の最初の作業で、引用が基点と合うかを確かめ直す（tasks.md の T001）。この spec（公開 source の specs/013-admin-menu-picker）は、非公開の specs/013-actions-external-monitor と番号が重なるので、ほかの spec・PR は、リポジトリ名とディレクトリ名で書く。

## Summary

管理画面の 3 つのメニューの選択（予約作成パネル、メニュー変更のダイアログ、予約一覧の絞り込み）を直す。前の 2 つは、公開 #127 が作った共通の `ServicePicker` を直す。

1. **種類ごとのグループ**: お客様の予約画面と同じ規則（メンズ向けの印 → 名前の最初の「｜」の前 → 「その他」）でまとめ、グループが 2 つ以上のときだけ見出しを出す。規則は `admin-app/src/lib/service-pricing.ts` の `categoryOfName` の隣の関数 1 つにし、予約画面の規則から導いた場合の表を試験で固定する（[research.md](research.md) R1・R2）。
2. **高さ**: 高さ 192px の内側の枠をやめる。選択中の件数・合計・上限の案内は、`position: sticky` の下端の帯（`bg-popover`）にして、一覧が長くても見える位置に残す（R3）。
3. **予約一覧の絞り込み**: 選択肢が 2 店舗以上にまたがるとき、店舗ごとのグループにして店舗名を選べないラベルにする。`components/ui/select.tsx` に `SelectLabel` を足す（R5・R6）。

部品の引数は、項目に任意の `mensMenu` を足すだけ（切り替えの prop は無い。新しい表示は全環境で同じ）。サーバー・API・migration・データ・お客様の画面は変えない。確定で送る内容は変わらない（[contracts/picker-component.md](contracts/picker-component.md)）。本番へは、公開 source の specs/012-admin-menu-list と同じ流れ（確認用環境で確かめた後に昇格。オーナー承認済み、2026-12-06）で出す（下の I・VIII）。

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
| I. 本番を壊さない | サーバーも書き込みも変えない。確定で送る内容は同じ（試験で固定）。新しい表示は全環境で同じ（切り替えは無い）。本番へ出るのは、確認用環境の歩きと配置の測定の後の昇格（`gated`）で、管理画面だけの変更を確認用環境で確かめた後に本番へ出すことは、オーナーが承認済み（VIII）。測定で退避の条件に当たったら昇格しない。お客様に届く文言・本番のデータ・費用は変わらない。メニュー変更のダイアログは、公開 source の specs/011-reservation-menu-change の切り替えの後ろ（確認用環境だけ）のまま。`gated` なので、マージの後、非公開側への採用・staging の確認・本番への昇格まで 1 つの作業にする（非公開側の作業。tasks.md の Phase 8）。 | 合格 |
| II. 計画してから作る | spec → clarify → plan → tasks の順。高さの置き方（R3）は、実機の測定で崩れたら、本番へ昇格せず、先に spec の FR-008・SC-003 と plan を直す。 | 合格 |
| III. 公開と非公開を分ける | 実装・試験・レビューは公開 source。非公開側は固定の SHA の採用、staging の確認、昇格。公開に店舗の値・個人情報を入れない（試験の店舗・メニューは架空）。 | 合格 |
| IV. データ・個人情報 | 書き込みなし、ログなし。試験と staging の確認は架空のメニューと、読むだけの操作（予約は作らない）。本番の管理画面は開かない。 | 合格 |
| V. migration の互換 | migration なし。 | 合格（対象外） |
| VI. 試験と証拠 | 新しい振る舞いごとに、基点（公開 #127・公開 #128 の後の main）で失敗する試験を先に書く（tasks.md の各 Tests）。既存の試験は期待値を変えず緑のまま。型検査・単体・knip・build・色の試験を関門にする。`review-changes`（commit の前は OCR・Codex・ponytail、Phase 2 の Checkpoint の commit も同じ。マージ前は全部）。非公開側の採用も、CI と同じ一式と Sonar の証拠を通す（T028）。実機の確認はオーナーの結果を tasks.md に書き、確認していなければ「未確認」。 | 合格 |
| VII. 認可と安全な書き込み | 認可・書き込みを触らない（管理画面の表示だけ）。`docs/admin-authz-matrix.md` は変わらない。 | 合格（対象外） |
| VIII. 画面の品質 | 色は `bg-popover`・`border`・`text-muted-foreground` など意味のある token（`bg-popover` は `--mg-active-paper-elevated`。Sheet・Dialog の `glass-modal` の面が、透明度を下げる・ぼかしに対応しない設定で使う token と同じで、通常は 95% の不透明の同系色）。見出しの `<p>` は `pt-2 pb-1 text-xs font-medium text-muted-foreground`（contracts 2。ライト #6E6E73 と #FFFFFF で約 5.1:1、ダーク #A1A1A6 と #1C1C1E で約 6.6:1）。コントラストは今の項目と同じ token の系統。キーボード（Tab の順は今のまま、固定の帯にフォーカスが隠れない: `scroll-mb`）、読み上げ（グループの名前、見出しは heading にしない、同じ名前の項目はチェックボックスの名前で区別できる）、動きを足さない、ダーク表示は token が追従する。文言は新しく作らない（種類の名前と店舗名だけ）。共有部品: `select.tsx` は追加の export だけ。`ServicePicker` は、追加の任意の項目 `mensMenu` だけを足す（新しい prop も切り替えも無い）。本番の作成パネルと予約一覧の絞り込みの見た目が変わる（グループ・見出し・内側の枠の撤去・固定の帯）ことは、オーナーの依頼（「管理画面からメニューを選択する時に選択しずらいからそこも改善して」。2026-12-06）と、確認用環境で確かめた後に本番へ出すことの承認（公開 source の specs/012-admin-menu-list の spec.md Clarifications と plan.md が記録する承認）の範囲で、憲法 VIII の「先にオーナーに確かめる」を満たす。 | 合格（共有部品は追加の export と、項目の任意の項目だけ。承認は記録済み） |

Phase 1 の後の見直し: 設計（[contracts/picker-component.md](contracts/picker-component.md)）は上の表のとおり。憲法を破る点は無い（共有部品は追加の export と、項目の任意の項目だけ）。

## 設計の概要

### 1. グループ分けの部品（`admin-app/src/lib/service-pricing.ts`）

`categoryOfName`・`bodyOfName` の隣に足す（R1・R2）。

- `menuGroupOf({ name, mensMenu })`: `mensMenu` なら `"メンズ"`、そうでなければ `categoryOfName(name) ?? "その他"`。
- `nameWithoutCategory(name)`: `categoryOfName` が null なら全名、そうでなければ最初の「｜」の後ろの前後の空白を除いた部分。空になれば全名。
- `groupMenus(items)`: サーバーの並びを保ち、最初の登場順のグループの並び `{ group, items }[]` を返す。
- `groupMenusByStore(services, stores)`: 予約一覧の絞り込み用。店舗は `stores` の順、`stores` に無い店舗のメニューが 1 件でもあれば `null`（起きない場合の保険。呼び出し側は平らな一覧にする）。メニューを 1 件も持たない店舗は出さない。

### 2. 選択部品（`service-picker.tsx`、公開 #127 が作る）

[contracts/picker-component.md](contracts/picker-component.md) のとおり。

- 項目に任意の `mensMenu`（新しい prop は無い）。`groupMenus` の結果が 2 グループ以上のとき、グループごとに `<div role="group" aria-labelledby>` と見出しの `<p id>`。「その他」以外のグループの項目の名前は `nameWithoutCategory`。前置きを除いた項目と印のある項目には、画面に出ない `<span className="sr-only">{グループ名}｜</span>` を名前の先頭に置き、読み上げの名前を「脱毛｜A (60分)」「メンズ｜A (60分)」にして、同じ本体の名前を区別する（契約の 2）。「その他」のグループ（名前が「その他｜X」のメニューを含む）は、前置きを除かず全名で、接頭辞も付けない。1 グループのときは、項目の構造と全名が今と同じ平らな DOM（枠・帯・`scroll-mb` は、見出しの有無に依らず変わる）。
- 一覧の枠は `max-h-48 overflow-y-auto` をやめ、`space-y-0.5 rounded-md border p-2` だけ。
- 選択中の要約・上限の案内・超過の警告・利用不可の案内は、1 つの `sticky bottom-0 bg-popover` の帯（`<div>`）に入れる。帯の中の各 `<p>` の `id`・`role`・文言は変えない。要約が無く案内も無いときは、帯を置かない。
- 項目のチェックボックスに `scroll-mb-28`（帯にフォーカスが隠れない。FR-010）。

### 3. 呼び出し側

- `reservation-create-panel.tsx`: source は変えない。`storeServices` は `settings?.services` の `Service`（`mensMenu: boolean` を必ず持つ。`admin-app/src/types/api.ts`）をそのまま絞り込んで `services={storeServices}` で渡すので、`ServiceChoice` に任意の `mensMenu` を足せば印は部品に届く（試験で固定）。型が通らないときだけ、`mensMenu` を渡す 1 行を足す。パネル（Sheet）の枠は変えない。
- `reservation-menu-dialog.tsx`: `ServiceChoice` の組み立てに `mensMenu: s.mensMenu`。ダイアログの `max-h-[calc(100dvh-2rem)] overflow-y-auto` は、そのまま唯一のスクロール。入口は、公開 source の specs/011-reservation-menu-change の切り替えの後ろのまま。

### 4. 予約一覧の絞り込み（`pages/reservations.tsx`、公開 #128 が直す）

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
admin-app/src/components/schedule/service-picker.tsx       # グループ・見出し・sticky の帯（公開 #127 が作る）
admin-app/src/components/schedule/service-picker.test.tsx
admin-app/src/components/schedule/reservation-create-panel.test.tsx   # 印が部品に届くこと（source は変えない）
admin-app/src/components/schedule/reservation-menu-dialog.tsx        # mensMenu を渡す
admin-app/src/components/schedule/reservation-menu-dialog.test.tsx
admin-app/src/components/ui/select.tsx                     # SelectLabel を追加（追加の export だけ）
admin-app/src/components/ui/select.test.tsx                # 新しい試験（SelectLabel）
admin-app/src/pages/reservations.tsx                       # 絞り込みの店舗のグループ（公開 #128 が直す）
admin-app/src/pages/reservations.test.tsx
```

**Structure Decision**: 今の管理画面の構成のまま。新しいファイルは `select.test.tsx` だけ（まだ無ければ）。

## 検証

- 管理画面: `npm run admin:test`、`npm run admin:typecheck`、`npm run admin:build`（build の出力を commit しない）
- ルート: `npm run test:unit`（`test/design-tokens-parity.test.ts` を含む）、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`
- 既存の試験（選択の上限、注意の文、確定で送る ID、1 グループの構造と名前）が、期待値を変えずに緑のままで固定する（公開 #127 の枝の既存の試験は、メニュー名に「｜」が無く 1 グループになる。T001 で載せ直した後も確かめる）
- `git diff --check`、`git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/` が入っていないこと、`QUALITY_FILES`・`TOOLCHAIN_QUALITY_FILES`（`admin-app/vitest.setup.ts`、`vitest.config.ts`、`knip.jsonc`、`tsconfig` 類、`.gitignore`、CI と Sonar の workflow、`.npmrc` など。非公開の `scripts/public-source.mjs`）が差分に無いこと（サーバーとお客様の画面を変えていない。FR-013。品質の設定のファイルの変更は、公開 PR のマージで非公開の Sonar と Deploy を止める。tasks.md T024 と同じ範囲）
- 配置（高さ・固定の帯・幅 343px）は、[quickstart.md](quickstart.md) の測定で確かめる。手順と期待する結果は同じ文書。

## Complexity Tracking

憲法の違反は無い（VIII の共有部品は、追加の export と、項目の任意の項目に留める）。次の危険と手間を、記録として残す。

| 内容 | 理由 | 対処 |
|---|---|---|
| 採用の後に、配置の測定で退避の条件に当たると、昇格できない変更が非公開の `main` に残る | 新しい表示は prop も切り替えも無く、採用した変更がそのまま `main` にある。`main` の昇格は SHA までの変更を全部出し（手動の dispatch は判定に関係なく両方の環境へ配備する）、24 時間後に `promotion-overdue` の issue が開く。 | オーナー承認済みの流れ（公開 source の specs/012-admin-menu-list と同じ）に従い、危険として記録して受け入れる。軽減: 手元の build を、公開の PR のマージの前に chrome-devtools で測れる範囲で測り、条件 a〜d を採用の前に見つける（quickstart.md の 4）。条件に当たったら、昇格せず、公開側で spec・plan を先に直す（tasks.md T030）。 |
| WebKit の条件 (e)（固定の帯、フォーカスの隠れ、ダイアログの慣性スクロール）は、昇格の後のオーナーの実機の確認（tasks.md T031）でしか決まらない | Chrome では測れず、実機の確認は昇格の条件にしない（オーナー承認済みの流れ。公開 source の specs/012-admin-menu-list の T032 と同じ）。 | 当たったら、公開側で直す PR を出す。管理画面だけの見た目の変更で、データ・お客様の画面は変わらない。 |

憲法の流れ 6 の一覧（オーナーの承認が要るもの）の「本番の画面が変わる共有部品の変更」は、spec.md の Clarifications のオーナーの承認済み（2026-12-06）で満たす。一覧そのものは変えない。
