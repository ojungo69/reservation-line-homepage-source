# 028 優先閉鎖の作業一覧

## 第1段階　準備

- [x] T001 対象と発行条件を specs/028-minimo-priority-close/spec.md と contracts/queue.md に定義し、変更の範囲を確認する。

## 第2段階　共通の契約

- [x] T002 specs/028-minimo-priority-close/plan.md と data-model.md で排他、期限、所有、段階配備を確認する。

## 第3段階　US1 受付直後の処理

- [x] T003 [P] [US1] test/app.test.ts と管理ルートの試験に、有効申込・登録と再送・失敗の違いを追加する。
- [x] T004 [P] [US1] src/queue/minimo-close.ts と src/index.ts で環境判定、専用メッセージ、混在、凍結、個別の再試行とログを実装し、test/ で確認する。
- [x] T005 [US1] src/routes/shared.ts、src/routes/types.ts、src/routes/public.ts、src/routes/admin-api.ts で申込・登録・承認の保存後に処理を依頼する。

## 第4段階　US2 対象と所有を守る

- [x] T006 [P] [US2] src/minimo/outbound.ts と test/minimo-outbound.test.ts に対象予約の範囲だけを閉じる計画、所有の維持、再開の禁止を追加する。
- [x] T007 [P] [US2] test/minimo-priority.test.ts に定期巡回前の閉鎖、再送、保留、店舗間の競合、制限、応答不明の試験を追加する。
- [x] T008 [US2] src/minimo/sync.ts で最新予約のまとめ直し、排他、接続と店舗の確認、事前事後の照合、通常巡回の進捗維持を実装する。

## 第5段階　US3 変更と遅延

- [x] T009 [US3] src/routes/admin-api.ts と test/ の予約変更試験で変更確定の起動と確認・再送の除外、配信時の取消と日時変更を確認する。
- [x] T010 [US3] test/ で予約保存から配送・端末・再照合までを合成データで検証し、cron停止や二重書込がないことを確認する。

## 第6段階　統合検証と有効化

- [x] T011 docs/minimo-four-store-sync.md に配信遅延、停止、監視と切り戻しを記載し、型、全体試験、配備前の検査と独立検証を完了する。
- [x] T012 試験環境限定版の配備後、別の変更で src/queue/minimo-close.ts の本番条件と対応する試験を更新する。

## 順序と証拠

T003・T004・T006・T007 は契約確定後に独立して着手可能。各振る舞いは旧版での失敗を確認する。T010 は T005・T008・T009 の後、T011 は実装の統合後に行う。T012 は次の変更に残す。公開版の検証と実際の配備結果は分けて記録する。
