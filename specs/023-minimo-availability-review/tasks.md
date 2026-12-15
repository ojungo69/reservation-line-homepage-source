# 保留中の空き枠の確認作業

[仕様](spec.md) · [計画](plan.md)

## 前提

- [X] T001 既存の比較、保留、再読、日付の継続と集計の呼び出しを確認する。`src/minimo/outbound.ts`、`src/minimo/sync.ts`、`src/index.ts` が対象。

## US1 差を数える

- [X] T002 [US1] `test/minimo-sync.test.ts` に新規差分と再確認の試験を先に追加し、変更前の結果を確認する。
- [X] T003 [US1] `src/minimo/outbound.ts` と `test/minimo-outbound.test.ts` で一致、担当の変更、連携対象の空き枠の増減、開始時刻の経過と管理枠を区別する。

## US2 集計を制限する

- [X] T004 [US2] `src/minimo/sync.ts` で日別の集計を今回の店舗結果だけに含める。`test/minimo-sync.test.ts` で早期終了、複数日、再開、既存の保留と書き込みの維持を検証する。
- [X] T005 [US2] `docs/minimo-four-store-sync.md` に項目の意味と集計を復旧に用いる際の限界を記す。

## 確認

- [X] T006 [検証手順](quickstart.md) に従い、型検査と全体の試験を行い、[確認記録](verify-tasks-report.md) に結果を残す。
