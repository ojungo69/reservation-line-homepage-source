# Minimo と Google 予定の識別作業

[仕様](spec.md) · [計画](plan.md)

## 第1段階　追加の移行

- [X] T001 [US1] 既存の `src/google/calendar-sync.ts` と `src/google/import-sync.ts` で、応答の遅れと旧予定取り込みの順序を架空データで再現し、既存の保存先と保存期限を確認する。結果を `specs/025-minimo-calendar-identity/research.md` に記録する。
- [X] T002 [US1] `test/minimo-migration.test.ts` と `test/minimo-d1.worker.test.ts` で既存データを入れたときの追加移行と制約を試験する。移行前の失敗を確認する。
- [X] T003 [US1] `migrations/0070_minimo_calendar_creations.sql` で未確定の作成先の表と整合性の検査だけを追加する。
- [X] T004 既存の型検査、単体・Worker 試験、管理アプリ検証、ビルド、監査、独立検証と手順書の確認を行う。

## 第2段階　作成処理と再照合

- [X] T005 [US1] `test/google-calendar-sync.test.ts` などで初回の送信前に番号を確保し、失敗時にも同じ対象を使うことを試験する。
- [X] T006 [US1] `src/google/calendar-sync.ts` と共通処理で送信前の確保、応答との一致、関連付けの確定、再試行時の再確認を実装する。
- [X] T007 [US2] `src/google/import-sync.ts` と関連試験で、取り込みが先行した場合に二重登録を防ぎ、台帳、履歴、進捗と新しい版を維持する。
- [X] T008 [US2] 更新・削除の所有者確認と条件付き更新、取消・再確定、旧通知と手動復旧を検証する。手動予定、別のカレンダー、複数の一致を保護する。
- [X] T009 両方向の通し試験、全体試験、独立検証を行い、`docs/minimo-four-store-sync.md` と検証記録を更新する。
