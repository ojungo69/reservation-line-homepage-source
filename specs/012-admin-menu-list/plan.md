# Implementation Plan: 管理画面のメニュー一覧で使っていないメニューを隠し、並びを予約画面と同じにする

**Branch**: `012-admin-menu-list` | **Date**: 2026-12-06 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/012-admin-menu-list/spec.md`

## Summary

2 つのことを、API の形を変えずに行う。

1. **並び**: 管理画面の設定の応答（`getAdminSettingsSnapshot`）のメニューを、店舗の ID 昇順を先頭に、予約画面（`fetchCatalogFromD1`）と同じ並びで返す。並びの SQL は新しい共通の部品 `src/reservations/service-order.ts` に 1 つだけ置き、両方が使う（[research.md](./research.md) R1）。管理画面は並べ替えない。メニュー一覧・予約一覧の絞り込み・予約作成パネルの選択は、この順をそのまま引き継ぐ（[contracts/settings-service-order.md](./contracts/settings-service-order.md)）。
2. **隠す**: メニュー一覧は、画面の状態（保存しない）で、既定では有効なメニューだけを出し、「無効のメニューも表示（N件）」で無効のメニューも出す。選んでいた行が消えたら、パネルを閉じてフォーカスをその操作に渡し、行が残るときは、閉じた後に開いた行へ戻す（R3〜R5）。予約一覧の絞り込みは、有効なメニューと、選択中の無効のメニューだけにする（R6）。削除の確認の文を直す（R7）。

データ・migration・認可・削除と無効化の条件・予約画面は変えない。

## Technical Context

**Language/Version**: TypeScript 7（`tsc`）、Node 24・npm 12.2.2（`engine-strict`）

**Primary Dependencies**: Worker は Hono 4。管理画面は React 19、TanStack Query 5、Radix（Dialog を使った Sheet、AlertDialog）。新しい依存は足さない。

**Storage**: D1 を読むだけ（`services` の既存の列。今の問い合わせの ORDER BY を共通の部品に置き換えるだけ）。migration なし。

**Testing**: Vitest 4。Worker は `test/` の sqlite の D1（`test/admin-operations.test.ts`・`test/booking-catalog-races.test.ts` と同じ形）。管理画面は Testing Library と、`@/hooks/*` のモック。

**Target Platform**: Cloudflare Workers、管理画面（iPad・Mac・スマホのブラウザ）

**Project Type**: web-service（Worker）と SPA（`admin-app/`）

**Performance Goals**: D1 の読みの回数は変わらない（ORDER BY の式が変わるだけ。メニューは数十件）。管理画面の描画は、絞り込みと件数の数え直しだけで、体感の差は無い。

**Constraints**: 並びの規則の写しを作らない。予約画面の応答は同じデータに対して変えない。API の形・項目・認可を変えない。生の色を使わない（`test/design-tokens-parity.test.ts`）。共有の部品 Sheet は変えない。ServiceDetailPanel は、追加の任意の prop に加えて、削除の確認の文と、確認を取り消したときのフォーカスの返し（今は `body` に落ちる）だけを、パネル自身の変更として直す（管理画面だけの変更で、オーナー承認済みの範囲。憲法 VIII）。

**Scale/Scope**: 店舗ごとにメニューは数十件。変更は Worker の 3 ファイルと管理画面の 4 ファイル程度。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 判定 | この計画での扱い |
|---|---|---|
| I. 本番を壊さない | ✅ | 作り直さず、今の画面と SQL の中の最小の変更。予約画面の応答は変えず、同じデータで同じ並びになることを、先に固定する試験で守る（R1）。`src/` と `admin-app/src/` を触るので `gated`。マージの後、非公開側への採用・確認用環境・本番への昇格まで行う（下の「出し方」）。新しい画面でも書き込みの経路でもなく、データも変えないので、切り替えは使わない。 |
| II. 計画してから作る | ✅ | spec → clarify → plan → tasks → analyze の後に実装する。オーナーの判断が要る点（お客様向けの文言、本番での有効化、本番のデータ、費用）は無く、実装者の判断は spec の Clarifications に記録した。 |
| III. 公開と非公開 | ✅ | 公開 source で実装・検証・レビューし、固定の SHA の採用で非公開側へ入れる。試験の店舗・メニューの名前は架空のものだけ。本番の件数・日付・店舗の値は、文書に書かない。 |
| IV. データ・個人情報 | ✅ | 書き込みなし、個人情報なし。メニューの削除（データの変更）はこの機能に含めない（オーナーが、アプリの「削除」で行う）。 |
| V. DB と migration | ✅ | migration なし。読む列も変えない。 |
| VI. 試験と証拠 | ✅ | 新しい振る舞いの試験を先に書いて、今のコードで赤を見る（並び、隠す、フォーカス、絞り込み、削除の文）。今の振る舞いを固定する試験（予約画面の並び、作成パネルの順、無効化・有効化でパネルが開いたまま）は、変更の前後とも緑で通す。閉じた後のフォーカスの行き先は、新しい振る舞いとして先に赤を見る。型検査・試験・build・knip・デザイン token の試験を通す。`/speckit-verify-tasks` を流す。 |
| VII. 認可と安全な書き込み | ✅ | 認可と書き込みは変えない（読むだけの並びと、画面の表示の変更）。見られるメニューの範囲は今のまま（staff は自店舗）。`docs/admin-authz-matrix.md` は変えない（経路・ガード・範囲が変わらないため）。 |
| VIII. 画面の品質 | ✅ | 色は今の token（`text-muted-foreground` など）だけ。「無効のメニューも表示」は素の checkbox と label（既存の「メンズ向けメニューにする」と同じ作りで、触れる高さ `min-h-11`）。キーボードと読み上げで操作でき、件数は操作の名前に含める。閉じた後のフォーカスの戻り先を決めた（R3〜R5。行が残れば開いた行へ、消えれば「無効のメニューも表示」へ。今は、閉じるたびに body に落ちるのを直す）。切り替えの結果は `role="status"` で伝え、狭い幅では道具の並びを折り返す。新しい動きは足さない。本番の画面が変わる（管理画面だけ）ことは、オーナーの承認済みの範囲（管理画面の改善の依頼）。共有の部品は、Sheet は変えず、ServiceDetailPanel は任意の prop と、削除の確認の文・取り消し時のフォーカスの返しだけ（R4・R7。オーナー承認済みの管理画面の範囲）。文言は丁寧な日本語で、既存の言い回しに揃える。 |

Phase 1 の後の再確認: 設計（[contracts/](./contracts/)、R1〜R9）は上の表のまま。違反なし。

## Project Structure

### Documentation (this feature)

```text
specs/012-admin-menu-list/
├── spec.md
├── plan.md
├── research.md
├── quickstart.md
├── contracts/
│   └── settings-service-order.md
├── checklists/
│   └── requirements.md
└── tasks.md
```

`data-model.md` は作らない（データ・列・状態の遷移が変わらない。隠れている件数と「無効のメニューも表示」の状態は、画面が持つ導出の値で、保存しない）。

### Source Code (repository root)

```text
src/reservations/service-order.ts        # 新規: メニューの並びの SQL（store_id の後の 3 つの鍵）を 1 つ持つ
src/reservations/public-options.ts       # fetchCatalogFromD1 の services の ORDER BY を共通の部品に置き換える
src/admin/operations.ts                  # getAdminSettingsSnapshot の services の ORDER BY を共通の部品に置き換える
test/admin-settings-service-order.test.ts  # 新規: 管理画面の設定と予約画面の並びの一致、固定の期待の並び
admin-app/src/pages/menu.tsx             # 既定で有効だけ、「無効のメニューも表示（N件）」、空の状態、フォーカスの移し
admin-app/src/pages/menu.test.tsx
admin-app/src/pages/menu-focus.test.tsx  # 新規: 本物の詳細パネルを使い、フォーカスの行き先を確かめる
admin-app/src/components/menu/service-detail-panel.tsx       # 追加の任意の prop（onCloseAutoFocus・onDeleted）、削除の確認の文と returnFocusRef
admin-app/src/components/menu/service-detail-panel.test.tsx
admin-app/src/pages/reservations.tsx     # 絞り込みを、有効＋選択中のメニューだけにする
admin-app/src/pages/reservations.test.tsx
admin-app/src/components/schedule/reservation-create-panel.test.tsx   # サーバーの順のまま出すことの固定（コードは変えない）
```

**Structure Decision**: 今の Worker（`src/`、試験は `test/`）と管理画面（`admin-app/src/`、試験は同じフォルダ）の構成のまま。新しいファイルは、並びの部品 1 つと、試験 2 つ。`admin-app/src/hooks/use-services.ts` と `reservation-create-panel.tsx` は変えない（件数と絞り込みは `menu.tsx` が持ち、パネルはサーバーの順を引き継ぐ）。

## 出し方

1. **公開 source の PR 1 本**（migration なし）: Worker の並び、管理画面の 4 つの変更、試験、`specs/012-admin-menu-list` の文書。すべてのレビュー（`review-changes`）と CI を通してマージする。
2. **非公開側への採用**（前に、前回採用した公開の SHA から新しい SHA までの公開の差と、`ops/production-live` から昇格する SHA までの非公開の差を確かめ、公開 source の specs/012-admin-menu-list 以外の `gated` の変更や migration が入っていないかを見る）: `docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision で、固定の SHA を採用する PR。公開側の品質の設定のファイル（`QUALITY_FILES`・`TOOLCHAIN_QUALITY_FILES`）には触れない。
3. **確認用環境の確認**（非公開リポジトリの `AGENTS.md` のデプロイ範囲ゲート）: 採用が staging に出た後、Claude in Chrome で、管理画面のメニュー（既定の一覧・無効の表示・並び）と予約一覧の絞り込みを、読むだけで歩く。予約作成パネルのメニューの並びも見る。本番の管理画面は開かない。
4. **本番への昇格**: `gated`。公開 source の specs/012-admin-menu-list 以外の `gated` の変更が一緒に出るときは、その spec の確認用環境の確認が済むまで待つ。管理画面だけの変更で、確認用環境で確かめた後に本番へ出すことは、オーナーが承認済み（2026-12-06）。昇格の手順は `docs/ENVIRONMENT.md` の「Deploy scope and production promotion」をそのまま使い、返った run ID を最後まで見届ける。
5. **結果の記録**（公開 source の文書だけの PR。tasks.md の T035）: 非公開側は `specs/` を採用しないので、確認用環境の確認の結果と、オーナーの確認の残り（VoiceOver・iPhone・iPad）は、公開 source の `specs/012-admin-menu-list/tasks.md` に書く（010 の公開 #95 と同じ）。

## 検証

- Worker: `npm run test:unit`、`npm run test:worker`、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`
- 管理画面: `npm run admin:test`、`npm run admin:typecheck`、`npm run admin:build`（build の出力を commit しない）
- デザイン token: `npm run test:unit -- test/design-tokens-parity.test.ts`（`admin-app/src` の生の色の検出）
- `git diff --check`
- 手順と期待する結果は [quickstart.md](./quickstart.md)。

## Complexity Tracking

違反なし。
