# Minimo の日時変更に関する作業表

[仕様](spec.md) · [計画](plan.md)

- [X] T001 `src/minimo/inbound-poll.ts`、`src/minimo/inbound.ts`、公開予約、管理予約、Google 取り込みの予約枠の扱いを追い、実装前に架空データで現象を確認する。
- [X] T002 [US1] `test/minimo-discovery.test.ts` などで同一担当の日時変更、重複、未確認、古い一覧、繰り返し、終了後の移動を再現する。
- [X] T003 [US1] `src/minimo/inbound-poll.ts` で旧日時が残る一覧を照合し、既存の予約の確認に必要な範囲で予約詳細を読む。
- [X] T004 [US1] `src/minimo/inbound.ts` の確定した日時変更で、競合する側の予定を守り、旧ロックを解放し、自動登録分と Google 更新を一度だけ反映する。競合、再試行、一括処理の失敗を試験する。
- [X] T005 [P] [US2] `src/reservations/public-options.ts` で担当別の使用中区間を反映し、境界と公開の空き表示を試験する。
- [X] T006 [US2] `src/reservations/slot-times.ts` の共通処理と `src/reservations/public-submit.ts`、`src/admin/reservation-create.ts` でロックを補完する前の重複予約を拒否し、保存の取り消しを試験する。
- [X] T007 [US2] `src/admin/reservation-reschedule.ts` と `src/google/import-sync.ts` で同じガードを使い、既存の予約を移せない場合の挙動を試験する。
- [X] T008 `docs/minimo-four-store-sync.md` に確認条件と保護範囲を記録し、型検査、単体・Worker 試験、管理アプリの既存検証、ビルドと依存監査を実施する。
- [X] T009 変更の範囲と残る制限を点検し、独立した検証結果を `verify-tasks-report.md` に記録する。
