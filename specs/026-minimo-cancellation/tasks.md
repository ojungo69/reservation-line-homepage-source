# 取消と復元の検証

## 取消

- [x] T001 [US1] 一覧と日別の不一致・再開時の明示取消を test/minimo-discovery.test.ts で再現し src/minimo/inbound-poll.ts を修正。
- [x] T002 [US1] 競合移動時の明示取消と所有枠の解放を src/minimo/inbound.ts と test/minimo-inbound.test.ts で検証。

## 復元

- [x] T003 [P] [US2] Google 削除を受信したときの保留、旧送信の扱い、通常予定の従来動作を src/google/import-sync.ts と test/google-calendar-import.test.ts で検証。
- [x] T004 [P] [US2] 古い処理と新規発行の競合を防ぎ src/google/minimo-event.ts で再作成を制限する。
- [x] T005 [US2] src/minimo/inbound-poll.ts と src/minimo/inbound.ts で詳細と日別予定を再確認し、取消・確定・不明を区別する。
- [x] T006 [US2] test/minimo-calendar-recovery.test.ts で初回応答消失・手動削除・取消と再確定を通し検証する。

## 完了条件

- [x] T007 docs/minimo-four-store-sync.md に判定条件を記載し、型、単体、Worker、回帰、独立検証を記録する。
