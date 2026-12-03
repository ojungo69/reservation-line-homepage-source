# Implementation Plan: 同じ電話番号のお客様の予約になることを確認画面で知らせる

**Branch**: `010-same-phone-notice` | **Date**: 2026-11-30 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/010-same-phone-notice/spec.md`

## Summary

「新規のお客様」で確認画面を開いたとき、入力した電話番号で、作成が使う既存のお客様を照会する。照会は新しい管理 API `POST /api/admin/customers/phone-match`（本文 `{ phone }`）。作成と同じ `resolveNewCustomerByPhone`、同じブロックの判定、同じ電話番号の受け付けの判定を通し、予約が入るお客様の表示名だけを返す（[research.md](./research.md) R1・R2）。画面は、今の予定表と新しい予定表が共有する作成パネルの確認画面に、名前の差し替えと 1 行を足す（[contracts/ui-confirmation.md](./contracts/ui-confirmation.md)）。作成の送る内容と結果は変えない。

## Technical Context

**Language/Version**: TypeScript 7（`tsc`）、Node 24・npm 12.2.2（`engine-strict`）

**Primary Dependencies**: Worker は Hono 4。管理画面は React 19、TanStack Query 5、Radix の AlertDialog。新しい依存は足さない。

**Storage**: D1 を読むだけ（`customers` を `phone_hash` の索引で引く。今の作成と同じ問い合わせ）。migration なし。

**Testing**: Vitest 4。Worker は `test/` の sqlite の D1 と Access JWT の試験（`test/admin-create-reservation.test.ts` と同じ形）。管理画面は Testing Library と、`@/test-utils/hook-mocks` の api のモック。

**Target Platform**: Cloudflare Workers、管理画面（iPad・Mac・スマホのブラウザ）

**Project Type**: web-service（Worker）と SPA（`admin-app/`）

**Performance Goals**: 照会 1 回につき D1 の読み 1〜3 回（作成の判定と同じ。作成が受け付けない形の番号では、顧客の行を読まない）。確認画面を開いてから 1 秒以内に結果の行になる（SC-004）。

**Constraints**: 電話番号は本文だけで送る。ログ・監査・エラー報告に電話番号・要約値・名前を出さない。照会は何も書き込まない。照会の失敗・遅延で作成を止めない。作成の判定の写しを作らない。

**Scale/Scope**: 手動予約 1 件につき照会 1 回（確認画面を開くたび）。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 判定 | この計画での扱い |
|---|---|---|
| I. 本番を壊さない | ✅ | 作成の振る舞いは変えない。判定を照会と共有する形に関数を整える（ブロックの 2 つの判定を 1 つの関数にまとめる。返す理由と順番は同じ）だけ。新しい画面でも書き込みの経路でもないので、切り替えは使わない（spec の Clarifications 2）。`src/` と `admin-app/src/` を触るので `gated`。マージの後、非公開側への採用・staging・本番への昇格まで行う（非公開側の作業）。 |
| II. 計画してから作る | ✅ | spec → clarify → plan → checklist（セキュリティと個人情報）→ tasks → analyze の後に実装する。 |
| III. 公開と非公開 | ✅ | 公開 source で実装する。試験と文書の番号と名前は架空のものだけ。 |
| IV. データ・個人情報 | ✅ | 書き込みなし。応答は表示名だけ。ブロック・他店舗・アーカイブ・該当なしは同じ答え。ログ・監査・エラー報告に電話番号・要約値・名前を出さない（未処理の例外は今の `app.onError` が分類だけを残し、Sentry は既存の消去を通る）。 |
| V. DB と migration | ✅ | migration なし。読む列に `display_name` を足すだけ。 |
| VI. 試験と証拠 | ✅ | 新しい振る舞いの試験を先に書いて赤を見る。今の振る舞いを固定する試験（ブロック中の番号の作成が今どおり失敗、確定で送る本文が今と同じ）は、変更の前後とも緑で通す。型検査・試験・build・knip を通す。 |
| VII. 認可と安全な書き込み | ✅ | 読むだけなので `adminWriteGuard` は要らない。入口は `authenticateAdminWithDb`（認証と回数の制限）。店舗に紐付かない staff は 403。staff の範囲は認証の店舗から決まり、本文から受け取らない。`docs/admin-authz-matrix.md` に行を足す。 |
| VIII. 画面の品質 | ✅ | 色は今の token（`text-foreground`・`text-muted-foreground`）。行は確認画面の説明の中の `<output>` に置き、開いた後の変化も読み上げる。文言はオーナーの例。共有の `PendingConfirmDialog` は変えない。本番の確認画面の変化は、オーナーの決定で承認済み。 |

Phase 1 の後の再確認: 設計（[contracts/](./contracts/)、[data-model.md](./data-model.md)）は上の表のまま。違反なし。

## Project Structure

### Documentation (this feature)

```text
specs/010-same-phone-notice/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── phone-match-api.md
│   └── ui-confirmation.md
├── checklists/
│   ├── requirements.md
│   └── security.md
└── tasks.md
```

### Source Code (repository root)

```text
src/admin/reservation-create.ts          # 共有の判定と、照会の previewNewCustomerByPhone
src/routes/admin-api.ts                  # POST /customers/phone-match
src/sentry-path-templates.ts             # 静的な経路を customers の :id より前に足す
docs/admin-authz-matrix.md               # 認可の表に 1 行
test/admin-customer-phone-match.test.ts  # 新しい試験（HTTP、作成との一致、書き込みなし）
admin-app/src/types/api.ts               # 応答の型
admin-app/src/lib/api-client.ts          # api.post に signal と read（読むだけの POST）を渡せるようにする
admin-app/src/lib/api-client.test.ts
admin-app/src/hooks/use-customers.ts     # useCustomerPhoneMatch
admin-app/src/hooks/use-customers.test.tsx
admin-app/src/components/schedule/reservation-create-panel.tsx       # 確認画面
admin-app/src/components/schedule/reservation-create-panel.test.tsx
admin-app/src/pages/schedule.test.tsx    # 本物のパネルを描く試験のため、フックのモックを足す
```

**Structure Decision**: 今の Worker（`src/`、試験は `test/`）と管理画面（`admin-app/src/`、試験は同じフォルダ）の構成のまま。新しいファイルは試験の 1 つだけ。

## 検証

- Worker: `npm run test:unit`、`npm run test:worker`、`npm run typecheck`（型の定義が無ければ先に `npm run cf:types`）、`npm run knip`
- 管理画面: `npm run admin:test`、`npm run admin:typecheck`、`npm run admin:build`（build の出力を commit しない）
- `git diff --check`
- 手順と期待する結果は [quickstart.md](./quickstart.md)。

## Complexity Tracking

違反なし。
